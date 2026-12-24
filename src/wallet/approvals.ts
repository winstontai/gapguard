import { randomUUID } from "node:crypto";
import { ComputeBudgetProgram, VersionedTransaction, type PublicKey } from "@solana/web3.js";
import { MAX_PRIORITY_FEE_LAMPORTS } from "../hedge/swapCheck.js";
import { RiskLimitError } from "../hedge/riskLimits.js";
import { currentUserId } from "../users/context.js";
import type { BuiltTx } from "./hedgeWallet.js";
import { isSignedBy } from "./signature.js";

/*
 * Asks the user's own wallet to sign. The wallet lives in their browser, so the request waits here until
 * the dashboard picks it up, shows it to the wallet and brings the signed transactions back. Gap Guard
 * sends them, never the browser, so each one is recorded first.
 */

/** Solana forgets a transaction after about a minute, and what is signed still has to be sent. */
const ANSWER_WITHIN_MS = 50_000;
/** The dashboard asks every couple of seconds, but a tab in the background is slowed to once a minute. */
const PAGE_SEEN_WITHIN_MS = 65_000;
/** Phantom and Solflare may add these to protect the user. They only ever check balances and stop the transaction. */
const LIGHTHOUSE = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";

/** The user's wallet didn't sign, so nothing was sent. */
export class ApprovalError extends RiskLimitError {}

export interface ApprovalView {
  id: string;
  address: string;
  expiresTs: number;
  transactions: { text: string; base64: string }[];
}

interface Pending extends ApprovalView {
  owner: PublicKey;
  built: BuiltTx[];
  settle: (result: BuiltTx[] | ApprovalError) => void;
}

const pending = new Map<number, Pending>();
const pageSeen = new Map<number, number>();

/** Refuses early if nobody is there to approve, instead of letting the request run out. */
export function assertPageOpen(now = Date.now()): void {
  if (now - (pageSeen.get(currentUserId()) ?? 0) > PAGE_SEEN_WITHIN_MS) {
    throw new ApprovalError("your wallet has to approve this. Open Gap Guard in the browser that has your wallet, then try again");
  }
}

export async function requestApproval(owner: PublicKey, built: BuiltTx[]): Promise<BuiltTx[]> {
  const userId = currentUserId();
  assertPageOpen();
  if (pending.has(userId)) throw new ApprovalError("your wallet is still being asked about something else");
  return new Promise<BuiltTx[]>((resolve, reject) => {
    const timer = setTimeout(() => settle(new ApprovalError("your wallet didn't approve in time, so nothing was sent. You can try again")), ANSWER_WITHIN_MS);
    const settle = (result: BuiltTx[] | ApprovalError) => {
      clearTimeout(timer);
      pending.delete(userId);
      if (result instanceof ApprovalError) reject(result);
      else resolve(result);
    };
    pending.set(userId, {
      id: randomUUID(),
      address: owner.toBase58(),
      expiresTs: Date.now() + ANSWER_WITHIN_MS,
      transactions: built.map(({ tx, text }) => ({ text, base64: Buffer.from(tx.serialize()).toString("base64") })),
      owner,
      built,
      settle,
    });
  });
}

/** What the dashboard should put in front of the wallet now, or null. Asking also shows that the page is open. */
export function pendingApproval(now = Date.now()): ApprovalView | null {
  const userId = currentUserId();
  pageSeen.set(userId, now);
  const p = pending.get(userId);
  return p ? { id: p.id, address: p.address, expiresTs: p.expiresTs, transactions: p.transactions } : null;
}

function find(id: unknown): Pending {
  const p = pending.get(currentUserId());
  if (!p || p.id !== id) throw new ApprovalError("that request is over, so nothing was sent");
  return p;
}

export function declineApproval(id: unknown): void {
  find(id).settle(new ApprovalError("you didn't approve it in your wallet, so nothing was sent"));
}

export function answerApproval(id: unknown, signed: unknown): void {
  const p = find(id);
  let result: BuiltTx[] | ApprovalError;
  try {
    if (!Array.isArray(signed) || signed.length !== p.built.length) throw new Error("some transactions are missing");
    result = p.built.map((built, i) => ({ ...built, tx: checkSigned(built, signed[i], p.owner) }));
  } catch (err) {
    result = new ApprovalError(`what your wallet sent back can't be used, so nothing was sent: ${err instanceof Error ? err.message : String(err)}`);
  }
  p.settle(result);
  if (result instanceof ApprovalError) throw result;
}

/** Everything a transaction does apart from fee settings and wallet safety checks, in a form that can be compared. */
function substance(tx: VersionedTransaction, built: BuiltTx, mayAdd: boolean): string {
  for (const { accountKey } of tx.message.addressTableLookups) {
    if (!built.tables.some((t) => t.key.equals(accountKey))) throw new Error("it looks up addresses somewhere new");
  }
  const keys = tx.message.getAccountKeys({ addressLookupTableAccounts: built.tables });
  let limit = 1_400_000n;
  let price = 0n;
  const lines: string[] = [];
  for (const ix of tx.message.compiledInstructions) {
    const program = keys.get(ix.programIdIndex)?.toBase58() ?? "";
    const data = Buffer.from(ix.data);
    if (program === ComputeBudgetProgram.programId.toBase58()) {
      if (data[0] === 2 && data.length >= 5) limit = BigInt(Math.min(1_400_000, data.readUInt32LE(1)));
      if (data[0] === 3 && data.length >= 9) price = data.readBigUInt64LE(1);
    } else if (!(mayAdd && program === LIGHTHOUSE)) {
      lines.push([program, ...ix.accountKeyIndexes.map((k) => keys.get(k)?.toBase58()), data.toString("hex")].join(" "));
    }
  }
  if ((limit * price) / 1_000_000n > BigInt(MAX_PRIORITY_FEE_LAMPORTS)) throw new Error("its network fee is too high");
  return lines.join("\n");
}

/** The wallet may set the fee and add safety checks. Anything else has to be exactly what was asked for. */
export function checkSigned(built: BuiltTx, base64: unknown, owner: PublicKey): VersionedTransaction {
  if (typeof base64 !== "string" || base64.length > 2_000) throw new Error("it isn't a transaction");
  const tx = VersionedTransaction.deserialize(Buffer.from(base64, "base64"));
  const { message, signatures } = tx;
  if (message.header.numRequiredSignatures !== 1 || !message.staticAccountKeys[0]?.equals(owner)) throw new Error("it is from a different wallet");
  if (message.recentBlockhash !== built.blockhash) throw new Error("it was changed");
  if (!isSignedBy(owner, message.serialize(), signatures[0] ?? new Uint8Array())) throw new Error("the signature is wrong");
  if (substance(tx, built, true) !== substance(built.tx, built, false)) throw new Error("it was changed");
  return tx;
}
