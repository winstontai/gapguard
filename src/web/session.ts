import { getMarketState, isMarketOpen } from "../market/clock.js";
import { getHourlyPrices } from "../market/priceHistory.js";
import { getReferenceClose } from "../market/referenceClose.js";
import type { PricePoint } from "../market/reconcileMath.js";
import { listHoldings, listLivePricesBetween } from "../portfolio/db.js";
import { logger } from "../logger.js";
import { resolveTicker } from "../xstocks/resolver.js";
import { resolveUnderlying } from "../xstocks/underlying.js";

const MINUTE_MS = 60_000;
const MAX_LOOKBACK_MINUTES = 8 * 24 * 60;
/** If our own recording starts later than this after the close, the start is filled from DEX history. */
const LATE_START_MS = 2 * 60 * MINUTE_MS;
const MAX_POINTS = 240;
const RETRY_MS = 10 * MINUTE_MS;

export interface SessionView {
  /** When the stock market last closed and when it next opens, in ms. */
  closeTs: number;
  openTs: number;
  /** The server's clock, so the chart doesn't depend on the browser's. */
  now: number;
  /** Estimated dollar change in the holdings since the close. */
  points: { ts: number; changeUsd: number }[];
  /** True while earlier prices are still being fetched. */
  loading: boolean;
}

export interface PositionTape {
  shares: number;
  referenceClose: number;
  prices: PricePoint[];
}

/** The market's most recent closing time, walking back a minute at a time. */
export function lastCloseBefore(now: Date): number {
  let cursor = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS;
  let sawClosed = !isMarketOpen(new Date(cursor));
  for (let i = 0; i < MAX_LOOKBACK_MINUTES; i++) {
    const open = isMarketOpen(new Date(cursor - MINUTE_MS));
    if (open && sawClosed) return cursor;
    if (!open) sawClosed = true;
    cursor -= MINUTE_MS;
  }
  throw new Error("could not find the last market close within 8 days");
}

/**
 * Adds the positions up into one line. It starts once every position has a price, because a total
 * that is missing a holding would show a jump that never happened.
 */
export function combineTapes(positions: PositionTape[], maxPoints = MAX_POINTS): { ts: number; changeUsd: number }[] {
  if (positions.length === 0 || positions.some((p) => p.prices.length === 0)) return [];
  const start = Math.max(...positions.map((p) => p.prices[0]!.ts));
  const times = [...new Set(positions.flatMap((p) => p.prices.map((x) => x.ts)))].filter((ts) => ts >= start).sort((a, b) => a - b);
  const step = Math.max(1, Math.ceil(times.length / maxPoints));
  const kept = times.filter((_, i) => i % step === 0 || i === times.length - 1);

  const cursors = positions.map(() => 0);
  return kept.map((ts) => {
    let changeUsd = 0;
    positions.forEach((p, i) => {
      while (cursors[i]! + 1 < p.prices.length && p.prices[cursors[i]! + 1]!.ts <= ts) cursors[i]!++;
      changeUsd += p.shares * (p.prices[cursors[i]!]!.price - p.referenceClose);
    });
    return { ts, changeUsd };
  });
}

/** Earlier prices per xStock for one closed session, fetched in the background because the source is rate-limited. */
const history = new Map<string, { closeTs: number; points: PricePoint[] | null }>();

function earlierPrices(xstockTicker: string, closeTs: number): PricePoint[] | null {
  const cached = history.get(xstockTicker);
  if (cached?.closeTs === closeTs) return cached.points;

  const entry: { closeTs: number; points: PricePoint[] | null } = { closeTs, points: null };
  history.set(xstockTicker, entry);
  const mint = resolveTicker(xstockTicker)?.mint;
  if (!mint) return (entry.points = []);
  getHourlyPrices(mint, closeTs, Date.now()).then(
    (points) => (entry.points = points),
    (err) => {
      logger.warn({ err, xstockTicker }, "could not load earlier prices for the chart");
      entry.points = [];
      setTimeout(() => history.delete(xstockTicker), RETRY_MS).unref();
    }
  );
  return null;
}

/** How the holdings have moved since the last close, for the dashboard chart. Reads only. */
export async function buildSession(now = Date.now()): Promise<SessionView> {
  const market = getMarketState(new Date(now));
  const closeTs = lastCloseBefore(new Date(now));
  const openTs = market.nextTransition.getTime();
  // While the market is open the broker can act, so there is no closed session to draw.
  if (market.isOpen) return { closeTs, openTs, now, points: [], loading: false };

  const shares = new Map<string, number>();
  for (const h of listHoldings()) shares.set(h.xstockTicker, (shares.get(h.xstockTicker) ?? 0) + h.shares);

  let loading = false;
  const positions: PositionTape[] = [];
  for (const [xstockTicker, count] of shares) {
    const underlying = resolveUnderlying(xstockTicker);
    if (!underlying) continue;
    const recorded = listLivePricesBetween(xstockTicker, closeTs, now + 1).map((r) => ({ ts: r.ts, price: r.livePrice }));
    const firstTs = recorded[0]?.ts ?? Infinity;
    let earlier: PricePoint[] = [];
    if (firstTs > closeTs + LATE_START_MS) {
      const fetched = earlierPrices(xstockTicker, closeTs);
      if (fetched === null) loading = true;
      else earlier = fetched.filter((p) => p.ts < firstTs);
    }
    const prices = [...earlier, ...recorded];
    if (prices.length === 0) continue;
    try {
      positions.push({ shares: count, referenceClose: (await getReferenceClose(underlying)).closePrice, prices });
    } catch (err) {
      logger.warn({ err, underlying }, "no reference close for the chart");
    }
  }
  return { closeTs, openTs, now, points: combineTapes(positions), loading };
}
