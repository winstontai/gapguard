/** Costs and measures, as fixed in METHOD.md. */
import { percentile } from "../src/strategy/forecast.js";

export const TICKERS = ["SPY", "QQQ", "NVDA", "TSLA"] as const;
const QUOTED_BPS: Record<string, number> = { SPY: 5.6, QQQ: 27.8, NVDA: 13.6, TSLA: 4.3 };
const BORROW_PER_HOUR = 0.073 / (365 * 24);

export const swapCost = (ticker: string, multiple: number) => (QUOTED_BPS[ticker]! * multiple) / 10_000;
export const borrowCost = (hours: number) => BORROW_PER_HOUR * hours;

/** One closed session of one rule: the holding alone, the holding with its hedge, and the share hedged. */
export interface Row {
  at: number;
  alone: number;
  /** Result of a full hedge, costs included. Null when it couldn't be traded. */
  hedge: number | null;
  share: number;
  /** For rules that hedge late: the result of a hedge opened at the close, which the constant comparison uses. */
  fromClose?: number | null;
}

export const net = (r: Row, share = r.share) => r.alone + (r.hedge === null ? 0 : share * r.hedge);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Average of the worst 5%, as a positive loss. */
export function shortfall(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  return -mean(sorted.slice(0, Math.max(1, Math.round(xs.length * 0.05))));
}

export interface Score {
  /** Share of the unhedged ES5 removed. */
  reduction: number;
  /** The same, minus what a constant hedge with the same average share removes. */
  skill: number;
  /** Average return given up per session, in basis points. Negative when the hedge happened to make money. */
  givenUpBps: number;
  hedged: number;
  worst: number;
}

/** Scores one ticker's rows. */
export function score(rows: Row[]): Score {
  const alone = rows.map((r) => r.alone);
  const base = shortfall(alone);
  const share = mean(rows.map((r) => (r.hedge === null ? 0 : r.share)));
  const plain = rows.map((r) => (r.fromClose === undefined ? r : { ...r, hedge: r.fromClose }));
  const tradable = mean(plain.map((r) => (r.hedge === null ? 0 : 1))) || 1;
  const withRule = rows.map((r) => net(r));
  const constant = plain.map((r) => net(r, share / tradable));
  return {
    reduction: 1 - shortfall(withRule) / base,
    skill: (shortfall(constant) - shortfall(withRule)) / base,
    givenUpBps: (mean(alone) - mean(withRule)) * 10_000,
    hedged: share,
    worst: Math.min(...withRule),
  };
}

export function average(scores: Score[]): Score {
  const of = (k: keyof Score) => mean(scores.map((s) => s[k]));
  return { reduction: of("reduction"), skill: of("skill"), givenUpBps: of("givenUpBps"), hedged: of("hedged"), worst: Math.min(...scores.map((s) => s.worst)) };
}

/** Resamples whole weeks, all tickers together, and returns the middle 95% of each score. */
export function intervals(byTicker: Row[][], times = 2000): Record<"reduction" | "skill" | "givenUpBps", [number, number]> {
  const WEEK = 7 * 24 * 3_600_000;
  // Weeks are cut on Sundays (day 0 of the epoch was a Thursday), so no session is split from its neighbours oddly.
  const weekOf = (at: number) => Math.floor((at + 4 * 24 * 3_600_000) / WEEK);
  const weeks = [...new Set(byTicker.flat().map((r) => weekOf(r.at)))];
  const grouped = byTicker.map((rows) => Map.groupBy(rows, (r) => weekOf(r.at)));
  const random = seeded(20261224);
  const draws: Score[] = [];
  for (let i = 0; i < times; i++) {
    const picked = weeks.map(() => weeks[Math.floor(random() * weeks.length)]!);
    const sample = grouped.map((g) => picked.flatMap((w) => g.get(w) ?? [])).filter((rows) => rows.length > 0);
    draws.push(average(sample.map(score)));
  }
  const range = (k: keyof Score): [number, number] => [percentile(draws.map((d) => d[k]), 0.025), percentile(draws.map((d) => d[k]), 0.975)];
  return { reduction: range("reduction"), skill: range("skill"), givenUpBps: range("givenUpBps") };
}

/** Small repeatable random numbers (mulberry32), so everyone who reruns this gets the same intervals. */
function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
