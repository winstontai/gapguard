import { getDb } from "../portfolio/db.js";
import { currentUserId } from "../users/context.js";

/** Long enough that no closed session still needs them. */
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/** Whether the current user was already told this about the closed session that ends at `reopenTs`. */
export function wasNoticed(reopenTs: number, notice: string): boolean {
  return getDb().prepare(`SELECT 1 FROM sent_notices WHERE user_id = ? AND reopen_ts = ? AND notice = ?`).get(currentUserId(), reopenTs, notice) !== undefined;
}

export function markNoticed(reopenTs: number, notice: string): void {
  const db = getDb();
  db.prepare(`INSERT OR IGNORE INTO sent_notices (user_id, reopen_ts, notice, sent_ts) VALUES (?, ?, ?, ?)`).run(currentUserId(), reopenTs, notice, Date.now());
  db.prepare(`DELETE FROM sent_notices WHERE user_id = ? AND reopen_ts < ?`).run(currentUserId(), reopenTs - KEPT_MS);
}
