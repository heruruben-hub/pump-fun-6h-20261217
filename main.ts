// Entrypoint for the pump.fun replay grader: `node main.ts` speaks
// agent-fun/replay/v2 on stdin/stdout (hello, then a batch per slot, orders
// back per batch). All of the trading logic lives in strategy.ts; the SDK
// shim in vendor/ is the kit's own makefun-bot.ts, vendored unchanged.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

await runBot(createBot());
