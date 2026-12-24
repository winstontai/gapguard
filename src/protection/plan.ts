import type { BrokerAccount } from "../brokerage/store.js";
import type { ClosedSession } from "../market/clock.js";
import type { GapReading } from "../market/gap.js";
import type { HedgeFill, Holding } from "../portfolio/db.js";
import { openLimitUsd, type Settings } from "../settings.js";
import { hedgeCostUsd, QUOTED_BPS } from "../strategy/costs.js";
import { resultsAreRisky } from "../strategy/earnings.js";
import type { GapRisk } from "../strategy/risk.js";

/** What Kamino lends, so what can be shorted (checked Sept 2026). Live hedges check this again on-chain. */
export const SHORTABLE = new Set(Object.keys(QUOTED_BPS));

const HOUR_MS = 3_600_000;
const MIN_HEDGE_USD = 5;
// Beyond this the token isn't priced like the stock, so a hedge would lock that difference in. It could be news just
// after the close, a stock split or a bad price.
const ODD_PRICE_PCT = 2;

/** Hedges open from just before the close, which is what was tested, until shortly after it. */
export const OPEN_BEFORE_CLOSE_MS = 10 * 60_000;
export const OPEN_AFTER_CLOSE_MS = 2 * HOUR_MS;
/** The question comes hours earlier, because the close is the middle of the night for many users. */
export const ASK_BEFORE_CLOSE_MS = 5 * HOUR_MS;

/** Everything held of one ticker, across accounts. */
export interface Position {
  ticker: string;
  xstockTicker: string;
  shares: number;
  /** Accounts whose share count may be out of date. */
  staleAccounts: string[];
}

// Some brokers report once per business day, so a long weekend has to pass without counting as old.
const MAX_ACCOUNT_AGE_MS = 5 * 24 * 60 * 60_000;

/**
 * Accounts whose share counts shouldn't be acted on without a person. A sync that fails outright leaves
 * every account's own status as it was, so that failure counts against all of them.
 */
export function staleAccountLabels(accounts: BrokerAccount[], syncFailed: boolean, now: number): Set<string> {
  const isFresh = (a: BrokerAccount) => !syncFailed && a.status === "ok" && a.asOf !== null && now - Date.parse(a.asOf) <= MAX_ACCOUNT_AGE_MS;
  return new Set(accounts.filter((a) => !isFresh(a)).map((a) => a.label));
}

export function groupHoldings(holdings: Holding[], staleLabels: Set<string>): Position[] {
  const byTicker = new Map<string, Position>();
  for (const h of holdings) {
    const p = byTicker.get(h.xstockTicker) ?? { ticker: h.ticker, xstockTicker: h.xstockTicker, shares: 0, staleAccounts: [] };
    p.shares += h.shares;
    if (h.account && staleLabels.has(h.account) && !p.staleAccounts.includes(h.account)) p.staleAccounts.push(h.account);
    byTicker.set(h.xstockTicker, p);
  }
  return [...byTicker.values()];
}

export type Plan =
  | {
      kind: "hedge";
      usdAmount: number;
      /** Expected cost of opening and closing it, in dollars. */
      costUsd: number;
      reason: string;
      /** Set when only a person should approve this one, even in automatic mode. */
      needsPerson: string | null;
    }
  | {
      kind: "none";
      why: string;
      /** True when a hedge is still wanted and only the user's limits stop it. */
      limit?: boolean;
    };

export interface PlanInput {
  position: Position;
  gap: GapReading;
  risk: GapRisk;
  session: ClosedSession;
  /** Dollar value of the short already open on this ticker. */
  shortUsd: number;
  /** Dollars hedged in the last 24 hours. */
  hedged24hUsd: number;
  /** Dollar value of every open hedge, on any ticker. */
  openUsd: number;
  settings: Settings;
  /** True when a proposal is already waiting. It stays, even if tonight's forecast changes a little. */
  alreadyProposed?: boolean;
}

/** Decides whether a holding should be hedged through the coming closed session, and by how much. */
export function planHedge(input: PlanInput): Plan {
  const { position, gap, risk, session, settings } = input;
  const none = (why: string): Plan => ({ kind: "none", why });

  if (!SHORTABLE.has(position.ticker)) return none(`${position.ticker} can't be shorted, so it can only be watched`);
  if (settings.hedgeNights === "risky" && !risk.risky && !input.alreadyProposed) return none("tonight doesn't look riskier than usual");

  const value = position.shares * gap.livePrice;
  const uncovered = (value * settings.hedgePct) / 100 - input.shortUsd;
  if (uncovered < MIN_HEDGE_USD) return none(input.shortUsd > 0 ? "already hedged" : "too small to hedge");

  const leftToday = settings.maxDailyUsd - input.hedged24hUsd;
  if (leftToday < MIN_HEDGE_USD) return { kind: "none", why: "the daily limit is used up", limit: true };
  const leftOpen = openLimitUsd(settings) - input.openUsd;
  if (leftOpen < MIN_HEDGE_USD) return { kind: "none", why: "the limit on all open hedges is used up", limit: true };

  const usdAmount = Math.floor(Math.min(uncovered, settings.maxUsdPerHedge, leftToday, leftOpen) * 100) / 100;
  if (usdAmount < MIN_HEDGE_USD) return { kind: "none", why: "your limits are too small for a hedge", limit: true };

  const share = (usdAmount / value) * 100;
  const tightest = settings.maxUsdPerHedge <= Math.min(leftToday, leftOpen) ? "per-hedge limit" : leftToday <= leftOpen ? "daily limit" : "limit on all open hedges";
  const limited = usdAmount < uncovered - 0.01 ? `, held down by your ${tightest}` : "";
  const doubts = [
    Math.abs(gap.gapPct) > ODD_PRICE_PCT &&
      `The token is ${Math.abs(gap.gapPct).toFixed(1)}% ${gap.gapPct < 0 ? "below" : "above"} the stock, which is unusual at the close. Please check the news and the price yourself.`,
    position.staleAccounts.length > 0 &&
      `${position.staleAccounts.join(" and ")} couldn't be read recently, so the share count may be wrong. Please check it yourself.`,
  ].filter(Boolean);

  return {
    kind: "hedge",
    usdAmount,
    costUsd: hedgeCostUsd(position.ticker, usdAmount, (session.reopenAt - session.closeAt) / HOUR_MS),
    reason:
      `${
        risk.results && resultsAreRisky(risk.results)
          ? risk.results.note
          : `${position.ticker} stays within about ${risk.sizePct.toFixed(1)}% on most nights like this, a wider range than on ${Math.round(risk.calmerPct)}% of nights in the past year.${risk.results ? ` ${risk.results.note}` : ""}`
      } ` +
      `This hedges ${share < 1 ? "less than 1" : share.toFixed(0)}% of your ${position.ticker}${limited}.`,
    needsPerson: doubts.join(" ") || null,
  };
}

/** Riskiest dollars first, so a limit that can't cover everything goes where the next gap is likely to hurt most. */
export function byDollarsAtRisk<T extends { valueUsd: number; risk: GapRisk }>(positions: T[]): T[] {
  return [...positions].sort((a, b) => b.valueUsd * b.risk.sizePct - a.valueUsd * a.risk.sizePct);
}

const NIGHTS_A_YEAR = 252;
const RISKY_SHARE = 0.21; // of nights, in both test periods
/** Extra nights a year for company results: four known dates, or three nights around each of four guesses. */
const RESULTS_NIGHTS: Record<string, number> = { NVDA: 4, TSLA: 12 };
// 252 sessions share the year's hours outside trading.
const AVERAGE_HOURS = (365 * 24 - NIGHTS_A_YEAR * 6.5) / NIGHTS_A_YEAR;

/** Roughly what these settings would cost over a year, before anything the hedges themselves gain or lose. */
export function yearlyCostUsd(holdings: { ticker: string; valueUsd: number }[], settings: Settings): number {
  const wanted = holdings
    .filter((h) => SHORTABLE.has(h.ticker))
    .map((h) => ({ ticker: h.ticker, usd: Math.min((h.valueUsd * settings.hedgePct) / 100, settings.maxUsdPerHedge) }));
  const total = wanted.reduce((sum, w) => sum + w.usd, 0);
  const fits = total > 0 ? Math.min(1, Math.min(settings.maxDailyUsd, openLimitUsd(settings)) / total) : 0;
  const nights = (ticker: string) => (settings.hedgeNights === "every" ? NIGHTS_A_YEAR : NIGHTS_A_YEAR * RISKY_SHARE + (RESULTS_NIGHTS[ticker] ?? 0));
  return wanted.reduce((sum, w) => sum + hedgeCostUsd(w.ticker, w.usd * fits, AVERAGE_HOURS) * nights(w.ticker), 0);
}

/** triggered_by values written by protection, as opposed to "manual:...". */
export const PROTECTION_OPENS = new Set(["approved", "auto"]);

/**
 * Shares of the open short on one ticker that protection opened and still has to close. Hedges the user
 * opened by hand are theirs to close, and closing by hand counts against protection's part first.
 */
export function protectionShortShares(fills: HedgeFill[]): { protection: number; total: number } {
  let protection = 0;
  let total = 0;
  for (const f of fills) {
    const qty = f.usdAmount / f.priceUsd;
    if (f.side === "open") {
      total += qty;
      if (f.triggeredBy && PROTECTION_OPENS.has(f.triggeredBy)) protection += qty;
    } else {
      total = Math.max(0, total - qty);
      protection = Math.max(0, protection - qty);
    }
  }
  if (total < 1e-9) return { protection: 0, total: 0 };
  return { protection: protection < 1e-9 ? 0 : Math.min(protection, total), total };
}
