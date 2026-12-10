// Runner-harvester paper bot for make.fun's "Pump.fun 6h Paper Sprint: Free Entry
// Trading Bot Arena" (pumpfun-replay template, pumpfun-forward-6h, ranked by net_pnl).
// Paper money only; no real funds traded.
//
// The dev window's upside is concentrated in the ~35 curves that complete (14.7x from
// create price): this bot buys young curves small once they prove strong flow, pyramids
// into the ones whose real SOL reserve keeps climbing, banks a little at +75%/+300%,
// and exits a runner only on a deep pullback, a creator sell, or near completion.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
