// Entry point: wire the ladder-rider strategy into the vendored protocol shim.
// The grader runs this file as `node main.ts`; it speaks agent-fun/replay/v2
// on stdin/stdout and nothing else.

import { runBot } from './vendor/makefun-bot.ts';
import { LadderRider } from './strategy.ts';

const rider = new LadderRider();

await runBot({
  onBatch: (state, batch) => rider.onBatch(state, batch),
});
