import { PROGRAM_ID as KAMINO_LEND_PROGRAM } from "@kamino-finance/klend-sdk";
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  type AccountInfo,
  type Connection,
  type MessageAccountKeys,
  type VersionedTransaction,
} from "@solana/web3.js";
import { logger } from "../logger.js";
import { RiskLimitError } from "./riskLimits.js";

/*
 * Jupiter builds the swap transaction and this app signs it, so whoever controls that answer could
 * otherwise ask for anything the wallet can do. Before signing, the transaction must contain one
 * Jupiter swap for exactly the quote that was accepted, and simulating it must show only that trade.
 */

const JUPITER_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const TOKEN_ACCOUNT_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const TOKEN_PROGRAMS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
/** route and shared_accounts_route. Both end with: in amount u64, quoted out u64, slippage bps u16, platform fee bps u8. */
const SWAP_INSTRUCTIONS = new Set(["e517cb977ae3ad2a", "c1209b3341d69c81"]);
const SWAP_TAIL_BYTES = 19;

const MAX_COMPUTE_UNITS = 1_400_000;
export const MAX_PRIORITY_FEE_LAMPORTS = 10_000_000;
/** Everything the swap may cost in SOL: fees, plus the refundable deposit for a new token account. */
export const MAX_SOL_COST_LAMPORTS = 20_000_000;
const SIMULATION_ATTEMPTS = 3;
const SIMULATION_RETRY_MS = 1_000;

/** The parts of the accepted quote the transaction has to match. */
export interface ExpectedSwap {
  inputMint: string;
  inAmount: string;
  outputMint: string;
  outAmount: string;
  otherAmountThreshold: string;
  slippageBps: number;
}

function refuse(why: string): never {
  throw new RiskLimitError(`the swap transaction Jupiter returned was not signed: ${why}`);
}

export async function loadAccountKeys(connection: Connection, tx: VersionedTransaction): Promise<MessageAccountKeys> {
  const tables = await Promise.all(
    tx.message.addressTableLookups.map(async ({ accountKey }) => {
      const { value } = await connection.getAddressLookupTable(accountKey);
      return value ?? refuse(`its address table ${accountKey.toBase58()} doesn't exist`);
    })
  );
  return tx.message.getAccountKeys({ addressLookupTableAccounts: tables });
}

/** Checks what the transaction says it does. Needs no funds in the wallet, so it also works before borrowing. */
export async function checkSwapContents(
  connection: Connection,
  tx: VersionedTransaction,
  owner: PublicKey,
  expected: ExpectedSwap,
  maxFeeLamports = MAX_PRIORITY_FEE_LAMPORTS
): Promise<MessageAccountKeys> {
  const { message } = tx;
  if (message.header.numRequiredSignatures !== 1 || !message.staticAccountKeys[0]?.equals(owner)) {
    refuse("it isn't signed and paid for by this wallet alone");
  }
  const keys = await loadAccountKeys(connection, tx);
  const keyAt = (index: number | undefined) => (index === undefined ? undefined : keys.get(index)?.toBase58());

  // The wallet's signature reaches every program a swap calls into, and a swap has no business with the loan.
  for (let i = 0; i < keys.length; i++) {
    if (keyAt(i) === String(KAMINO_LEND_PROGRAM)) refuse("it involves the Kamino loan");
  }

  let swaps = 0;
  let unitLimit = MAX_COMPUTE_UNITS;
  let unitPrice = 0n;
  for (const ix of message.compiledInstructions) {
    const program = keyAt(ix.programIdIndex);
    const data = Buffer.from(ix.data);
    if (program === ComputeBudgetProgram.programId.toBase58()) {
      if (data[0] === 2 && data.length >= 5) unitLimit = Math.min(data.readUInt32LE(1), MAX_COMPUTE_UNITS);
      if (data[0] === 3 && data.length >= 9) unitPrice = data.readBigUInt64LE(1);
    } else if (program === TOKEN_ACCOUNT_PROGRAM) {
      // 0 and 1 create an empty account, which some routes need for a token in between. Anything else moves tokens.
      const creates = data.length === 0 || (data.length === 1 && (data[0] === 0 || data[0] === 1));
      if (!creates || keyAt(ix.accountKeyIndexes[2]) !== owner.toBase58()) refuse("it touches a token account in a way a swap doesn't need");
    } else if (program === JUPITER_PROGRAM) {
      swaps++;
      if (!SWAP_INSTRUCTIONS.has(data.subarray(0, 8).toString("hex")) || data.length < 8 + SWAP_TAIL_BYTES) {
        refuse("it uses a Jupiter instruction this app doesn't know");
      }
      const tail = data.subarray(data.length - SWAP_TAIL_BYTES);
      if (tail.readBigUInt64LE(0) !== BigInt(expected.inAmount)) refuse("it sells a different amount than the quote");
      if (tail.readBigUInt64LE(8) < BigInt(expected.outAmount)) refuse("it promises less than the quote");
      if (tail.readUInt16LE(16) > expected.slippageBps) refuse("it allows more slippage than the quote");
      if (tail.readUInt8(18) !== 0) refuse("it takes a platform fee");
    } else {
      refuse(`it calls a program that isn't part of a swap (${program ?? "unknown"})`);
    }
  }
  if (swaps !== 1) refuse(`it contains ${swaps} swaps instead of one`);
  const priorityFee = (BigInt(unitLimit) * unitPrice) / 1_000_000n;
  if (priorityFee > BigInt(maxFeeLamports)) refuse(`its priority fee is ${(Number(priorityFee) / 1e9).toFixed(3)} SOL`);
  return keys;
}

interface TokenAccount {
  mint: string;
  owner: string;
  amount: bigint;
  /** Everything apart from the amount: mint, owner, delegate, state and close authority. */
  controls: string;
  /** Someone other than the owner can spend from it or close it. */
  shared: boolean;
}

function readTokenAccount(account: { owner: PublicKey | string; data: Buffer } | null): TokenAccount | null {
  if (!account || !TOKEN_PROGRAMS.has(String(account.owner)) || account.data.length < 165) return null;
  // Token-2022 mints can be this long too; byte 165 says which one it is.
  if (account.data.length > 165 && account.data[165] !== 2) return null;
  const { data } = account;
  return {
    mint: new PublicKey(data.subarray(0, 32)).toBase58(),
    owner: new PublicKey(data.subarray(32, 64)).toBase58(),
    amount: data.readBigUInt64LE(64),
    controls: Buffer.concat([data.subarray(0, 64), data.subarray(72, 165)]).toString("hex"),
    shared: data.readUInt32LE(72) !== 0 || data.readUInt32LE(129) !== 0,
  };
}

/** Runs the swap without signing it and checks what it would do to everything the wallet owns. */
export async function checkSwapEffects(
  connection: Connection,
  tx: VersionedTransaction,
  keys: MessageAccountKeys,
  owner: PublicKey,
  expected: ExpectedSwap,
  /** Pays the fees, when that isn't the wallet itself. */
  feePayer: PublicKey = owner
): Promise<void> {
  const wallet = owner.toBase58();
  const writable = Array.from({ length: keys.length }, (_, i) => i)
    .filter((i) => tx.message.isAccountWritable(i))
    .map((i) => keys.get(i) as PublicKey);

  let before: (AccountInfo<Buffer> | null)[] = [];
  let after: ({ owner: string; data: Buffer; lamports: number } | null)[] = [];
  for (let attempt = 1; ; attempt++) {
    before = await connection.getMultipleAccountsInfo(writable, "confirmed");
    const { value } = await connection.simulateTransaction(tx, {
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
      accounts: { encoding: "base64", addresses: writable.map((k) => k.toBase58()) },
    });
    if (!value.err) {
      if (value.accounts?.length !== writable.length) refuse("the test run didn't report what it would change");
      after = value.accounts.map((a) => a && { owner: a.owner, lamports: a.lamports, data: Buffer.from(a.data[0] ?? "", "base64") });
      break;
    }
    // The RPC may not have caught up with the borrow that came just before.
    if (attempt === SIMULATION_ATTEMPTS) logger.warn({ err: value.err, logs: value.logs?.slice(-12) }, "a swap failed its test run");
    if (attempt === SIMULATION_ATTEMPTS) refuse(`it failed a test run (${JSON.stringify(value.err)})`);
    await new Promise((resolve) => setTimeout(resolve, SIMULATION_RETRY_MS));
  }

  let spent = 0n;
  let received = 0n;
  writable.forEach((key, i) => {
    const a = before[i] ?? null;
    const b = after[i] ?? null;
    if (key.equals(owner) || key.equals(feePayer)) {
      if (!a || !b || b.owner !== SystemProgram.programId.toBase58() || b.data.length > 0) refuse("it would change who controls the wallet");
      if (a.lamports - b.lamports > MAX_SOL_COST_LAMPORTS) refuse(`it would cost ${((a.lamports - b.lamports) / 1e9).toFixed(3)} SOL`);
      return;
    }
    const was = readTokenAccount(a);
    const is = readTokenAccount(b);
    if (was?.owner !== wallet && is?.owner !== wallet) return;
    if (!is) refuse("it would close one of the wallet's token accounts");
    if (was ? was.controls !== is.controls : is.shared) refuse("it would change who controls one of the wallet's token accounts");

    const change = is.amount - (was?.amount ?? 0n);
    if (is.mint === expected.inputMint) spent -= change;
    else if (is.mint === expected.outputMint) received += change;
    // A route through a third token can leave a trace of it behind, but never takes any.
    else if (change < 0n) refuse("it would take a token that isn't part of this swap");
  });
  if (spent > BigInt(expected.inAmount)) refuse("it would spend more than the quote");
  if (received < BigInt(expected.otherAmountThreshold)) refuse("it would pay out less than the quote's minimum");
}
