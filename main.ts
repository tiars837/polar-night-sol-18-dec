// Polar Night SOL Hourly Sprint bot.
//
// Idea: in a 72-hour final window the prize only goes to bots that beat
// buy-and-hold, so the bot's first job is not to ride a falling market
// down. It ranks the seven hourly-bar symbols by 36-hour momentum, holds
// only the top three whose momentum is actually positive, and scales its
// total exposure by market breadth (the share of symbols trending up).
// In a broad rally it is close to fully invested in the leaders; in a
// broad slide it sits mostly in cash, which is exactly how it stays
// ahead of buy-and-hold. Rebalances happen every 6 bars with a wide
// no-trade band so fees (10 bps) and slippage (5 bps) stay small.
// A per-position stop cuts anything that falls 12% under its cost.
// Everything is a pure function of the hello/batch/orders/bar stream:
// no clock, no randomness, no environment reads, so the two graded
// executions produce identical orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 36; // bars of momentum history (36 hours)
const REBALANCE_EVERY = 6; // bars between portfolio reviews
const TOP_K = 3; // leaders held at once (25% weight cap each)
const MAX_EXPOSURE = 0.75; // 3 x 25% cap
const BAND = 0.18; // no-trade band around a target weight
const STOP_LOSS = 0.12; // exit a position 12% below its cost
const SLIPPAGE_BPS = 300; // orders fill at next bar open; allow a real move

// Close history per symbol, in hello price units (ratios only, so the
// per-symbol price scale cancels out).
const closes = new Map<string, number[]>();
let ordersSent = 0;

function momentum(symbol: string): number | null {
  const h = closes.get(symbol);
  // Prefer the full lookback, but early in a short final window use
  // whatever history exists (at least 12 bars) instead of sitting out
  // half the run waiting for 36 bars to accumulate.
  if (!h || h.length <= 12) return null;
  const span = Math.min(LOOKBACK, h.length - 1);
  const past = h[h.length - 1 - span];
  const now = h[h.length - 1];
  if (past <= 0 || now <= 0) return null;
  return Math.log(now / past) * (LOOKBACK / span);
}

function positionValue(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos) return 0;
  return Number(state.value(symbol, pos.qty)) / 1e6;
}

await runBars({
  onBatch(state, batch) {
    // Record this batch's bar closes before deciding orders.
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(BigInt(bar.c)));
      if (h.length > LOOKBACK + 8) h.shift();
      closes.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()];
    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    if (equity <= 0) return [];

    const orders: OrderInput[] = [];

    // Stop-loss runs every bar, not just on rebalance bars: a position
    // deep under water is sold in full at the next bar's open.
    const stopped = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const value = positionValue(state, symbol);
      const cost = Number(pos.cost) / 1e6;
      if (cost > 0 && value < cost * (1 - STOP_LOSS)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        stopped.add(symbol);
      }
    }
    if (orders.length > 0) {
      ordersSent += orders.length;
      return orders;
    }

    // Portfolio reviews on a fixed 6-bar cadence once enough bar
    // history exists for a 24-bar momentum reading.
    const ready = symbols.every((s) => momentum(s) !== null);
    if (!ready) return [];
    if (state.seq % REBALANCE_EVERY !== 0) return [];

    const moms = symbols.map((s) => ({ symbol: s, mom: momentum(s) as number }));
    moms.sort((a, b) => b.mom - a.mom);
    const breadth = moms.filter((m) => m.mom > 0).length / moms.length;

    // Leaders with a genuinely positive trend. Late in the run, if the
    // 8-trade guardrail is still unmet, take the least-bad leaders at
    // small size rather than finish with too few trades.
    let chosen = moms.slice(0, TOP_K).filter((m) => m.mom > 0);
    let exposure = MAX_EXPOSURE * (0.35 + 0.65 * breadth);
    if (chosen.length === 0 && state.seq >= 48 && ordersSent < 8) {
      chosen = moms.slice(0, TOP_K);
      exposure = 0.3;
    }
    const target = new Map<string, number>();
    for (const c of chosen) target.set(c.symbol, (exposure / TOP_K) * equity);

    // Sells first: anything held that is no longer a leader goes, and
    // leaders above their band are trimmed. Sell proceeds do not fund
    // buys in the same reply, so buys are sized against cash on hand.
    for (const [symbol, pos] of state.positions) {
      if (stopped.has(symbol)) continue;
      const value = positionValue(state, symbol);
      const want = target.get(symbol) ?? 0;
      if (want === 0) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      } else if (value > want * (1 + BAND)) {
        const excessUsd = value - want;
        const qty = (pos.qty * BigInt(Math.floor(excessUsd * 1e6))) / BigInt(Math.max(1, Math.floor(value * 1e6)));
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }

    let spendable = cash * 0.995;
    for (const c of chosen) {
      const want = target.get(c.symbol) ?? 0;
      const value = positionValue(state, c.symbol);
      if (value >= want * (1 - BAND)) continue;
      let buyUsd = Math.min(want - value, spendable);
      const room = Number(state.weightRoom(c.symbol)) / 1e6;
      buyUsd = Math.min(buyUsd, room);
      if (buyUsd < 5) continue; // min notional is 1 USDC; skip dust
      orders.push({
        side: 'buy',
        symbol: c.symbol,
        notional_quote_units: BigInt(Math.floor(buyUsd * 1e6)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      spendable -= buyUsd;
    }

    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
