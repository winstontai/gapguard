import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const BASELINE = "001-baseline.sql";

export function listMigrations(): string[] {
  return readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith(".sql")).sort();
}

/**
 * Runs every migration this database hasn't seen, each one all or nothing. They are remembered by name,
 * so one that arrives later with a lower number still runs. Never edit a migration that has been
 * released: add another. `beforeUpgrade` runs first if there is existing data to protect.
 */
export function migrate(db: Database.Database, beforeUpgrade: () => void = () => {}): string[] {
  const hasTable = (name: string) => db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
  const existing = hasTable("holdings");
  const done = new Set(hasTable("schema_migrations") ? (db.prepare(`SELECT name FROM schema_migrations`).pluck().all() as string[]) : []);
  const due = listMigrations().filter((name) => !done.has(name));
  if (due.length === 0) return [];
  if (existing) beforeUpgrade();

  // Rebuilding a table drops the old one, which would take the rows that point to it along.
  db.pragma("foreign_keys = OFF");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_ts INTEGER NOT NULL)`);
    for (const name of due) {
      db.transaction(() => {
        db.exec(readFileSync(join(MIGRATIONS_DIR, name), "utf-8"));
        if (name === BASELINE) addColumnsFromBeforeMigrations(db);
        const broken = db.pragma("foreign_key_check") as unknown[];
        if (broken.length > 0) throw new Error(`migration ${name} left ${broken.length} broken references, so it was undone`);
        db.prepare(`INSERT INTO schema_migrations (name, applied_ts) VALUES (?, ?)`).run(name, Date.now());
      })();
    }
  } finally {
    db.pragma("foreign_keys = ON");
  }
  return due;
}

/** Databases made before migrations existed can be missing these. */
function addColumnsFromBeforeMigrations(db: Database.Database): void {
  const add = (table: string, column: string, definition: string) => {
    const columns = db.pragma(`table_info(${table})`) as { name: string }[];
    if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  };
  add("gap_snapshots", "source", "TEXT NOT NULL DEFAULT 'monitor'");
  add("holdings", "account_id", "TEXT");
}
