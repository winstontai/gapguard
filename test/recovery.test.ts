/**
 * Crash tests for live hedges against a simulated chain: no network, no wallet, no money.
 *
 * A crash is a send that never returns, followed by reloading every module on the same database file,
 * which is what a killed and restarted process looks like to the code.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OnSigned } from "../src/wallet/send.js";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PRICE = 100;
const settings = { maxUsdPerHedge: 100, maxDailyUsd: 500, minSecondsBetweenHedges: 0, gapAlertThresholdPct: 2, paused: false, protectionMode: "approve" as const, hedgeNights: "risky" as const, hedgePct: 50 };

const stopped = { ...settings, paused: true };

type Op = "borrow" | "sell" | "buyback" | "repay" | "withdraw";
type Fault = "crash-before-send" | "crash-in-flight" | "crash-after-landing" | "reject" | "timeout-after-landing";

/** The simulated chain. Survives restarts, like the real one. */
const chain = vi.hoisted(() => ({
  usdc: 0n,
  xstock: 0n,
  debt: 0n,
  collateral: 0,
  ops: [] as string[],
  outcomes: new Map<string, string>(),
  fault: null as { op: string; fault: string } | null,
  owner: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
  /** The lender can't pay the security out together with the repayment. */
  securityStuck: false,
}));

// One class identity across restarts, so instanceof keeps working in the reloaded modules.
const { TxRejectedError } = vi.hoisted(() => ({ TxRejectedError: class TxRejectedError extends Error {} }));

async function send(op: Op, apply: () => void, onSigned?: OnSigned): Promise<string> {
  const fault = chain.fault?.op === op ? (chain.fault.fault as Fault) : null;
  if (fault) chain.fault = null;
  const signature = `${op}-${chain.ops.length}-${Math.random()}`;
  if (fault === "crash-before-send") return new Promise(() => {});
  onSigned?.(signature, 100);
  if (fault === "reject") throw new TxRejectedError(`${op} rejected`);
  if (fault === "crash-in-flight") {
    chain.outcomes.set(signature, "unknown");
    return new Promise(() => {});
  }
  apply();
  chain.ops.push(op);
  chain.outcomes.set(signature, "landed");
  if (fault === "crash-after-landing") return new Promise(() => {});
  if (fault === "timeout-after-landing") throw new Error("socket hang up");
  return signature;
}

vi.mock("../src/wallet/connection.js", () => ({ getConnection: () => ({}) }));
vi.mock("../src/wallet/keypair.js", () => ({ loadKeypair: () => ({ publicKey: { toBase58: () => chain.owner } }) }));
vi.mock("../src/wallet/balances.js", () => ({
  getRawTokenBalance: async (_: unknown, mint: string) => (mint === USDC ? chain.usdc : chain.xstock),
}));
vi.mock("../src/wallet/send.js", async (original) => {
  const actual = await original<typeof import("../src/wallet/send.js")>();
  return { ...actual, TxRejectedError, getTxOutcome: async (_: unknown, sig: string) => chain.outcomes.get(sig) ?? "expired" };
});
vi.mock("../src/market/gap.js", () => ({ getGapReading: async () => ({ livePrice: PRICE, token: { usd: PRICE, shares: 1 }, gapPct: 1 }) }));
vi.mock("../src/market/priceFeed.js", () => ({
  getLivePrice: async () => ({ usdPrice: PRICE, token: { usd: PRICE, shares: 1 } }),
  getLivePrices: async () => new Map(),
}));
vi.mock("../src/hedge/jupiter.js", () => ({
  USDC_MINT: USDC,
  precheckSwap: async () => {},
  getQuote: async (input: string, _: string, amount: bigint) => {
    const out = input === USDC ? (amount * 100n) / BigInt(PRICE) : (amount * BigInt(PRICE)) / 100n;
    return { inputMint: input, inAmount: `${amount}`, outAmount: `${out}`, otherAmountThreshold: `${out}` };
  },
  executeSwap: async (_w: unknown, q: { inputMint: string; inAmount: string; outAmount: string }, _text: string, onSigned?: OnSigned) => {
    const selling = q.inputMint !== USDC;
    return send(
      selling ? "sell" : "buyback",
      () => {
        if (selling && chain.xstock < BigInt(q.inAmount)) throw new Error("insufficient xStock");
        chain.xstock += selling ? -BigInt(q.inAmount) : BigInt(q.outAmount);
        chain.usdc += selling ? BigInt(q.outAmount) : -BigInt(q.inAmount);
      },
      onSigned
    );
  },
}));
vi.mock("../src/hedge/kamino.js", () => ({
  getKaminoAccount: async (_: string, [mint]: string[]) => ({ collateralUsd: chain.collateral, debtUsd: (Number(chain.debt) / 1e8) * PRICE, debts: new Map([[mint, Number(chain.debt) / 1e8]]) }),
  getShortContext: async (_: string, mint: string) => ({
    borrowable: true,
    availableQty: 1e6,
    borrowFactor: 1.66,
    oraclePriceUsd: PRICE,
    account: {
      collateralUsd: chain.collateral,
      debtUsd: (Number(chain.debt) / 1e8) * PRICE,
      debtUsdBorrowFactorAdjusted: (Number(chain.debt) / 1e8) * PRICE * 1.66,
      debts: chain.debt > 0n ? new Map([[mint, Number(chain.debt) / 1e8]]) : new Map(),
    },
  }),
  executeKaminoOp: async (_w: unknown, op: { kind: string; qtyBase: bigint | "all"; depositUsdcBase: bigint }, _text: string, onSigned?: OnSigned) => {
    if (op.kind === "borrow") {
      return send("borrow", () => {
        chain.debt += op.qtyBase as bigint;
        chain.xstock += op.qtyBase as bigint;
        chain.usdc -= op.depositUsdcBase;
        chain.collateral += Number(op.depositUsdcBase) / 1e6;
      }, onSigned);
    }
    const takeSecurity = () => {
      chain.usdc += BigInt(Math.round(chain.collateral * 1e6));
      chain.collateral = 0;
    };
    if (op.kind === "repayAndWithdraw" && chain.securityStuck) throw new TxRejectedError("not enough liquidity");
    if (op.kind === "repay" || op.kind === "repayAndWithdraw") {
      return send("repay", () => {
        const amount = op.kind === "repayAndWithdraw" || op.qtyBase === "all" ? chain.debt : op.qtyBase;
        if (chain.xstock < amount) throw new Error("insufficient xStock");
        chain.debt -= amount;
        chain.xstock -= amount;
        if (op.kind === "repayAndWithdraw") takeSecurity();
      }, onSigned);
    }
    return send("withdraw", takeSecurity, onSigned);
  },
}));

/** Loads the app fresh, as a new process would. */
async function boot() {
  vi.resetModules();
  const executor = await import("../src/hedge/executor.js");
  const recovery = await import("../src/hedge/recovery.js");
  const db = await import("../src/portfolio/db.js");
  return { ...executor, ...recovery, ...db };
}
type App = Awaited<ReturnType<typeof boot>>;

/** Starts a hedge, and returns once it has either finished or hung at the injected crash. */
async function runUntilStopped(app: App, side: "open" | "unwind", amount: number | "all") {
  const run = app.recordHedge(side, "QQQX", amount, settings, "test").catch((err: unknown) => err);
  return Promise.race([run, new Promise((resolve) => setTimeout(() => resolve("crashed"), 60))]);
}

const statuses = (app: App) => app.listRecentHedges(10).map((h) => h.status);

beforeEach(() => {
  Object.assign(process.env, {
    RUN_MODE: "mainnet-live",
    TEST_WALLET: "true",
    WALLET_PRIVATE_KEY: "unused-by-the-simulated-chain",
    SOLANA_RPC_URL: "http://127.0.0.1:1",
    SOLANA_WS_URL: "ws://127.0.0.1:1",
    MAX_USD_PER_HEDGE: "100",
    MAX_DAILY_USD: "500",
    MIN_SECONDS_BETWEEN_HEDGES: "0",
    LOG_LEVEL: "silent",
    DATABASE_PATH: join(mkdtempSync(join(tmpdir(), "gapguard-")), "test.sqlite"),
  });
  Object.assign(chain, { usdc: 500_000_000n, xstock: 0n, debt: 0n, collateral: 0, ops: [], fault: null, owner: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", securityStuck: false });
  chain.outcomes.clear();
});

describe("opening a short, interrupted", () => {
  it("records each step of an uninterrupted hedge", async () => {
    const app = await boot();
    await runUntilStopped(app, "open", 50);
    expect(statuses(app)).toEqual(["confirmed"]);
    expect(app.listHedgeSteps(1).map((s) => `${s.step}:${s.status}`)).toEqual(["borrow:confirmed", "sell:confirmed"]);
  });

  it("leaves a pending record the moment a crash happens", async () => {
    chain.fault = { op: "borrow", fault: "crash-after-landing" };
    expect(await runUntilStopped(await boot(), "open", 50)).toBe("crashed");
    const app = await boot();
    expect(app.listPendingHedges()).toHaveLength(1);
    expect(app.listHedgeSteps(1)[0]).toMatchObject({ step: "borrow", status: "sent" });
  });

  it.each(["borrow:crash-after-landing", "sell:crash-before-send"])("finishes the sale after %s", async (at) => {
    const [op, fault] = at.split(":") as [string, string];
    chain.fault = { op, fault };
    await runUntilStopped(await boot(), "open", 50);
    const app = await boot();
    const [result] = await app.recoverInterruptedHedges(settings);
    expect(result?.outcome).toBe("completed");
    expect(chain.ops).toEqual(["borrow", "sell"]);
    expect(chain.xstock).toBe(0n);
    expect(app.listHedgeFillsBetween("QQQX", 0, Date.now() + 1)).toHaveLength(1);
  });

  it("does not sell twice when the sale had already landed", async () => {
    chain.fault = { op: "sell", fault: "crash-after-landing" };
    await runUntilStopped(await boot(), "open", 50);
    const [result] = await (await boot()).recoverInterruptedHedges(settings);
    expect(result?.outcome).toBe("completed");
    expect(chain.ops).toEqual(["borrow", "sell"]);
  });

  it("waits while a transaction may still land, and blocks new hedges meanwhile", async () => {
    chain.fault = { op: "borrow", fault: "crash-in-flight" };
    await runUntilStopped(await boot(), "open", 50);
    const app = await boot();
    expect((await app.recoverInterruptedHedges(settings))[0]?.outcome).toBe("waiting");
    await expect(app.recordHedge("open", "QQQX", 10, settings, "test")).rejects.toThrow(/still being recovered/);

    chain.outcomes.clear(); // the blockhash expires without it landing
    expect((await app.recoverInterruptedHedges(settings))[0]).toMatchObject({ outcome: "stopped" });
    expect(statuses(app)).toEqual(["failed"]);
    expect(chain.ops).toEqual([]);
  });

  it("trusts the debt over an RPC that has forgotten the borrow", async () => {
    chain.fault = { op: "borrow", fault: "crash-after-landing" };
    await runUntilStopped(await boot(), "open", 50);
    chain.outcomes.clear();
    expect((await (await boot()).recoverInterruptedHedges(settings))[0]?.outcome).toBe("completed");
    expect(chain.ops).toEqual(["borrow", "sell"]);
  });

  it("does not finish a stale request, and /unwind all then cleans it up", async () => {
    chain.fault = { op: "sell", fault: "crash-before-send" };
    await runUntilStopped(await boot(), "open", 50);
    const app = await boot();
    const [result] = await app.recoverInterruptedHedges(settings, Date.now() + app.FINISH_OPEN_WITHIN_MS + 1000);
    expect(result).toMatchObject({ outcome: "stopped", message: expect.stringContaining("NOT hedged") });
    expect(chain.ops).toEqual(["borrow"]);

    await app.recordHedge("unwind", "QQQX", "all", settings, "test");
    expect(chain).toMatchObject({ debt: 0n, collateral: 0 });
  });

  it("opens nothing new while a failed hedge has left borrowed stock behind", async () => {
    chain.fault = { op: "sell", fault: "reject" };
    const app = await boot();
    await runUntilStopped(app, "open", 50);
    expect(chain.ops).toEqual(["borrow"]);
    const refused = await app.recordHedge("open", "QQQX", 10, settings, "test").catch((e: Error) => e);
    expect(refused).toMatchObject({ message: expect.stringContaining("stopped halfway") });
    expect(chain.ops).toEqual(["borrow"]);
    expect(statuses(app)).toEqual(["failed"]);

    await app.recordHedge("unwind", "QQQX", "all", settings, "test");
    await app.recordHedge("open", "QQQX", 10, settings, "test");
    // Stock the owner keeps in this wallet later on is no reason to block again.
    chain.xstock += 500_000_000n;
    await app.recordHedge("open", "QQQX", 10, settings, "test");
    expect(statuses(app).filter((s) => s === "confirmed")).toHaveLength(3);
  });

  it("opens nothing new while stock was bought back but the loan wasn't repaid", async () => {
    const app = await boot();
    await runUntilStopped(app, "open", 50);
    chain.securityStuck = true; // the first way of repaying fails, and then the second
    chain.fault = { op: "repay", fault: "reject" };
    await runUntilStopped(app, "unwind", "all");
    await expect(app.recordHedge("open", "QQQX", 10, settings, "test")).rejects.toThrow(/stopped halfway/);
  });

  it("signs nothing while stopped, and lets the user repay by hand without resuming", async () => {
    chain.fault = { op: "sell", fault: "crash-before-send" };
    await runUntilStopped(await boot(), "open", 50);
    const app = await boot();
    expect((await app.recoverInterruptedHedges(stopped))[0]).toMatchObject({ outcome: "stopped", message: expect.stringMatching(/NOT hedged.*stopped, so nothing more was signed.*Close the hedge/) });
    expect(chain.ops).toEqual(["borrow"]);
    await app.recordHedge("unwind", "QQQX", "all", stopped, "manual:web");
    // It buys only the small margin for interest, because the borrowed stock is still there.
    expect(chain.ops).toEqual(["borrow", "buyback", "repay"]);
    expect(chain).toMatchObject({ debt: 0n, collateral: 0 });
    expect(chain.usdc).toBeGreaterThan(499_500_000n);
  });

  it("still waits for a sent transaction while stopped", async () => {
    chain.fault = { op: "sell", fault: "crash-in-flight" };
    await runUntilStopped(await boot(), "open", 50);
    const app = await boot();
    expect((await app.recoverInterruptedHedges(stopped))[0]?.outcome).toBe("waiting");
    await expect(app.recordHedge("unwind", "QQQX", "all", stopped, "manual:web")).rejects.toThrow(/interrupted/);
    chain.outcomes.clear();
    expect((await app.recoverInterruptedHedges(stopped))[0]?.outcome).toBe("stopped");
    await app.recordHedge("unwind", "QQQX", "all", stopped, "manual:web");
    expect(chain.debt).toBe(0n);
  });

  it("asks a user who pays from their own wallet to wait, not to resume", async () => {
    Object.assign(process.env, { TEST_WALLET: "false" });
    const app = await boot();
    app.getDb().prepare("INSERT INTO user_wallets (user_id, address, wallet_name, verified_ts) VALUES (1, ?, 'Phantom', 1)").run(chain.owner);
    const id = app.insertHedge({ ts: Date.now(), xstockTicker: "QQQX", mint: "m", side: "open", usdAmount: 50, priceUsd: 100, gapPctAtHedge: 0, triggeredBy: "manual:web", txSignature: null, status: "pending", notes: null, walletAddress: chain.owner });
    app.markHedgeStepSent(app.insertHedgeStep(id, "sell", { owner: chain.owner }), "in-flight", 100);
    const refusal = await app.recordHedge("unwind", "QQQX", "all", stopped, "manual:web").then(() => "", (e: Error) => e.message);
    expect(refusal).toMatch(/try again once that is settled/);
    expect(refusal).not.toMatch(/resume/i);
  });

  it("records a finished hedge as finished, even while stopped", async () => {
    chain.fault = { op: "sell", fault: "crash-after-landing" };
    await runUntilStopped(await boot(), "open", 50);
    expect((await (await boot()).recoverInterruptedHedges(stopped))[0]?.outcome).toBe("completed");
  });

  it("will not act from a different wallet", async () => {
    chain.fault = { op: "sell", fault: "crash-before-send" };
    await runUntilStopped(await boot(), "open", 50);
    chain.owner = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1";
    expect((await (await boot()).recoverInterruptedHedges(settings))[0]?.outcome).toBe("stopped");
    expect(chain.ops).toEqual(["borrow"]);
  });

  it("counts an interrupted hedge against the daily cap", async () => {
    chain.fault = { op: "borrow", fault: "crash-in-flight" };
    await runUntilStopped(await boot(), "open", 50);
    expect((await boot()).getRollingHedgeUsd(60_000)).toBe(50);
  });
});

describe("closing a short, interrupted", () => {
  beforeEach(async () => {
    await runUntilStopped(await boot(), "open", 50);
    chain.ops = [];
  });

  it.each([
    ["buyback", "crash-after-landing"],
    ["repay", "crash-before-send"],
    ["repay", "crash-after-landing"],
  ])("finishes a full unwind after %s %s, without repeating a step", async (op, fault) => {
    chain.fault = { op, fault };
    await runUntilStopped(await boot(), "unwind", "all");
    const app = await boot();
    expect((await app.recoverInterruptedHedges(settings))[0]?.outcome).toBe("completed");
    expect(chain.ops).toEqual(["buyback", "repay"]);
    expect(chain).toMatchObject({ debt: 0n, collateral: 0 });
    expect(app.listRecentHedges(1)[0]?.usdAmount).toBeCloseTo(50, 0);
  });

  it.each([
    ["repay", "crash-after-landing"],
    ["withdraw", "crash-before-send"],
    ["withdraw", "crash-after-landing"],
  ])("repays first when the security can't come back with it, and finishes after %s %s", async (op, fault) => {
    chain.securityStuck = true;
    chain.fault = { op, fault };
    await runUntilStopped(await boot(), "unwind", "all");
    const app = await boot();
    expect((await app.recoverInterruptedHedges(settings))[0]?.outcome).toBe("completed");
    expect(chain.ops).toEqual(["buyback", "repay", "withdraw"]);
    expect(chain).toMatchObject({ debt: 0n, collateral: 0 });
    expect(app.listRecentHedges(1)[0]?.usdAmount).toBeCloseTo(50, 0);
  });

  it.each([
    ["buyback", "crash-after-landing"],
    ["repay", "crash-before-send"],
  ])("signs nothing after %s %s while stopped, and lets the user finish by hand without buying twice", async (op, fault) => {
    chain.fault = { op, fault };
    await runUntilStopped(await boot(), "unwind", "all");
    const app = await boot();
    expect((await app.recoverInterruptedHedges(stopped))[0]).toMatchObject({ outcome: "stopped", message: expect.stringMatching(/only partly closed.*Close it again/) });
    expect(chain.ops).toEqual(["buyback"]);
    await app.recordHedge("unwind", "QQQX", "all", stopped, "manual:web");
    expect(chain.ops).toEqual(["buyback", "repay"]);
    expect(chain).toMatchObject({ debt: 0n, collateral: 0 });
  });

  it("finishes a partial unwind without closing the rest", async () => {
    const before = chain.debt;
    chain.fault = { op: "buyback", fault: "crash-after-landing" };
    await runUntilStopped(await boot(), "unwind", 20);
    expect((await (await boot()).recoverInterruptedHedges(settings))[0]?.outcome).toBe("completed");
    expect(chain.ops).toEqual(["buyback", "repay"]);
    expect(Number(before - chain.debt) / 1e8).toBeCloseTo(0.2);
  });

  it("does not start an unwind that never got going", async () => {
    chain.fault = { op: "buyback", fault: "crash-before-send" };
    await runUntilStopped(await boot(), "unwind", "all");
    expect((await (await boot()).recoverInterruptedHedges(settings))[0]?.outcome).toBe("stopped");
    expect(chain.ops).toEqual([]);
  });
});

describe("without a crash", () => {
  it("still repays the loan when the security can't come back with it", async () => {
    const app = await boot();
    await app.recordHedge("open", "QQQX", 50, settings, "test");
    chain.securityStuck = true;
    await app.recordHedge("unwind", "QQQX", "all", settings, "test");
    expect(chain.ops).toEqual(["borrow", "sell", "buyback", "repay", "withdraw"]);
    expect(statuses(app)).toEqual(["confirmed", "confirmed"]);
  });

  it("carries on when the connection drops but the transaction landed", async () => {
    chain.fault = { op: "borrow", fault: "timeout-after-landing" };
    const app = await boot();
    await app.recordHedge("open", "QQQX", 50, settings, "test");
    expect(statuses(app)).toEqual(["confirmed"]);
    expect(chain.ops).toEqual(["borrow", "sell"]);
  });

  it("records a rejected step as failed, not pending", async () => {
    chain.fault = { op: "sell", fault: "reject" };
    const app = await boot();
    await expect(app.recordHedge("open", "QQQX", 50, settings, "test")).rejects.toThrow(/flat, not short/);
    expect(app.listPendingHedges()).toHaveLength(0);
  });

  it("refuses a second hedge while one is running", async () => {
    chain.fault = { op: "borrow", fault: "crash-before-send" };
    const app = await boot();
    await runUntilStopped(app, "open", 50);
    await expect(app.recordHedge("open", "QQQX", 10, settings, "test")).rejects.toThrow(/still running/);
  });
});
