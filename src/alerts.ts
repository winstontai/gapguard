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

/** Tells the current user something: always on their dashboard, and on Telegram if they linked it. False if Telegram should have had it and didn't. */
export async function notifyUser(message: string): Promise<boolean> {
  const db = getDb();
  const userId = currentUserId();
  db.prepare(`INSERT INTO alerts (user_id, ts, text) VALUES (?, ?, ?)`).run(userId, Date.now(), plainText(message));
  db.prepare(`DELETE FROM alerts WHERE user_id = ? AND id <= (SELECT id FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`).run(userId, userId, KEPT);
  return sendTelegram(userId, message);
}

export function listAlerts(limit = 50): Alert[] {
  return getDb().prepare(`SELECT id, ts, text FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT ?`).all(currentUserId(), limit) as Alert[];
}
