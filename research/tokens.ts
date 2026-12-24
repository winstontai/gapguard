/** Closed sessions since the tokens began trading, with what a hedge in the token would really have made. */
import { sessions, TokenPrices, type Session } from "./data.js";
import { borrowCost, swapCost, TICKERS, type Row } from "./measure.js";
import type { Rule } from "./rules.js";

const MINUTE = 60_000;
export const TOKENS_FROM = Date.parse("2025-07-01");
export const HOLDOUT_FROM = Date.parse("2026-04-01");
export const END = Date.parse("2026-12-25");

export interface Scenario {
  name: string;
  costMultiple: number;
  openLateMin: number;
  closeLateMin: number;
  /** Leaves out hedges the app wouldn't open by itself, because the token is over 2% away from the stock. */
  priceCheck?: boolean;
}

export const BASE: Scenario = { name: "base: costs doubled", costMultiple: 2, openLateMin: 0, closeLateMin: 0 };
export const SCENARIOS: Scenario[] = [
  BASE,
  { ...BASE, name: "costs five times", costMultiple: 5 },
  { ...BASE, name: "opened 30 min after the close", openLateMin: 30 },
  { ...BASE, name: "closed 15 min after the open", closeLateMin: 15 },
  { ...BASE, name: "closed 2 hours after the open", closeLateMin: 120 },
  { ...BASE, name: "with the app's price check (added after the results)", priceCheck: true },
];

/** `--chain` uses prices from the Solana pools themselves, which only go back six months. */
export const CHAIN = process.argv.includes("--chain");
const loaded = new Map(TICKERS.map((t) => [t, { list: sessions(t), prices: new TokenPrices(t, CHAIN ? "chain" : "token") }]));
export const market = (t: string) => loaded.get(t as (typeof TICKERS)[number])!;

/**
 * Result of a full short from `entry` until the open, costs included. The token's price drops with the stock on a
 * dividend day while its holders receive more tokens, so a borrower owes that dividend as well.
 * Pool prices are per raw token, which already includes it.
 */
export function shortResult(t: string, s: Session, entry: number, exit: number, from: number, sc: Scenario): number {
  const hours = (s.openAt + sc.closeLateMin * MINUTE - from) / 3_600_000;
  return -((exit / entry) * (1 + (CHAIN ? 0 : s.dividend)) - 1) - swapCost(t, sc.costMultiple) - borrowCost(hours);
}

/** The session measured to the moment the hedge is closed. The holding is moved on with the token after the open. */
export function measured(t: string, s: Session, sc: Scenario): { alone: number; exit: number | null } {
  const { prices } = market(t);
  const atOpen = prices.at(s.openAt);
  const exit = sc.closeLateMin ? prices.at(s.openAt + sc.closeLateMin * MINUTE) : atOpen;
  const moved = sc.closeLateMin && atOpen !== null && exit !== null ? exit / atOpen : 1;
  return { alone: (1 + s.gap) * moved - 1, exit };
}

export function tokenRows(rule: Rule, sc: Scenario = BASE, from = TOKENS_FROM, to = END): Row[][] {
  return TICKERS.map((t) => {
    const { list, prices } = market(t);
    const recent = list.filter((s) => s.closeAt >= Date.parse("2022-06-01") && s.openAt < to);
    const shares = rule.shares(recent);
    return recent.flatMap((s, i): Row[] => {
      // Before the token's first trade there was nothing to hedge with.
      if (s.closeAt < from || s.closeAt < prices.bars[0]![0]) return [];
      const entryAt = s.closeAt + sc.openLateMin * MINUTE;
      const entry = prices.at(entryAt);
      const { alone, exit } = measured(t, s, sc);
      const odd = sc.priceCheck && entry !== null && Math.abs(entry / s.close - 1) > 0.02;
      const hedge = entry === null || exit === null || odd ? null : shortResult(t, s, entry, exit, entryAt, sc);
      return [{ at: s.closeAt, alone, hedge, share: shares[i] ?? 0 }];
    });
  });
}
