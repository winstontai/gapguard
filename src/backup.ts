import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { config } from "./config.js";
import { holdInstanceLock } from "./instanceLock.js";
import { logger } from "./logger.js";
import { getDb } from "./portfolio/db.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long copies from upgrades and restores stay when daily backups are off. */
const COPIES_KEPT_DAYS = 14;
const NAME = /^gapguard-[\dTZ-]+\.sqlite$/;

export const backupDir = (): string => config.BACKUP_DIR || join(dirname(config.DATABASE_PATH), "backups");

/** Oldest first: the names sort by time. */
function listBackups(): string[] {
  return existsSync(backupDir()) ? readdirSync(backupDir()).filter((name) => NAME.test(name)).sort() : [];
}

/** Copies the database while it is in use, and drops the oldest copies past BACKUPS_KEPT. */
export async function backUp(now = new Date()): Promise<string> {
  mkdirSync(backupDir(), { recursive: true, mode: 0o700 });
  const path = join(backupDir(), `gapguard-${now.toISOString().replace(/[:.]/g, "-")}.sqlite`);
  // Written under another name first, so a copy cut off halfway never counts as a backup.
  const partial = `${path}.partial`;
  await getDb().backup(partial);
  // One self-contained file, which opening it to look inside doesn't add others to.
  const copy = new Database(partial);
  copy.pragma("journal_mode = DELETE");
  copy.close();
  chmodSync(partial, 0o600);
  renameSync(partial, path);
  if (config.BACKUPS_KEPT > 0) for (const old of listBackups().slice(0, -config.BACKUPS_KEPT)) rmSync(join(backupDir(), old));
  return path;
}

/** Replaces the database with a backup. Afterbell has to be stopped. Returns where the replaced one was put. */
export function restore(from: string, now = Date.now()): string | null {
  const copy = new Database(from, { readonly: true, fileMustExist: true });
  try {
    if (copy.pragma("integrity_check", { simple: true }) !== "ok") throw new Error(`${from} is damaged`);
    if (!copy.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'holdings'`).get()) throw new Error(`${from} isn't an Afterbell database`);
  } finally {
    copy.close();
  }
  holdInstanceLock(0);
  const path = config.DATABASE_PATH;
  let replaced: string | null = null;
  if (existsSync(path)) {
    replaced = `${path}.replaced-${now}`;
    // Through SQLite, so changes still waiting in the -wal file are included.
    const current = new Database(path);
    current.prepare(`VACUUM INTO ?`).run(replaced);
    current.close();
    chmodSync(replaced, 0o600);
  }
  for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  copyFileSync(from, path);
  chmodSync(path, 0o600);
  return replaced;
}

/** Copies made around upgrades and restores hold people's data too, so they go when daily backups that old would have. */
export function dropOldCopies(now = Date.now()): void {
  const folder = dirname(config.DATABASE_PATH);
  const start = basename(config.DATABASE_PATH);
  for (const name of readdirSync(folder)) {
    const made = name.startsWith(start) ? /^\.(?:before-upgrade|replaced)-(\d+)$/.exec(name.slice(start.length))?.[1] : undefined;
    if (made && now - Number(made) > (config.BACKUPS_KEPT || COPIES_KEPT_DAYS) * DAY_MS) rmSync(join(folder, name));
  }
}

/** Makes a backup a day while the app runs, starting now if the last one is older than that. BACKUPS_KEPT=0 turns that off. */
export function startBackups(): () => void {
  if (config.DATABASE_PATH === ":memory:") return () => {};
  const run = () => {
    dropOldCopies();
    if (config.BACKUPS_KEPT === 0) return;
    const newest = listBackups().at(-1);
    if (newest && Date.now() - statSync(join(backupDir(), newest)).mtimeMs < DAY_MS) return;
    backUp().then(
      (path) => logger.info({ path }, "database backed up"),
      (err) => logger.error({ err }, "database backup failed")
    );
  };
  run();
  const timer = setInterval(run, 60 * 60_000);
  return () => clearInterval(timer);
}
