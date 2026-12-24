import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { config } from "../config.js";
import type { PricePoint } from "../market/reconcileMath.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

let cachedDb: Database.Database | null = null;

export function getDb(): Database.Database {
  if (cachedDb) return cachedDb;

  const db = new Database(config.DATABASE_PATH);
  db.pragma("journal_mode = WAL");
  // WAL defaults to NORMAL here, which can lose the last commits on power loss. A hedge step has to
  // be on disk before its transaction is sent.
  db.pragma("synchronous = FULL");
  const schema = readFileSync(join(__dirname, "schema.sql"), "utf-8");
  db.exec(schema);

  // CREATE TABLE IF NOT EXISTS won't add columns to a database made by an earlier version.
  const columns = db.prepare(`PRAGMA table_info(gap_snapshots)`).all() as { name: string }[];
  if (!columns.some((c) => c.name === "source")) {
    db.exec(`ALTER TABLE gap_snapshots ADD COLUMN source TEXT NOT NULL DEFAULT 'monitor'`);
  }
  const holdingColumns = db.prepare(`PRAGMA table_info(holdings)`).all() as { name: string }[];
  if (!holdingColumns.some((c) => c.name === "account_id")) {
    db.exec(`ALTER TABLE holdings ADD COLUMN account_id TEXT`);
  }

  cachedDb = db;
  return db;
}

export interface Holding {
  id: number;
  ticker: string;
  xstockTicker: string;
  shares: number;
  addedTs: number;
  /** The brokerage account it was read from, e.g. "Fidelity ****1234", or null if entered by hand. */
  account: string | null;
}

export function addHolding(ticker: string, xstockTicker: string, shares: number): number {
  const db = getDb();
  const stmt = db.prepare(`INSERT INTO holdings (ticker, xstock_ticker, shares, added_ts) VALUES (?, ?, ?, ?)`);
  const result = stmt.run(ticker.toUpperCase(), xstockTicker.toUpperCase(), shares, Date.now());
  return Number(result.lastInsertRowid);
}

export function listHoldings(): Holding[] {
  const db = getDb();
  return db
    .prepare(
      `SELECT h.id, h.ticker, h.xstock_ticker AS xstockTicker, h.shares, h.added_ts AS addedTs, a.label AS account
       FROM holdings h LEFT JOIN brokerage_accounts a ON a.id = h.account_id
       WHERE h.removed_ts IS NULL ORDER BY h.added_ts ASC, h.id ASC`
    )
    .all() as Holding[];
}

/** Removes a holding entered by hand. Brokerage holdings follow the account, so they would only come back. */
export function removeHolding(id: number): boolean {
  const db = getDb();
  const result = db.prepare(`UPDATE holdings SET removed_ts = ? WHERE id = ? AND account_id IS NULL AND removed_ts IS NULL`).run(Date.now(), id);
  return result.changes > 0;
}

/** Removes every holding entered by hand, leaving brokerage ones. */
export function clearHoldings(): number {
  const db = getDb();
  const result = db.prepare(`UPDATE holdings SET removed_ts = ? WHERE account_id IS NULL AND removed_ts IS NULL`).run(Date.now());
  return result.changes;
}

export interface HedgeEntry {
  ts: number;
  xstockTicker: string;
  mint: string;
  /** "open" short-sells the xStock, "unwind" buys it back. */
  side: "open" | "unwind";
  usdAmount: number;
  /** xStock price it executed (or, in dry-run, would have executed) at. */
  priceUsd: number;
  gapPctAtHedge: number | null;
  txSignature: string | null;
  status: "pending" | "confirmed" | "failed" | "dry-run";
  triggeredBy: string | null;
  notes: string | null;
}

export function insertHedge(entry: HedgeEntry): number {
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO hedge_ledger (ts, xstock_ticker, mint, side, usd_amount, price_usd, gap_pct_at_hedge, tx_signature, status, triggered_by, notes)
     VALUES (@ts, @xstockTicker, @mint, @side, @usdAmount, @priceUsd, @gapPctAtHedge, @txSignature, @status, @triggeredBy, @notes)`
  );
  const result = stmt.run(entry);
  return Number(result.lastInsertRowid);
}

/** Settles a hedge that was recorded as pending when it started. */
export function finishHedge(
  id: number,
  result: { status: "confirmed" | "failed"; usdAmount: number; priceUsd: number; txSignature: string | null; notes: string }
): void {
  getDb()
    .prepare(
      `UPDATE hedge_ledger SET status = @status, usd_amount = @usdAmount, price_usd = @priceUsd,
              tx_signature = @txSignature, notes = @notes WHERE id = @id`
    )
    .run({ ...result, id });
}

export interface PendingHedge {
  id: number;
  ts: number;
  xstockTicker: string;
  side: "open" | "unwind";
  usdAmount: number;
  priceUsd: number;
}

/** Live hedges that started and never recorded an ending, oldest first. */
export function listPendingHedges(): PendingHedge[] {
  return getDb()
    .prepare(
      `SELECT id, ts, xstock_ticker AS xstockTicker, side, usd_amount AS usdAmount, price_usd AS priceUsd
       FROM hedge_ledger WHERE status = 'pending' ORDER BY id ASC`
    )
    .all() as PendingHedge[];
}

export type HedgeStepName = "borrow" | "sell" | "buyback" | "repay" | "withdraw";

/** What a step needs written down to be finished or checked later. Base-unit amounts are decimal strings. */
export interface HedgeStepData {
  owner: string;
  qtyBase?: string;
  /** Debt on this xStock before the borrow, in whole tokens - evidence of whether the borrow landed. */
  debtBefore?: number;
  priceUsd?: number;
  /** True when the unwind is closing the whole short, not part of it. */
  closeAll?: boolean;
}

export interface HedgeStep {
  id: number;
  step: HedgeStepName;
  status: "started" | "sent" | "confirmed" | "failed";
  signature: string | null;
  lastValidBlockHeight: number | null;
  data: HedgeStepData;
}

export function insertHedgeStep(hedgeId: number, step: HedgeStepName, data: HedgeStepData): number {
  const now = Date.now();
  const result = getDb()
    .prepare(`INSERT INTO hedge_steps (hedge_id, step, status, data, started_ts, updated_ts) VALUES (?, ?, 'started', ?, ?, ?)`)
    .run(hedgeId, step, JSON.stringify(data), now, now);
  return Number(result.lastInsertRowid);
}

export function markHedgeStepSent(id: number, signature: string, lastValidBlockHeight: number): void {
  getDb()
    .prepare(`UPDATE hedge_steps SET status = 'sent', signature = ?, last_valid_block_height = ?, updated_ts = ? WHERE id = ?`)
    .run(signature, lastValidBlockHeight, Date.now(), id);
}

export function settleHedgeStep(id: number, status: "confirmed" | "failed", error: string | null = null): void {
  getDb().prepare(`UPDATE hedge_steps SET status = ?, error = ?, updated_ts = ? WHERE id = ?`).run(status, error, Date.now(), id);
}

export function listHedgeSteps(hedgeId: number): HedgeStep[] {
  const rows = getDb()
    .prepare(
      `SELECT id, step, status, signature, last_valid_block_height AS lastValidBlockHeight, data
       FROM hedge_steps WHERE hedge_id = ? ORDER BY id ASC`
    )
    .all(hedgeId) as (Omit<HedgeStep, "data"> & { data: string })[];
  return rows.map((r) => ({ ...r, data: JSON.parse(r.data) as HedgeStepData }));
}

// A hedge that failed after its borrow went out still owes that money, so it counts towards the limits.
const FAILED_AFTER_BORROWING = `(status = 'failed' AND EXISTS (
  SELECT 1 FROM hedge_steps s WHERE s.hedge_id = hedge_ledger.id AND s.step = 'borrow' AND s.status IN ('sent', 'confirmed')))`;

/**
 * Failed hedges that may have left borrowed xStock in the wallet: borrowed but not sold, or bought back
 * but not repaid. Ones before the last completed open are over, because that open had to wait for them.
 */
export function listHalfFinishedHedges(): { xstockTicker: string; priceUsd: number }[] {
  return getDb()
    .prepare(
      `SELECT xstock_ticker AS xstockTicker, MAX(price_usd) AS priceUsd FROM hedge_ledger
       WHERE status = 'failed'
         AND EXISTS (SELECT 1 FROM hedge_steps s WHERE s.hedge_id = hedge_ledger.id AND s.step IN ('borrow', 'buyback') AND s.status IN ('sent', 'confirmed'))
         AND id > (SELECT COALESCE(MAX(id), 0) FROM hedge_ledger WHERE side = 'open' AND status = 'confirmed')
       GROUP BY xstock_ticker`
    )
    .all() as { xstockTicker: string; priceUsd: number }[];
}

/** Sum of confirmed, in-progress (or dry-run, so caps still mean something in demo mode) hedge USD notional in the trailing `windowMs`. */
export function getRollingHedgeUsd(windowMs: number, now = Date.now()): number {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(usd_amount), 0) AS total
       FROM hedge_ledger
       WHERE side = 'open' AND (status IN ('pending', 'confirmed', 'dry-run') OR ${FAILED_AFTER_BORROWING}) AND ts >= ?`
    )
    .get(now - windowMs) as { total: number };
  return row.total;
}

export function getLastHedgeTs(): number | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT MAX(ts) AS lastTs FROM hedge_ledger WHERE status IN ('pending', 'confirmed', 'dry-run') OR ${FAILED_AFTER_BORROWING}`)
    .get() as { lastTs: number | null };
  return row.lastTs;
}

export interface HedgeFill {
  side: "open" | "unwind";
  usdAmount: number;
  priceUsd: number;
  status: "confirmed" | "dry-run";
  triggeredBy: string | null;
}

/** Executed (or dry-run) hedges for one xStock with ts in [fromTs, toTs), oldest first. Failed attempts excluded. */
export function listHedgeFillsBetween(xstockTicker: string, fromTs: number, toTs: number): HedgeFill[] {
  const db = getDb();
  return db
    .prepare(
      `SELECT side, usd_amount AS usdAmount, price_usd AS priceUsd, status, triggered_by AS triggeredBy
       FROM hedge_ledger
       WHERE xstock_ticker = ? AND status IN ('confirmed', 'dry-run') AND ts >= ? AND ts < ?
       ORDER BY ts ASC, id ASC`
    )
    .all(xstockTicker, fromTs, toTs) as HedgeFill[];
}

export interface HedgeLogEntry {
  ts: number;
  xstockTicker: string;
  side: "open" | "unwind";
  usdAmount: number;
  priceUsd: number;
  status: string;
  txSignature: string | null;
  notes: string | null;
  triggeredBy: string | null;
}

/** Most recent hedge attempts, newest first - including failures, which the dashboard shows. */
export function listRecentHedges(limit: number): HedgeLogEntry[] {
  const db = getDb();
  return db
    .prepare(
      `SELECT ts, xstock_ticker AS xstockTicker, side, usd_amount AS usdAmount, price_usd AS priceUsd,
              status, tx_signature AS txSignature, notes, triggered_by AS triggeredBy
       FROM hedge_ledger ORDER BY ts DESC LIMIT ?`
    )
    .all(limit) as HedgeLogEntry[];
}

export interface LedgerRow extends HedgeLogEntry {
  status: "pending" | "confirmed" | "failed" | "dry-run";
  gapPctAtHedge: number | null;
  triggeredBy: string | null;
}

/** Every hedge trade, oldest first, for pairing opens with closes. */
export function listLedger(): LedgerRow[] {
  return getDb()
    .prepare(
      `SELECT ts, xstock_ticker AS xstockTicker, side, usd_amount AS usdAmount, price_usd AS priceUsd,
              gap_pct_at_hedge AS gapPctAtHedge, status, tx_signature AS txSignature, triggered_by AS triggeredBy, notes
       FROM hedge_ledger ORDER BY ts ASC, id ASC`
    )
    .all() as LedgerRow[];
}

/** xStock tickers with at least one executed or dry-run hedge. */
export function listHedgedTickers(): string[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT DISTINCT xstock_ticker AS ticker FROM hedge_ledger WHERE status IN ('confirmed', 'dry-run')`)
    .all() as { ticker: string }[];
  return rows.map((r) => r.ticker);
}

export function insertGapSnapshot(reading: {
  xstockTicker: string;
  livePrice: number;
  referenceClose: number;
  gapPct: number;
  marketOpen: boolean;
}): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO gap_snapshots (ts, xstock_ticker, live_price, reference_close, gap_pct, market_open, source)
     VALUES (?, ?, ?, ?, ?, ?, 'monitor')`
  ).run(Date.now(), reading.xstockTicker, reading.livePrice, reading.referenceClose, reading.gapPct, reading.marketOpen ? 1 : 0);
}

/**
 * Stores a historical tape fetched from DEX history, so a report can cover a window the
 * monitor wasn't running for. Marked 'backfill' to keep it distinguishable from live polls.
 */
export function insertBackfilledSnapshots(xstockTicker: string, referenceClose: number, points: PricePoint[]): number {
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO gap_snapshots (ts, xstock_ticker, live_price, reference_close, gap_pct, market_open, source)
     VALUES (?, ?, ?, ?, ?, 0, 'backfill')`
  );
  const insertAll = db.transaction((rows: PricePoint[]) => {
    for (const row of rows) {
      stmt.run(row.ts, xstockTicker, row.price, referenceClose, ((row.price - referenceClose) / referenceClose) * 100);
    }
  });
  insertAll(points);
  return points.length;
}

/** Recorded xStock prices for one ticker with ts in [fromTs, toTs), oldest first. */
export function listLivePricesBetween(xstockTicker: string, fromTs: number, toTs: number): { ts: number; livePrice: number }[] {
  const db = getDb();
  return db
    .prepare(
      `SELECT ts, live_price AS livePrice FROM gap_snapshots
       WHERE xstock_ticker = ? AND ts >= ? AND ts < ?
       ORDER BY ts ASC`
    )
    .all(xstockTicker, fromTs, toTs) as { ts: number; livePrice: number }[];
}

/** Raw key/value overrides for Settings fields, persisted across restarts. */
export function getSettingsOverrides(): Record<string, unknown> {
  const db = getDb();
  const rows = db.prepare(`SELECT key, value FROM settings_overrides`).all() as { key: string; value: string }[];
  const out: Record<string, unknown> = {};
  for (const row of rows) {
    out[row.key] = JSON.parse(row.value);
  }
  return out;
}

export function setSettingOverride(key: string, value: unknown): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO settings_overrides (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, JSON.stringify(value), Date.now());
}
