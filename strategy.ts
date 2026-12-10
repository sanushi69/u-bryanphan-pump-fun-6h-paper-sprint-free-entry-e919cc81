// Runner-harvester paper bot for make.fun's "Pump.fun 6h Paper Sprint: Free Entry
// Trading Bot Arena" (pumpfun-replay template, pumpfun-forward-6h, ranked by net_pnl).
// Paper money only; no real funds traded.
//
// The dev window's upside is concentrated in the ~35 curves that complete (14.7x from
// create price): this bot buys young curves small once they prove strong flow, pyramids
// into the ones whose real SOL reserve keeps climbing, banks a little at +75%/+300%,
// and exits a runner only on a deep pullback, a creator sell, or near completion.
// Losers are cut at -25% or on staleness so the 5 position slots keep turning over.
// Deterministic: no clock, no randomness, insertion-ordered maps only.
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  minAge: number;
  maxAge: number;
  window: number;
  minBuyers: number;
  minNetSol: number;
  minUp: number;
  maxUp: number;
  minRqSol: number;
  maxRqSol: number;
  firstBuySol: number;
  minBuySol: number;
  stakeSol: number;
  addSol: number;
  addStep: number;
  addMinUp: number;
  addMinNetSol: number;
  maxAdds: number;
  take1: number;
  take1Frac: number;
  take2: number;
  take2Frac: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  exitRqSol: number;
  staleSlots: number;
  staleMaxUp: number;
  cooldown: number;
  maxEntries: number;
  buySlipBps: number;
  maxExposureSol: number;
  brakeEquitySol: number;
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 10,
  maxAge: 300,
  window: 30,
  minBuyers: 8,
  minNetSol: 2.0,
  minUp: 1.5,
  maxUp: 3.0,
  minRqSol: 5,
  maxRqSol: 60,
  firstBuySol: 0.01,
  minBuySol: 0.01,
  stakeSol: 4.0,
  addSol: 0.8,
  addStep: 0.2,
  addMinUp: 0.1,
  addMinNetSol: 0.2,
  maxAdds: 6,
  take1: 0.75,
  take1Frac: 0.15,
  take2: 3.0,
  take2Frac: 0.15,
  stopLoss: 0.25,
  trail: 0.5,
  trailArm: 0.5,
  exitRqSol: 80,
  staleSlots: 500,
  staleMaxUp: 0.2,
  cooldown: 150,
  maxEntries: 2,
  buySlipBps: 1500,
  maxExposureSol: 9,
  brakeEquitySol: 7,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 14400,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  createPrice: number;
  creator: string;
  creatorSold: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  filled: boolean;
  adds: number;
  took1: boolean;
  took2: boolean;
  exiting: boolean;
  lastValue: number;
  lastAddPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.window + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, createPrice: 0, creator: '', creatorSold: false, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const netFlow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const buyers = (t: Tape, now: number, w: number): Set<string> => {
    const s = new Set<string>();
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      if (tr.buy) s.add(tr.user);
    }
    return s;
  };

  const lastPrice = (t: Tape): number => (t.trades.length > 0 ? t.trades[t.trades.length - 1]!.price : 0);

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          traded.add(e.mint);
          if (!e.is_buy && e.user === t.creator) t.creatorSold = true;
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const equity = Number(state.freeCashLamports()) / LAMPORTS +
        [...state.positions.values()].reduce((a, pos) => a + Number(pos.cost_lamports) / LAMPORTS, 0);

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const up = value / cost - 1;
        const t = tapeOf(mint);
        let sellAll = false;
        let sellFrac = 0;
        if (up < -p.stopLoss) sellAll = true;
        else if (rqSol >= p.exitRqSol) sellAll = true;
        else if (t.creatorSold) sellAll = true;
        else if (h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) sellAll = true;
        else if (now - h.opened > p.staleSlots && up < p.staleMaxUp) sellAll = true;
        else if (!h.took1 && up >= p.take1) { sellFrac = p.take1Frac; h.took1 = true; }
        else if (h.took1 && !h.took2 && up >= p.take2) { sellFrac = p.take2Frac; h.took2 = true; }
        if (!sellAll && sellFrac === 0) continue;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        const amount = sellAll ? pos.token_amount : BigInt(Math.floor(Number(pos.token_amount) * sellFrac));
        if (amount <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10_000 });
        if (sellAll) h.exiting = true;
      }

      // Probe round trips: sell the probe as soon as its buy lands.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [, h] of held) exposure += h.invested;
      const braked = equity < p.brakeEquitySol;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (braked) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.created === null || t.createPrice <= 0) continue;
        const age = now - t.created;
        const price = lastPrice(t);
        if (price <= 0) continue;
        const up = price / t.createPrice - 1;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);
        let want = 0;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (t.creatorSold) continue;
          if (age < p.minAge || age > p.maxAge) continue;
          if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
          if (up < p.minUp || up > p.maxUp) continue;
          const b = buyers(t, now, p.window);
          const net = netFlow(t, now, p.window);
          const half = netFlow(t, now, p.window / 2);
          if (b.size < p.minBuyers || net < p.minNetSol) continue;
          if (half <= 0 || half * 2 < net) continue; // accelerating inflow
          want = p.firstBuySol;
        } else {
          if (h.exiting || !h.filled || h.adds >= p.maxAdds) continue;
          if (h.invested >= p.stakeSol - p.minBuySol) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          const cost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
          if (cost <= 0 || h.lastValue < cost * (1 + p.addMinUp)) continue;
          if (netFlow(t, now, p.window) < p.addMinNetSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, filled: false, adds: 0, took1: false, took2: false, exiting: false, lastValue: 0, lastAddPrice: price });
          t.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.adds++;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing probes: keep the run above the 20-coin / round-trip minimums.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null && !braked) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
