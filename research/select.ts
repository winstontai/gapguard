/** Step 1: choose among the before-close rules on 2010 to June 2025. Never touches token prices. */
import { sessions } from "./data.js";
import { average, borrowCost, score, swapCost, TICKERS, type Row } from "./measure.js";
import { RULES, type Rule } from "./rules.js";

const FROM = Date.parse("2010-01-01");
const TO = Date.parse("2025-07-01");
export const COST_MULTIPLE = 2;

export function historyRows(rule: Rule, from = FROM, to = TO): Row[][] {
  return TICKERS.map((t) => {
    // Everything after the selection period is cut off before any rule sees it.
    const all = sessionsUntil(t, to);
    const shares = rule.shares(all);
    return all.flatMap((s, i) => {
      const share = shares[i];
      // Every rule is scored on the same sessions: those with two years behind them.
      if (s.closeAt < from || i < 500 || share === null || share === undefined) return [];
      return [{ at: s.closeAt, alone: s.gap, hedge: -s.gap - swapCost(t, COST_MULTIPLE) - borrowCost(s.hours), share }];
    });
  });
}

const cached = new Map<string, ReturnType<typeof sessions>>();
function sessionsUntil(t: string, to: number) {
  const key = `${t}:${to}`;
  if (!cached.has(key)) cached.set(key, sessions(t).filter((s) => s.openAt < to));
  return cached.get(key)!;
}

export interface Selected {
  rule: Rule;
  total: ReturnType<typeof average>;
}

export function selection(from = FROM, to = TO): Selected[] {
  return RULES.map((rule) => ({ rule, total: average(historyRows(rule, from, to).filter((r) => r.length > 0).map(score)) }));
}

/** The plan's choice: most timing skill among rules that remove at least 30% of the unhedged ES5. */
export function choose(results: Selected[]): Selected {
  const eligible = results.filter((r) => (r.rule.family === "risky" || r.rule.family === "sized" || r.rule.family === "weekends") && r.total.reduction >= 0.3);
  return eligible.sort((a, b) => b.total.skill - a.total.skill)[0]!;
}

export const p1 = (x: number) => `${(x * 100).toFixed(1)}%`;

if (process.argv[1]?.endsWith("select.ts")) {
  const results = selection();
  console.log("2010 to June 2025, perfect tracking, costs doubled. Averages over SPY, QQQ, NVDA, TSLA.\n");
  console.table(
    results
      .sort((a, b) => b.total.skill - a.total.skill)
      .map(({ rule, total }) => ({ rule: rule.name, "ES5 removed": p1(total.reduction), "timing skill": p1(total.skill), "given up, bps a session": total.givenUpBps.toFixed(1), "average share hedged": p1(total.hedged) }))
  );
  console.log("Chosen by the plan:", choose(results).rule.name);
  for (const [from, to] of [["2010", "2015"], ["2015", "2020"], ["2020", "2025-07"]] as const) {
    const part = selection(Date.parse(from), Date.parse(to));
    console.log(`Best in ${from} to ${to}: ${choose(part).rule.name}; the choice there: skill ${p1(part.find((x) => x.rule.name === choose(results).rule.name)!.total.skill)}`);
  }
}
