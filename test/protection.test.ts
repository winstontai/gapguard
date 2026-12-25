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
import { assertHedgeAllowed, assertUnwindAllowed, RiskLimitError, WalletSpentError } from "../src/hedge/riskLimits.js";
import type { GapReading } from "../src/market/gap.js";
import { addHolding, clearHoldings, getDb, getLastHedgeTs, getRollingHedgeUsd, insertHedge, insertHedgeStep, settleHedgeStep, listHedgeFillsBetween, listRecentHedges } from "../src/portfolio/db.js";
import { Protection, type ProtectionDeps } from "../src/protection/engine.js";
import { protectionShortShares, staleAccountLabels } from "../src/protection/plan.js";
import { SettingsStore } from "../src/settings.js";

// An ordinary Friday into Monday, times in UTC.
const FRIDAY_NOON = Date.parse("2027-01-08T17:00:00Z");
const FRIDAY_CLOSE = Date.parse("2027-01-08T21:00:00Z");
const EVENING = FRIDAY_CLOSE + 30 * 60_000;
const MONDAY_OPEN = Date.parse("2027-01-11T14:30:00Z");
const HOUR = 3_600_000;

let now: number;
let gapPct: Record<string, number>;
let risky: Set<string>;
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
  token: { usd: 100 + (gapPct[x] ?? 0), shares: 1 },
  referenceClose: 100,
  referenceCloseDate: "2027-01-08",
  gapPct: gapPct[x] ?? 0,
  marketOpen: false,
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
    risk: async (ticker) => ({ sizePct: ticker === "TSLA" ? 2.4 : 1, calmerPct: risky.has(ticker) ? 91 : 40, risky: risky.has(ticker), results: null }),
    gap,
    execute: (...args) => execute(...args),
    staleAccounts: () => stale,
    notify: async (text) => messages.push(text) > 0,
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
const waiting = () => protection.proposalsView() as Array<{ id: number; ticker: string; usdAmount: number; status: string; side: string; blockedReason: string | null; reason: string; costUsd: number; opensNow: boolean; reopensAt: number }>;
const reopen = () => {
  now = MONDAY_OPEN + 30_000;
};

beforeEach(() => {
  getDb().exec("DELETE FROM holdings; DELETE FROM hedge_steps; DELETE FROM hedge_ledger; DELETE FROM hedge_proposals; DELETE FROM settings_overrides; DELETE FROM brokerage_accounts;");
  now = EVENING;
  gapPct = {};
  risky = new Set(["TSLA", "QQQ"]);
  stale = new Set();
  messages = [];
  store = new SettingsStore();
  protection = make();
  addHolding("TSLA", "TSLAX", 10);
});
afterAll(() => getDb().close());

describe("when it hedges", () => {
  it("asks on a night that looks risky, and stays quiet on a usual one", async () => {
    addHolding("QQQ", "QQQX", 10);
    risky = new Set(["QQQ"]);
    await tick(5);
    expect(waiting().map((p) => p.ticker)).toEqual(["QQQ"]);
    expect(protection.holdingView("TSLA", "TSLAX", 0)).toMatchObject({ status: "watching", risk: { sizePct: 2.4, risky: false } });
  });

  it("asks every night if the user wants that", async () => {
    risky = new Set();
    protection.setMode("approve", { hedgeNights: "every" });
    await tick();
    expect(waiting()).toHaveLength(1);
  });

  it("doesn't react to a fall over the weekend", async () => {
    now = FRIDAY_CLOSE + 24 * HOUR;
    gapPct.TSLAX = -8;
    await tick(5);
    expect(waiting()).toEqual([]);
    expect(messages).toEqual([]);
  });

  it("never touches what can't be shorted", async () => {
    addHolding("AAPL", "APPLX", 10);
    risky.add("AAPL");
    await tick(3);
    expect(waiting().map((p) => p.ticker)).toEqual(["TSLA"]);
    expect(protection.holdingView("AAPL", "APPLX", 0).status).toBe("unavailable");
  });

  it("carries on with the others when one stock's risk can't be read", async () => {
    addHolding("QQQ", "QQQX", 10);
    protection = make({ risk: async (t) => (t === "TSLA" ? Promise.reject(new Error("no closes")) : { sizePct: 1, calmerPct: 90, risky: true, results: null }) });
    await tick();
    expect(waiting().map((p) => p.ticker)).toEqual(["QQQ"]);
  });

  it("spends a limit that can't cover everything where the most dollars are at risk", async () => {
    addHolding("QQQ", "QQQX", 15); // more dollars than TSLA, but fewer at risk
    store.update({ maxDailyUsd: 700, maxUsdPerHedge: 700 });
    protection.setMode("auto");
    await tick(2);
    expect(ledger().map((l) => l.slice(1, 3))).toEqual([["TSLAX", 500], ["QQQX", 200]]);
  });
});

describe("asking first", () => {
  it("is the default, and hedges nothing without a yes", async () => {
    await tick(10);
    expect(store.get().protectionMode).toBe("approve");
    expect(waiting()).toMatchObject([{ ticker: "TSLA", usdAmount: 500, blockedReason: null, opensNow: true, reopensAt: MONDAY_OPEN }]);
    expect(waiting()[0]!.costUsd).toBeCloseTo(500 * 0.00086 + 500 * 0.073 * (65.5 / 8760), 3);
    expect(ledger()).toEqual([]);
    expect(messages).toHaveLength(1);
  });

  it("opens on a yes, then closes by itself when the market reopens", async () => {
    await tick(2);
    await protection.approve(waiting()[0]!.id);
    expect(ledger()).toEqual([["open", "TSLAX", 500, "approved"]]);
    await tick(5);
    expect(ledger()).toHaveLength(1);
    reopen();
    await tick(3);
    expect(ledger()).toEqual([["open", "TSLAX", 500, "approved"], ["unwind", "TSLAX", 500, "auto:reopen"]]);
  });

  it("asks hours ahead, and a yes then opens at the close, not before", async () => {
    now = FRIDAY_NOON;
    await tick();
    const { id } = waiting()[0]!;
    expect(await protection.approve(id)).toMatchObject({ scheduled: true, ticker: "TSLA", opensAt: FRIDAY_CLOSE - 10 * 60_000 });
    await expect(protection.approve(id)).rejects.toThrow("already");
    await tick(3);
    expect(ledger()).toEqual([]);
    expect(waiting()).toMatchObject([{ status: "approved" }]);
    expect(protection.holdingView("TSLA", "TSLAX", 0).status).toBe("planned");

    risky = new Set(); // a yes stands even if the forecast has calmed a little
    protection = make(); // and through a restart
    now = FRIDAY_CLOSE - 10 * 60_000;
    await tick(3);
    expect(ledger()).toEqual([["open", "TSLAX", 500, "approved"]]);
    expect(messages.at(-1)).toContain("as you agreed");
    reopen();
    await tick();
    expect(ledger()).toHaveLength(2);
  });

  it("lets a yes be taken back until the close", async () => {
    now = FRIDAY_NOON;
    await tick();
    const { id } = waiting()[0]!;
    await protection.approve(id);
    protection.decline(id);
    now = EVENING;
    await tick(3);
    expect(ledger()).toEqual([]);
    expect(waiting()).toEqual([]);
  });

  it("asks again if the price has moved oddly since the yes", async () => {
    now = FRIDAY_NOON;
    await tick();
    const { id } = waiting()[0]!;
    await protection.approve(id);
    gapPct.TSLAX = -7;
    now = EVENING;
    await tick(3);
    expect(ledger()).toEqual([]);
    expect(waiting()).toMatchObject([{ id, status: "pending", reason: expect.stringContaining("7.0% below") }]);
    expect(messages).toHaveLength(2);
    await protection.approve(id);
    expect(ledger()).toHaveLength(1);
  });

  it("gives up two hours after the close, and says so if there was a yes", async () => {
    now = FRIDAY_NOON;
    addHolding("QQQ", "QQQX", 10);
    await tick();
    const tsla = waiting().find((p) => p.ticker === "TSLA")!.id;
    await protection.approve(tsla);
    protection = make({ execute: async () => Promise.reject(new RiskLimitError("too soon after the last hedge")) });
    now = EVENING;
    await tick(2);
    now = FRIDAY_CLOSE + 2 * HOUR;
    await tick(2);
    expect(waiting()).toEqual([]);
    expect(messages.filter((m) => m.includes("didn't open"))).toEqual([expect.stringContaining("Too soon")]);
    await expect(protection.approve(tsla)).rejects.toThrow();
  });

  it("hedges once when yes is pressed twice", async () => {
    await tick(2);
    const { id } = waiting()[0]!;
    const results = await Promise.allSettled([protection.approve(id), protection.approve(id)]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(ledger()).toHaveLength(1);
  });

  it("doesn't ask again the same night after a no, but does before the next close", async () => {
    await tick(2);
    protection.decline(waiting()[0]!.id);
    await tick(5);
    expect(waiting()).toEqual([]);
    await expect(protection.approve(1)).rejects.toThrow();
    now = MONDAY_OPEN + 3 * HOUR;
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
    expect(await protection.approve(id)).toMatchObject({ usdAmount });
  });

  it("refuses a yes once the holding is sold, the market has reopened, or it is paused", async () => {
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
    now = MONDAY_OPEN - 60_000;
    await expect(protection.approve(second)).rejects.toThrow("too late");
    expect(ledger()).toEqual([]);
  });

  it("keeps the proposal, with the reason, when a limit refuses it", async () => {
    addHolding("QQQ", "QQQX", 100);
    await tick(2);
    const tsla = waiting().find((p) => p.ticker === "TSLA")!;
    const qqq = waiting().find((p) => p.ticker === "QQQ")!;
    await protection.approve(tsla.id);
    store.update({ maxDailyUsd: 1000 });
    await protection.approve(qqq.id);
    expect(ledger().map((l) => l[2])).toEqual([500, 500]);

    const again = make({ execute: async () => Promise.reject(new RiskLimitError("too soon after the last hedge")) });
    getDb().exec("DELETE FROM hedge_ledger; UPDATE hedge_proposals SET status = 'pending'");
    await expect(again.approve(tsla.id)).rejects.toThrow("too soon");
    expect(waiting().find((p) => p.id === tsla.id)!.blockedReason).toBe("Too soon after the last hedge.");
  });
});

describe("full trust", () => {
  beforeEach(() => protection.setMode("auto"));

  it("hedges at the close and closes without being asked", async () => {
    now = FRIDAY_NOON;
    await tick(5);
    expect(ledger()).toEqual([]);
    expect(waiting()).toEqual([]);
    now = FRIDAY_CLOSE - 10 * 60_000;
    await tick(20);
    expect(ledger()).toEqual([["open", "TSLAX", 500, "auto"]]);
    reopen();
    await tick(2);
    expect(ledger().at(-1)).toEqual(["unwind", "TSLAX", 500, "auto:reopen"]);
  });

  it("says so at once when closing is refused, and keeps trying", async () => {
    let refuse = true, tries = 0;
    protection = make({
      execute: async (side, ...rest) => {
        if (side === "unwind") tries++;
        if (side === "unwind" && refuse) throw new RiskLimitError("the limit doesn't leave enough room");
        return execute(side, ...rest);
      },
    });
    await tick(5);
    expect(ledger()).toHaveLength(1);
    reopen();
    messages.length = 0;
    await tick(1);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(/TSLA hedge is still open[^]*doesn't leave enough room/);
    await tick(60);
    expect(messages).toHaveLength(1);
    expect(tries).toBeGreaterThan(5);
    expect(tries).toBeLessThan(15);
    refuse = false;
    await tick(11);
    expect(ledger().at(-1)).toEqual(["unwind", "TSLAX", 500, "auto:reopen"]);
    expect(messages).toHaveLength(2);
  });

  it("tells the user once when the separate wallet can't pay for tonight's hedge", async () => {
    protection = make({ execute: async () => Promise.reject(new WalletSpentError("the limit is used up. It refills in about 20 hours")) });
    await tick(20);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatch(/TSLA hedge didn't open[^]*refills in about 20 hours/);
    messages.length = 0;
    protection = make({ execute: async () => Promise.reject(new RiskLimitError("too soon after the last hedge")) });
    await tick(5);
    expect(messages).toEqual([]);
  });

  it("sends what didn't arrive again until it does, and drops it once it is out of date", async () => {
    let refuse = true, online = false;
    const tried: string[] = [];
    protection = make({
      notify: async (text, key) => {
        tried.push(`${key}`);
        return online && messages.push(text) > 0;
      },
      execute: async (side, ...rest) => {
        if (side === "unwind" && refuse) throw new RiskLimitError("the limit doesn't leave enough room");
        return execute(side, ...rest);
      },
    });
    await tick(5);
    reopen();
    tried.length = 0;
    await tick(4);
    expect(tried).toEqual(["refused:TSLAX", "refused:TSLAX", "refused:TSLAX"]); // after 0, 1 and 3 minutes
    await tick(5 * 60);
    expect(tried.length).toBeLessThan(30);
    online = true;
    await tick(15);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("still open");

    online = false;
    risky = new Set(); // so the next night brings no hedge of its own
    await tick(60);
    refuse = false;
    await tick(11);
    online = true;
    messages.length = 0;
    await tick(15);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("closed the TSLA hedge");
  });

  it("drops a warning about a hedge the user has closed themselves, and one that is a day old", async () => {
    let online = false;
    const forgotten: string[] = [];
    const failing = { forget: (key: string) => void forgotten.push(key), notify: async (text: string) => online && messages.push(text) > 0 };
    protection = make({
      ...failing,
      execute: async (side, ...rest) => {
        if (side === "unwind") throw new RiskLimitError("the limit doesn't leave enough room");
        return execute(side, ...rest);
      },
    });
    await tick(5);
    reopen();
    await tick(3);
    risky = new Set();
    await execute("unwind", "TSLAX", 500, () => new SettingsStore().get(), "manual:web");
    online = true;
    await tick(30);
    expect(messages.filter((m) => m.includes("still open"))).toEqual([]);
    expect(forgotten).toEqual(["refused:TSLAX"]);

    online = false;
    let tried = 0;
    protection = make({ ...failing, notify: async () => (tried++, false), execute: async () => Promise.reject(new WalletSpentError("the limit is used up")) });
    risky = new Set(["TSLA"]);
    now = MONDAY_OPEN + 6.5 * 3_600_000 + 60_000;
    await tick(1);
    expect(tried).toBeGreaterThan(0);
    now += 24 * 3_600_000;
    risky = new Set();
    await tick(1);
    tried = 0;
    await tick(60);
    expect(tried).toBe(0);
    expect(forgotten.at(-1)).toMatch(/^unopened:/);
  });

  it("closes the rest later when only part could be closed, and says so", async () => {
    let first = true;
    protection = make({
      execute: async (side, ticker, amount, ...rest) => {
        if (side === "open" || !first) return execute(side, ticker, amount, ...rest);
        first = false;
        return { ...(await execute(side, ticker, 400, ...rest)), rest: "About $100.00 of the hedge is still open, because of the limit" };
      },
    });
    await tick(5);
    reopen();
    messages.length = 0;
    await tick(1);
    expect(messages[0]).toMatch(/closed part of the TSLA hedge[^]*still open, because of the limit/);
    await tick(12);
    expect(ledger().map((l) => l[2])).toEqual([500, 400, 100]);
    expect(messages).toHaveLength(2);
  });

  it("can't get past the per-hedge limit by hedging again and again", async () => {
    store.update({ maxUsdPerHedge: 100 });
    await tick(30);
    expect(ledger()).toEqual([["open", "TSLAX", 100, "auto"]]);
  });

  it("stays within the daily limit across holdings", async () => {
    addHolding("TSLA", "TSLAX", 90);
    addHolding("QQQ", "QQQX", 100);
    await tick(10);
    expect(ledger().map((l) => l[2])).toEqual([1000, 500]);
  });

  it("asks a person about an odd price or an unreadable account", async () => {
    gapPct.TSLAX = -5;
    await tick(5);
    expect(ledger()).toEqual([]);
    expect(waiting()[0]!.blockedReason).toContain("5.0% below");
    expect(messages).toHaveLength(1);

    getDb().exec("DELETE FROM hedge_proposals; DELETE FROM holdings");
    getDb().exec(`INSERT INTO brokerage_accounts (user_id, id, source, connection_id, label, status) VALUES (1, 'a', 'moomoo', 'c', 'Moomoo ****1', 'error');
      INSERT INTO holdings (user_id, ticker, xstock_ticker, shares, added_ts, account_id) VALUES (1, 'TSLA', 'TSLAX', 10, 1, 'a')`);
    gapPct.TSLAX = 0;
    stale = new Set(["Moomoo ****1"]);
    await tick(5);
    expect(ledger()).toEqual([]);
    expect(waiting()[0]!.blockedReason).toContain("Moomoo ****1 couldn't be read");
    expect(messages.at(-1)).toContain("Moomoo \\*\\*\\*\\*1 couldn't be read");
    stale = new Set();
    await tick();
    expect(ledger()).toHaveLength(1);
  });

  it("carries out hedges that were waiting for a yes", async () => {
    protection.setMode("approve");
    await tick(2);
    protection.setMode("auto");
    await tick();
    expect(ledger()).toEqual([["open", "TSLAX", 500, "auto"]]);
  });
});

describe("a wallet that confirms every transaction", () => {
  beforeEach(() => {
    protection = make({ walletMode: () => "approve" });
  });

  it("can't be set to act on its own, and doesn't if it already was", async () => {
    expect(() => protection.setMode("auto")).toThrow("confirm every transaction");
    store.set("protectionMode", "auto");
    await tick(3);
    expect(ledger()).toEqual([]);
    expect(waiting()).toHaveLength(1);
  });

  it("asks only when the hedge can open at once", async () => {
    now = FRIDAY_NOON;
    await tick();
    expect(waiting()).toEqual([]);
  });

  it("asks for the close too, keeps reminding, and counts the hedge as open until it is done", async () => {
    await tick();
    await protection.approve(waiting()[0]!.id);
    reopen();
    messages = [];
    await tick(50);
    expect(ledger()).toHaveLength(1);
    expect(messages).toHaveLength(1);
    const [ask] = waiting();
    expect(ask).toMatchObject({ side: "unwind", ticker: "TSLA", usdAmount: 500 });
    expect(() => protection.decline(ask!.id)).toThrow("stays open");
    now += HOUR;
    await tick();
    expect(messages).toHaveLength(2);

    protection = make({ walletMode: () => "approve", execute: async () => Promise.reject(new Error("rejected in the wallet")) });
    await expect(protection.approve(ask!.id)).rejects.toThrow("rejected");
    expect(ledger()).toHaveLength(1);
    expect(waiting()[0]).toMatchObject({ id: ask!.id, blockedReason: "Rejected in the wallet." });

    protection = make({ walletMode: () => "approve" });
    await protection.approve(ask!.id);
    expect(ledger().at(-1)).toEqual(["unwind", "TSLAX", 500, "approved"]);
    await tick(2);
    expect(waiting().filter((p) => p.side === "unwind")).toEqual([]);
  });

  it("drops the request once the hedge was closed by hand", async () => {
    await tick();
    await protection.approve(waiting()[0]!.id);
    reopen();
    await tick();
    await execute("unwind", "TSLAX", "all", store.get(), "manual:web");
    await tick();
    expect(waiting().filter((p) => p.side === "unwind")).toEqual([]);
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
      const id = insertHedge({ ts: now, xstockTicker: "TSLAX", mint: "m", side: "open", usdAmount: 100, priceUsd: 100, gapPctAtHedge: 0, txSignature: null, status: "failed", triggeredBy: "auto", notes: null });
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
    expect(ledger().at(-1)).toEqual(["open", "TSLAX", 800, "approved"]);
    reopen();
    await tick(3);
    expect(ledger().at(-1)).toEqual(["unwind", "TSLAX", 800, "auto:reopen"]);
    expect(ledger()).toHaveLength(3);
  });

  it("closes on the next start if the app was off when the market reopened", async () => {
    protection.setMode("auto");
    await tick(2);
    now = MONDAY_OPEN + 10 * HOUR; // Monday night, closed again
    protection = make();
    await tick();
    expect(ledger().at(-1)![3]).toBe("auto:reopen");
  });
});

describe("out-of-date accounts", () => {
  const account = (asOf: string | null, status: "ok" | "reconnect" = "ok") => ({
    source: "snaptrade" as const, id: "a", connectionId: "c", label: "IBKR ****1", status, message: null, asOf, uncovered: [], missing: false, removable: false,
  });
  const stale = (a: ReturnType<typeof account>, syncFailed = false) => staleAccountLabels([a], syncFailed, Date.parse("2026-12-26T16:00:00Z")).size === 1;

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
