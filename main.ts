// stocks-race-24h: high-beta core with scale-in tranches and a drawdown brake.
//
// Plan (one engine on every window, no fitted schedule):
//   - Core: NVDAX and TSLAX, the two highest-beta names, each targeted at ~48% of equity.
//   - Scale-in: the core is bought in TRANCHES small slices per symbol, one slice per symbol per bar,
//     so the bot fills well over the 20-trade bar while keeping each order's pool impact tiny.
//   - Brake: if equity falls BRAKE_BPS below its running peak, sell everything and sit in cash for
//     COOLDOWN bars; after that, re-enter (same tranche scale-in) only the core symbols whose
//     close is above the close at the moment of the exit (trend has turned back up).
//   - The last LAST_FLAT bars hold whatever is held; the harness sells at the end anyway.
// Deterministic: no clock, no randomness, integers only.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CORE = ['NVDAX', 'TSLAX'];
// v2: per-symbol target raised to 49% (weightRoom still clips at the 50% cap), so ~98% of equity
// rides the two high-beta names; the brake tightened to 5% so a bad session costs at most ~5-6%.
const TARGET_BPS = 4_900n; // per symbol share of equity
const TRANCHES = 14n;
const BRAKE_BPS = 500n; // 5% drawdown from peak equity
const COOLDOWN = 90; // bars in cash after a brake
const MAX_SLIP = 150; // bps vs latest close

let peak = 0n;
let mode: 'build' | 'hold' | 'cool' = 'build';
let coolUntil = 0;
let exitClose = new Map<string, bigint>();
let active: string[] = [...CORE];

function buildOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  const minN = BigInt(state.hello.fees.min_notional_quote_units);
  const slice = (TARGET_BPS * state.equity) / BPS / TRANCHES;
  let cash = state.cash;
  let done = true;
  for (const s of active) {
    const px = state.close(s);
    if (px === null) { done = false; continue; }
    const held = state.value(s, state.positions.get(s)?.qty ?? 0n);
    const want = (TARGET_BPS * state.equity) / BPS - held;
    if (want < minN) continue;
    done = false;
    let n = want < slice ? want : slice;
    const room = state.weightRoom(s);
    if (n > room) n = room;
    if (n > cash) n = cash;
    if (n < minN) continue;
    cash -= n;
    orders.push({ side: 'buy', symbol: s, notional_quote_units: n, max_slippage_bps: MAX_SLIP });
  }
  if (done) mode = 'hold';
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const eq = state.equity;
    if (eq > peak) peak = eq;

    if (mode !== 'cool' && state.positions.size > 0 && (peak - eq) * BPS > BRAKE_BPS * peak) {
      exitClose = new Map();
      const sells: OrderInput[] = [];
      for (const [s, p] of state.positions) {
        const c = state.close(s);
        if (c !== null) exitClose.set(s, c);
        sells.push({ side: 'sell', symbol: s, qty: p.qty, max_slippage_bps: 10_000 });
      }
      mode = 'cool';
      coolUntil = batch.seq + COOLDOWN;
      return sells;
    }

    if (mode === 'cool') {
      if (batch.seq < coolUntil) return [];
      active = CORE.filter((s) => {
        const c = state.close(s);
        const x = exitClose.get(s);
        return c !== null && (x === undefined || c > x);
      });
      if (active.length === 0) { coolUntil = batch.seq + 30; return []; }
      peak = eq;
      mode = 'build';
    }

    if (mode === 'build') return buildOrders(state);
    return [];
  },
});
