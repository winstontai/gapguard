import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { config } from "./config.js";

const WAIT_MS = 10_000;
let lock: Database.Database | null = null;

/**
 * Lets only one process work on a database at a time. Two would each run the background checks, so both
 * could hedge the same holding. The operating system lets go of the lock when the process ends, however
 * it ends. A host that starts the new version before stopping the old one gets a short wait.
 */
export function holdInstanceLock(waitMs = WAIT_MS): void {
  if (config.DATABASE_PATH === ":memory:" || lock) return;
  mkdirSync(dirname(config.DATABASE_PATH), { recursive: true });
  const file = new Database(`${config.DATABASE_PATH}.lock`, { timeout: waitMs });
  try {
    file.exec("BEGIN EXCLUSIVE");
  } catch {
    file.close();
    throw new Error(`Gap Guard is already running on ${config.DATABASE_PATH}. Stop that copy first.`);
  }
  lock = file;
}

export function releaseInstanceLock(): void {
  lock?.close();
  lock = null;
}
