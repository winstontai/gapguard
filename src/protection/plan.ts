import type { BrokerAccount } from "../brokerage/store.js";
import type { GapReading } from "../market/gap.js";
import type { HedgeFill, Holding } from "../portfolio/db.js";
import { openLimitUsd, type Settings } from "../settings.js";

/**
 * What Kamino lends, so what can be shorted (checked Sept 2026). Live hedges check this again on-chain;
 * the list keeps protection from proposing something that could only work in simulation.
 */
export const SHORTABLE = new Set(["SPY", "QQQ", "NVDA", "TSLA"]);

const MIN_HEDGE_USD = 5;
// Too close to the open for a hedge to be worth its costs.
const LAST_OPEN_MS = 15 * 60_000;
// Beyond this a stock split or a bad price is likelier than a real move, so a person has to look.
const UNUSUAL_DROP_PCT = 20;
/** Once proposed, a hedge stays until the drop has shrunk to this share of the threshold, so it doesn't flicker. */
const WITHDRAW_AT = 0.5;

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
  /** Dollar value of the short already open on this ticker. */
  shortUsd: number;
  /** Dollars hedged in the last 24 hours. */
  hedged24hUsd: number;
  /** Dollar value of every open hedge, on any ticker. */
  openUsd: number;
  msUntilOpen: number;
  settings: Settings;
  /** True when a proposal is already waiting, which lowers the bar for keeping it. */
  alreadyProposed?: boolean;
}

/** Decides whether a holding should be hedged right now while the market is closed, and by how much. */
export function planHedge(input: PlanInput): Plan {
  const { position, gap, settings } = input;
  const none = (why: string): Plan => ({ kind: "none", why });

  if (!SHORTABLE.has(position.ticker)) return none(`${position.ticker} can't be shorted, so it can only be watched`);
  if (input.msUntilOpen < LAST_OPEN_MS) return none("the market is about to open");

  const drop = -gap.gapPct;
  const threshold = settings.gapAlertThresholdPct;
  // A threshold of 0 would otherwise hedge a holding that isn't down at all.
  if (drop <= 0 || drop < threshold * (input.alreadyProposed ? WITHDRAW_AT : 1)) return none(`not down by ${threshold}%`);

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
  const needsPerson =
    drop > UNUSUAL_DROP_PCT
      ? `A ${drop.toFixed(0)}% drop is unusual and could be a stock split or a wrong price. Please check it yourself.`
      : position.staleAccounts.length > 0
        ? `${position.staleAccounts.join(" and ")} couldn't be read recently, so the share count may be wrong. Please check it yourself.`
        : null;

  return {
    kind: "hedge",
    usdAmount,
    reason:
      `${position.ticker} is down ${drop.toFixed(1)}% since the last close. ` +
      `This hedges ${share < 1 ? "less than 1" : share.toFixed(0)}% of your ${position.ticker}${limited}.`,
    needsPerson,
  };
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
