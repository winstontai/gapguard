/**
 * Would automatic protection have helped?
 *
 * Replays its rule over past close -> open windows: the first time an xStock is down by the
 * threshold against the real close while the market is shut, short it, and close the short when
 * the market reopens. Reports what each $100 of hedge would have made or lost, before fees.
 *
 *   npm run backtest:protection              # SPY QQQ NVDA TSLA, 3 months
 *   npm run backtest:protection -- TSLA
 *
 * Hourly prices from one DEX pool, so entries and exits are up to an hour later than the app's
 * would be, and early-close days use the usual 4 PM close.
 */
import { getHourlyPrices } from "../src/market/priceHistory.js";
import { sessionCloseTs } from "../src/market/clock.js";
import { getDailyBars } from "../src/market/referenceClose.js";
import { resolveTicker } from "../src/xstocks/resolver.js";
import { resolveXStockFor } from "../src/xstocks/underlying.js";

const HOUR_MS = 3_600_000;
const LAST_ENTRY_MS = 15 * 60_000;
const THRESHOLDS = [1, 1.5, 2, 3];
const RANGE = process.env.BACKTEST_RANGE ?? "3mo";
const args = process.argv.slice(2);
const tickers = args.length > 0 ? args.map((t) => t.toUpperCase()) : ["SPY", "QQQ", "NVDA", "TSLA"];

interface Trade {
  threshold: number;
  ticker: string;
  reopenDate: string;
  entryGapPct: number;
  /** Profit on $100 of short. */
  pnlPer100: number;
}

const trades: Trade[] = [];
let windows = 0;

for (const ticker of tickers) {
  const xstock = resolveTicker(resolveXStockFor(ticker) ?? "");
  if (!xstock) throw new Error(`no verified xStock for ${ticker}`);
  const bars = await getDailyBars(ticker, RANGE);

  for (let i = 1; i < bars.length; i++) {
    const closePrice = bars[i - 1]?.close;
    const closeTs = sessionCloseTs(bars[i - 1]?.sessionStartTs ?? 0);
    const reopened = bars[i];
    if (!closePrice || !reopened?.open) continue;
    const reopenTs = reopened.sessionStartTs;
    // A candle is stamped at its start, but its price is the one an hour later.
    const tape = (await getHourlyPrices(xstock.mint, closeTs, reopenTs + HOUR_MS)).map((p) => ({ at: p.ts + HOUR_MS, price: p.price }));
    const exit = tape.find((p) => p.at >= reopenTs);
    if (!exit || tape.length < 4) continue;
    windows++;

    for (const threshold of THRESHOLDS) {
      const entry = tape.find((p) => p.at < reopenTs - LAST_ENTRY_MS && (p.price / closePrice - 1) * 100 <= -threshold);
      if (!entry) continue;
      trades.push({
        threshold,
        ticker,
        reopenDate: reopened.date,
        entryGapPct: (entry.price / closePrice - 1) * 100,
        pnlPer100: ((entry.price - exit.price) / entry.price) * 100,
      });
    }
  }
}

const signed = (n: number) => `${n >= 0 ? "+" : "-"}$${Math.abs(n).toFixed(2)}`;
console.log(`${windows} close -> open windows, ${tickers.join(" ")}, ${RANGE}. Result per $100 hedged, before fees.\n`);
console.log("drop    hedges   helped     average      best     worst");
for (const threshold of THRESHOLDS) {
  const pnl = trades.filter((t) => t.threshold === threshold).map((t) => t.pnlPer100);
  const helped = pnl.filter((p) => p > 0).length;
  console.log(
    `${threshold}%`.padEnd(8) +
      String(pnl.length).padStart(6) +
      `${helped}/${pnl.length}`.padStart(9) +
      (pnl.length === 0
        ? ""
        : signed(pnl.reduce((a, b) => a + b, 0) / pnl.length).padStart(12) +
          signed(Math.max(...pnl)).padStart(10) +
          signed(Math.min(...pnl)).padStart(10))
  );
}
console.log("\neach hedge at 2%:");
for (const t of trades.filter((x) => x.threshold === 2)) {
  console.log(`  ${t.reopenDate}  ${t.ticker.padEnd(5)} opened at ${t.entryGapPct.toFixed(2)}%  ${signed(t.pnlPer100)}`);
}
