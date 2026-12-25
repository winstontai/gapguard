/** Proving a wallet, approving in it, and the limits of the separate one. No network, throwaway keys. */
import { createPrivateKey, sign } from "node:crypto";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

vi.mock("../src/wallet/localCopy.js", () => ({ isLocalCopy: async () => true, assertLocalCopy: async () => {} }));

import { currentHedgeWallet, hedgeWalletAt, hedgeWalletMode } from "../src/hedge/wallets.js";
import { addHolding, getDb } from "../src/portfolio/db.js";
import { OWNER_ID, runAsUser } from "../src/users/context.js";
import { answerApproval, assertPageOpen, declineApproval, pendingApproval, requestApproval } from "../src/wallet/approvals.js";
import type { BuiltTx } from "../src/wallet/hedgeWallet.js";
import { planLimits } from "../src/wallet/limitedWallet.js";
import { finishOwnershipProof, forgetVerifiedWallet, startOwnershipProof, verifiedWallet } from "../src/wallet/ownership.js";
import { handleWalletRoute } from "../src/web/walletRoutes.js";

const user = Keypair.generate();
const other = Keypair.generate();
const address = user.publicKey.toBase58();
const LIGHTHOUSE = new PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95");
const blockhash = Keypair.generate().publicKey.toBase58();

const asOwner = <T>(fn: () => T): T => runAsUser(OWNER_ID, fn);
const signText = (key: Keypair, text: string) =>
  sign(null, Buffer.from(text), createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), key.secretKey.slice(0, 32)]), format: "der", type: "pkcs8" })).toString("base64");

const pay = (lamports = 5) => SystemProgram.transfer({ fromPubkey: user.publicKey, toPubkey: other.publicKey, lamports });
const compile = (ixs: TransactionInstruction[], payer = user.publicKey, hash = blockhash) =>
  new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: hash, instructions: ixs }).compileToV0Message());
const built = (): BuiltTx => ({ tx: compile([pay()]), tables: [], blockhash, lastValidBlockHeight: 1, text: "Pay 5" });
const signed = (tx: VersionedTransaction, key = user) => {
  tx.sign([key]);
  return Buffer.from(tx.serialize()).toString("base64");
};

function prove(key = user) {
  const { message } = startOwnershipProof(key.publicKey.toBase58());
  return finishOwnershipProof(signText(key, message), "Phantom");
}

beforeEach(() => vi.useFakeTimers({ now: Date.now() }));
afterEach(() => {
  vi.useRealTimers();
  getDb().exec("DELETE FROM user_wallets; DELETE FROM limited_wallets");
});

describe("proving a wallet is yours", () => {
  it("accepts the right signature, once", () =>
    asOwner(() => {
      const { message } = startOwnershipProof(address);
      expect(message).toContain(address);
      const signature = signText(user, message);
      expect(finishOwnershipProof(signature, "Phantom")).toEqual({ address, walletName: "Phantom" });
      expect(verifiedWallet()?.address).toBe(address);
      expect(() => finishOwnershipProof(signature, "Phantom")).toThrow(/too long/);
    }));

  it("refuses someone else's signature, an old message and a late answer", () =>
    asOwner(() => {
      const { message } = startOwnershipProof(address);
      expect(() => finishOwnershipProof(signText(other, message), "Phantom")).toThrow(/doesn't match/);
      startOwnershipProof(address);
      expect(() => finishOwnershipProof(signText(user, message), "Phantom")).toThrow(/doesn't match/);
      const late = startOwnershipProof(address).message;
      expect(() => finishOwnershipProof(signText(user, late), "Phantom", Date.now() + 301_000)).toThrow(/too long/);
      expect(verifiedWallet()).toBeNull();
    }));

  it("keeps one person's message from proving another person's wallet", () => {
    const { message } = asOwner(() => startOwnershipProof(address));
    expect(() => runAsUser(OWNER_ID + 1, () => finishOwnershipProof(signText(user, message), "Phantom"))).toThrow(/too long/);
  });
});

describe("what pays for a hedge", () => {
  it("is nothing until a wallet is confirmed, then that wallet, with approval", () =>
    asOwner(() => {
      expect(hedgeWalletMode()).toBe("none");
      expect(() => currentHedgeWallet()).toThrow(/confirm it is yours/);
      prove();
      expect(hedgeWalletMode()).toBe("approve");
      expect(currentHedgeWallet()).toMatchObject({ kind: "approve", interactive: true });
      expect(hedgeWalletAt(other.publicKey.toBase58())).toBeUndefined();
      forgetVerifiedWallet();
      expect(hedgeWalletAt(address)).toBeUndefined();
    }));
});

describe("approving in the wallet", () => {
  /** Asks, lets the page answer, and returns what came of it. */
  async function ask(answer: (id: string) => void) {
    return asOwner(async () => {
      pendingApproval(address);
      const result = requestApproval(user.publicKey, [built()]).then((txs) => txs.length, (e: Error) => e.message);
      const request = pendingApproval(address)!;
      expect(request.transactions[0]!.text).toBe("Pay 5");
      try { answer(request.id); } catch { /* the page is told too */ }
      return result;
    });
  }

  it("takes back exactly what was asked for", async () => {
    expect(await ask((id) => answerApproval(id, [signed(built().tx)]))).toBe(1);
  });

  it("lets the wallet set the fee and add its safety check", async () => {
    const extra = [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1000 }), pay(), new TransactionInstruction({ programId: LIGHTHOUSE, keys: [], data: Buffer.from([1]) })];
    expect(await ask((id) => answerApproval(id, [signed(compile(extra))]))).toBe(1);
  });

  it.each<[string, () => unknown[]]>([
    ["a different amount", () => [signed(compile([pay(6)]))]],
    ["something added", () => [signed(compile([pay(), pay()]))]],
    ["something left out", () => [signed(compile([]))]],
    ["a huge network fee", () => [signed(compile([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000_000_000 }), pay()]))]],
    ["another blockhash", () => [signed(compile([pay()], user.publicKey, other.publicKey.toBase58()))]],
    ["another wallet", () => [signed(compile([], other.publicKey), other)]],
    ["no signature", () => [Buffer.from(built().tx.serialize()).toString("base64")]],
    ["too few transactions", () => []],
    ["nonsense", () => [42]],
  ])("refuses %s", async (_, answer) => {
    expect(await ask((id) => answerApproval(id, answer()))).toMatch(/can't be used, so nothing was sent/);
  });

  it("stops when the user says no or doesn't answer", async () => {
    expect(await ask((id) => declineApproval(id))).toMatch(/didn't approve/);
    expect(await ask(() => vi.advanceTimersByTime(50_000))).toMatch(/in time/);
    asOwner(() => expect(pendingApproval(address)).toBeNull());
  });

  it("isn't shown to, or answered by, anyone else", async () => {
    expect(
      await ask((id) => {
        runAsUser(OWNER_ID + 1, () => {
          expect(pendingApproval(address)).toBeNull();
          expect(() => answerApproval(id, [signed(built().tx)])).toThrow(/over/);
        });
        expect(pendingApproval(other.publicKey.toBase58())).toBeNull();
        declineApproval(id);
      })
    ).toMatch(/didn't approve/);
  });

  it("says at once when nobody is there, or a different account is connected", () =>
    asOwner(() => {
      vi.advanceTimersByTime(66_000);
      expect(() => assertPageOpen(user.publicKey)).toThrow(/Open Afterbell/);
      pendingApproval(other.publicKey.toBase58());
      expect(() => assertPageOpen(user.publicKey)).toThrow(`${address.slice(0, 4)}…${address.slice(-4)}`);
      pendingApproval(address, "another tab");
      expect(() => assertPageOpen(user.publicKey)).not.toThrow();
      pendingApproval(other.publicKey.toBase58(), "another tab");
      expect(() => assertPageOpen(user.publicKey)).toThrow(/Switch to it/);
    }));
});

describe("the separate wallet's limits", () => {
  it("cover selling, buying back and repaying one hedge, but not its security", () => {
    const x = [{ mint: Keypair.generate().publicKey.toBase58(), decimals: 8, priceUsd: 100, borrowFactor: 1.66 }];
    const usdc = (usd: number) => Number(planLimits(usd, 0.4, x).limits["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"]) / 1e6;
    expect(usdc(50)).toBeGreaterThan(50 * 1.05);
    expect(usdc(50)).toBeLessThan(65);
    const security = Number(planLimits(50, 0.4, x).securityUsdc) / 1e6;
    expect(security).toBeGreaterThan((50 * 1.66) / 0.4);
    expect(security).toBeLessThan(215);
    expect(usdc(100) / usdc(50)).toBeCloseTo(2, 1);
    expect(Object.keys(planLimits(50, 0.4, x).limits)).toHaveLength(2);
  });

  it("need a stock that can be hedged", () =>
    asOwner(async () => {
      await expect(handleWalletRoute("POST /api/wallet/limited/plan", {})).rejects.toThrow(/add a stock that can be hedged/);
      addHolding("AAPL", "AAPLX", 1); // can be watched, but Kamino doesn't lend it
      await expect(handleWalletRoute("POST /api/wallet/limited/create", { hedgeUsd: 50, usdc: 300 })).rejects.toThrow(/add a stock that can be hedged/);
      getDb().exec("DELETE FROM holdings");
    }));

  it("refuse odd amounts before anything is asked", () =>
    asOwner(async () => {
      for (const hedgeUsd of [0, 5000, "50", NaN]) await expect(handleWalletRoute("POST /api/wallet/limited/plan", { hedgeUsd })).rejects.toThrow(/number from/);
      expect(await handleWalletRoute("POST /api/wallet/nothing", {})).toBeUndefined();
    }));
});
