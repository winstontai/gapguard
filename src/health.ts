import { config } from "./config.js";
import { getDb } from "./portfolio/db.js";

/** A background loop this many checks behind is stuck, whatever the web page says. */
const MISSED_CHECKS = 10;
const LIMIT_MS = Math.max(10 * 60_000, MISSED_CHECKS * config.GAP_POLL_INTERVAL_SECONDS * 1000);

const lastBeat = new Map<string, number>();

/** Called by each background loop when a pass finishes. */
export function beat(loop: string, now = Date.now()): void {
  lastBeat.set(loop, now);
}

/** For the host to decide whether to restart the app: the database answers and no loop has stalled. */
export function isHealthy(now = Date.now()): boolean {
  try {
    getDb().prepare(`SELECT 1 FROM users LIMIT 1`).get();
  } catch {
    return false;
  }
  return [...lastBeat.values()].every((at) => now - at < LIMIT_MS);
}
