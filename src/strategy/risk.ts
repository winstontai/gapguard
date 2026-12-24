import { forecastGap, MIN_HISTORY, percentile, type ForecastOptions, type PastSession } from "./forecast.js";
import { resultsAreRisky, type ResultsNight } from "./earnings.js";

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
  /**
   * Size of the coming gap, in %. On an ordinary night, one standard deviation: about 7 in 10 gaps were smaller.
   * On a night of company results, the average gap after recent results.
   */
  sizePct: number;
  /** Share of the past year's nights that looked calmer, 0 to 100. */
  calmerPct: number;
  /** In the riskiest fifth of the past year, or a night of company results. */
  risky: boolean;
  /** Company results near this night. Null when none are expected, and for funds, which have none. */
  results: { state: Exclude<ResultsNight["state"], "clear">; note: string } | null;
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
    results: null,
  };
}

const RECENT_RESULTS = 8;

/** Average gap, in %, after a company's latest results. Null when none are covered by the prices. */
export function gapAfterResults(bars: DayBar[], past: number[]): number | null {
  const gaps = bars.flatMap((bar, i) => {
    const before = bars[i - 1];
    const reported = before && past.some((at) => at >= before.sessionStartTs && at < bar.sessionStartTs);
    return reported ? [Math.abs((bar.open + bar.dividend) / before.close - 1) * 100] : [];
  });
  const recent = gaps.slice(-RECENT_RESULTS);
  return recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : null;
}

const day = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "long", day: "numeric" });

/** Adds what is known about company results, which past prices can't show coming. */
export function withResults(risk: GapRisk, ticker: string, night: ResultsNight, usualPct: number | null): GapRisk {
  const { state, expected } = night;
  if (state === "clear") return risk;
  const moved = usualPct === null ? "" : ` It opened ${usualPct.toFixed(1)}% away on average after recent results.`;
  const note = {
    tonight: `${ticker} reports results before the next open.${moved}`,
    likely: `${ticker} probably reports results tonight, going by last year. The date isn't confirmed.${moved}`,
    due: `${ticker} results are due${expected ? ` around ${day.format(expected)}` : " about now"}, but the date isn't confirmed. A night with results would be much riskier than this forecast.`,
    unknown: `Couldn't check when ${ticker} reports results. A night with results would be much riskier than this forecast.`,
  }[state];
  if (!resultsAreRisky(night)) return { ...risk, results: { state, note } };
  return { ...risk, sizePct: Math.max(risk.sizePct, usualPct ?? 0), risky: true, results: { state, note } };
}
