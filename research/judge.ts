/** Step 2: judge the chosen rule on token prices, which played no part in choosing it. */
import { average, intervals, score, TICKERS, type Row } from "./measure.js";
import { RULES } from "./rules.js";
import { historyRows, p1 } from "./select.js";
import { SCENARIOS, tokenRows } from "./tokens.js";

/** Printed by select.ts. */
export const CHOSEN = "sized to the 25th percentile (half-life 5, gaps and days)";
/** Added after the result above it was known: the same forecast as a yes or no, which is easier to ask a person about. */
export const SHIPPED = "riskiest 20% (half-life 5, gaps and days)";
const names = [CHOSEN, SHIPPED, "always", "weekends and holidays", "earnings nights"];

for (const sc of SCENARIOS) {
  console.log(`\n${sc.name}`);
  console.table(
    names.map((name) => {
      const rows = tokenRows(RULES.find((r) => r.name === name)!, sc);
      const total = average(rows.map(score));
      const ci = intervals(rows, sc === SCENARIOS[0] ? 2000 : 500);
      const span = ([a, b]: [number, number]) => `${p1(a)} to ${p1(b)}`;
      return {
        rule: name,
        "ES5 removed": p1(total.reduction),
        "95% interval": span(ci.reduction),
        "timing skill": p1(total.skill),
        "95% interval ": span(ci.skill),
        "given up, bps": total.givenUpBps.toFixed(1),
        "95% interval  ": ci.givenUpBps.map((x) => x.toFixed(1)).join(" to "),
        "share hedged": p1(total.hedged),
      };
    })
  );
}
console.log("\nPer ticker, base costs");
console.table(
  [CHOSEN, SHIPPED, "always"].flatMap((name) =>
    tokenRows(RULES.find((r) => r.name === name)!).map((rows, i) => {
      const s = score(rows);
      return { rule: name.split(" (")[0], ticker: TICKERS[i], sessions: rows.length, "ES5 removed": p1(s.reduction), "timing skill": p1(s.skill), "given up, bps": s.givenUpBps.toFixed(1), "share hedged": p1(s.hedged) };
    })
  )
);

console.log(`\nWhat "${SHIPPED}" picks out, by the size of the stock's own gap`);
const ruleShipped = RULES.find((r) => r.name === SHIPPED)!;
const picked = (label: string, all: Row[][]) =>
  all.map((rows, i) => {
    const size = (xs: Row[]) => `${((xs.reduce((a, r) => a + Math.abs(r.alone), 0) / xs.length) * 100).toFixed(2)}%`;
    const worst = [...rows].sort((a, b) => a.alone - b.alone).slice(0, Math.round(rows.length * 0.05));
    return { period: label, ticker: TICKERS[i], "picked nights": p1(rows.filter((r) => r.share).length / rows.length), "usual gap when picked": size(rows.filter((r) => r.share)), "usual gap otherwise": size(rows.filter((r) => !r.share)), "worst 5% that were picked": p1(worst.filter((r) => r.share).length / worst.length) };
  });
console.table([...picked("2010 to June 2025", historyRows(ruleShipped)), ...picked("since the tokens", tokenRows(ruleShipped))]);
