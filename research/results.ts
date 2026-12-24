/**
 * Step 5, a later test: made after the results of steps 1 to 4 were known, so it is not part of the plan in METHOD.md.
 * Does treating the nights of company results as risky improve the rule the app uses?
 */
import { percentile } from "../src/strategy/forecast.js";
import { resultsAreRisky, resultsNight } from "../src/strategy/earnings.js";
import { read, sessions, type Session } from "./data.js";
import { average, resample, score, TICKERS, type Row, type Score } from "./measure.js";
import { RULES, SHIPPED, type Rule } from "./rules.js";
import { historyRows, p1 } from "./select.js";
import { CHAIN, tokenRows } from "./tokens.js";

const filings = new Map<string, number[]>(["NVDA", "TSLA"].map((t) => [t, read<number[]>(`earnings-${t}.json`)]));

/** What the app would have known at that close: NVIDIA's announced date, and for Tesla only its earlier filings. */
export function asTheAppSees(s: Session): boolean {
  const all = filings.get(s.ticker);
  if (!all) return false;
  const past = all.filter((at) => at < s.closeAt);
  // NVIDIA announces a date about four weeks ahead.
  const announced = s.ticker === "NVDA" ? all.filter((at) => at < s.closeAt + 28 * 86_400_000) : null;
  return resultsAreRisky(resultsNight({ past, announced }, { closeAt: s.closeAt, reopenAt: s.openAt }));
}

const shipped = RULES.find((r) => r.name === SHIPPED)!;
const plus = (name: string, also: (s: Session) => boolean): Rule => ({
  name,
  family: "risky",
  shares: (s) => shipped.shares(s).map((share, i) => (share !== null && also(s[i]!) ? 1 : share)),
});
const rules = [
  { ...shipped, name: "risky nights (used until now)" },
  plus("and every results night, dates known", (s) => s.earnings),
  plus("and results nights as the app sees them", asTheAppSees),
];

const span = (xs: number[], show: (x: number) => string) => `${show(percentile(xs, 0.025))} to ${show(percentile(xs, 0.975))}`;
const bps = (x: number) => x.toFixed(1);

function compare(title: string, rowsOf: (rule: Rule) => Row[][], tickers: number[]): void {
  const pick = (rule: Rule) => tickers.map((i) => rowsOf(rule)[i]!);
  const base = pick(rules[0]!);
  const baseScore = average(base.map(score));
  const baseDraws = resample(base, 1000);
  console.log(`\n${title}`);
  console.table(
    rules.map((rule) => {
      const rows = pick(rule);
      const total = average(rows.map(score));
      const draws = resample(rows, 1000);
      const gain = (k: keyof Score) => draws.map((d, i) => d[k] - baseDraws[i]![k]);
      return {
        rule: rule.name,
        "ES5 removed": p1(total.reduction),
        change: p1(total.reduction - baseScore.reduction),
        "95% interval": span(gain("reduction"), p1),
        "timing skill": p1(total.skill),
        "change ": p1(total.skill - baseScore.skill),
        "95% interval ": span(gain("skill"), p1),
        "given up, bps": bps(total.givenUpBps),
        "share hedged": p1(total.hedged),
      };
    })
  );
}

const companies = [2, 3];
if (!CHAIN) {
  compare("2010 to June 2025, all four", historyRows, [0, 1, 2, 3]);
  compare("2010 to June 2025, NVDA and TSLA", historyRows, companies);
}
compare("Token prices, all four", tokenRows, [0, 1, 2, 3]);
compare("Token prices, NVDA and TSLA", tokenRows, companies);

console.log("\nHedging half the holding, the app's default, against all of it (token prices, all four)");
console.table(
  [...rules, RULES.find((r) => r.name === "always")!].flatMap((rule) =>
    [1, 0.5].map((part) => {
      const rows = tokenRows(rule).map((list) => list.map((r) => ({ ...r, share: r.share * part })));
      const total = average(rows.map(score));
      return { rule: rule.name, "of the holding": p1(part), "ES5 removed": p1(total.reduction), "95% interval": span(resample(rows, 1000).map((d) => d.reduction), p1), "given up, bps": bps(total.givenUpBps) };
    })
  )
);

if (!CHAIN) {
  console.log("\nHow well the app sees results nights coming, and how much they matter");
  const usual = (xs: Session[]) => p1(xs.reduce((a, s) => a + Math.abs(s.gap), 0) / xs.length);
  console.table(
    companies.flatMap((i) =>
      [["2015 to June 2025", "2015-01-01", "2025-07-01"], ["since July 2025", "2025-07-01", "2026-12-25"]].map(([period, from, to]) => {
        const list = sessions(TICKERS[i]!).filter((s) => s.closeAt >= Date.parse(from!) && s.openAt < Date.parse(to!));
        const real = list.filter((s) => s.earnings);
        const flagged = list.filter(asTheAppSees);
        const past = filings.get(TICKERS[i]!)!;
        const dueOnly = real.filter((s) => {
          const { state } = resultsNight({ past: past.filter((at) => at < s.closeAt), announced: null }, { closeAt: s.closeAt, reopenAt: s.openAt });
          return state !== "clear";
        });
        const shares = shipped.shares(sessions(TICKERS[i]!));
        const all = sessions(TICKERS[i]!);
        return {
          ticker: TICKERS[i],
          period,
          "results nights": real.length,
          "already picked as risky": real.filter((s) => shares[all.findIndex((x) => x.closeAt === s.closeAt)] === 1).length,
          "app calls risky": real.filter((s) => flagged.includes(s)).length,
          "nights called for nothing": flagged.filter((s) => !s.earnings).length,
          "at least 'due' from filings alone": dueOnly.length,
          "usual gap": usual(real),
          "usual gap otherwise": usual(list.filter((s) => !s.earnings)),
        };
      })
    )
  );
}
