/** Limits, Pause and prices, checked at the moment that counts. Simulated chain: no network, no wallet, no money. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../src/settings.js";
import type { OnSigned } from "../src/wallet/send.js";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const s = vi.hoisted(() => ({
  /** Per raw token, as Kamino has it. */
  live: 100,
  shares: 1,
  oracle: 100,
  /** What Jupiter actually trades at. */
  market: 100,
  debt: 0n,
  loanUsd: 0,
  ops: [] as string[],
  borrowed: 0n,
  spentUsdc: 0n,
  settings: { maxUsdPerHedge: 100, maxDailyUsd: 500, minSecondsBetweenHedges: 0, gapAlertThresholdPct: 2, paused: false } as Settings,
  onPrice: null as (() => void) | null,
  onSign: null as (() => void) | null,
  precheckFails: false,
}));

function send(op: string, onSigned?: OnSigned): string {
  s.onSign?.();
  onSigned?.(`${op}-sig`, 100);
  s.ops.push(op);
  return `${op}-sig`;
}

vi.mock("../src/wallet/connection.js", () => ({ getConnection: () => ({}) }));
vi.mock("../src/wallet/keypair.js", () => ({ loadKeypair: () => ({ publicKey: { toBase58: () => "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" } }) }));
vi.mock("../src/wallet/balances.js", () => ({ getRawTokenBalance: async (_: unknown, mint: string) => (mint === USDC ? 10n ** 12n : 0n) }));
vi.mock("../src/market/gap.js", () => ({
  getGapReading: async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    s.onPrice?.();
    return { livePrice: s.live / s.shares, token: { usd: s.live, shares: s.shares }, gapPct: 1 };
  },
}));
vi.mock("../src/hedge/jupiter.js", () => ({
  USDC_MINT: USDC,
  getQuote: async (input: string, output: string, amount: bigint) => {
    const price = BigInt(s.market);
    const out = input === USDC ? (amount * 100n) / price : (amount * price) / 100n;
    return { inputMint: input, outputMint: output, inAmount: `${amount}`, outAmount: `${out}`, otherAmountThreshold: `${(out * 995n) / 1000n}` };
  },
  precheckSwap: async () => {
    if (s.precheckFails) throw new (await import("../src/hedge/riskLimits.js")).RiskLimitError("not signed");
  },
  executeSwap: async (_w: unknown, q: { inputMint: string; inAmount: string }, _text: string, onSigned?: OnSigned) => {
    const signature = send(q.inputMint === USDC ? "buyback" : "sell", onSigned);
    if (q.inputMint === USDC) s.spentUsdc += BigInt(q.inAmount);
    return signature;
  },
}));
vi.mock("../src/hedge/kamino.js", () => ({
  getKaminoAccount: async (_: string, [mint]: string[]) => ({ collateralUsd: 0, debtUsd: s.loanUsd, debts: new Map([[mint, Number(s.debt) / 1e8]]) }),
  getShortContext: async (_: string, mint: string) => ({
    borrowable: true,
    availableQty: 1e6,
    borrowFactor: 1.66,
    oraclePriceUsd: s.oracle,
    account: { collateralUsd: 0, debtUsd: s.loanUsd, debtUsdBorrowFactorAdjusted: 0, debts: s.debt > 0n ? new Map([[mint, Number(s.debt) / 1e8]]) : new Map() },
  }),
  executeKaminoOp: async (_w: unknown, op: { kind: string; qtyBase: bigint }, _text: string, onSigned?: OnSigned) => {
    const signature = send(op.kind === "repayAndWithdraw" ? "repay" : op.kind, onSigned);
    if (op.kind === "borrow") s.borrowed += op.qtyBase;
    return signature;
  },
}));

async function boot(mode: "mainnet-live" | "mainnet-dry-run") {
  process.env.RUN_MODE = mode;
  vi.resetModules();
  const { recordHedge } = await import("../src/hedge/executor.js");
  const { RiskLimitError } = await import("../src/hedge/riskLimits.js");
  const db = await import("../src/portfolio/db.js");
  const hedge = (side: "open" | "unwind", amount: number | "all", by = "test") => recordHedge(side, "QQQX", amount, () => s.settings, by);
  /** Refused with the error that promises nothing was sent, and nothing was. */
  const expectRefused = async (attempt: Promise<unknown>, why: RegExp) => {
    const err = await attempt.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(RiskLimitError);
    expect((err as Error).message).toMatch(why);
    expect(s.ops).toEqual([]);
  };
  return { hedge, expectRefused, ...db };
}

beforeEach(() => {
  Object.assign(process.env, {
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
  Object.assign(s, { live: 100, shares: 1, oracle: 100, market: 100, debt: 0n, loanUsd: 0, ops: [], borrowed: 0n, spentUsdc: 0n, onPrice: null, onSign: null, precheckFails: false });
  s.settings = { maxUsdPerHedge: 100, maxDailyUsd: 500, minSecondsBetweenHedges: 0, gapAlertThresholdPct: 2, paused: false } as Settings;
});

describe("limits", () => {
  it.each(["mainnet-dry-run", "mainnet-live"] as const)("hold when hedges overlap (%s)", async (mode) => {
    const app = await boot(mode);
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => app.hedge("open", 100)));
    expect(results.filter((r) => r.status === "fulfilled").length).toBeLessThanOrEqual(5);
    expect(app.getRollingHedgeUsd(60_000)).toBeLessThanOrEqual(500);
  });

  it("allow exactly the daily limit when simulated hedges overlap", async () => {
    const app = await boot("mainnet-dry-run");
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => app.hedge("open", 100)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
  });

  it("cap everything open at once, though the daily limit has room again", async () => {
    s.loanUsd = 460;
    const app = await boot("mainnet-live");
    await app.expectRefused(app.hedge("open", 50), /limit on all open hedges/);
    await app.hedge("open", 40);
  });

  it("cap simulated hedges too, at today's price, and free up when one closes", async () => {
    s.settings = { ...s.settings, maxDailyUsd: 10_000, maxOpenUsd: 150 };
    const app = await boot("mainnet-dry-run");
    await app.hedge("open", 100);
    s.live = 130;
    await app.expectRefused(app.hedge("open", 30), /\$130.00 is hedged already/);
    await app.hedge("open", 20);
    await app.hedge("unwind", "all");
    await app.hedge("open", 100);
  });

  it("hold the open cap when simulated hedges overlap", async () => {
    s.settings = { ...s.settings, maxDailyUsd: 10_000, maxOpenUsd: 300 };
    const app = await boot("mainnet-dry-run");
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => app.hedge("open", 100)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
  });

  it("keep the wait between hedges when they overlap", async () => {
    s.settings.minSecondsBetweenHedges = 60;
    const app = await boot("mainnet-dry-run");
    const results = await Promise.allSettled([app.hedge("open", 10), app.hedge("open", 10)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("use a limit that was lowered while the price was loading", async () => {
    const app = await boot("mainnet-live");
    s.onPrice = () => (s.settings = { ...s.settings, maxUsdPerHedge: 20 });
    await app.expectRefused(app.hedge("open", 50), /per-hedge cap/);
  });
});

describe("Pause", () => {
  it.each(["open", "unwind"] as const)("stops an %s while the price is loading", async (side) => {
    s.debt = 50_000_000n;
    const app = await boot("mainnet-live");
    s.onPrice = () => (s.settings = { ...s.settings, paused: true });
    await app.expectRefused(app.hedge(side, 50), /paused/);
  });

  it.each(["open", "unwind"] as const)("stops an %s right before its first transaction is sent", async (side) => {
    s.debt = 50_000_000n;
    const app = await boot("mainnet-live");
    s.onSign = () => (s.settings = { ...s.settings, paused: true });
    await app.expectRefused(app.hedge(side, 50), /paused/);
    expect(app.listPendingHedges()).toHaveLength(0);
    expect(app.listHedgeSteps(1).map((step) => step.status)).toEqual(["failed"]);
  });

  it.each(["manual:web", "manual:telegram", "approved"])("lets a person close after Stop (%s), and still opens nothing", async (by) => {
    s.debt = 50_000_000n;
    s.settings = { ...s.settings, paused: true };
    const app = await boot("mainnet-live");
    await app.expectRefused(app.hedge("open", 50, by), /paused/);
    await app.hedge("unwind", 20, by);
    expect(s.ops.at(-1)).toBe("repay");
  });

  it.each(["auto:reopen", "auto", "fork:e2e", ""])("closes nothing by itself after Stop (%s)", async (by) => {
    s.debt = 50_000_000n;
    s.settings = { ...s.settings, paused: true };
    const app = await boot("mainnet-live");
    await app.expectRefused(app.hedge("unwind", 20, by), /paused/);
  });

  it.each(["onPrice", "onSign"] as const)("cancels a close asked for after Stop when Stop is pressed again (%s)", async (moment) => {
    s.debt = 50_000_000n;
    const app = await boot("mainnet-live");
    const store = new (await import("../src/settings.js")).SettingsStore();
    s.settings = { ...s.settings, paused: true };
    s[moment] = () => store.set("paused", true);
    await app.expectRefused(app.hedge("unwind", 20, "manual:web"), /paused/);
    s[moment] = null;
    await app.hedge("unwind", 20, "manual:web");
  });

  it("cancels an approved close when Stop is pressed while it waits its turn or its price", async () => {
    const app = await boot("mainnet-dry-run");
    const { Protection } = await import("../src/protection/engine.js");
    const { insertProposal, getProposal } = await import("../src/protection/proposals.js");
    const { SettingsStore } = await import("../src/settings.js");
    const { getGapReading } = await import("../src/market/gap.js");
    const store = new SettingsStore();
    await app.hedge("open", 50, "approved");
    const suggest = () => insertProposal({ side: "unwind", sessionEnd: 1, ticker: "QQQ", xstockTicker: "QQQX", usdAmount: 50, shares: 1, livePrice: 100, refClose: 100, gapPct: 0, costUsd: 0, reason: "", blockedReason: null }, 1);
    const protection = new Protection(store, { gap: getGapReading, available: true });
    const id = suggest();

    s.onPrice = () => { s.onPrice = null; store.set("paused", true); };
    await app.expectRefused(protection.approve(id), /paused/);
    expect(getProposal(id)!.status).toBe("pending");

    // Behind another request, and with Stop on already: a second press counts too.
    const first = protection.approve(999).catch(() => {});
    const second = protection.approve(id);
    store.set("paused", true);
    await app.expectRefused(second, /paused/);
    await first;

    // Asked for after Stop, it goes ahead.
    await protection.approve(id);
    expect(getProposal(id)!.status).toBe("executed");
  });

  it("cancels a live /unwind when Stop is pressed while its first reply is being sent", async () => {
    Object.assign(process.env, { TELEGRAM_BOT_TOKEN: "1:token", TELEGRAM_OWNER_CHAT_ID: "5" });
    s.debt = 50_000_000n;
    await boot("mainnet-live");
    const [{ getBot }, { registerCommands }, { SettingsStore }] = await Promise.all([import("../src/telegram/bot.js"), import("../src/telegram/commands.js"), import("../src/settings.js")]);
    const store = new SettingsStore();
    registerCommands(store, (() => ({})) as never);
    const bot = getBot();
    bot.botInfo = { id: 1, is_bot: true, first_name: "g", username: "g_bot" } as never;
    const replies: string[] = [];
    let stopOnReply = true;
    bot.api.config.use(async (_prev, _method, payload) => {
      const { text } = payload as { text: string };
      if (text.startsWith("Executing") && stopOnReply) store.set("paused", true);
      replies.push(text);
      return { ok: true, result: {} } as never;
    });
    let n = 0;
    const unwind = async () => {
      const from = { id: 5, is_bot: false, first_name: "x" };
      await bot.handleUpdate({ update_id: ++n, message: { message_id: n, date: Math.floor(Date.now() / 1000), chat: { id: 5, type: "private", first_name: "x" }, from, text: "/unwind QQQ 20", entities: [{ type: "bot_command", offset: 0, length: 7 }] } } as never);
      await vi.waitFor(() => expect(replies.at(-1)).not.toMatch(/^Executing/));
      return replies.at(-1)!;
    };
    expect(await unwind()).toMatch(/Refused: hedging is paused/);
    expect(s.ops).toEqual([]);
    stopOnReply = false;
    replies.push("Executing"); // so the wait above is for this command's own answer
    expect(await unwind()).not.toMatch(/Refused/);
    expect(s.ops.at(-1)).toBe("repay");
    Object.assign(process.env, { TELEGRAM_BOT_TOKEN: "", TELEGRAM_OWNER_CHAT_ID: "" });
  });

  it("does not leave a loan unsold when it comes after the borrow", async () => {
    const app = await boot("mainnet-live");
    s.onSign = () => {
      if (s.ops.length > 0) s.settings = { ...s.settings, paused: true };
    };
    await app.hedge("open", 50);
    expect(s.ops).toEqual(["borrow", "sell"]);
  });
});

describe("prices", () => {
  it.each([
    [20, 100],
    [100, 20],
    [100, 112],
    [-1, 100],
    [100, 0],
  ])("refuse a new short at a live price of %d when Kamino says %d", async (live, oracle) => {
    Object.assign(s, { live, oracle });
    const app = await boot("mainnet-live");
    await app.expectRefused(app.hedge("open", 50), /apart|isn't usable/);
  });

  it("size a short by the higher price when they differ a little", async () => {
    Object.assign(s, { live: 100, oracle: 105 });
    const app = await boot("mainnet-live");
    await app.hedge("open", 50);
    expect(Number(s.borrowed) / 1e8).toBeCloseTo(50 / 105, 5);
  });

  it("refuse a sale far below the market before anything is borrowed", async () => {
    s.market = 90;
    const app = await boot("mainnet-live");
    await app.expectRefused(app.hedge("open", 50), /below the \$100.00 market price/);
  });

  it("refuse a suspicious sale transaction before anything is borrowed", async () => {
    s.precheckFails = true;
    const app = await boot("mainnet-live");
    await app.expectRefused(app.hedge("open", 50), /not signed/);
  });

  it.each([
    [20, 100],
    [100, 80],
  ])("still close a short, at the market's cost, with a live price of %d and Kamino at %d", async (live, oracle) => {
    Object.assign(s, { live, oracle, debt: 50_000_000n });
    const app = await boot("mainnet-live");
    await app.hedge("unwind", "all");
    expect(s.ops.slice(0, 2)).toEqual(["buyback", "repay"]);
    expect(Number(s.spentUsdc) / 1e6).toBeGreaterThan(50);
    expect(Number(s.spentUsdc) / 1e6).toBeLessThan(52);
  });

  it("don't spend extra when both prices are far too high", async () => {
    Object.assign(s, { live: 500, oracle: 500, debt: 50_000_000n });
    const app = await boot("mainnet-live");
    await app.hedge("unwind", "all");
    expect(Number(s.spentUsdc) / 1e6).toBeLessThan(52);
  });

  it("refuse a buyback far above the market", async () => {
    Object.assign(s, { market: 120, debt: 50_000_000n });
    const app = await boot("mainnet-live");
    await app.expectRefused(app.hedge("unwind", "all"), /above the \$100.00 market price/);
  });
});

describe("an xStock that stands for more than one share", () => {
  // One raw token is worth $100 and stands for 1.25 shares of $80.
  beforeEach(() => void Object.assign(s, { shares: 1.25 }));

  it("is borrowed by what a token is worth, and recorded per share", async () => {
    const app = await boot("mainnet-live");
    const opened = await app.hedge("open", 50);
    expect(Number(s.borrowed) / 1e8).toBeCloseTo(0.5, 6);
    expect(opened.priceUsd).toBeCloseTo(80, 6);
    const [fill] = app.listHedgeFillsBetween("QQQX", 0, Date.now() + 1);
    expect(fill!.priceUsd).toBeCloseTo(80, 6);
    expect(app.listHedgeSteps(1).at(-1)!.data).toMatchObject({ shares: 1.25 });
  });

  it("is worth the same in dollars when it is closed", async () => {
    Object.assign(s, { debt: 50_000_000n });
    const app = await boot("mainnet-live");
    const closed = await app.hedge("unwind", "all");
    expect(closed.priceUsd).toBeCloseTo(80, 0);
    expect(closed.usdAmount).toBeCloseTo(50, 0);
  });
});
