/** Changing which wallet pays, around open hedges, and where the separate wallet may be used. No network, throwaway keys. */
import { createPrivateKey, sign } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { afterEach, expect, it, vi } from "vitest";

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

const chain = vi.hoisted(() => ({ debts: new Map<string, number>(), localCopy: false }));
vi.mock("../src/hedge/kamino.js", async (original) => ({
  ...(await original<object>()),
  getKaminoAccount: async (address: string) => ({ debtUsd: chain.debts.get(address) ?? 0, collateralUsd: 0, debts: new Map() }),
}));
vi.mock("../src/wallet/localCopy.js", () => ({ isLocalCopy: async () => chain.localCopy, assertLocalCopy: async () => {} }));

import { withHedgeLock } from "../src/hedge/journal.js";
import { hedgeWalletAt } from "../src/hedge/wallets.js";
import { getDb, insertHedge } from "../src/portfolio/db.js";
import { OWNER_ID, runAsUser } from "../src/users/context.js";
import { verifiedWallet } from "../src/wallet/ownership.js";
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
  insertHedge({ ts: Date.now(), xstockTicker: "QQQX", mint: "m", side: "open", usdAmount: 50, priceUsd: 100, gapPctAtHedge: 0, triggeredBy: "test", txSignature: "s", status: "confirmed", notes: null, walletAddress: at(key) });
  chain.debts.set(at(key), 50);
}

afterEach(() => {
  chain.debts.clear();
  chain.localCopy = false;
  getDb().exec("DELETE FROM user_wallets; DELETE FROM limited_wallets; DELETE FROM hedge_ledger");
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
