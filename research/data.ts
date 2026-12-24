/** Turns the downloaded prices into one row per closed session. */
import { readFileSync } from "node:fs";
import { isMarketOpen } from "../src/market/clock.js";
import type { PastSession } from "../src/strategy/forecast.js";
import { CACHE, type StockBar, type TokenBar } from "./fetch.js";

const HOUR = 3_600_000;
const STALE_MS = 2 * HOUR;

export interface Session extends PastSession {
  ticker: string;
  closeAt: number;
  openAt: number;
  close: number;
  hours: number;
  /** Dividend going ex at the next open, as a fraction of the close. */
  dividend: number;
  /** Company results were filed between this close and the next open. */
  earnings: boolean;
}

export const read = <T>(name: string): T => JSON.parse(readFileSync(CACHE + name, "utf8")) as T;

export function sessions(ticker: string): Session[] {
  const bars = read<StockBar[]>(`stock-${ticker}.json`);
  let filings: number[] = [];
  try {
    filings = read<number[]>(`earnings-${ticker}.json`);
  } catch {
    // Funds have none.
  }
  const out: Session[] = [];
  for (let i = 2; i < bars.length; i++) {
    const [start, , close] = bars[i - 1]!;
    const [openAt, open, , dividend] = bars[i]!;
    // Half days end at 13:00 instead of 16:00.
    const closeAt = start + (isMarketOpen(new Date(start + 4 * HOUR)) ? 6.5 : 3.5) * HOUR;
    out.push({
      ticker,
      closeAt,
      openAt,
      close,
      gap: (open + dividend) / close - 1,
      day: (close + bars[i - 1]![3]) / bars[i - 2]![2] - 1,
      dividend: dividend / close,
      hours: (openAt - closeAt) / HOUR,
      long: openAt - closeAt > 24 * HOUR,
      earnings: filings.some((f) => f >= closeAt && f < openAt),
    });
  }
  return out;
}

export class TokenPrices {
  readonly bars: TokenBar[];
  constructor(ticker: string, source: "token" | "chain" = "token") {
    this.bars = read<TokenBar[]>(`${source}-${ticker}.json`);
  }
  /** Index of the last bar that ended at or before `at`, or -1. */
  index(at: number): number {
    let lo = 0;
    let hi = this.bars.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.bars[mid]![0] <= at) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }
  /** Last price at `at`, or null when the last trade is too old to have been tradable. */
  at(at: number): number | null {
    const bar = this.bars[this.index(at)];
    return bar && at - bar[0] <= STALE_MS ? bar[1] : null;
  }
}
