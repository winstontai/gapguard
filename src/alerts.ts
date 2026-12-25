import { getDb } from "./portfolio/db.js";
import { tryTelegram } from "./telegram/bot.js";
import { currentUserId } from "./users/context.js";

const KEPT = 200;

export interface Alert {
  id: number;
  ts: number;
  text: string;
}

/** Messages are written for Telegram. On the page they lose the markup and the lines that only offer a bot command. */
export function plainText(message: string): string {
  return message
    .split("\n")
    .filter((line) => !line.startsWith("/"))
    .join("\n")
    .replace(/(?<!\\)\*/g, "")
    .replace(/\\([_*`[])/g, "$1")
    .trim();
}

/** Alerts that Telegram hasn't had yet, by user and retry key, so that trying again updates the one on the dashboard. */
const undelivered = new Map<string, number>();

/**
 * Tells the current user something: always on their dashboard, and on Telegram if they linked it. False if
 * Telegram should have had it and didn't, and trying again may help. A caller that does passes the same `retryKey`
 * each time. The dashboard keeps the time of the first try unless the text has changed.
 */
export async function notifyUser(message: string, retryKey?: string): Promise<boolean> {
  const db = getDb();
  const userId = currentUserId();
  const key = `${userId} ${retryKey}`;
  const known = retryKey === undefined ? undefined : undelivered.get(key);
  const updated = known !== undefined && db.prepare(`UPDATE alerts SET ts = CASE WHEN text = @text THEN ts ELSE @now END, text = @text WHERE id = @id`).run({ now: Date.now(), text: plainText(message), id: known }).changes === 1;
  const id = updated ? known : Number(db.prepare(`INSERT INTO alerts (user_id, ts, text) VALUES (?, ?, ?)`).run(userId, Date.now(), plainText(message)).lastInsertRowid);
  db.prepare(`DELETE FROM alerts WHERE user_id = ? AND id <= (SELECT id FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`).run(userId, userId, KEPT);
  const delivered = (await tryTelegram(userId, message)) !== "failed";
  if (delivered) undelivered.delete(key);
  else if (retryKey !== undefined) undelivered.set(key, id);
  return delivered;
}

/** For a message that is given up on. The next one with this key is then a new entry on the dashboard, with its own time. */
export function forgetAlert(retryKey: string): void {
  undelivered.delete(`${currentUserId()} ${retryKey}`);
}

export function listAlerts(limit = 50): Alert[] {
  return getDb().prepare(`SELECT id, ts, text FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT ?`).all(currentUserId(), limit) as Alert[];
}
