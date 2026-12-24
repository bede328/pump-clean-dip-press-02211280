// Entrypoint: speak the replay protocol on stdin/stdout, trading the
// confirmed-dip press ladder from strategy.ts. Paper money only.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
