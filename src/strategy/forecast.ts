/**
 * How big the next gap between a close and the following open is likely to be. Pure functions with no storage
 * or network, shared by the app and by the research in research/, so what was tested is what runs.
 */

/** One finished stretch between a close and the next open. Returns are fractions, so -0.03 is a 3% fall. */
export interface PastSession {
  /** Close to next open, dividends added back. */
  gap: number;
  /** Close to close, ending at the close this session started from. */
  day: number;
  /** Weekend or holiday rather than a single night. */
  long: boolean;
}

export interface ForecastOptions {
  /** Sessions after which a past gap counts half as much. */
  halfLife: number;
  /** Share of the forecast taken from whole-day moves instead of gaps, 0 to 1. */
  dayWeight: number;
}

const LOOKBACK = 500;
export const MIN_HISTORY = 250;

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/**
 * Typical size (one standard deviation) of the gap that starts now, as a fraction. `day` is the close-to-close
 * move that just ended, which is already known. Returns null without a year of history.
 */
export function forecastGap(past: PastSession[], next: { long: boolean; day: number }, { halfLife, dayWeight }: ForecastOptions): number | null {
  const recent = past.slice(-LOOKBACK);
  if (recent.length < MIN_HISTORY) return null;

  const size = (long: boolean) => mean(recent.filter((s) => s.long === long).map((s) => Math.abs(s.gap)));
  const longVariance = Math.min(4, Math.max(1, (size(true) / size(false)) ** 2 || 1));

  const decay = 0.5 ** (1 / halfLife);
  let weight = 1;
  let total = 0;
  let gaps = 0;
  let days = next.day ** 2;
  let dayTotal = 1;
  for (let i = recent.length - 1; i >= 0; i--) {
    const s = recent[i]!;
    gaps += (weight * s.gap ** 2) / (s.long ? longVariance : 1);
    total += weight;
    weight *= decay;
    days += weight * s.day ** 2;
    dayTotal += weight;
  }
  // Whole-day moves are larger than gaps, so they are put on the same scale first.
  const scale = mean(recent.map((s) => s.gap ** 2 / (s.long ? longVariance : 1))) / mean(recent.map((s) => s.day ** 2));
  const variance = (1 - dayWeight) * (gaps / total) + dayWeight * scale * (days / dayTotal);
  return Math.sqrt(variance * (next.long ? longVariance : 1));
}

/** The value below which `share` (0 to 1) of the numbers lie. */
export function percentile(xs: number[], share: number): number {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]!;
}
