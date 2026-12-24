/** Step 4: can QQQ stand in for holdings that can't be shorted themselves? Hedge ratio from the year before each close. */
import { sessions, type Session } from "./data.js";
import { average, borrowCost, intervals, score, swapCost, type Row } from "./measure.js";
import { p1 } from "./select.js";
import { BASE, END, market, shortResult, TOKENS_FROM } from "./tokens.js";

const HOLDINGS = ["AAPL", "MSFT", "GOOGL", "AMZN", "META", "INTC", "PLTR", "COIN", "HOOD", "MSTR", "GME", "KO", "MCD"];
const YEAR = 250;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Dollars of QQQ to short per dollar held: the slope of the holding's gaps on QQQ's, kept between 0 and 2. */
function ratio(pairs: { x: number; y: number }[]): number {
  const mx = mean(pairs.map((p) => p.x));
  const my = mean(pairs.map((p) => p.y));
  return Math.min(2, Math.max(0, mean(pairs.map((p) => (p.x - mx) * (p.y - my))) / mean(pairs.map((p) => (p.x - mx) ** 2))));
}

const qqq = new Map(sessions("QQQ").map((s) => [s.closeAt, s]));
const { prices } = market("QQQ");

function rows(ticker: string, from: number, to: number, tokens: boolean): Row[] {
  const list = sessions(ticker).filter((s) => qqq.has(s.closeAt) && s.openAt < to);
  return list.flatMap((s, i): Row[] => {
    if (s.closeAt < from || i < YEAR || (tokens && s.closeAt < prices.bars[0]![0])) return [];
    const share = ratio(list.slice(i - YEAR, i).map((p) => ({ x: qqq.get(p.closeAt)!.gap, y: p.gap })));
    let hedge: number | null = -(qqq.get(s.closeAt) as Session).gap - swapCost("QQQ", 2) - borrowCost(s.hours);
    if (tokens) {
      const entry = prices.at(s.closeAt);
      const exit = prices.at(s.openAt);
      hedge = entry === null || exit === null ? null : shortResult("QQQ", s, entry, exit, s.closeAt, BASE);
    }
    return [{ at: s.closeAt, alone: s.gap, hedge, share }];
  });
}

const line = (name: string, r: Row[][]) => {
  const s = average(r.map(score));
  const [a, b] = intervals(r, 500).reduction;
  return { holding: name, sessions: r[0]!.length, "ES5 removed": p1(s.reduction), "95% interval": `${p1(a)} to ${p1(b)}`, "given up, bps": s.givenUpBps.toFixed(1), "QQQ per $1 held": s.hedged.toFixed(2) };
};
for (const [title, from, to, tokens] of [
  ["2010 to June 2025, perfect tracking", Date.parse("2010-01-01"), Date.parse("2025-07-01"), false],
  ["Since the token began trading", TOKENS_FROM, END, true],
] as const) {
  console.log(title);
  const all = HOLDINGS.map((t) => [t, rows(t, from, to, tokens)] as const).filter(([, r]) => r.length > 100);
  console.table([...all.map(([t, r]) => line(t, [r])), line("average", all.map(([, r]) => r))]);
}
