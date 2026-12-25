import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsStore } from "../src/settings.js";

const state = vi.hoisted(() => ({ collateralUsd: 415, livePrice: 100, broken: false }));

vi.hoisted(() => {
  Object.assign(process.env, {
    RUN_MODE: "mainnet-live",
    TEST_WALLET: "true",
    DATABASE_PATH: ":memory:",
    WALLET_PRIVATE_KEY: "unused",
    SOLANA_RPC_URL: "http://127.0.0.1:1",
    SOLANA_WS_URL: "ws://127.0.0.1:1",
    MAX_USD_PER_HEDGE: "100",
    MAX_DAILY_USD: "500",
    MIN_SECONDS_BETWEEN_HEDGES: "0",
    LOG_LEVEL: "silent",
  });
});
vi.mock("../src/wallet/keypair.js", () => ({ loadKeypair: () => ({ publicKey: { toBase58: () => "owner" } }) }));
vi.mock("../src/hedge/recovery.js", () => ({ recoverInterruptedHedges: async () => [] }));
vi.mock("../src/market/priceFeed.js", () => ({
  getLivePrices: async (mints: string[]) => new Map(mints.map((m) => [m, { usdPrice: state.livePrice / 2, token: { usd: state.livePrice, shares: 2 } }])),
}));
vi.mock("../src/hedge/kamino.js", () => ({
  getKaminoAccount: async (_: string, mints: string[]) => {
    if (state.broken) throw new Error("rpc down");
    const mint = mints[0] as string;
    return {
      collateralUsd: state.collateralUsd,
      debtUsdBorrowFactorAdjusted: 166,
      liquidationLtv: 0.75,
      debts: new Map([[mint, 1]]),
      debtPricing: [{ mint, qty: 1, oraclePriceUsd: 100, borrowFactor: 1.66 }],
    };
  },
}));

const tested = vi.hoisted(() => ({ passed: 0 }));
vi.mock("../src/telegram/bot.js", async (original) => ({ ...(await original<object>()), telegramTestsPassed: () => tested.passed }));

const { createSafetyChecker } = await import("../src/hedge/safety.js");
const store = { get: () => ({ paused: false }) } as unknown as SettingsStore;

beforeEach(() => Object.assign(state, { collateralUsd: 415, livePrice: 100, broken: false }));

describe("createSafetyChecker", () => {
  it("is quiet when healthy, then alerts once when the live price climbs", async () => {
    const sent: string[] = [];
    const checker = createSafetyChecker(store, async (text) => sent.push(text) > 0);
    await checker.check();
    expect(sent).toHaveLength(0);

    state.livePrice = 160; // Kamino's own price has not moved
    await checker.check();
    await checker.check();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/near liquidation/);
    expect(sent[0]).toMatch(/Kamino may catch up/);
  });

  it("reports a risk that is still there again once a Telegram test message has arrived", async () => {
    const sent: string[] = [];
    const checker = createSafetyChecker(store, async (text) => sent.push(text) > 0);
    state.livePrice = 160;
    await checker.check();
    await checker.check();
    expect(sent).toHaveLength(1);
    tested.passed++;
    await checker.check();
    await checker.check();
    expect(sent).toHaveLength(2);

    state.livePrice = 100;
    tested.passed++;
    await checker.check();
    expect(sent).toHaveLength(2);
  });

  it("sends again if the message was not delivered", async () => {
    state.collateralUsd = 235;
    const notify = vi.fn(async () => false);
    const checker = createSafetyChecker(store, notify);
    await checker.check();
    await checker.check();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("says so, once, when it can no longer see the loan", async () => {
    state.broken = true;
    const sent: string[] = [];
    const checker = createSafetyChecker(store, async (text) => sent.push(text) > 0);
    for (let i = 0; i < 8; i++) await checker.check();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/Can't check liquidation risk/);
  });
});
