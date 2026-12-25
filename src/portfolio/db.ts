import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { PricePoint } from "../market/reconcileMath.js";
import { currentUserId } from "../users/context.js";
import { migrate } from "./migrate.js";

let cachedDb: Database.Database | null = null;

export function getDb(): Database.Database {
  if (cachedDb) return cachedDb;

  const path = config.DATABASE_PATH;
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  // Holdings and hedges are nobody else's business. SQLite gives its side files the same permissions.
  if (existsSync(path)) chmodSync(path, 0o600);
  db.pragma("journal_mode = WAL");
  // WAL defaults to NORMAL here, which can lose the last commits on power loss. A hedge step has to
  // be on disk before its transaction is sent.
  db.pragma("synchronous = FULL");
  const applied = migrate(db, () => {
    const copy = `${path}.before-upgrade-${Date.now()}`;
    db.prepare(`VACUUM INTO ?`).run(copy);
    chmodSync(copy, 0o600);
    logger.info({ copy }, "copied the database before upgrading it");
  });
  if (applied.length > 0) logger.info({ applied }, "database is up to date");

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

/** Every holding costs work on every check and page load, so nobody gets to add them without end. */
const MAX_HOLDINGS = 200;
const MAX_SHARES = 1e9;

/** A holding can't be added, with a message meant for the person adding it. */
export class HoldingError extends Error {}

export function addHolding(ticker: string, xstockTicker: string, shares: number): number {
  const db = getDb();
  if (!(shares > 0 && shares <= MAX_SHARES)) throw new HoldingError("The number of shares must be above 0 and at most a billion.");
  const count = db.prepare(`SELECT COUNT(*) FROM holdings WHERE user_id = ? AND account_id IS NULL AND removed_ts IS NULL`).pluck().get(currentUserId()) as number;
  if (count >= MAX_HOLDINGS) throw new HoldingError(`You can add up to ${MAX_HOLDINGS} holdings by hand. Remove one first.`);
  const stmt = db.prepare(`INSERT INTO holdings (user_id, ticker, xstock_ticker, shares, added_ts) VALUES (?, ?, ?, ?, ?)`);
  const result = stmt.run(currentUserId(), ticker.toUpperCase(), xstockTicker.toUpperCase(), shares, Date.now());
  return Number(result.lastInsertRowid);
}

export function listHoldings(): Holding[] {
  const db = getDb();
  return db
    .prepare(
      `SELECT h.id, h.ticker, h.xstock_ticker AS xstockTicker, h.shares, h.added_ts AS addedTs, a.label AS account
       FROM holdings h LEFT JOIN brokerage_accounts a ON a.user_id = h.user_id AND a.id = h.account_id
       WHERE h.user_id = ? AND h.removed_ts IS NULL ORDER BY h.added_ts ASC, h.id ASC`
    )
    .all(currentUserId()) as Holding[];
}

/** Every xStock somebody holds, for recording prices once for everyone. */
export function listAllHeldTickers(): string[] {
  return getDb().prepare(`SELECT DISTINCT xstock_ticker FROM holdings WHERE removed_ts IS NULL ORDER BY xstock_ticker`).pluck().all() as string[];
}

/** Removes a holding entered by hand. Brokerage holdings follow the account, so they would only come back. */
export function removeHolding(id: number): boolean {
  const db = getDb();
  const result = db.prepare(`UPDATE holdings SET removed_ts = ? WHERE id = ? AND user_id = ? AND account_id IS NULL AND removed_ts IS NULL`).run(Date.now(), id, currentUserId());
  return result.changes > 0;
}

/** Removes every holding entered by hand, leaving brokerage ones. */
export function clearHoldings(): number {
  const db = getDb();
  const result = db.prepare(`UPDATE holdings SET removed_ts = ? WHERE user_id = ? AND account_id IS NULL AND removed_ts IS NULL`).run(Date.now(), currentUserId());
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
  /** The wallet a live hedge is paid from. */
  walletAddress?: string;
}

export function insertHedge(entry: HedgeEntry): number {
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO hedge_ledger (user_id, ts, xstock_ticker, mint, side, usd_amount, price_usd, gap_pct_at_hedge, tx_signature, status, triggered_by, notes, wallet_address)
     VALUES (@userId, @ts, @xstockTicker, @mint, @side, @usdAmount, @priceUsd, @gapPctAtHedge, @txSignature, @status, @triggeredBy, @notes, @walletAddress)`
  );
  const result = stmt.run({ walletAddress: null, ...entry, userId: currentUserId() });
  return Number(result.lastInsertRowid);
}

/** Every wallet a live hedge was paid from, most recent first. */
export function listHedgeWallets(): string[] {
  return getDb()
    .prepare(`SELECT wallet_address FROM hedge_ledger WHERE user_id = ? AND wallet_address IS NOT NULL GROUP BY wallet_address ORDER BY MAX(id) DESC`)
    .pluck()
    .all(currentUserId()) as string[];
}

/** Settles a hedge that was recorded as pending when it started. */
export function finishHedge(
  id: number,
  result: { status: "confirmed" | "failed"; usdAmount: number; priceUsd: number; txSignature: string | null; notes: string }
): void {
  getDb()
    .prepare(
      `UPDATE hedge_ledger SET status = @status, usd_amount = @usdAmount, price_usd = @priceUsd,
              tx_signature = @txSignature, notes = @notes WHERE id = @id AND user_id = @userId`
    )
    .run({ ...result, id, userId: currentUserId() });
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
       FROM hedge_ledger WHERE user_id = ? AND status = 'pending' ORDER BY id ASC`
    )
    .all(currentUserId()) as PendingHedge[];
}

export type HedgeStepName = "borrow" | "sell" | "buyback" | "repay" | "withdraw";

/** What a step needs written down to be finished or checked later. Base-unit amounts are decimal strings. */
export interface HedgeStepData {
  owner: string;
  qtyBase?: string;
  /** Debt on this xStock before the borrow, in whole tokens - evidence of whether the borrow landed. */
  debtBefore?: number;
  /** Per share, like every recorded price. */
  priceUsd?: number;
  /** Shares one raw token stood for. Missing means one. */
  shares?: number;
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

// A step belongs to whoever the hedge belongs to.
const OWN_STEP = `hedge_id IN (SELECT id FROM hedge_ledger WHERE user_id = ?)`;

export function insertHedgeStep(hedgeId: number, step: HedgeStepName, data: HedgeStepData): number {
  const now = Date.now();
  const result = getDb()
    .prepare(`INSERT INTO hedge_steps (hedge_id, step, status, data, started_ts, updated_ts)
              SELECT id, ?, 'started', ?, ?, ? FROM hedge_ledger WHERE id = ? AND user_id = ?`)
    .run(step, JSON.stringify(data), now, now, hedgeId, currentUserId());
  if (result.changes !== 1) throw new Error(`hedge ${hedgeId} doesn't exist`);
  return Number(result.lastInsertRowid);
}

export function markHedgeStepSent(id: number, signature: string, lastValidBlockHeight: number): void {
  getDb()
    .prepare(`UPDATE hedge_steps SET status = 'sent', signature = ?, last_valid_block_height = ?, updated_ts = ? WHERE id = ? AND ${OWN_STEP}`)
    .run(signature, lastValidBlockHeight, Date.now(), id, currentUserId());
}

export function settleHedgeStep(id: number, status: "confirmed" | "failed", error: string | null = null): void {
  getDb().prepare(`UPDATE hedge_steps SET status = ?, error = ?, updated_ts = ? WHERE id = ? AND ${OWN_STEP}`).run(status, error, Date.now(), id, currentUserId());
}

export function listHedgeSteps(hedgeId: number): HedgeStep[] {
  const rows = getDb()
    .prepare(
      `SELECT id, step, status, signature, last_valid_block_height AS lastValidBlockHeight, data
       FROM hedge_steps WHERE hedge_id = ? AND ${OWN_STEP} ORDER BY id ASC`
    )
    .all(hedgeId, currentUserId()) as (Omit<HedgeStep, "data"> & { data: string })[];
  return rows.map((r) => ({ ...r, data: JSON.parse(r.data) as HedgeStepData }));
}

// Under a cent. Rounding to whole base units can leave this much on paper after a loan is repaid.
export const LOAN_DUST = 1_000n;

export interface OpenedLoan {
  /** Borrowed and not repaid. */
  left: bigint;
  /** Everything borrowed since nothing was owed, which is what the interest was charged on. */
  borrowed: bigint;
}

/**
 * What Afterbell borrowed in this wallet and hasn't repaid, per xStock ticker in base units, without interest.
 * A wallet can also hold loans its owner took out elsewhere, and those aren't ours to close.
 */
export function listOpenedLoans(walletAddress: string): Map<string, OpenedLoan> {
  const steps = getDb()
    .prepare(
      `SELECT h.xstock_ticker AS ticker, s.step, s.data FROM hedge_steps s JOIN hedge_ledger h ON h.id = s.hedge_id
       WHERE h.user_id = ? AND h.wallet_address = ?
         AND ((s.step = 'borrow' AND s.status IN ('sent', 'confirmed')) OR (s.step = 'repay' AND s.status = 'confirmed'))
       ORDER BY s.id`
    )
    .all(currentUserId(), walletAddress) as { ticker: string; step: string; data: string }[];
  const loans = new Map<string, OpenedLoan>();
  for (const { ticker, step, data } of steps) {
    const { qtyBase = "0", closeAll } = JSON.parse(data) as HedgeStepData;
    const loan = loans.get(ticker) ?? { left: 0n, borrowed: 0n };
    const qty = BigInt(qtyBase);
    const left = step === "borrow" ? loan.left + qty : closeAll ? 0n : loan.left - qty;
    if (left > LOAN_DUST) loans.set(ticker, { left, borrowed: step === "borrow" ? loan.borrowed + qty : loan.borrowed });
    else loans.delete(ticker);
  }
  return loans;
}

/** Whether a hedge ever got as far as putting security up from this wallet. One that was refused doesn't count. */
export function hasHedgedFrom(walletAddress: string): boolean {
  const found = getDb()
    .prepare(
      `SELECT 1 FROM hedge_steps s JOIN hedge_ledger h ON h.id = s.hedge_id
       WHERE h.user_id = ? AND h.wallet_address = ? AND s.step = 'borrow' AND s.status IN ('sent', 'confirmed') LIMIT 1`
    )
    .get(currentUserId(), walletAddress);
  return found !== undefined;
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
       WHERE user_id = @userId AND status = 'failed'
         AND EXISTS (SELECT 1 FROM hedge_steps s WHERE s.hedge_id = hedge_ledger.id AND s.step IN ('borrow', 'buyback') AND s.status IN ('sent', 'confirmed'))
         AND id > (SELECT COALESCE(MAX(id), 0) FROM hedge_ledger WHERE user_id = @userId AND side = 'open' AND status = 'confirmed')
       GROUP BY xstock_ticker`
    )
    .all({ userId: currentUserId() }) as { xstockTicker: string; priceUsd: number }[];
}

/** Sum of confirmed, in-progress (or dry-run, so caps still mean something in demo mode) hedge USD notional in the trailing `windowMs`. */
export function getRollingHedgeUsd(windowMs: number, now = Date.now()): number {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(usd_amount), 0) AS total
       FROM hedge_ledger
       WHERE user_id = ? AND side = 'open' AND (status IN ('pending', 'confirmed', 'dry-run') OR ${FAILED_AFTER_BORROWING}) AND ts >= ?`
    )
    .get(currentUserId(), now - windowMs) as { total: number };
  return row.total;
}

export function getLastHedgeTs(): number | null {
  const db = getDb();
  const row = db
    .prepare(`SELECT MAX(ts) AS lastTs FROM hedge_ledger WHERE user_id = ? AND (status IN ('pending', 'confirmed', 'dry-run') OR ${FAILED_AFTER_BORROWING})`)
    .get(currentUserId()) as { lastTs: number | null };
  return row.lastTs;
}

export interface HedgeFill {
  ts: number;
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
      `SELECT ts, side, usd_amount AS usdAmount, price_usd AS priceUsd, status, triggered_by AS triggeredBy
       FROM hedge_ledger
       WHERE user_id = ? AND xstock_ticker = ? AND status IN ('confirmed', 'dry-run') AND ts >= ? AND ts < ?
       ORDER BY ts ASC, id ASC`
    )
    .all(currentUserId(), xstockTicker, fromTs, toTs) as HedgeFill[];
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
       FROM hedge_ledger WHERE user_id = ? ORDER BY ts DESC LIMIT ?`
    )
    .all(currentUserId(), limit) as HedgeLogEntry[];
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
       FROM hedge_ledger WHERE user_id = ? ORDER BY ts ASC, id ASC`
    )
    .all(currentUserId()) as LedgerRow[];
}

/** xStock tickers with at least one executed or dry-run hedge. */
export function listHedgedTickers(): string[] {
  const db = getDb();
  const rows = db
    .prepare(`SELECT DISTINCT xstock_ticker AS ticker FROM hedge_ledger WHERE user_id = ? AND status IN ('confirmed', 'dry-run')`)
    .all(currentUserId()) as { ticker: string }[];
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
  const rows = db.prepare(`SELECT key, value FROM settings_overrides WHERE user_id = ?`).all(currentUserId()) as { key: string; value: string }[];
  const out: Record<string, unknown> = {};
  for (const row of rows) {
    out[row.key] = JSON.parse(row.value);
  }
  return out;
}

export function setSettingOverride(key: string, value: unknown): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO settings_overrides (user_id, key, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(currentUserId(), key, JSON.stringify(value), Date.now());
}
