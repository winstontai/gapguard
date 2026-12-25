/** Changing which wallet pays, around open hedges, and where the separate wallet may be used. No network, throwaway keys. */
import { createPrivateKey, sign } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(process.env, {
    RUN_MODE: "mainnet-live",
    TEST_WALLET: "false",
    WALLET_PRIVATE_KEY: "",
    WALLET_KEYPAIR_PATH: "",
    SOLANA_RPC_URL: "http://127.0.0.1:1",
    SOLANA_WS_URL: "ws://127.0.0.1:1",
    TELEGRAM_BOT_TOKEN: "",
    TELEGRAM_OWNER_CHAT_ID: "",
    MAX_USD_PER_HEDGE: "100",
    MAX_DAILY_USD: "500",
    MIN_SECONDS_BETWEEN_HEDGES: "0",
    SNAPTRADE_CLIENT_ID: "",
    SNAPTRADE_CONSUMER_KEY: "",
    DATABASE_PATH: ":memory:",
    LOG_LEVEL: "silent",
  });
});

const chain = vi.hoisted(() => ({ debts: new Map<string, number>(), localCopy: false, pricing: [] as object[] }));
vi.mock("../src/hedge/kamino.js", async (original) => ({
  ...(await original<object>()),
  getKaminoAccount: async (address: string) => ({ debtUsd: chain.debts.get(address) ?? 0, collateralUsd: 0, debts: new Map(), debtPricing: chain.pricing }),
}));
vi.mock("../src/wallet/localCopy.js", () => ({ isLocalCopy: async () => chain.localCopy, assertLocalCopy: async () => {} }));

import { withHedgeLock } from "../src/hedge/journal.js";
import { assertOnlyOurLoans, hedgeWalletAt, leavesOnlyInterest, loanToClose } from "../src/hedge/wallets.js";
import { getDb, insertHedge, insertHedgeStep, listOpenedLoans, settleHedgeStep, type HedgeStepData } from "../src/portfolio/db.js";
import { OWNER_ID, runAsUser } from "../src/users/context.js";
import { verifiedWallet } from "../src/wallet/ownership.js";
import { resolveTicker } from "../src/xstocks/resolver.js";
import { handleWalletRoute } from "../src/web/walletRoutes.js";

const [a, b, c] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
const at = (key: Keypair) => key.publicKey.toBase58();
const asOwner = <T>(fn: () => T): T => runAsUser(OWNER_ID, fn);
const post = (path: string, body: Record<string, unknown> = {}) => handleWalletRoute(`POST /api/wallet/${path}`, body) as Promise<any>;
const signText = (key: Keypair, text: string) =>
  sign(null, Buffer.from(text), createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), key.secretKey.slice(0, 32)]), format: "der", type: "pkcs8" })).toString("base64");
const start = async (key: Keypair) => signText(key, (await post("prove/start", { address: at(key) })).message);
const finish = (signature: string) => post("prove/finish", { signature, wallet: "Phantom" });
const prove = async (key: Keypair) => finish(await start(key));

function hedgeOpensIn(key: Keypair) {
  const id = insertHedge({ ts: Date.now(), xstockTicker: "QQQX", mint: "m", side: "open", usdAmount: 50, priceUsd: 100, gapPctAtHedge: 0, triggeredBy: "test", txSignature: "s", status: "confirmed", notes: null, walletAddress: at(key) });
  step(id, "borrow", { qtyBase: "50000000" });
  chain.debts.set(at(key), 50);
  return id;
}
function step(hedgeId: number, name: "borrow" | "repay", data: Partial<HedgeStepData>, status: "confirmed" | "failed" = "confirmed") {
  settleHedgeStep(insertHedgeStep(hedgeId, name, { owner: "o", ...data }), status);
}

afterEach(() => {
  chain.debts.clear();
  chain.pricing = [];
  chain.localCopy = false;
  getDb().exec("DELETE FROM user_wallets; DELETE FROM limited_wallets; DELETE FROM hedge_steps; DELETE FROM hedge_ledger");
});

it("refuses another wallet when a hedge was opened after its proof began", () =>
  asOwner(async () => {
    await prove(a);
    const signature = await start(b);
    hedgeOpensIn(a);
    await expect(finish(signature)).rejects.toThrow(/close your open hedges/);
    expect(verifiedWallet()?.address).toBe(at(a));
    expect(hedgeWalletAt(at(a))).toBeDefined();
    chain.debts.clear();
    await prove(b);
    expect(verifiedWallet()?.address).toBe(at(b));
  }));

it("always lets the user go back to the wallet that has the open hedge", () =>
  asOwner(async () => {
    await prove(b);
    hedgeOpensIn(a);
    await expect(start(c)).rejects.toThrow(/close your open hedges/);
    await prove(a);
    expect(hedgeWalletAt(at(a))).toBeDefined();
  }));

it("keeps the paying wallet as it is while a hedge is running", () =>
  asOwner(async () => {
    await prove(a);
    const signature = await start(b);
    await withHedgeLock(async () => {
      await expect(finish(signature)).rejects.toThrow(/right now/);
      await expect(post("forget")).rejects.toThrow(/right now/);
    });
    expect(verifiedWallet()?.address).toBe(at(a));
  }));

it("doesn't offer the separate wallet with real money", () =>
  asOwner(async () => {
    for (const path of ["limited/plan", "limited/create", "limited/add"]) await expect(post(path, { hedgeUsd: 50, usdc: 300 })).rejects.toThrow(/isn't available with real money/);
    expect(await post("hedging")).toMatchObject({ separateAvailable: false });
  }));

describe("loans in the user's own wallet", () => {
  const qqqx = resolveTicker("QQQX")!;
  const mine = async () => {
    await prove(a);
    return hedgeWalletAt(at(a))!;
  };

  it("counts what was borrowed for hedges and not repaid", () =>
    asOwner(async () => {
      const id = hedgeOpensIn(a);
      const owed = () => listOpenedLoans(at(a)).get("QQQX")?.left;
      expect(owed()).toBe(50_000_000n);
      step(id, "borrow", { qtyBase: "9" }, "failed");
      step(id, "repay", { qtyBase: "20000000" }, "failed");
      expect(owed()).toBe(50_000_000n);
      step(id, "repay", { qtyBase: "20000000" });
      expect(owed()).toBe(30_000_000n);
      // Repaying everything includes interest, and less can't be owed than nothing.
      step(id, "repay", { qtyBase: "30100000", closeAll: true });
      expect(owed()).toBeUndefined();
      // Rounding can leave a base unit behind, which isn't a loan.
      step(id, "borrow", { qtyBase: "7355701" });
      step(id, "repay", { qtyBase: "7355700" });
      expect(owed()).toBeUndefined();
      expect(listOpenedLoans(at(b)).size).toBe(0);
    }));

  it("closes ours with its interest, and leaves the rest", () =>
    asOwner(async () => {
      const wallet = await mine();
      hedgeOpensIn(a); // 0.5 tokens
      expect(loanToClose(wallet, qqqx, 0.51)).toBe(0.51);
      expect(loanToClose(wallet, qqqx, 0.8)).toBe(0.5);
      expect(loanToClose({ ...wallet, kind: "limited" }, qqqx, 0.8)).toBe(0.8);
    }));

  it("still knows the interest is ours after most of the loan was repaid", () =>
    asOwner(async () => {
      const wallet = await mine();
      const id = hedgeOpensIn(a); // 0.5 tokens
      step(id, "repay", { qtyBase: "47000000" });
      // 0.03 of it is left, plus interest on all 0.5.
      expect(loanToClose(wallet, qqqx, 0.0385)).toBe(0.0385);
      expect(loanToClose(wallet, qqqx, 0.09)).toBe(0.03);
      expect(leavesOnlyInterest(wallet, qqqx, 0.02)).toBe(false);
      expect(leavesOnlyInterest(wallet, qqqx, 0.03)).toBe(true);
      chain.debts.set(at(a), 3.85);
      chain.pricing = [{ mint: qqqx.mint, qty: 0.0385, oraclePriceUsd: 100, borrowFactor: 1.66 }];
      await expect(assertOnlyOurLoans(wallet)).resolves.toBeUndefined();
      // Paid off, so the next loan starts over.
      step(id, "repay", { qtyBase: "3850000", closeAll: true });
      step(id, "borrow", { qtyBase: "3000000" });
      expect(loanToClose(wallet, qqqx, 0.0385)).toBe(0.03);
    }));

  it("refuses to hedge next to a loan or money of the user's own", () =>
    asOwner(async () => {
      const wallet = await mine();
      await expect(assertOnlyOurLoans(wallet)).resolves.toBeUndefined();
      chain.debts.set(at(a), 50);
      await expect(assertOnlyOurLoans(wallet)).rejects.toThrow(/isn't part of an open hedge/);
      hedgeOpensIn(a);
      chain.pricing = [{ mint: qqqx.mint, qty: 0.5, oraclePriceUsd: 100, borrowFactor: 1.66 }];
      await expect(assertOnlyOurLoans(wallet)).resolves.toBeUndefined();
      chain.debts.set(at(a), 90);
      await expect(assertOnlyOurLoans(wallet)).rejects.toThrow(/isn't part of an open hedge/);
    }));

  it("don't stop the user from changing or forgetting the wallet", () =>
    asOwner(async () => {
      await prove(a);
      chain.debts.set(at(a), 90);
      await prove(b);
      expect(await post("forget")).toEqual({ forgotten: true });
    }));
});
