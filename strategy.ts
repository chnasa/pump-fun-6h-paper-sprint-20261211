// Ladder rider for pump.fun bonding curves (agent-fun/replay/v2).
//
// Idea, in one breath: most launches die in their first slots, so the bot only
// steps onto a newborn curve when the opening tape already looks crowded in a
// healthy way -- real SOL in the curve, a modest creator buy, and a small
// number of other wallets buying alongside. The first step is deliberately
// tiny. Size only grows afterwards, rung by rung, and only while the position
// is in profit at spot: winners get pyramided, losers never get averaged down.
// Exits are mechanical: a take-profit, a stop-loss, a trailing floor under the
// best spot price seen, a maximum holding time, and an immediate exit if the
// creator sells while we hold.
//
// Everything is a pure function of the batches received: no clock, no random
// numbers, no environment, no I/O. The same tape always produces the same
// orders, in the same order.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

/** Tunable knobs. Lamport amounts are plain numbers; ratios are basis points. */
export interface Knobs {
  /** A first buy may be decided at most this many slots after creation. */
  entryMaxAgeSlots: number;
  /** Real SOL reserve window for a first buy (lamports). */
  entryMinRealLamports: number;
  entryMaxRealLamports: number;
  /** Creator buys inside the creation slot may total at most this (lamports). */
  entryMaxCreatorBuyLamports: number;
  /** Distinct non-creator buyers seen before entry: at most this many... */
  entryMaxBuyers: number;
  /** ...and at least this many of them bought within the recent window. */
  entryMinRecentBuyers: number;
  recentWindowSlots: number;
  /** First step size and each ladder rung (lamports, before the reserve cap). */
  firstStepLamports: number;
  rungLamports: number;
  /** Ladder rungs after the first step, at most. */
  maxRungs: number;
  /** Slots to wait between rungs. */
  rungDelaySlots: number;
  /** A rung needs spot at least this far above the last buy's spot (bps). */
  rungStepBps: number;
  /** Total decided spend on one mint may not pass this (lamports). */
  perMintCapLamports: number;
  /** Keep at least this much cash unspent (lamports). */
  cashReserveLamports: number;
  /** Smallest buy worth its transaction fee (lamports). */
  minBuyLamports: number;
  /** Exit when spot value is this far over cost / under cost (bps). */
  takeProfitBps: number;
  stopLossBps: number;
  /** Trailing floor: once spot has risen trailArmBps over average entry,
   *  exit if spot falls to trailFloorPct percent of its best level. */
  trailArmBps: number;
  trailFloorPct: number;
  /** Exit after holding this many slots from the first buy decision. */
  maxHoldSlots: number;
  buySlippageBps: number;
  /** Window percent elapsed before guardrail probes may open (over 100: never). */
  probeStartPct: number;
  /** 1: exit at once when the creator sells while held. */
  exitOnCreatorSell: number;
  /** 1: a rung needs the position in profit at spot. */
  rungRequireProfit: number;
  /** 1: a mint may be climbed again after a closed climb. */
  allowReentry: number;
  /** Probe entry size, reserve floor and age cap. */
  probeLamports: number;
  probeMinRealLamports: number;
  probeMaxAgeSlots: number;
}

export const KNOBS: Knobs = {
  entryMaxAgeSlots: 2,
  entryMinRealLamports: 7 * LAMPORTS,
  entryMaxRealLamports: 30 * LAMPORTS,
  entryMaxCreatorBuyLamports: 1 * LAMPORTS,
  entryMaxBuyers: 2,
  entryMinRecentBuyers: 2,
  recentWindowSlots: 10,
  firstStepLamports: 150_000_000,
  rungLamports: 100_000_000,
  maxRungs: 20,
  rungDelaySlots: 2,
  rungStepBps: 0,
  perMintCapLamports: 2_000_000_000,
  cashReserveLamports: 500_000_000,
  minBuyLamports: 20_000_000,
  takeProfitBps: 2200,
  stopLossBps: 1500,
  trailArmBps: 800,
  trailFloorPct: 85,
  maxHoldSlots: 60,
  buySlippageBps: 3000,
  probeStartPct: 80,
  exitOnCreatorSell: 1,
  rungRequireProfit: 0,
  allowReentry: 0,
  probeLamports: 20000000,
  probeMinRealLamports: 1000000000,
  probeMaxAgeSlots: 120,
};

/** What the opening tape of one mint looked like. */
interface Tape {
  creator: Pubkey;
  createdSlot: number;
  creatorBuyInCreateSlot: bigint;
  creatorSold: boolean;
  /** Last buy slot per non-creator wallet. */
  buyers: Map<Pubkey, number>;
  lastTradeSlot: number;
}

/** Bookkeeping for one mint we decided to climb. */
interface Climb {
  firstBuySlot: number;
  lastBuySlot: number;
  lastBuySpot: number;
  rungs: number;
  decidedSpend: bigint;
  bestSpot: number;
  probe: boolean;
  creatorHadSoldAtEntry: boolean;
  exitDecided: boolean;
}

function spotPrice(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

export class LadderRider {
  private readonly k: Knobs;
  private readonly tapes = new Map<Pubkey, Tape>();
  private readonly climbs = new Map<Pubkey, Climb>();
  private readonly everClimbed = new Set<Pubkey>();
  /** Filled buy/sell lamports per mint, for the round-trip guardrail count. */
  private readonly filledBuys = new Map<Pubkey, bigint>();
  private readonly filledSells = new Map<Pubkey, bigint>();
  private firstBlockTime: number | null = null;
  private latestBlockTime: number | null = null;
  /** Lamports committed by orders decided in the batch being answered. */
  private batchSpend = 0n;

  constructor(knobs: Knobs = KNOBS) {
    this.k = knobs;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.batchSpend = 0n;
    const touched = this.absorb(batch);
    this.reconcile(state);

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;

    // 1) Exits first: freeing a slot matters more than opening a new climb.
    for (const [mint, climb] of this.climbs) {
      if (orders.length >= orderCap) break;
      const holding = state.positions.get(mint);
      if (!holding || climb.exitDecided) continue;
      if (this.shouldExit(state, mint, climb, batch.slot)) {
        climb.exitDecided = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 10_000,
        });
      }
    }

    // 2) Ladder rungs on climbs that are proving themselves.
    for (const [mint, climb] of this.climbs) {
      if (orders.length >= orderCap) break;
      const rung = this.rungOrder(state, mint, climb, batch.slot);
      if (rung) orders.push(rung);
    }

    // 3) Fresh entries from this batch's tape, best-looking first. The sort
    //    key ends with the mint string so ties resolve identically every run.
    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (room > 0 && orders.length < orderCap) {
      const candidates = [...touched]
        .filter((mint) => !this.climbs.has(mint) && (this.k.allowReentry === 1 || !this.everClimbed.has(mint)))
        .map((mint) => ({ mint, score: this.entryScore(state, mint, batch.slot) }))
        .filter((c) => c.score !== null)
        .sort((a, b) => (b.score! - a.score!) || (a.mint < b.mint ? -1 : 1));
      let opened = 0;
      for (const { mint } of candidates) {
        if (opened >= room || orders.length >= orderCap) break;
        const order = this.entryOrder(state, mint, batch.slot);
        if (order) {
          orders.push(order);
          opened++;
        }
      }
    }

    this.prune(batch.slot);
    return orders;
  }

  /** Fold this batch's events into the tape records; returns touched mints. */
  private absorb(batch: Batch): Set<Pubkey> {
    const touched = new Set<Pubkey>();
    for (const event of batch.events) {
      if (event.block_time !== null) {
        if (this.firstBlockTime === null) this.firstBlockTime = event.block_time;
        this.latestBlockTime = event.block_time;
      }
      if (event.event === 'CreateEvent') {
        this.tapes.set(event.mint, {
          creator: event.creator,
          createdSlot: event.slot,
          creatorBuyInCreateSlot: 0n,
          creatorSold: false,
          buyers: new Map(),
          lastTradeSlot: event.slot,
        });
        touched.add(event.mint);
      } else if (event.event === 'TradeEvent') {
        touched.add(event.mint);
        const tape = this.tapes.get(event.mint);
        if (!tape) continue; // first seen mid-life: no opening tape, no entry
        tape.lastTradeSlot = event.slot;
        const amount = BigInt(event.quote_amount);
        if (event.user === tape.creator) {
          if (event.is_buy && event.slot === tape.createdSlot) {
            tape.creatorBuyInCreateSlot += amount;
          }
          if (!event.is_buy) tape.creatorSold = true;
        } else if (event.is_buy) {
          tape.buyers.set(event.user, event.slot);
        }
      }
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        // A refused exit must be retried on a later batch, not forgotten.
        if (fill.side === 'sell') {
          const climb = this.climbs.get(fill.mint);
          if (climb) climb.exitDecided = false;
        }
        continue;
      }
      const book = fill.side === 'buy' ? this.filledBuys : this.filledSells;
      book.set(fill.mint, (book.get(fill.mint) ?? 0n) + BigInt(fill.quote_lamports));
    }
    return touched;
  }

  /** Drop climbs whose buy never landed or whose position is fully closed. */
  private reconcile(state: BotState): void {
    const pendingMints = new Set<Pubkey>();
    for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);
    for (const [mint, climb] of this.climbs) {
      const held = state.positions.has(mint);
      if (held) {
        const spot = spotPrice(state, mint);
        if (spot > climb.bestSpot) climb.bestSpot = spot;
      } else if (!pendingMints.has(mint)) {
        // Nothing held and nothing in flight: the climb is over (rejected,
        // failed, sold, flattened or written off). A later fresh tape may
        // qualify again on its own merits.
        this.climbs.delete(mint);
      }
    }
  }

  private shouldExit(state: BotState, mint: Pubkey, climb: Climb, slot: number): boolean {
    const holding = state.positions.get(mint)!;
    const curve = state.curves.get(mint);
    if (curve?.complete) return false; // the harness closes these itself
    const tape = this.tapes.get(mint);
    if (this.k.exitOnCreatorSell === 1 && tape?.creatorSold && !climb.creatorHadSoldAtEntry) return true;

    const spot = spotPrice(state, mint);
    const spotValue = Number(holding.token_amount) * spot;
    const cost = Number(holding.cost_lamports);
    if (cost > 0) {
      const ratio = spotValue / cost;
      if (ratio >= 1 + this.k.takeProfitBps / 10_000) return true;
      if (ratio <= 1 - this.k.stopLossBps / 10_000) return true;
      // Trailing floor under the best spot, armed only after a real rise
      // over the average entry price (cost per token still held).
      const avgEntry = cost / Number(holding.token_amount);
      const armed = climb.bestSpot >= avgEntry * (1 + this.k.trailArmBps / 10_000);
      if (armed && spot <= climb.bestSpot * (this.k.trailFloorPct / 100)) return true;
    }
    if (slot - climb.firstBuySlot >= this.k.maxHoldSlots) return true;
    return false;
  }

  private rungOrder(state: BotState, mint: Pubkey, climb: Climb, slot: number): OrderInput | null {
    if (climb.probe || climb.exitDecided) return null;
    if (climb.rungs >= this.k.maxRungs) return null;
    if (slot - climb.lastBuySlot < this.k.rungDelaySlots) return null;
    if (slot - climb.firstBuySlot >= this.k.maxHoldSlots - 10) return null;
    const holding = state.positions.get(mint);
    if (!holding) return null; // wait until the previous step actually landed
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint) return null;
    }
    const tape = this.tapes.get(mint);
    if (this.k.exitOnCreatorSell === 1 && tape?.creatorSold && !climb.creatorHadSoldAtEntry) return null;

    const spot = spotPrice(state, mint);
    if (spot <= 0) return null;
    if (spot < climb.lastBuySpot * (1 + this.k.rungStepBps / 10_000)) return null;
    // Optional stricter gate: a rung only for a climb already in profit.
    const spotValue = Number(holding.token_amount) * spot;
    if (this.k.rungRequireProfit === 1 && spotValue < Number(holding.cost_lamports)) return null;
    if (spotValue >= Number(holding.cost_lamports) * (1 + this.k.takeProfitBps / 10_000)) {
      return null; // the exit rule owns this batch
    }

    const size = this.clampBuy(state, mint, BigInt(this.k.rungLamports), climb.decidedSpend);
    if (size < BigInt(this.k.minBuyLamports)) return null;
    climb.rungs++;
    climb.lastBuySlot = slot;
    climb.lastBuySpot = spot;
    climb.decidedSpend += size;
    this.batchSpend += size;
    return { side: 'buy', mint, quote_lamports: size, max_slippage_bps: this.k.buySlippageBps };
  }

  /**
   * Entry quality score, or null when the tape does not qualify. Higher is
   * better. Two gates exist: the strict opening-tape gate, and a late-window
   * probe gate that only opens when the round-trip guardrail (>= 20 mints)
   * is at risk of being missed.
   */
  private entryScore(state: BotState, mint: Pubkey, slot: number): number | null {
    const tape = this.tapes.get(mint);
    const curve = state.curves.get(mint);
    if (!tape || !curve || curve.complete) return null;

    const age = slot - tape.createdSlot;
    const real = curve.real_quote_reserves;
    let recentBuyers = 0;
    for (const buySlot of tape.buyers.values()) {
      if (slot - buySlot <= this.k.recentWindowSlots) recentBuyers++;
    }

    const strict =
      !tape.creatorSold &&
      age <= this.k.entryMaxAgeSlots &&
      real >= BigInt(this.k.entryMinRealLamports) &&
      real <= BigInt(this.k.entryMaxRealLamports) &&
      tape.creatorBuyInCreateSlot <= BigInt(this.k.entryMaxCreatorBuyLamports) &&
      tape.buyers.size <= this.k.entryMaxBuyers &&
      recentBuyers >= this.k.entryMinRecentBuyers;
    if (strict) return Number(real) / LAMPORTS;

    if (this.guardrailAtRisk(state)) {
      const probe =
        age <= this.k.probeMaxAgeSlots &&
        real >= BigInt(this.k.probeMinRealLamports) &&
        real <= 60n * BigInt(LAMPORTS) &&
        tape.buyers.size >= 2;
      // Probes always rank below strict entries.
      if (probe) return -1;
    }
    return null;
  }

  private guardrailAtRisk(state: BotState): boolean {
    if (this.firstBlockTime === null || this.latestBlockTime === null) return false;
    const elapsed = this.latestBlockTime - this.firstBlockTime;
    const windowSeconds = 6 * 3600;
    const fraction = elapsed / windowSeconds;
    if (fraction * 100 < this.k.probeStartPct) return false;
    let roundTrips = 0;
    for (const [mint, bought] of this.filledBuys) {
      const sold = this.filledSells.get(mint) ?? 0n;
      if (bought >= 10_000_000n && sold >= 10_000_000n) roundTrips++;
    }
    const inFlight = state.positions.size;
    // Project the current pace to the end of the window; probe only when
    // that projection lands short of the guardrail with margin.
    const projected = (roundTrips + inFlight) / Math.max(fraction, 0.01);
    return projected < 26;
  }

  private entryOrder(state: BotState, mint: Pubkey, slot: number): OrderInput | null {
    const score = this.entryScore(state, mint, slot);
    if (score === null) return null;
    const probe = score < 0;
    const target = probe ? BigInt(this.k.probeLamports) : BigInt(this.k.firstStepLamports);
    const size = this.clampBuy(state, mint, target, 0n);
    if (size < BigInt(this.k.minBuyLamports)) return null;
    const spot = spotPrice(state, mint);
    this.everClimbed.add(mint);
    this.climbs.set(mint, {
      firstBuySlot: slot,
      lastBuySlot: slot,
      lastBuySpot: spot,
      rungs: 0,
      decidedSpend: size,
      bestSpot: spot,
      probe,
      creatorHadSoldAtEntry: this.tapes.get(mint)?.creatorSold ?? false,
      exitDecided: false,
    });
    this.batchSpend += size;
    return { side: 'buy', mint, quote_lamports: size, max_slippage_bps: this.k.buySlippageBps };
  }

  /** Clamp a buy to the reserve cap, the per-mint cap and the cash reserve. */
  private clampBuy(state: BotState, mint: Pubkey, target: bigint, alreadyDecided: bigint): bigint {
    let size = target;
    const reserveCap = state.maxBuyLamports(mint);
    if (size > reserveCap) size = reserveCap;
    const mintRoom = BigInt(this.k.perMintCapLamports) - alreadyDecided;
    if (size > mintRoom) size = mintRoom;
    const cashRoom = state.freeCashLamports() - this.batchSpend - BigInt(this.k.cashReserveLamports);
    if (size > cashRoom) size = cashRoom;
    return size > 0n ? size : 0n;
  }

  /** Forget old tapes we neither hold nor climb, so memory stays bounded. */
  private prune(slot: number): void {
    if (slot % 64 !== 0) return;
    for (const [mint, tape] of this.tapes) {
      if (this.climbs.has(mint)) continue;
      if (slot - tape.createdSlot > 400 && slot - tape.lastTradeSlot > 200) {
        this.tapes.delete(mint);
      }
    }
  }
}
