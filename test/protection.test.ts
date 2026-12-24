import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(process.env, {
    RUN_MODE: "mainnet-dry-run",
    SOLANA_RPC_URL: "http://127.0.0.1:1",
    SOLANA_WS_URL: "ws://127.0.0.1:1",
    MAX_USD_PER_HEDGE: "1000",
    MAX_DAILY_USD: "1500",
    MIN_SECONDS_BETWEEN_HEDGES: "0",
    GAP_ALERT_THRESHOLD_PCT: "2",
    DATABASE_PATH: ":memory:",
    LOG_LEVEL: "silent",
  });
});

import type { recordHedge } from "../src/hedge/executor.js";
import { assertHedgeAllowed, assertUnwindAllowed, RiskLimitError } from "../src/hedge/riskLimits.js";
import type { GapReading } from "../src/market/gap.js";
import { addHolding, clearHoldings, getDb, getLastHedgeTs, getRollingHedgeUsd, insertHedge, insertHedgeStep, settleHedgeStep, listHedgeFillsBetween, listRecentHedges } from "../src/portfolio/db.js";
import { Protection, type ProtectionDeps } from "../src/protection/engine.js";
import { protectionShortShares, staleAccountLabels } from "../src/protection/plan.js";
import { SettingsStore } from "../src/settings.js";

const SAT = Date.parse("2026-12-26T16:00:00Z");
const MONDAY_OPEN = Date.parse("2026-12-28T14:30:00Z");
const TUESDAY_OPEN = Date.parse("2026-12-29T14:30:00Z");

let now: number;
let reopens: number;
let isOpen: boolean;
let gapPct: Record<string, number>;
let stale: Set<string>;
let messages: string[];
let store: SettingsStore;
let protection: Protection;

const UNDERLYING: Record<string, string> = { TSLAX: "TSLA", QQQX: "QQQ", APPLX: "AAPL" };

/** Close at $100, so a -3% gap is a $97 live price. */
const gap = async (x: string): Promise<GapReading> => ({
  xstockTicker: x,
  underlyingTicker: UNDERLYING[x]!,
  livePrice: 100 + (gapPct[x] ?? 0),
  referenceClose: 100,
  referenceCloseDate: "2026-12-24",
  gapPct: gapPct[x] ?? 0,
  marketOpen: isOpen,
});

/** Same checks and ledger writes as the real simulated path, minus the network. */
const execute: typeof recordHedge = async (side, ticker, amount, settingsNow, triggeredBy) => {
  const settings = typeof settingsNow === "function" ? settingsNow() : settingsNow;
  const priceUsd = (await gap(ticker)).livePrice;
  if (side === "open") assertHedgeAllowed({ usdAmount: amount as number, ticker, triggeredBy }, settings, now);
  else assertUnwindAllowed(settings);
  const usdAmount = amount === "all" ? protectionShortShares(listHedgeFillsBetween(ticker, 0, now + 1)).total * priceUsd : amount;
  insertHedge({ ts: now, xstockTicker: ticker, mint: "m", side, usdAmount, priceUsd, gapPctAtHedge: 0, txSignature: null, status: "dry-run", triggeredBy, notes: null });
  return { side, ticker, live: false, usdAmount, priceUsd, gapPct: 0, signatures: [] };
};

function make(extra: Partial<ProtectionDeps> = {}): Protection {
  return new Protection(store, {
    now: () => now,
    market: () => ({ isOpen, nextTransition: new Date(reopens + 26_905), msUntilNextTransition: reopens - now }),
    gap,
    execute: (...args) => execute(...args),
    staleAccounts: () => stale,
    notify: async (text) => void messages.push(text),
    available: true,
    ...extra,
  });
}

const tick = async (times = 1) => {
  for (let i = 0; i < times; i++) {
    now += 60_000;
    await protection.tick();
  }
};
const ledger = () => listRecentHedges(50).reverse().map((h) => [h.side, h.xstockTicker, Math.round(h.usdAmount), h.triggeredBy]);
const waiting = () => protection.proposalsView() as Array<{ id: number; ticker: string; usdAmount: number; blockedReason: string | null; reason: string; expiresAt: number }>;
const reopen = () => {
  now = MONDAY_OPEN + 30_000;
  isOpen = true;
  reopens = MONDAY_OPEN + 6.5 * 3_600_000;
};

beforeEach(() => {
  getDb().exec("DELETE FROM holdings; DELETE FROM hedge_steps; DELETE FROM hedge_ledger; DELETE FROM hedge_proposals; DELETE FROM settings_overrides; DELETE FROM brokerage_accounts;");
  now = SAT;
  reopens = MONDAY_OPEN;
  isOpen = false;
  gapPct = { TSLAX: -3 };
  stale = new Set();
  messages = [];
  store = new SettingsStore();
  protection = make();
  addHolding("TSLA", "TSLAX", 10);
});
afterAll(() => getDb().close());

describe("asking first", () => {
  it("is the default, and hedges nothing without a yes", async () => {
    await tick(10);
    expect(store.get().protectionMode).toBe("approve");
    expect(waiting()).toMatchObject([{ ticker: "TSLA", usdAmount: 485, blockedReason: null, expiresAt: MONDAY_OPEN }]);
    expect(ledger()).toEqual([]);
    expect(messages).toHaveLength(1);
  });

  it("opens on a yes, then closes by itself when the market reopens", async () => {
    await tick(2);
    await protection.approve(waiting()[0]!.id);
    expect(ledger()).toEqual([["open", "TSLAX", 485, "approved"]]);
    await tick(5);
    expect(ledger()).toHaveLength(1);
    reopen();
    await tick(3);
    expect(ledger()).toEqual([["open", "TSLAX", 485, "approved"], ["unwind", "TSLAX", 485, "auto:reopen"]]);
  });

  it("hedges once when yes is pressed twice", async () => {
    await tick(2);
    const { id } = waiting()[0]!;
    const results = await Promise.allSettled([protection.approve(id), protection.approve(id)]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(ledger()).toHaveLength(1);
  });

  it("doesn't ask again in the same closed session after a no, but does in the next one", async () => {
    await tick(2);
    protection.decline(waiting()[0]!.id);
    await tick(5);
    expect(waiting()).toEqual([]);
    await expect(protection.approve(1)).rejects.toThrow();
    now = MONDAY_OPEN + 7 * 3_600_000;
    reopens = TUESDAY_OPEN;
    await tick(2);
    expect(waiting()).toHaveLength(1);
    expect(ledger()).toEqual([]);
  });

  it("never hedges more than was shown", async () => {
    await tick(2);
    const { id, usdAmount } = waiting()[0]!;
    addHolding("TSLA", "TSLAX", 90);
    await tick();
    expect(waiting()[0]!.usdAmount).toBe(usdAmount);
    expect((await protection.approve(id)).usdAmount).toBe(usdAmount);
  });

  it("checks again at the moment of the yes", async () => {
    await tick(2);
    const { id } = waiting()[0]!;
    gapPct.TSLAX = 0.5;
    await expect(protection.approve(id)).rejects.toThrow("no longer needed");
    expect(ledger()).toEqual([]);
    expect(waiting()).toEqual([]);
  });

  it("refuses a yes once the holding is sold, the market is open, or it is paused", async () => {
    await tick(2);
    const { id } = waiting()[0]!;
    store.set("paused", true);
    await expect(protection.approve(id)).rejects.toThrow("paused");
    store.set("paused", false);
    clearHoldings();
    await expect(protection.approve(id)).rejects.toThrow("no longer hold");

    addHolding("TSLA", "TSLAX", 10);
    await tick(2);
    const second = waiting()[0]!.id;
    reopen();
    await expect(protection.approve(second)).rejects.toThrow("reopened");
    expect(ledger()).toEqual([]);
  });

  it("keeps a proposal through small moves and drops it when the price recovers", async () => {
    await tick(2);
    gapPct.TSLAX = -1.5;
    await tick();
    expect(waiting()).toHaveLength(1);
    gapPct.TSLAX = -0.5;
    await tick();
    expect(waiting()).toEqual([]);
  });

  it("keeps the proposal, with the reason, when a limit refuses it", async () => {
    addHolding("QQQ", "QQQX", 100);
    gapPct.QQQX = -3;
    await tick(2);
    const [tsla, qqq] = waiting();
    await protection.approve(tsla!.id);
    store.update({ maxDailyUsd: 1000 });
    await protection.approve(qqq!.id);
    expect(ledger().map((l) => l[2])).toEqual([485, 515]);

    const again = make({ execute: async () => Promise.reject(new RiskLimitError("too soon after the last hedge")) });
    getDb().exec("DELETE FROM hedge_ledger; UPDATE hedge_proposals SET status = 'pending'");
    await expect(again.approve(tsla!.id)).rejects.toThrow("too soon");
    expect(waiting().find((p) => p.id === tsla!.id)!.blockedReason).toBe("Too soon after the last hedge.");
  });
});

describe("full trust", () => {
  beforeEach(() => protection.setMode("auto"));

  it("hedges and closes without being asked", async () => {
    await tick();
    expect(ledger()).toEqual([]); // one odd price isn't enough
    await tick(20);
    expect(ledger()).toEqual([["open", "TSLAX", 485, "auto"]]);
    reopen();
    await tick(2);
    expect(ledger().at(-1)).toEqual(["unwind", "TSLAX", 485, "auto:reopen"]);
  });

  it("can't get past the per-hedge limit by hedging again and again", async () => {
    store.update({ maxUsdPerHedge: 100 });
    await tick(30);
    expect(ledger()).toEqual([["open", "TSLAX", 100, "auto"]]);
  });

  it("stays within the daily limit across holdings", async () => {
    addHolding("TSLA", "TSLAX", 90);
    addHolding("QQQ", "QQQX", 100);
    gapPct.QQQX = -4;
    await tick(10);
    expect(ledger().map((l) => l[2])).toEqual([1000, 500]);
  });

  it("asks a person about a suspicious drop or an unreadable account", async () => {
    gapPct.TSLAX = -50;
    await tick(5);
    expect(ledger()).toEqual([]);
    expect(waiting()[0]!.blockedReason).toContain("stock split");
    expect(messages).toHaveLength(1);

    getDb().exec("DELETE FROM hedge_proposals; DELETE FROM holdings");
    getDb().exec(`INSERT INTO brokerage_accounts (user_id, id, source, connection_id, label, status) VALUES (1, 'a', 'moomoo', 'c', 'Moomoo ****1', 'error');
      INSERT INTO holdings (user_id, ticker, xstock_ticker, shares, added_ts, account_id) VALUES (1, 'TSLA', 'TSLAX', 10, 1, 'a')`);
    gapPct.TSLAX = -3;
    stale = new Set(["Moomoo ****1"]);
    await tick(5);
    expect(ledger()).toEqual([]);
    expect(waiting()[0]!.blockedReason).toContain("Moomoo ****1 couldn't be read");
    expect(messages.at(-1)).toContain("Moomoo \\*\\*\\*\\*1 couldn't be read");
    stale = new Set();
    await tick();
    expect(ledger()).toHaveLength(1);
  });

  it("does nothing for a holding that is up, flat or can't be shorted, or while the market is open", async () => {
    addHolding("AAPL", "APPLX", 10);
    gapPct = { TSLAX: 6, APPLX: -9 };
    store.set("gapAlertThresholdPct", 0);
    await tick(3);
    gapPct.TSLAX = 0;
    await tick(3);
    gapPct.TSLAX = -5;
    isOpen = true;
    await tick(3);
    expect(ledger()).toEqual([]);
    expect(waiting()).toEqual([]);
    expect(protection.holdingView("AAPL", "APPLX", 0).status).toBe("unavailable");
  });

  it("doesn't open a hedge minutes before the reopening", async () => {
    now = MONDAY_OPEN - 10 * 60_000;
    await tick(3);
    expect(ledger()).toEqual([]);
  });

  it("carries out hedges that were waiting for a yes", async () => {
    protection.setMode("approve");
    await tick(2);
    protection.setMode("auto");
    await tick();
    expect(ledger()).toEqual([["open", "TSLAX", 485, "auto"]]);
  });
});

describe("a hedge that breaks off", () => {
  it("is never retried, by itself or by a yes, and says so", async () => {
    let attempts = 0;
    protection = make({ execute: async () => Promise.reject(new Error(`borrowed but selling failed ${++attempts}`)) });
    protection.setMode("auto");
    await tick(12);
    expect(attempts).toBe(1);
    expect(waiting()).toEqual([]);
    await expect(protection.approve(1)).rejects.toThrow();
    expect(attempts).toBe(1);
    expect(protection.permissionView().note).toContain("TSLA hedge failed");
    expect(protection.permissionView().failure).toContain("TSLA hedge failed");
    expect(messages.at(-1)).toContain("won't be tried again");
  });

  it("isn't retried after a crash in the middle either", async () => {
    await tick(2);
    getDb().exec("UPDATE hedge_proposals SET status = 'executing'");
    protection = make();
    protection.setMode("auto");
    await tick(5);
    expect(ledger()).toEqual([]);
    expect(protection.permissionView().note).toContain("stopped in the middle");
  });

  it("counts what it borrowed towards the limits, but not a failure before borrowing", () => {
    const failed = (borrow: "confirmed" | "failed") => {
      const id = insertHedge({ ts: now, xstockTicker: "TSLAX", mint: "m", side: "open", usdAmount: 100, priceUsd: 97, gapPctAtHedge: 0, txSignature: null, status: "failed", triggeredBy: "auto", notes: null });
      settleHedgeStep(insertHedgeStep(id, "borrow", { owner: "o" }), borrow);
    };
    failed("failed");
    expect([getRollingHedgeUsd(1000, now), getLastHedgeTs()]).toEqual([0, null]);
    failed("confirmed");
    expect([getRollingHedgeUsd(1000, now), getLastHedgeTs()]).toEqual([100, now]);
  });
});

describe("stopping it", () => {
  it("off proposes nothing, but still closes what it opened", async () => {
    protection.setMode("auto");
    await tick(2);
    protection.setMode("off");
    addHolding("QQQ", "QQQX", 10);
    gapPct.QQQX = -5;
    await tick(3);
    expect(waiting()).toEqual([]);
    reopen();
    await tick();
    expect(ledger().map((l) => l[3])).toEqual(["auto", "auto:reopen"]);
  });

  it("pause stops opening and closing until resumed", async () => {
    protection.setMode("auto");
    await tick(2);
    store.set("paused", true);
    reopen();
    await tick(3);
    expect(ledger()).toHaveLength(1);
    store.set("paused", false);
    await tick();
    expect(ledger()).toHaveLength(2);
  });

  it("never acts with real money", async () => {
    protection = make({ available: false });
    protection.setMode("auto");
    await tick(5);
    expect(ledger()).toEqual([]);
    expect(protection.permissionView()).toMatchObject({ available: false });
    await expect(protection.approve(1)).rejects.toThrow("simulation");
  });
});

describe("closing", () => {
  it("leaves hedges the user opened by hand", async () => {
    store.update({ hedgePct: 100 });
    await execute("open", "TSLAX", 200, store.get(), "manual:web");
    await tick(2);
    await protection.approve(waiting()[0]!.id);
    expect(ledger().at(-1)).toEqual(["open", "TSLAX", 770, "approved"]);
    reopen();
    await tick(3);
    expect(ledger().at(-1)).toEqual(["unwind", "TSLAX", 770, "auto:reopen"]);
    expect(ledger()).toHaveLength(3);
  });

  it("closes on the next start if the app was off when the market reopened", async () => {
    protection.setMode("auto");
    await tick(2);
    now = MONDAY_OPEN + 8 * 3_600_000; // Monday evening, closed again
    reopens = TUESDAY_OPEN;
    gapPct.TSLAX = 0;
    protection = make();
    await tick();
    expect(ledger().at(-1)![3]).toBe("auto:reopen");
  });
});

describe("out-of-date accounts", () => {
  const account = (asOf: string | null, status: "ok" | "reconnect" = "ok") => ({
    source: "snaptrade" as const, id: "a", connectionId: "c", label: "IBKR ****1", status, message: null, asOf, uncovered: [],
  });
  const stale = (a: ReturnType<typeof account>, syncFailed = false) => staleAccountLabels([a], syncFailed, SAT).size === 1;

  it("trusts a recent read, and nothing else", () => {
    expect(stale(account("2026-12-24T21:00:00Z"))).toBe(false);
    expect(stale(account("2026-12-24T21:00:00Z"), true)).toBe(true);
    expect(stale(account("2026-12-24T21:00:00Z", "reconnect"))).toBe(true);
    expect(stale(account("2026-12-18T21:00:00Z"))).toBe(true);
    expect(stale(account(null))).toBe(true);
    expect(stale(account("not a date"))).toBe(true);
  });
});

describe("limits", () => {
  it("are saved together or not at all", () => {
    expect(() => store.update({ maxUsdPerHedge: 2000 })).toThrow("above the daily limit");
    expect(() => store.update({ maxDailyUsd: 3000, hedgePct: 500 })).toThrow();
    expect(new SettingsStore().get()).toMatchObject({ maxUsdPerHedge: 1000, maxDailyUsd: 1500, hedgePct: 50 });
  });
});
