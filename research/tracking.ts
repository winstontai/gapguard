/** How closely each token's move while the market is closed matches the stock's gap. */
import { TICKERS } from "./measure.js";
import { market } from "./tokens.js";

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

console.table(
  TICKERS.map((t) => {
    const { list, prices } = market(t);
    const pairs = list
      .filter((s) => s.closeAt >= prices.bars[0]![0])
      .map((s) => ({ s, a: prices.at(s.closeAt), b: prices.at(s.openAt) }));
    const ok = pairs.filter((p) => p.a !== null && p.b !== null).map((p) => ({ x: p.b! / p.a! - 1, y: p.s.gap, basis: p.a! / p.s.close - 1 }));
    const mx = mean(ok.map((p) => p.x));
    const my = mean(ok.map((p) => p.y));
    const cov = mean(ok.map((p) => (p.x - mx) * (p.y - my)));
    const vx = mean(ok.map((p) => (p.x - mx) ** 2));
    const vy = mean(ok.map((p) => (p.y - my) ** 2));
    return {
      ticker: t,
      sessions: pairs.length,
      "no recent price": pairs.length - ok.length,
      correlation: (cov / Math.sqrt(vx * vy)).toFixed(3),
      "stock move per 1% token move": (cov / vx).toFixed(2),
      "typical mismatch, bps": (Math.sqrt(mean(ok.map((p) => (p.x - p.y) ** 2))) * 10_000).toFixed(0),
      "token vs close at 16:00, bps": (mean(ok.map((p) => p.basis)) * 10_000).toFixed(0),
    };
  })
);
