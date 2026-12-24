/** Step 2: judge the chosen rule on token prices, which played no part in choosing it. */
import { average, intervals, score } from "./measure.js";
import { RULES } from "./rules.js";
import { p1 } from "./select.js";
import { SCENARIOS, tokenRows } from "./tokens.js";

/** Printed by select.ts. */
export const CHOSEN = "sized to the 25th percentile (half-life 5, gaps and days)";
const names = [CHOSEN, "always", "weekends and holidays", "earnings nights"];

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
  [CHOSEN, "always"].flatMap((name) =>
    tokenRows(RULES.find((r) => r.name === name)!).map((rows, i) => {
      const s = score(rows);
      return { rule: name.slice(0, 12), ticker: ["SPY", "QQQ", "NVDA", "TSLA"][i], sessions: rows.length, "ES5 removed": p1(s.reduction), "timing skill": p1(s.skill), "given up, bps": s.givenUpBps.toFixed(1), "share hedged": p1(s.hedged) };
    })
  )
);
