/** The rules under test. Each gives the share of the holding to hedge (0 to 1) for every closed session. */
import { forecastGap, percentile, type ForecastOptions } from "../src/strategy/forecast.js";
import type { Session } from "./data.js";

export interface Rule {
  name: string;
  family: "never" | "always" | "weekends" | "risky" | "sized" | "earnings";
  shares: (s: Session[]) => (number | null)[];
}

const YEAR = 250;
const cache = new Map<string, (number | null)[]>();

/** Forecast for each session, using only what was known at its close. */
export function forecasts(s: Session[], o: ForecastOptions): (number | null)[] {
  const key = `${s[0]!.ticker}:${s.length}:${o.halfLife}:${o.dayWeight}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const out = s.map((x, i) => forecastGap(s.slice(Math.max(0, i - 500), i), x, o));
  cache.set(key, out);
  return out;
}

/** Applies `f` to each forecast and the forecasts of the year before it. Null until a year of them exists. */
function ranked(s: Session[], o: ForecastOptions, f: (now: number, year: number[]) => number): (number | null)[] {
  const all = forecasts(s, o);
  return all.map((now, i) => {
    const year = all.slice(Math.max(0, i - YEAR), i).filter((x) => x !== null);
    return now === null || year.length < YEAR ? null : f(now, year);
  });
}

export const FORECASTS: ForecastOptions[] = [5, 10, 20, 40].flatMap((halfLife) => [0, 0.5].map((dayWeight) => ({ halfLife, dayWeight })));
const label = (o: ForecastOptions) => `half-life ${o.halfLife}${o.dayWeight ? ", gaps and days" : ", gaps"}`;

export const RULES: Rule[] = [
  { name: "never", family: "never", shares: (s) => s.map(() => 0) },
  { name: "always", family: "always", shares: (s) => s.map(() => 1) },
  { name: "weekends and holidays", family: "weekends", shares: (s) => s.map((x) => (x.long ? 1 : 0)) },
  ...FORECASTS.flatMap((o): Rule[] => [
    ...[0.5, 0.67, 0.8, 0.9].map((p): Rule => ({
      name: `riskiest ${Math.round((1 - p) * 100)}% (${label(o)})`,
      family: "risky",
      shares: (s) => ranked(s, o, (now, year) => (now > percentile(year, p) ? 1 : 0)),
    })),
    ...[0.25, 0.5, 0.75].map((p): Rule => ({
      name: `sized to the ${p * 100}th percentile (${label(o)})`,
      family: "sized",
      shares: (s) => ranked(s, o, (now, year) => Math.max(0, 1 - percentile(year, p) / now)),
    })),
  ]),
  { name: "earnings nights", family: "earnings", shares: (s) => s.map((x) => (x.earnings ? 1 : 0)) },
];

/** Printed by select.ts. */
export const CHOSEN = "sized to the 25th percentile (half-life 5, gaps and days)";
/** Added after the result above it was known: the same forecast as a yes or no, which is easier to ask a person about. */
export const SHIPPED = "riskiest 20% (half-life 5, gaps and days)";
