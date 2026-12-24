import { getTrackedPrice } from "../market/gap.js";
import { listLedger, type LedgerRow } from "../portfolio/db.js";
import { logger } from "../logger.js";
import { resolveTicker } from "../xstocks/resolver.js";
import { resolveUnderlying } from "../xstocks/underlying.js";

/** A leftover smaller than this is rounding from the buy-back, not an open hedge. */
const DUST_USD = 1;

/** One hedge from open to close. A hedge closed in parts becomes one trade per part. */
export interface Trade {
  ticker: string;
  xstockTicker: string;
  simulated: boolean;
  status: "open" | "closed" | "failed";
  /** For a failed attempt: whether it was opening or closing a hedge. */
  failedSide: "open" | "unwind" | null;
  openedTs: number;
  closedTs: number | null;
  usdAmount: number;
  openPrice: number;
  /** The closing price, or the price now while it is still open. */
  price: number | null;
  /** Profit or loss before fees: realised once closed, so far while open. */
  pnlUsd: number | null;
  /** How far the stock itself moved while the hedge was open. A hedge gains when this is negative. */
  movePct: number | null;
  /** How far the stock was from its last close when the hedge opened, i.e. why it opened. */
  gapPctAtOpen: number | null;
  openedBy: string | null;
  closedBy: string | null;
  notes: string | null;
  openTx: string | null;
  closeTx: string | null;
}

interface Lot {
  row: LedgerRow;
  shares: number;
}

function trade(row: LedgerRow, shares: number, fields: Partial<Trade>): Trade {
  return {
    ticker: resolveUnderlying(row.xstockTicker) ?? row.xstockTicker,
    xstockTicker: row.xstockTicker,
    simulated: row.status === "dry-run",
    status: "open",
    failedSide: null,
    openedTs: row.ts,
    closedTs: null,
    usdAmount: shares * row.priceUsd,
    openPrice: row.priceUsd,
    price: null,
    pnlUsd: null,
    movePct: null,
    gapPctAtOpen: row.gapPctAtHedge,
    openedBy: row.triggeredBy,
    closedBy: null,
    notes: row.notes,
    openTx: row.txSignature,
    closeTx: null,
    ...fields,
  };
}

const outcome = (shares: number, openPrice: number, price: number) => ({
  price,
  pnlUsd: shares * (openPrice - price),
  movePct: ((price - openPrice) / openPrice) * 100,
});

/** Pairs each buy-back with the oldest hedge still open on that stock. `rows` oldest first; newest trade first in the result. */
export function buildTrades(rows: LedgerRow[], priceNow: (xstockTicker: string) => number | null): Trade[] {
  const lots = new Map<string, Lot[]>();
  const trades: Trade[] = [];

  for (const row of rows) {
    if (row.status === "failed") {
      trades.push(trade(row, row.priceUsd > 0 ? row.usdAmount / row.priceUsd : 0, { status: "failed", failedSide: row.side, usdAmount: row.usdAmount }));
      continue;
    }
    if (row.status === "pending" || !(row.priceUsd > 0)) continue;
    // Practice and real hedges on the same stock are separate positions.
    const key = `${row.xstockTicker}:${row.status}`;
    const open = lots.get(key) ?? [];
    lots.set(key, open);
    if (row.side === "open") {
      open.push({ row, shares: row.usdAmount / row.priceUsd });
      continue;
    }
    let left = row.usdAmount / row.priceUsd;
    while (left > 1e-9 && open.length > 0) {
      const lot = open[0]!;
      let shares = Math.min(left, lot.shares);
      left -= shares;
      if ((lot.shares - shares) * row.priceUsd < DUST_USD) shares = lot.shares;
      trades.push(
        trade(lot.row, shares, { status: "closed", closedTs: row.ts, closedBy: row.triggeredBy, closeTx: row.txSignature, ...outcome(shares, lot.row.priceUsd, row.priceUsd) })
      );
      lot.shares -= shares;
      if (lot.shares <= 1e-9) open.shift();
    }
  }

  for (const open of lots.values()) {
    for (const { row, shares } of open) {
      const price = priceNow(row.xstockTicker);
      trades.push(trade(row, shares, price === null ? {} : outcome(shares, row.priceUsd, price)));
    }
  }
  return trades.sort((a, b) => (b.closedTs ?? b.openedTs) - (a.closedTs ?? a.openedTs));
}

/** Closed hedges only. Practice and real results are never added together. */
export function totals(trades: Trade[], simulated: boolean): { closed: number; pnlUsd: number } {
  const closed = trades.filter((t) => t.status === "closed" && t.simulated === simulated);
  return { closed: closed.length, pnlUsd: closed.reduce((sum, t) => sum + (t.pnlUsd ?? 0), 0) };
}

export async function tradesView(limit = 50): Promise<{ trades: Trade[]; practice: ReturnType<typeof totals>; real: ReturnType<typeof totals> }> {
  const rows = listLedger();
  const prices = new Map<string, number>();
  await Promise.all(
    [...new Set(rows.map((r) => r.xstockTicker))].map(async (ticker) => {
      try {
        const mint = resolveTicker(ticker)?.mint;
        const price = mint ? (await getTrackedPrice(mint))?.usdPrice : undefined;
        if (price) prices.set(ticker, price);
      } catch (err) {
        logger.warn({ err, ticker }, "no price for the trade history");
      }
    })
  );
  const trades = buildTrades(rows, (ticker) => prices.get(ticker) ?? null);
  return { trades: trades.slice(0, limit), practice: totals(trades, true), real: totals(trades, false) };
}
