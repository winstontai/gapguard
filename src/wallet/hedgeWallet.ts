import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
  type TransactionInstruction,
} from "@solana/web3.js";
import { getConnection } from "./connection.js";
import { sendAndConfirmRaw, type OnSigned } from "./send.js";

/** Solana's limit for a whole transaction, signatures included. */
export const MAX_TX_BYTES = 1232;

/** A transaction ready to sign, with what it does in words the user can check it against. */
export interface BuiltTx {
  tx: VersionedTransaction;
  tables: AddressLookupTableAccount[];
  blockhash: string;
  lastValidBlockHeight: number;
  text: string;
  /** Runs right before sending, for a check that needs an earlier transaction to have landed. Throws to stop it. */
  check?: (tx: VersionedTransaction) => Promise<void>;
}

/** Something that can pay for a hedge. Every hedge transaction is built for, and signed through, one of these. */
export interface HedgeWallet {
  /**
   * test: a key in a file, for a local copy of Solana only
   * approve: the user's own wallet, which asks them about every transaction
   * limited: a smart wallet with limits, signed for by Gap Guard's key
   * limited-owner: the same smart wallet, signed for by the user once Gap Guard's key is off it
   */
  kind: "test" | "approve" | "limited" | "limited-owner";
  /** Holds the USDC, the xStocks and the loan. */
  owner: PublicKey;
  /** Pays the network fees. */
  feePayer: PublicKey;
  /** A person has to approve each signature, so ask for everything at once and expect to be refused. */
  interactive: boolean;
  /** Turns instructions the owner should sign into ones that work for this wallet. Undefined: they work as they are. */
  wrap?: (ixs: TransactionInstruction[]) => Promise<TransactionInstruction[]>;
  /** How much of a token it may still spend, the whole limit, and when that refills. Undefined if nothing limits it. */
  spendable?: (mint: string) => Promise<{ left: bigint; limit: bigint; refillsInMs: number }>;
  /** The SOL it can still pay for new token accounts, and why there isn't more. Undefined if nothing limits it. */
  spendableSol?: () => Promise<{ left: bigint; feesLeft: bigint; refillsInMs: number; low: boolean }>;
  /** The most it pays the network extra for one swap. Undefined: the usual ceiling. */
  maxFeeLamports?: number;
  /** Its security stays with the lender after a hedge is closed. */
  keepsSecurity?: boolean;
  /** Checked before a new hedge. Throws if this wallet shouldn't be used for one right now. */
  assertUsable?: () => Promise<void>;
  /** Signs them in order. Throws, with nothing signed that could be used, if the user refuses. */
  sign(txs: BuiltTx[]): Promise<BuiltTx[]>;
}

export class TooLargeError extends Error {}

export async function loadTables(connection: Connection, addresses: PublicKey[]): Promise<AddressLookupTableAccount[]> {
  const found = await Promise.all(addresses.map(async (a) => (await connection.getAddressLookupTable(a)).value));
  return found.filter((t): t is AddressLookupTableAccount => t !== null);
}

/** Builds one transaction out of `ixs` for this wallet. Throws TooLargeError if they don't fit. */
export async function buildFor(
  wallet: Pick<HedgeWallet, "feePayer" | "wrap">,
  ixs: TransactionInstruction[],
  tables: AddressLookupTableAccount[],
  text: string
): Promise<BuiltTx> {
  const connection = getConnection();
  const instructions = wallet.wrap ? await wallet.wrap(ixs) : ixs;
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  let tx: VersionedTransaction;
  try {
    tx = new VersionedTransaction(new TransactionMessage({ payerKey: wallet.feePayer, recentBlockhash: blockhash, instructions }).compileToV0Message(tables));
    if (tx.serialize().length > MAX_TX_BYTES) throw new RangeError("over the limit");
  } catch (err) {
    // web3.js writes into a fixed buffer, and reports running out of room as a RangeError.
    if (err instanceof RangeError) throw new TooLargeError("the transaction is too large");
    throw err;
  }
  return { tx, tables, blockhash, lastValidBlockHeight, text };
}

/** Sends a signed transaction and waits for it. */
export async function sendBuilt(built: BuiltTx, onSigned?: OnSigned): Promise<string> {
  await built.check?.(built.tx);
  return sendAndConfirmRaw(getConnection(), built.tx.serialize(), built.blockhash, built.lastValidBlockHeight, onSigned);
}

/** Sends several in order. Only the last one is the hedge step being recorded; the ones before it just open accounts. */
export async function sendAll(built: BuiltTx[], onSigned?: OnSigned): Promise<string> {
  let signature = "";
  for (const [i, one] of built.entries()) signature = await sendBuilt(one, i === built.length - 1 ? onSigned : undefined);
  return signature;
}

/** Raises a transaction's compute limit by what a smart wallet adds on top of the instructions inside it, for the same total fee. */
export function withMoreCompute(ixs: TransactionInstruction[], extra: number): TransactionInstruction[] {
  const isBudget = (ix: TransactionInstruction, kind: number) => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === kind;
  const before = ixs.find((ix) => isBudget(ix, 2))?.data.readUInt32LE(1);
  if (before === undefined) return ixs;
  const units = Math.min(1_400_000, before + extra);
  return ixs.map((ix) => {
    if (isBudget(ix, 2)) return ComputeBudgetProgram.setComputeUnitLimit({ units });
    if (isBudget(ix, 3)) return ComputeBudgetProgram.setComputeUnitPrice({ microLamports: (ix.data.readBigUInt64LE(1) * BigInt(before)) / BigInt(units) });
    return ix;
  });
}

/** `ixs` with every run that `owner` has to sign replaced by what `wrapRun` makes of it, and the rest left alone. */
export async function wrapRuns(
  ixs: TransactionInstruction[],
  owner: PublicKey,
  wrapRun: (run: TransactionInstruction[]) => Promise<TransactionInstruction[]>
): Promise<TransactionInstruction[]> {
  const out: TransactionInstruction[] = [];
  let run: TransactionInstruction[] = [];
  const flush = async () => {
    if (run.length > 0) out.push(...(await wrapRun(run)));
    run = [];
  };
  for (const ix of ixs) {
    if (ix.keys.some((k) => k.isSigner && k.pubkey.equals(owner))) run.push(ix);
    else {
      await flush();
      out.push(ix);
    }
  }
  await flush();
  return out;
}
