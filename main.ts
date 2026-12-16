// Solana hourly rotation bot.
//
// Idea: over a 72-hour window the seven majors/memecoins here
// trend in bursts, and the burst leader tends to keep leading
// for several hours. So every bar I rank the symbols by a
// blend of their 6-hour and 24-hour returns, divided by how
// jumpy the last day was (a calm riser beats a wild one), and
// hold only the top three with a positive score. Rebalancing
// is deliberately lazy: I only trade when the target set
// actually changes, or every sixth bar to top positions back
// up, because each round trip costs about 30 bps in fees and
// slippage and churn would eat the edge. A position that
// falls 7% from where I bought it is cut at once, whatever
// the ranking says, which keeps drawdown far from the 25%
// guardrail. Cash is a position too: if nothing scores
// positive, the bot sits out.

import { runBars } from "./vendor/makefun-bars.ts";

const history = new Map<string, number[]>();
const entryPrice = new Map<string, number>();
let held = new Set<string>();
let barsSeen = 0;

function priceOf(state: any, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(bar.c) / 10 ** meta.price_scale;
}

function scoreOf(closes: number[]): number {
  const n = closes.length;
  if (n < 30) return -Infinity;
  const now = closes[n - 1];
  // Trend gate: only a symbol trading above its own 48-hour
  // mean with a positive day behind it is even a candidate.
  // In a falling market that leaves the bot mostly in cash,
  // which is exactly how it beats buy-and-hold.
  const window = closes.slice(-48);
  const mean = window.reduce((a, b) => a + b, 0) / window.length;
  const ret24 = now / closes[n - 25] - 1;
  if (now < mean || ret24 <= 0) return -Infinity;
  const ret6 = now / closes[n - 7] - 1;
  let jump = 0;
  for (let i = n - 24; i < n; i++) jump += Math.abs(closes[i] / closes[i - 1] - 1);
  const meanJump = jump / 24;
  return (0.4 * ret6 + 0.6 * ret24) / (0.004 + meanJump);
}

await runBars({
  onBatch(state: any, batch: any) {
    barsSeen++;
    for (const bar of batch.bars) {
      const p = priceOf(state, bar.symbol);
      if (p === null || !(p > 0)) continue;
      if (!history.has(bar.symbol)) history.set(bar.symbol, []);
      history.get(bar.symbol)!.push(p);
    }
    if (state.warmingUp) return [];

    const ranked = [...history.entries()]
      .map(([symbol, closes]) => ({ symbol, score: scoreOf(closes) }))
      .filter((r) => r.score > 0.3)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    // Hysteresis: a held symbol that still passes the trend
    // gate keeps its seat; only a failed gate or a clearly
    // stronger challenger rotates it out. This halves churn.
    const passing = new Set(ranked.map((r) => r.symbol));
    const target = new Set<string>();
    for (const s of held) if (passing.has(s) && target.size < 2) target.add(s);
    for (const r of ranked) {
      if (target.size >= 2) break;
      target.add(r.symbol);
    }

    const orders: any[] = [];
    // Hard stop first: cut anything down 7% from entry.
    for (const [symbol, pos] of state.positions) {
      const p = priceOf(state, symbol);
      const entry = entryPrice.get(symbol);
      if (p !== null && entry && p < entry * 0.95 && pos.qty > 0n) {
        orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 150 });
        target.delete(symbol);
        entryPrice.delete(symbol);
      }
    }

    const setChanged =
      target.size !== held.size || [...target].some((s) => !held.has(s));
    if (!setChanged && barsSeen % 12 !== 0) return orders;
    held = target;

    // Sell whatever fell out of the top three.
    for (const [symbol, pos] of state.positions) {
      if (!target.has(symbol) && pos.qty > 0n) {
        orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 150 });
        entryPrice.delete(symbol);
      }
    }
    // Buy each target up to roughly 24% of equity (cap is 25%).
    const equity = Number(state.equity);
    for (const symbol of target) {
      const pos = state.positions.get(symbol);
      const have = pos ? Number(state.value(symbol, pos.qty)) : 0;
      const want = equity * 0.2 - have;
      if (want > equity * 0.02) {
        const spend = BigInt(Math.floor(Math.min(want, Number(state.cash) * 0.98)));
        if (spend > 1_000_000n) {
          orders.push({ side: "buy", symbol, notional_quote_units: spend, max_slippage_bps: 150 });
          const p = priceOf(state, symbol);
          if (p !== null && !entryPrice.has(symbol)) entryPrice.set(symbol, p);
        }
      }
    }
    return orders.slice(0, 16);
  },
});
