/** Checks on Jupiter's transactions, using two real unsigned swaps built for a random address that never held funds. */
import { readFileSync } from "node:fs";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
} from "@solana/web3.js";
import { PROGRAM_ID as KAMINO } from "@kamino-finance/klend-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(process.env, {
    RUN_MODE: "mainnet-live",
    WALLET_PRIVATE_KEY: "unused",
    SOLANA_RPC_URL: "http://127.0.0.1:1",
    SOLANA_WS_URL: "ws://127.0.0.1:1",
    MAX_USD_PER_HEDGE: "100",
    MAX_DAILY_USD: "500",
    MIN_SECONDS_BETWEEN_HEDGES: "0",
    LOG_LEVEL: "silent",
  });
});

const { checkSwapContents, checkSwapEffects } = await import("../src/hedge/swapCheck.js");
const { withMoreCompute } = await import("../src/wallet/hedgeWallet.js");
const { getQuote } = await import("../src/hedge/jupiter.js");
const { RiskLimitError } = await import("../src/hedge/riskLimits.js");
const { loanFee, MAX_LOAN_FEE_LAMPORTS } = await import("../src/hedge/kamino.js");
const { FEES_TO_CLOSE } = await import("../src/hedge/executor.js");
const { MAX_SWAP_FEE_LAMPORTS } = await import("../src/wallet/limitedWallet.js");

interface Fixture {
  owner: string;
  quote: { inputMint: string; inAmount: string; outputMint: string; outAmount: string; otherAmountThreshold: string; slippageBps: number };
  swapTransaction: string;
  lookupTables: Record<string, string[]>;
}
const fixtures = JSON.parse(readFileSync(new URL("./fixtures/jupiter-swaps.json", import.meta.url), "utf8")) as { sell: Fixture; buy: Fixture };
const { sell } = fixtures;
const owner = new PublicKey(sell.owner);
const stranger = new PublicKey("Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ");
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

const tableFor = (f: Fixture, key: PublicKey) =>
  new AddressLookupTableAccount({
    key,
    state: {
      deactivationSlot: 2n ** 64n - 1n,
      lastExtendedSlot: 0,
      lastExtendedSlotStartIndex: 0,
      addresses: (f.lookupTables[key.toBase58()] ?? []).map((a) => new PublicKey(a)),
    },
  });
const lookups = (f: Fixture) => ({ getAddressLookupTable: async (key: PublicKey) => ({ value: tableFor(f, key) }) }) as unknown as Connection;
const load = (f: Fixture) => VersionedTransaction.deserialize(Buffer.from(f.swapTransaction, "base64"));

/** The real sell swap with its instructions changed. */
function altered(change: (ixs: TransactionInstruction[]) => TransactionInstruction[], payer = owner): VersionedTransaction {
  const tx = load(sell);
  const tables = tx.message.addressTableLookups.map((l) => tableFor(sell, l.accountKey));
  const message = TransactionMessage.decompile(tx.message, { addressLookupTableAccounts: tables });
  message.instructions = change(message.instructions);
  message.payerKey = payer;
  return new VersionedTransaction(message.compileToV0Message(tables));
}
const contents = (tx: VersionedTransaction, quote = sell.quote) => checkSwapContents(lookups(sell), tx, owner, quote);

describe("what a swap may pay the network", () => {
  const paying = (lamports: number) =>
    altered((ixs) => [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: lamports }),
      ...ixs.filter((ix) => !ix.programId.equals(ComputeBudgetProgram.programId)),
    ]);
  it("is less for a wallet with a lower ceiling", async () => {
    const check = (lamports: number, max?: number) => checkSwapContents(lookups(sell), paying(lamports), owner, sell.quote, max);
    await expect(check(1_600_000)).resolves.toBeDefined();
    await expect(check(1_600_000, 1_500_000)).rejects.toThrow(/priority fee/);
    await expect(check(1_500_000, 1_500_000)).resolves.toBeDefined();
  });

  it("follows recent fees for loans, within limits, and the reserve covers the most of everything", () => {
    expect(loanFee([], 1_000_000)).toBe(10_000);
    expect(loanFee([0, 0, 0, 50_000], 1_000_000)).toBe(50_000);
    expect(loanFee([90_000, 1, 2, 3, 4], 1_000_000)).toBe(10_000);
    expect(loanFee([10_000_000, 10_000_000], 1_000_000)).toBe(MAX_LOAN_FEE_LAMPORTS);
    const accountMinimum = 890_880;
    const signatures = 12 * 5_000;
    expect(2 * MAX_SWAP_FEE_LAMPORTS + 2 * MAX_LOAN_FEE_LAMPORTS + accountMinimum + signatures).toBeLessThanOrEqual(Number(FEES_TO_CLOSE));
  });

  it("doesn't grow with the compute a smart wallet adds", () => {
    const price = (units: number) => [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5_000_000 })];
    for (const units of [56_221, 300_000, 1_400_000]) {
      const [limit, fee] = withMoreCompute(price(units), 60_000);
      const newUnits = limit!.data.readUInt32LE(1);
      expect(newUnits).toBe(Math.min(1_400_000, units + 60_000));
      const total = (Number(fee!.data.readBigUInt64LE(1)) * newUnits) / 1e6;
      expect(total).toBeLessThanOrEqual(units * 5);
      expect(total).toBeGreaterThan(units * 5 - 2);
    }
  });
});

describe("what a swap transaction contains", () => {
  it.each(["sell", "buy"] as const)("accepts a real %s", async (side) => {
    const f = fixtures[side];
    await expect(checkSwapContents(lookups(f), load(f), new PublicKey(f.owner), f.quote)).resolves.toBeDefined();
  });

  it("still accepts it after taking it apart and rebuilding it", async () => {
    await expect(contents(altered((ixs) => ixs))).resolves.toBeDefined();
  });

  const transfer = SystemProgram.transfer({ fromPubkey: owner, toPubkey: stranger, lamports: 1 });
  const tokenTransfer = new TransactionInstruction({
    programId: TOKEN,
    keys: [stranger, stranger, owner].map((pubkey) => ({ pubkey, isSigner: pubkey === owner, isWritable: true })),
    data: Buffer.from([3, 1, 0, 0, 0, 0, 0, 0, 0]),
  });
  const swapIx = (ixs: TransactionInstruction[]) => ixs.find((ix) => ix.programId.toBase58().startsWith("JUP6")) as TransactionInstruction;

  it.each<[string, (ixs: TransactionInstruction[]) => TransactionInstruction[], RegExp]>([
    ["a SOL transfer", (ixs) => [...ixs, transfer], /isn't part of a swap/],
    ["a token transfer or approval", (ixs) => [tokenTransfer, ...ixs], /isn't part of a swap/],
    ["a second swap", (ixs) => [...ixs, swapIx(ixs)], /2 swaps/],
    ["no swap", (ixs) => ixs.filter((ix) => ix !== swapIx(ixs)), /0 swaps/],
    ["a huge priority fee", (ixs) => [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000_000 }), ...ixs], /priority fee/],
    [
      "the Kamino program among a swap's accounts",
      (ixs) => {
        swapIx(ixs).keys.push({ pubkey: new PublicKey(String(KAMINO)), isSigner: false, isWritable: false });
        return ixs;
      },
      /Kamino/,
    ],
    [
      "recovering tokens out of an account",
      (ixs) => ixs.map((ix) => (ix.programId.toBase58().startsWith("AToken") ? Object.assign(ix, { data: Buffer.from([2]) }) : ix)),
      /token account/,
    ],
    [
      "an unknown Jupiter instruction",
      (ixs) => {
        swapIx(ixs).data[0]! ^= 1;
        return ixs;
      },
      /doesn't know/,
    ],
  ])("refuses %s", async (_, change, why) => {
    const attempt = contents(altered(change));
    await expect(attempt).rejects.toThrow(why);
    await expect(attempt).rejects.toBeInstanceOf(RiskLimitError);
  });

  it("refuses terms that differ from the quote", async () => {
    const tx = load(sell);
    await expect(contents(tx, { ...sell.quote, inAmount: "9999999" })).rejects.toThrow(/different amount/);
    await expect(contents(tx, { ...sell.quote, outAmount: `${BigInt(sell.quote.outAmount) + 1n}` })).rejects.toThrow(/less than the quote/);
    await expect(contents(tx, { ...sell.quote, slippageBps: 49 })).rejects.toThrow(/more slippage/);
    const fee = altered((ixs) => {
      const { data } = swapIx(ixs);
      data[data.length - 1] = 1;
      return ixs;
    });
    await expect(contents(fee)).rejects.toThrow(/platform fee/);
  });

  it("refuses another payer or a second signer", async () => {
    await expect(contents(altered((ixs) => ixs, stranger))).rejects.toThrow(/this wallet alone/);
  });
});

/** A token account as it is stored on chain. */
function tokenAccount(mint: string, holder: PublicKey, amount: bigint, extra: { delegate?: boolean; close?: boolean } = {}): Buffer {
  const data = Buffer.alloc(165);
  new PublicKey(mint).toBuffer().copy(data, 0);
  holder.toBuffer().copy(data, 32);
  data.writeBigUInt64LE(amount, 64);
  if (extra.delegate) data.writeUInt32LE(1, 72);
  data[108] = 1;
  if (extra.close) data.writeUInt32LE(1, 129);
  return data;
}

describe("what a swap transaction would do", () => {
  afterEach(() => vi.useRealTimers());
  const IN = BigInt(sell.quote.inAmount);
  const OUT = BigInt(sell.quote.otherAmountThreshold);
  const OTHER = "So11111111111111111111111111111111111111112";
  type State = { sol?: number; walletProgram?: PublicKey; input?: Buffer | null; output?: Buffer | null; other?: Buffer | null };
  const start: Required<State> = {
    sol: 1e9,
    walletProgram: SystemProgram.programId,
    input: tokenAccount(sell.quote.inputMint, owner, IN + 5n),
    output: tokenAccount(sell.quote.outputMint, owner, 100n),
    other: tokenAccount(OTHER, owner, 7n),
  };
  const good: State = {
    sol: 1e9 - 5000,
    input: tokenAccount(sell.quote.inputMint, owner, 5n),
    output: tokenAccount(sell.quote.outputMint, owner, 100n + OUT),
  };

  /** Runs the check with the wallet's accounts going from `start` to `start` plus `end`. */
  async function effects(end: State, from: State = {}, failures = 0) {
    const tx = load(sell);
    const conn = lookups(sell);
    const keys = await checkSwapContents(conn, tx, owner, sell.quote);
    const snapshot = (s: Required<State>, all: PublicKey[]) => {
      let slot = 0;
      return all.map((key) => {
        if (key.equals(owner)) return { owner: s.walletProgram, lamports: s.sol, data: Buffer.alloc(0) };
        const data = [s.input, s.output, s.other][slot++];
        return data ? { owner: TOKEN, lamports: 2_039_280, data } : null;
      });
    };
    const before = { ...start, ...from };
    let left = failures;
    Object.assign(conn, {
      getMultipleAccountsInfo: async (all: PublicKey[]) => snapshot(before, all),
      simulateTransaction: async (_: unknown, { accounts }: { accounts: { addresses: string[] } }) => {
        if (left-- > 0) return { value: { err: "InsufficientFunds" } };
        const after = snapshot({ ...before, ...end }, accounts.addresses.map((a) => new PublicKey(a)));
        return { value: { err: null, accounts: after.map((a) => a && { ...a, owner: a.owner.toBase58(), data: [a.data.toString("base64"), "base64"] }) } };
      },
    });
    return checkSwapEffects(conn, tx, keys, owner, sell.quote);
  }

  it("accepts the trade that was quoted", async () => {
    await expect(effects(good)).resolves.toBeUndefined();
  });

  it("accepts a new account for what is received, and leftovers of a token in between", async () => {
    await expect(effects({ ...good, output: tokenAccount(sell.quote.outputMint, owner, OUT) }, { output: null })).resolves.toBeUndefined();
    await expect(effects({ ...good, other: tokenAccount(OTHER, owner, 8n) })).resolves.toBeUndefined();
  });

  it.each<[string, State, RegExp]>([
    ["spending more than quoted", { input: tokenAccount(sell.quote.inputMint, owner, 4n) }, /spend more/],
    ["paying out too little", { output: tokenAccount(sell.quote.outputMint, owner, 99n + OUT) }, /less than the quote's minimum/],
    ["paying someone else", { output: start.output }, /less than the quote's minimum/],
    ["taking another token", { other: tokenAccount(OTHER, owner, 6n) }, /take a token/],
    ["giving an account away", { other: tokenAccount(OTHER, stranger, 7n) }, /who controls/],
    ["approving someone to spend", { input: tokenAccount(sell.quote.inputMint, owner, 5n, { delegate: true }) }, /who controls/],
    ["letting someone close an account", { input: tokenAccount(sell.quote.inputMint, owner, 5n, { close: true }) }, /who controls/],
    ["closing an account", { other: null }, /close one/],
    ["draining SOL", { sol: 9e8 }, /cost 0.100 SOL/],
    ["taking over the wallet", { walletProgram: TOKEN }, /controls the wallet/],
  ])("refuses %s", async (_, change, why) => {
    const attempt = effects({ ...good, ...change });
    await expect(attempt).rejects.toThrow(why);
    await expect(attempt).rejects.toBeInstanceOf(RiskLimitError);
  });

  it("refuses a new account that someone else can spend from", async () => {
    const output = tokenAccount(sell.quote.outputMint, owner, OUT, { delegate: true });
    await expect(effects({ ...good, output }, { output: null })).rejects.toThrow(/who controls/);
  });

  it("tries again if the test run fails at first, then gives up", async () => {
    vi.useFakeTimers();
    const recovers = effects(good, {}, 2);
    await vi.runAllTimersAsync();
    await expect(recovers).resolves.toBeUndefined();
    const fails = expect(effects(good, {}, 3)).rejects.toThrow(/failed a test run/);
    await vi.runAllTimersAsync();
    await fails;
  });
});

describe("quotes", () => {
  afterEach(() => vi.unstubAllGlobals());
  const ask = (change: Record<string, string>) => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ ...sell.quote, ...change })));
    return getQuote(sell.quote.inputMint, sell.quote.outputMint, BigInt(sell.quote.inAmount), 50);
  };

  it("accepts a matching quote", async () => {
    await expect(ask({})).resolves.toMatchObject({ outAmount: sell.quote.outAmount, slippageBps: 50 });
  });

  it.each<Record<string, string>>([
    { inputMint: sell.quote.outputMint },
    { outputMint: sell.quote.inputMint },
    { inAmount: "10000001" },
    { otherAmountThreshold: "1" },
    { otherAmountThreshold: "99999999999" },
    { outAmount: "-5" },
  ])("refuses one with %o", async (change) => {
    await expect(ask(change)).rejects.toThrow(/doesn't match the swap/);
  });
});
