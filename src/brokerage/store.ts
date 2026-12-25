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
  /** The user may remove it: it's missing, or it reports no positions and that isn't confirmed yet. */
  removable: boolean;
}

export type AccountUpdate = Omit<BrokerAccount, "uncovered" | "asOf" | "source" | "missing" | "removable"> & {
  /** Null when this account couldn't be read, which leaves its last known holdings in place. */
  positions: { covered: CoveredPosition[]; uncovered: UncoveredPosition[]; asOf: string | null } | null;
};

const MISSING_MESSAGE = "The broker's list came back without this account, so these holdings may be out of date. If you disconnected it, remove it here.";
const TWICE_MESSAGE = "The broker's list came back without this account, and another one holds the same stocks. If they are the same account, its shares count twice until you remove this one.";
const REPLACED_MESSAGE = "This account was connected again, and the new connection hasn't loaded yet. The last known holdings stay until it has.";
const ZERO_MESSAGE = "The broker reports no holdings in this account any more. The last known ones stay until a later update confirms it.";

// Two reads close together can both hit the same fault, and some brokers stamp every read with the current time.
const ZERO_CONFIRM_MS = 30 * 60_000;

/** An account whose shares stopped being watched, or might be counted twice. */
export interface AccountChange {
  label: string;
  /** e.g. "10 AAPL" */
  shares: string[];
}

export interface SaveResult {
  /** Accounts the broker didn't list, whose last known holdings were kept. */
  missing: number;
  /** Listed accounts that reported no positions, which isn't confirmed yet. */
  unconfirmedZero: number;
  /** Everything below is only what changed in this save, so that each thing is told once. */
  newlyMissing: string[];
  newlyTwice: string[];
  disconnected: AccountChange[];
  emptied: AccountChange[];
}

interface StoredAccount {
  id: string;
  connectionId: string;
  label: string;
  missingTs: number | null;
  zeroAsOf: string | null;
  firstSeenTs: number | null;
  countedTwice: number;
}

function heldIn(accountId: string): { id: number; ticker: string; shares: number }[] {
  return getDb()
    .prepare(`SELECT id, ticker, shares FROM holdings WHERE user_id = ? AND account_id = ? AND removed_ts IS NULL ORDER BY ticker`)
    .all(currentUserId(), accountId) as { id: number; ticker: string; shares: number }[];
}
const describeShares = (accountId: string) => heldIn(accountId).map((h) => `${h.shares} ${h.ticker}`);

/** Same broker and same visible account number. Without a number, the label says nothing. */
const sameNumber = (a: string, b: string) => a === b && /\d/.test(a);

function dropAccount(id: string, now: number): void {
  const db = getDb();
  const userId = currentUserId();
  db.prepare(`UPDATE holdings SET removed_ts = ? WHERE user_id = ? AND account_id = ? AND removed_ts IS NULL`).run(now, userId, id);
  db.prepare(`DELETE FROM brokerage_accounts WHERE user_id = ? AND id = ?`).run(userId, id);
}

/**
 * Applies what one connection type reported, all or nothing. Brokers leave accounts out of their list when
 * they have a problem, so an account missing from `updates` keeps its last known holdings and is marked as
 * missing, unless `isGone` says there is proof that it was disconnected. An account that suddenly reports no
 * positions keeps them too, until a later report says the same. Accounts from the other source and holdings
 * typed in by hand are never touched.
 */
export function saveAccounts(
  source: BrokerSource,
  updates: AccountUpdate[],
  isGone: (account: { id: string; connectionId: string }) => boolean = () => false,
  now = Date.now()
): SaveResult {
  const db = getDb();
  const userId = currentUserId();
  return db.transaction(() => {
    const listed = new Set(updates.map((u) => u.id));
    const result: SaveResult = { missing: 0, unconfirmedZero: 0, newlyMissing: [], newlyTwice: [], disconnected: [], emptied: [] };
    const readStored = () =>
      db
        .prepare(
          `SELECT id, connection_id AS connectionId, label, missing_ts AS missingTs, zero_as_of AS zeroAsOf, first_seen_ts AS firstSeenTs, counted_twice AS countedTwice
           FROM brokerage_accounts WHERE user_id = ? AND source = ?`
        )
        .all(userId, source) as StoredAccount[];
    const before = new Map(readStored().map((a) => [a.id, a]));
    const awaitingReplacement = new Set<string>();
    for (const account of before.values()) {
      if (listed.has(account.id) || !isGone(account)) continue;
      const shares = describeShares(account.id);
      if (shares.length > 0) {
        // Connecting the same account again replaces it, but only once the new one has loaded are its shares watched.
        const replacements = updates.filter((u) => sameNumber(u.label, account.label));
        const hasLoaded = replacements.some((u) => (u.positions ? u.positions.covered.length + u.positions.uncovered.length > 0 : heldIn(u.id).length > 0));
        if (!hasLoaded && replacements.some((u) => u.positions === null)) {
          awaitingReplacement.add(account.id);
          continue;
        }
        if (!hasLoaded) result.disconnected.push({ label: account.label, shares });
      }
      dropAccount(account.id, now);
    }

    for (const u of updates) {
      db.prepare(
        `INSERT INTO brokerage_accounts (user_id, id, source, connection_id, label, status, message, first_seen_ts) VALUES (@userId, @id, @source, @connectionId, @label, @status, @message, @now)
         ON CONFLICT(user_id, id) DO UPDATE SET connection_id = @connectionId, label = @label, status = @status, message = @message, missing_ts = NULL, counted_twice = 0`
      ).run({ userId, id: u.id, source, connectionId: u.connectionId, label: u.label, status: u.status, message: u.message, now });
      if (!u.positions) continue;

      const held = heldIn(u.id);
      if (held.length > 0 && u.positions.covered.length === 0 && u.positions.uncovered.length === 0) {
        const { asOf } = u.positions;
        const firstZero = before.get(u.id)?.zeroAsOf ?? null;
        // False without a broker time on both reads: then nothing shows that the second one is newer.
        const confirmed = firstZero !== null && asOf !== null && Date.parse(asOf) - Date.parse(firstZero) >= ZERO_CONFIRM_MS;
        if (!confirmed) {
          result.unconfirmedZero++;
          db.prepare(`UPDATE brokerage_accounts SET zero_as_of = ? WHERE user_id = ? AND id = ?`).run(firstZero || (asOf ?? ""), userId, u.id);
          // An expired sign-in already marks the holdings as out of date, and says what to do about it.
          if (u.status === "ok") db.prepare(`UPDATE brokerage_accounts SET status = 'error', message = ? WHERE user_id = ? AND id = ?`).run(ZERO_MESSAGE, userId, u.id);
          continue;
        }
        result.emptied.push({ label: u.label, shares: describeShares(u.id) });
      }

      db.prepare(`UPDATE brokerage_accounts SET as_of = ?, uncovered = ?, zero_as_of = NULL WHERE user_id = ? AND id = ?`).run(
        u.positions.asOf,
        JSON.stringify(u.positions.uncovered),
        userId,
        u.id
      );
      const current = new Map(held.map((h) => [h.ticker, h.id]));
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

    // Last, because it compares missing accounts with what the listed ones hold now.
    const after = readStored();
    for (const account of after) {
      if (listed.has(account.id)) continue;
      const missingSince = account.missingTs ?? now;
      const tickers = new Set(heldIn(account.id).map((h) => h.ticker));
      const twice = after.some(
        (other) =>
          listed.has(other.id) &&
          (sameNumber(other.label, account.label) || (other.connectionId === account.connectionId && other.firstSeenTs !== null && other.firstSeenTs >= missingSince)) &&
          heldIn(other.id).some((h) => tickers.has(h.ticker))
      );
      result.missing++;
      // The user has just connected it again, so there is nothing to ask of them.
      const replaced = awaitingReplacement.has(account.id);
      if (account.missingTs === null && !replaced) result.newlyMissing.push(account.label);
      if (twice && !account.countedTwice) result.newlyTwice.push(account.label);
      db.prepare(`UPDATE brokerage_accounts SET status = 'error', message = ?, missing_ts = ?, counted_twice = ? WHERE user_id = ? AND id = ?`).run(
        twice ? TWICE_MESSAGE : replaced ? REPLACED_MESSAGE : MISSING_MESSAGE,
        missingSince,
        twice ? 1 : 0,
        userId,
        account.id
      );
    }
    return result;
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

/** Drops one account at the user's request. False unless its holdings are in doubt: any other would only come back. */
export function removeDoubtfulAccount(id: string, now = Date.now()): boolean {
  const db = getDb();
  return db.transaction(() => {
    if (!db.prepare(`SELECT 1 FROM brokerage_accounts WHERE user_id = ? AND id = ? AND (missing_ts IS NOT NULL OR zero_as_of IS NOT NULL)`).get(currentUserId(), id)) return false;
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
      `SELECT id, source, connection_id AS connectionId, label, status, message, as_of AS asOf, uncovered, missing_ts IS NOT NULL AS missing,
              (missing_ts IS NOT NULL OR zero_as_of IS NOT NULL) AS removable
       FROM brokerage_accounts WHERE user_id = ? ORDER BY label ASC`
    )
    .all(currentUserId()) as (Omit<BrokerAccount, "uncovered" | "missing" | "removable"> & { uncovered: string; missing: number; removable: number })[];
  return rows.map((r) => ({ ...r, missing: r.missing === 1, removable: r.removable === 1, uncovered: JSON.parse(r.uncovered) as UncoveredPosition[] }));
}
