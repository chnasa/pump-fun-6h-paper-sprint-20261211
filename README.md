# Ladder Rider — selective pump.fun sniper with pyramided rungs

![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/chnasa/pump-fun-6h-paper-sprint-20261211/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/chnasa/pump-fun-6h-paper-sprint-20261211/reward.svg)

Entry for the [Pump.fun 6h Paper Sprint on make.fun](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3):
a paper-trading bot for pump.fun bonding curves, replayed over a six-hour
window with 10 SOL of paper capital.

## How it trades

- **Selective first step.** A newborn curve only qualifies when its opening
  tape already looks healthy: 7–30 SOL of real reserve within its first
  slots, a creator buy of at most 0.5 SOL in the creation slot, at most two
  other distinct buyers, at least two of them recent, and no creator sell.
- **Pyramid into proof.** The first step is small (0.10 SOL, clamped to the
  1%-of-real-reserve order cap). Up to eight further rungs of the same size
  follow, each only while spot has not fallen below the previous buy — a
  climb that stalls stops receiving size. A mint is climbed at most once. Total spend per mint is capped at 1 SOL, at most five positions are
  open at once, and a cash reserve is always kept.
- **Mechanical exits.** Take profit at +22% over cost, stop loss at −15%, a
  trailing floor at 85% of the best spot price once the climb has risen,
  a 60-slot maximum hold, and an immediate exit if the creator sells.
- **Guardrail pacing.** Only in the last fifth of the window, and only if the
  pace of round trips projects short of the 20-mint guardrail, small 0.02 SOL
  probe entries on already-traded curves top the count up; otherwise the
  strict gate is the only way in.

The strategy is a pure function of the event batches it receives — no clock,
no randomness, no environment, no network — so the same tape always produces
the same orders.

## Layout

- `main.ts` — entry point run by the grader (`node main.ts`).
- `strategy.ts` — the ladder-rider strategy and its tunable knobs.
- `vendor/makefun-bot.ts` — the competition SDK shim, vendored byte-identical
  from the kit.
