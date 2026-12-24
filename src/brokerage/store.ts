import { getDb } from "../portfolio/db.js";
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
}

export type AccountUpdate = Omit<BrokerAccount, "uncovered" | "asOf" | "source"> & {
  /** Null when this account couldn't be read, which leaves its last known holdings in place. */
  positions: { covered: CoveredPosition[]; uncovered: UncoveredPosition[]; asOf: string | null } | null;
};

/**
 * Makes the stored accounts of one connection type match `updates`, all or nothing. Accounts missing
 * from the list were disconnected, so their holdings are dropped. Accounts from the other source and
 * holdings typed in by hand are never touched.
 */
export function saveAccounts(source: BrokerSource, updates: AccountUpdate[], now = Date.now()): void {
  const db = getDb();
  db.transaction(() => {
    const keep = new Set(updates.map((u) => u.id));
    for (const { id } of db.prepare(`SELECT id FROM brokerage_accounts WHERE source = ?`).all(source) as { id: string }[]) {
      if (keep.has(id)) continue;
      db.prepare(`UPDATE holdings SET removed_ts = ? WHERE account_id = ? AND removed_ts IS NULL`).run(now, id);
      db.prepare(`DELETE FROM brokerage_accounts WHERE id = ?`).run(id);
    }

    for (const u of updates) {
      db.prepare(
        `INSERT INTO brokerage_accounts (id, source, connection_id, label, status, message) VALUES (@id, @source, @connectionId, @label, @status, @message)
         ON CONFLICT(id) DO UPDATE SET connection_id = @connectionId, label = @label, status = @status, message = @message`
      ).run({ id: u.id, source, connectionId: u.connectionId, label: u.label, status: u.status, message: u.message });
      if (!u.positions) continue;

      db.prepare(`UPDATE brokerage_accounts SET as_of = ?, uncovered = ? WHERE id = ?`).run(
        u.positions.asOf,
        JSON.stringify(u.positions.uncovered),
        u.id
      );
      const current = new Map(
        (
          db.prepare(`SELECT id, ticker FROM holdings WHERE account_id = ? AND removed_ts IS NULL`).all(u.id) as {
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
          db.prepare(`INSERT INTO holdings (ticker, xstock_ticker, shares, added_ts, account_id) VALUES (?, ?, ?, ?, ?)`).run(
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
  })();
}

/** Marks every account of a source as needing a new sign-in, keeping its last known holdings. */
export function markSignInExpired(source: BrokerSource, message: string): void {
  getDb().prepare(`UPDATE brokerage_accounts SET status = 'reconnect', message = ? WHERE source = ?`).run(message, source);
}

export function listBrokerAccounts(): BrokerAccount[] {
  const rows = getDb()
    .prepare(
      `SELECT id, source, connection_id AS connectionId, label, status, message, as_of AS asOf, uncovered
       FROM brokerage_accounts ORDER BY label ASC`
    )
    .all() as (Omit<BrokerAccount, "uncovered"> & { uncovered: string })[];
  return rows.map((r) => ({ ...r, uncovered: JSON.parse(r.uncovered) as UncoveredPosition[] }));
}
