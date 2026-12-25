import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const dir = vi.hoisted(() => {
  const made = `${process.env.TMPDIR ?? "/tmp"}/gapguard-test-${process.pid}-${Date.now()}`;
  Object.assign(process.env, {
    RUN_MODE: "mainnet-dry-run",
    HOSTED: "false",
    SOLANA_RPC_URL: "http://127.0.0.1:1",
    SOLANA_WS_URL: "ws://127.0.0.1:1",
    MAX_USD_PER_HEDGE: "100",
    MAX_DAILY_USD: "500",
    MIN_SECONDS_BETWEEN_HEDGES: "0",
    ENCRYPTION_KEY: "",
    ENCRYPTION_KEY_OLD: "",
    TELEGRAM_BOT_TOKEN: "",
    BACKUP_DIR: "",
    BACKUPS_KEPT: "3",
    DATABASE_PATH: `${made}/gapguard.sqlite`,
    LOG_LEVEL: "silent",
  });
  return made;
});

import Database from "better-sqlite3";
import { config } from "../src/config.js";

const path = config.DATABASE_PATH;
const baseline = readFileSync(new URL("../src/portfolio/migrations/001-baseline.sql", import.meta.url), "utf-8");

/** A fresh copy of the app's modules, as after a restart. */
async function start() {
  vi.resetModules();
  const [db, store, proposals, settings, secrets, backup, lock, moomoo] = await Promise.all([
    import("../src/portfolio/db.js"),
    import("../src/brokerage/store.js"),
    import("../src/protection/proposals.js"),
    import("../src/settings.js"),
    import("../src/users/secrets.js"),
    import("../src/backup.js"),
    import("../src/instanceLock.js"),
    import("../src/brokerage/moomoo.js"),
  ]);
  return { ...db, ...store, ...proposals, ...settings, ...secrets, ...backup, ...lock, ...moomoo };
}

beforeEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** What the version before accounts left on disk. */
async function oldDatabase() {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(dir, { recursive: true });
  const old = new Database(path);
  old.exec(baseline);
  old.exec(`
    INSERT INTO holdings (id, ticker, xstock_ticker, shares, added_ts) VALUES (7, 'TSLA', 'TSLAX', 12.5, 1000), (9, 'QQQ', 'QQQX', 3, 1000);
    INSERT INTO brokerage_accounts (id, source, connection_id, label, status) VALUES ('acc', 'moomoo', 'moomoo', 'Moomoo ****1', 'ok');
    UPDATE holdings SET account_id = 'acc' WHERE id = 9;
    INSERT INTO settings_overrides (key, value, updated_at) VALUES ('maxUsdPerHedge', '77', 1), ('gapAlertThresholdPct', '3.5', 1);
    INSERT INTO hedge_ledger (id, ts, xstock_ticker, mint, side, usd_amount, price_usd, status) VALUES (4, 5000, 'TSLAX', 'm', 'open', 60, 100, 'dry-run');
    INSERT INTO hedge_steps (hedge_id, step, status, data, started_ts, updated_ts) VALUES (4, 'borrow', 'confirmed', '{}', 1, 1);
  `);
  old.close();
}

describe("upgrading a database from before accounts", () => {
  it("gives everything saved to the owner, and keeps a copy of the old file first", async () => {
    await oldDatabase();
    const app = await start();
    expect(app.listHoldings().map((h) => [h.id, h.ticker, h.shares, h.account])).toEqual([[7, "TSLA", 12.5, null], [9, "QQQ", 3, "Moomoo ****1"]]);
    expect(new app.SettingsStore().get()).toMatchObject({ maxUsdPerHedge: 77, gapAlertThresholdPct: 3.5 });
    expect(app.listRecentHedges(5)).toMatchObject([{ usdAmount: 60 }]);
    expect(app.listHedgeSteps(4)).toHaveLength(1);
    expect(app.listBrokerAccounts()).toMatchObject([{ id: "acc", status: "ok" }]);
    const copy = readdirSync(dir).find((name) => name.includes("before-upgrade"))!;
    const before = new Database(join(dir, copy), { readonly: true });
    expect(before.prepare("SELECT COUNT(*) FROM holdings").pluck().get()).toBe(2);
    before.close();
    app.getDb().close();

    // Starting again changes nothing and copies nothing.
    const again = await start();
    expect(again.listHoldings()).toHaveLength(2);
    expect(readdirSync(dir).filter((name) => name.includes("before-upgrade"))).toHaveLength(1);
    again.getDb().close();
  });

  it("handles databases from before broker accounts existed", async () => {
    await oldDatabase();
    const old = new Database(path);
    old.exec("ALTER TABLE holdings DROP COLUMN account_id; DROP TABLE brokerage_accounts; DROP TABLE hedge_steps;");
    old.close();
    const app = await start();
    expect(app.listHoldings()).toHaveLength(2);
    app.getDb().close();
  });

  it("undoes a migration that fails, so nothing is half done", async () => {
    await oldDatabase();
    const old = new Database(path);
    old.exec("INSERT INTO hedge_steps (hedge_id, step, status, data, started_ts, updated_ts) VALUES (4, 'borrow', 'confirmed', '{}', 1, 1)");
    old.pragma("foreign_keys = OFF");
    old.exec("UPDATE hedge_steps SET hedge_id = 999");
    old.close();
    const app = await start();
    expect(() => app.getDb()).toThrow("undone");
    const after = new Database(path, { readonly: true });
    expect(after.prepare("SELECT COUNT(*) FROM holdings").pluck().get()).toBe(2);
    after.close();
  });

  it("moves a moomoo sign-in from its plain file into the database, encrypted", async () => {
    const app = await start();
    app.getDb();
    const file = join(dir, "moomoo-auth.json");
    writeFileSync(file, JSON.stringify({ clientId: "c", redirectUri: "http://localhost/x", refreshToken: "REFRESH-ME" }));
    expect(app.importAuthFile(file, 1)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(app.secretAuthStore(1).load()).toMatchObject({ refreshToken: "REFRESH-ME" });
    app.getDb().pragma("wal_checkpoint(TRUNCATE)");
    expect(readFileSync(path).includes("REFRESH-ME")).toBe(false);
    app.getDb().close();
  });
});

describe("backups", () => {
  it("can be restored, keep the replaced database, and drop the oldest", async () => {
    const app = await start();
    app.addHolding("TSLA", "TSLAX", 1);
    const saved = await app.backUp(new Date("2026-12-01T00:00:00Z"));
    expect(statSync(saved).mode & 0o077).toBe(0);
    app.addHolding("QQQ", "QQQX", 1);
    app.getDb().close();

    const replaced = app.restore(saved)!;
    app.releaseInstanceLock();
    const after = await start();
    expect(after.listHoldings().map((h) => h.ticker)).toEqual(["TSLA"]);
    const old = new Database(replaced, { readonly: true });
    expect(old.prepare("SELECT COUNT(*) FROM holdings").pluck().get()).toBe(2);
    old.close();

    for (const day of ["02", "03", "04"]) await after.backUp(new Date(`2026-12-${day}T00:00:00Z`));
    expect(readdirSync(after.backupDir()).map((n) => n.slice(9, 19))).toEqual(["2026-12-02", "2026-12-03", "2026-12-04"]);
    after.getDb().close();
  });

  it("drops copies from old upgrades and restores, and nothing else", async () => {
    const app = await start();
    app.getDb();
    const now = Date.now(), old = now - 4 * 86_400_000;
    const names = [`before-upgrade-${old}`, `replaced-${old}`, `before-upgrade-${now}`, `mine-${old}`];
    for (const name of names) writeFileSync(`${path}.${name}`, "");
    app.dropOldCopies(now);
    expect(names.map((name) => existsSync(`${path}.${name}`))).toEqual([false, false, true, true]);
    app.getDb().close();
  });

  it("refuses a file that isn't a backup, leaving the database alone", async () => {
    const app = await start();
    app.addHolding("TSLA", "TSLAX", 1);
    const other = join(dir, "other.sqlite");
    new Database(other).exec("CREATE TABLE x (y)").close();
    expect(() => app.restore(other)).toThrow("isn't an Afterbell database");
    expect(() => app.restore(join(dir, "missing.sqlite"))).toThrow();
    expect(app.listHoldings()).toHaveLength(1);
    app.getDb().close();
  });
});

describe("one process per database", () => {
  it("a second copy is refused until the first stops", async () => {
    const first = await start();
    first.holdInstanceLock(0);
    const second = await start();
    expect(() => second.holdInstanceLock(0)).toThrow("already running");
    first.releaseInstanceLock();
    second.holdInstanceLock(0);
    second.releaseInstanceLock();
  });
});

describe("a one-person copy's key", () => {
  it("is made once, private, beside the database", async () => {
    const app = await start();
    app.setSecret(1, "test", "hello");
    app.getDb().close();
    expect(statSync(join(dir, "secret.key")).mode & 0o077).toBe(0);
    const again = await start();
    expect(again.getSecret(1, "test")).toBe("hello");
    again.getDb().close();
  });
});
