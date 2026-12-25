/**
 * Step 3: rules that wait for the token to fall, including the 2% rule Afterbell started with. The threshold is
 * chosen on July 2025 to March 2026, and the choice is then judged once on April to December 2026.
 */
import { average, intervals, score, TICKERS, type Row } from "./measure.js";
import { forecasts } from "./rules.js";
import { p1 } from "./select.js";
import { BASE, END, HOLDOUT_FROM, market, shortResult, TOKENS_FROM } from "./tokens.js";

const LAST_ENTRY_MS = 15 * 60_000;

/** `fixed` is a drop in %, `sigmas` a multiple of the forecast size of the gap. */
type Trigger = { name: string; fixed?: number; sigmas?: number };
const TRIGGERS: Trigger[] = [
  { name: "down 2% (today's rule)", fixed: 0.02 },
  ...[0.5, 1, 1.5, 2].map((sigmas) => ({ name: `down ${sigmas} times the forecast`, sigmas })),
];

function rows(trigger: Trigger, from: number, to: number): Row[][] {
  return TICKERS.map((t) => {
    const { list, prices } = market(t);
    const recent = list.filter((s) => s.closeAt >= Date.parse("2023-06-01") && s.openAt < to);
    const sizes = forecasts(recent, { halfLife: 5, dayWeight: 0.5 });
    return recent.flatMap((s, i): Row[] => {
      if (s.closeAt < from || s.closeAt < prices.bars[0]![0]) return [];
      const exit = prices.at(s.openAt);
      const start = prices.at(s.closeAt);
      const row: Row = {
        at: s.closeAt,
        alone: s.gap,
        hedge: null,
        share: 0,
        fromClose: exit === null || start === null ? null : shortResult(t, s, start, exit, s.closeAt, BASE),
      };
      const limit = trigger.fixed ?? trigger.sigmas! * sizes[i]!;
      for (let b = prices.index(s.closeAt) + 1; b < prices.bars.length - 1; b++) {
        const [at, price] = prices.bars[b]!;
        if (at > s.openAt - LAST_ENTRY_MS) break;
        if (price / s.close - 1 > -limit) continue;
        // Traded at the next price seen, not at the one that set it off.
        const [entryAt, entry] = prices.bars[b + 1]!;
        if (entryAt >= s.openAt || exit === null) break;
        return [{ ...row, share: 1, hedge: shortResult(t, s, entry, exit, entryAt, BASE) }];
      }
      return [{ ...row, hedge: 0 }];
    });
  });
}

function show(triggers: Trigger[], from: number, to: number): void {
  console.table(
    triggers.map((trigger) => {
      const r = rows(trigger, from, to);
      const total = average(r.map(score));
      const ci = intervals(r, 2000);
      const span = ([a, b]: [number, number]) => `${p1(a)} to ${p1(b)}`;
      const hedges = r.flat().filter((x) => x.share > 0);
      return {
        rule: trigger.name,
        "ES5 removed": p1(total.reduction),
        "95% interval": span(ci.reduction),
        "timing skill": p1(total.skill),
        "95% interval ": span(ci.skill),
        "given up, bps": total.givenUpBps.toFixed(1),
        hedges: hedges.length,
        "made money": hedges.filter((x) => x.hedge! > 0).length,
        "average result": `${((hedges.reduce((a, x) => a + x.hedge!, 0) / hedges.length) * 100).toFixed(2)}%`,
      };
    })
  );
}

console.log("Development: July 2025 to March 2026");
show(TRIGGERS, TOKENS_FROM, HOLDOUT_FROM);
if (process.argv.includes("--holdout")) {
  console.log("Holdout: April to December 2026");
  show(TRIGGERS, HOLDOUT_FROM, END);
}
