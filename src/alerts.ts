import { getDb } from "./portfolio/db.js";
import { sendTelegram } from "./telegram/bot.js";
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
 * Telegram should have had it and didn't. A caller that then tries again passes the same `retryKey` each time.
 */
export async function notifyUser(message: string, retryKey?: string): Promise<boolean> {
  const db = getDb();
  const userId = currentUserId();
  const key = `${userId} ${retryKey}`;
  const known = retryKey === undefined ? undefined : undelivered.get(key);
  const updated = known !== undefined && db.prepare(`UPDATE alerts SET ts = ?, text = ? WHERE id = ?`).run(Date.now(), plainText(message), known).changes === 1;
  const id = updated ? known : Number(db.prepare(`INSERT INTO alerts (user_id, ts, text) VALUES (?, ?, ?)`).run(userId, Date.now(), plainText(message)).lastInsertRowid);
  db.prepare(`DELETE FROM alerts WHERE user_id = ? AND id <= (SELECT id FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`).run(userId, userId, KEPT);
  const delivered = await sendTelegram(userId, message);
  if (delivered) undelivered.delete(key);
  else if (retryKey !== undefined) undelivered.set(key, id);
  return delivered;
}

export function listAlerts(limit = 50): Alert[] {
  return getDb().prepare(`SELECT id, ts, text FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT ?`).all(currentUserId(), limit) as Alert[];
}
