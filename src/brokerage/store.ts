import { getDb } from "../portfolio/db.js";
import { currentUserId } from "../users/context.js";
import type { CoveredPosition, UncoveredPosition } from "./classify.js";

/** Which connection an account came through. */
export type BrokerSource = "snaptrade" | "moomoo";

export interface BrokerAccount {
  source: BrokerSource;
  id: string;
  connectionId: string;
  /** e.g. "Fidelity ****1234" */
  label: string;
  /** ok = up to date, reconnect = broker sign-in expired, pending = first sync still running, error = last read failed */
  status: "ok" | "reconnect" | "pending" | "error";
  message: string | null;
  /** When the broker data was read. */
  asOf: string | null;
  uncovered: UncoveredPosition[];
  /** The broker's last list didn't have this account, so what's shown is only what was last known. */
  missing: boolean;
}

export type AccountUpdate = Omit<BrokerAccount, "uncovered" | "asOf" | "source" | "missing"> & {
  /** Null when this account couldn't be read, which leaves its last known holdings in place. */
  positions: { covered: CoveredPosition[]; uncovered: UncoveredPosition[]; asOf: string | null } | null;
};

const MISSING_MESSAGE = "The broker's list came back without this account, so these holdings may be out of date. If you disconnected it, remove it here.";

function dropAccount(id: string, now: number): void {
  const db = getDb();
  const userId = currentUserId();
  db.prepare(`UPDATE holdings SET removed_ts = ? WHERE user_id = ? AND account_id = ? AND removed_ts IS NULL`).run(now, userId, id);
  db.prepare(`DELETE FROM brokerage_accounts WHERE user_id = ? AND id = ?`).run(userId, id);
}

/**
 * Applies what one connection type reported, all or nothing. Brokers leave accounts out of their list when
 * they have a problem, so an account missing from `updates` keeps its last known holdings and is marked as
 * missing, unless `isGone` says there is proof that it was disconnected. Accounts from the other source and
 * holdings typed in by hand are never touched. Returns every missing account, and which of them are new.
 */
export function saveAccounts(
  source: BrokerSource,
  updates: AccountUpdate[],
  isGone: (account: { id: string; connectionId: string }) => boolean = () => false,
  now = Date.now()
): { missing: number; newlyMissing: string[] } {
  const db = getDb();
  const userId = currentUserId();
  return db.transaction(() => {
    const listed = new Set(updates.map((u) => u.id));
    let missing = 0;
    const newlyMissing: string[] = [];
    const stored = db
      .prepare(`SELECT id, connection_id AS connectionId, label, missing_ts AS missingTs FROM brokerage_accounts WHERE user_id = ? AND source = ?`)
      .all(userId, source) as { id: string; connectionId: string; label: string; missingTs: number | null }[];
    for (const account of stored) {
      if (listed.has(account.id)) continue;
      if (isGone(account)) {
        dropAccount(account.id, now);
        continue;
      }
      missing++;
      if (account.missingTs === null) newlyMissing.push(account.label);
      db.prepare(`UPDATE brokerage_accounts SET status = 'error', message = ?, missing_ts = COALESCE(missing_ts, ?) WHERE user_id = ? AND id = ?`).run(
        MISSING_MESSAGE,
        now,
        userId,
        account.id
      );
    }

    for (const u of updates) {
      db.prepare(
        `INSERT INTO brokerage_accounts (user_id, id, source, connection_id, label, status, message) VALUES (@userId, @id, @source, @connectionId, @label, @status, @message)
         ON CONFLICT(user_id, id) DO UPDATE SET connection_id = @connectionId, label = @label, status = @status, message = @message, missing_ts = NULL`
      ).run({ userId, id: u.id, source, connectionId: u.connectionId, label: u.label, status: u.status, message: u.message });
      if (!u.positions) continue;

      db.prepare(`UPDATE brokerage_accounts SET as_of = ?, uncovered = ? WHERE user_id = ? AND id = ?`).run(
        u.positions.asOf,
        JSON.stringify(u.positions.uncovered),
        userId,
        u.id
      );
      const current = new Map(
        (
          db.prepare(`SELECT id, ticker FROM holdings WHERE user_id = ? AND account_id = ? AND removed_ts IS NULL`).all(userId, u.id) as {
            id: number;
            ticker: string;
          }[]
        ).map((row) => [row.ticker, row.id])
      );
      for (const p of u.positions.covered) {
        const existing = current.get(p.ticker);
        current.delete(p.ticker);
        if (existing !== undefined) {
          db.prepare(`UPDATE holdings SET shares = ?, xstock_ticker = ? WHERE id = ?`).run(p.shares, p.xstockTicker, existing);
        } else {
          db.prepare(`INSERT INTO holdings (user_id, ticker, xstock_ticker, shares, added_ts, account_id) VALUES (?, ?, ?, ?, ?, ?)`).run(
            userId,
            p.ticker,
            p.xstockTicker,
            p.shares,
            now,
            u.id
          );
        }
      }
      for (const soldId of current.values()) db.prepare(`UPDATE holdings SET removed_ts = ? WHERE id = ?`).run(now, soldId);
    }
    return { missing, newlyMissing };
  })();
}

/** Drops every account of a source, with its holdings, because the user disconnected it. */
export function removeAccounts(source: BrokerSource, now = Date.now()): void {
  const db = getDb();
  db.transaction(() => {
    const ids = db.prepare(`SELECT id FROM brokerage_accounts WHERE user_id = ? AND source = ?`).pluck().all(currentUserId(), source) as string[];
    for (const id of ids) dropAccount(id, now);
  })();
}

/** Drops one missing account at the user's request. False if there is none: a listed one would only come back. */
export function removeMissingAccount(id: string, now = Date.now()): boolean {
  const db = getDb();
  return db.transaction(() => {
    if (!db.prepare(`SELECT 1 FROM brokerage_accounts WHERE user_id = ? AND id = ? AND missing_ts IS NOT NULL`).get(currentUserId(), id)) return false;
    dropAccount(id, now);
    return true;
  })();
}

/** Marks every account of a source as needing a new sign-in, keeping its last known holdings. */
export function markSignInExpired(source: BrokerSource, message: string): void {
  getDb().prepare(`UPDATE brokerage_accounts SET status = 'reconnect', message = ? WHERE user_id = ? AND source = ?`).run(message, currentUserId(), source);
}

export function listBrokerAccounts(): BrokerAccount[] {
  const rows = getDb()
    .prepare(
      `SELECT id, source, connection_id AS connectionId, label, status, message, as_of AS asOf, uncovered, missing_ts IS NOT NULL AS missing
       FROM brokerage_accounts WHERE user_id = ? ORDER BY label ASC`
    )
    .all(currentUserId()) as (Omit<BrokerAccount, "uncovered" | "missing"> & { uncovered: string; missing: number })[];
  return rows.map((r) => ({ ...r, missing: r.missing === 1, uncovered: JSON.parse(r.uncovered) as UncoveredPosition[] }));
}
