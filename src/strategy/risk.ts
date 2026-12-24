import { forecastGap, MIN_HISTORY, percentile, type ForecastOptions, type PastSession } from "./forecast.js";

/**
 * Which nights look riskier than usual. The settings were chosen on 2010 to June 2025 and then judged on token
 * prices since July 2025: see research/README.md before changing either.
 */
export const FORECAST: ForecastOptions = { halfLife: 5, dayWeight: 0.5 };
const RISKY_ABOVE = 0.8;
const YEAR = 250;

export interface DayBar {
  sessionStartTs: number;
  open: number;
  close: number;
  /** Going ex that day, in dollars. */
  dividend: number;
}

export interface GapRisk {
  /** Usual size of the coming gap (one standard deviation), in %. */
  sizePct: number;
  /** Share of the past year's nights that looked calmer, 0 to 100. */
  calmerPct: number;
  /** In the riskiest fifth of the past year. */
  risky: boolean;
}

const LONG_MS = 36 * 3_600_000;

/** The closed sessions between the bars, oldest first. */
export function pastSessions(bars: DayBar[]): PastSession[] {
  return bars.slice(2).map((bar, i) => {
    const before = bars[i + 1]!;
    return {
      gap: (bar.open + bar.dividend) / before.close - 1,
      day: (before.close + before.dividend) / bars[i]!.close - 1,
      long: bar.sessionStartTs - before.sessionStartTs > LONG_MS,
    };
  });
}

/** Risk of the closed session that starts at the last bar's close. Null without two years of usable history. */
export function gapRisk(bars: DayBar[], reopenAt: number): GapRisk | null {
  const past = pastSessions(bars);
  if (past.length < MIN_HISTORY + YEAR) return null;
  const [previous, last] = bars.slice(-2) as [DayBar, DayBar];
  const now = forecastGap(past, { day: (last.close + last.dividend) / previous.close - 1, long: reopenAt - last.sessionStartTs > LONG_MS }, FORECAST);
  // Prices that never move, for example, leave nothing to forecast from.
  if (now === null || !Number.isFinite(now)) return null;
  const year = Array.from({ length: YEAR }, (_, k) => past.length - YEAR + k).map((i) => forecastGap(past.slice(0, i), past[i]!, FORECAST)!);
  return {
    sizePct: now * 100,
    calmerPct: (year.filter((x) => x < now).length / YEAR) * 100,
    risky: now > percentile(year, RISKY_ABOVE),
  };
}
