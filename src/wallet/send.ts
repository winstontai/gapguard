import bs58 from "bs58";
import { SendTransactionError, VersionedTransaction, type Connection } from "@solana/web3.js";

/** The transaction definitely had no effect: refused before broadcast, or landed and reverted. */
export class TxRejectedError extends Error {}

/** Called with the signature after signing and before broadcast, so it can be saved while nothing has happened yet. */
export type OnSigned = (signature: string, lastValidBlockHeight: number) => void;

/**
 * Sends signed wire bytes and waits for confirmation against the blockhash the
 * transaction was built with. Throws TxRejectedError when it certainly had no
 * effect. Any other error (timeout, dropped connection) means it may still have
 * landed - check with getTxOutcome before acting on it.
 */
export async function sendAndConfirmRaw(
  connection: Connection,
  wireBytes: Uint8Array,
  blockhash: string,
  lastValidBlockHeight: number,
  onSigned?: OnSigned
): Promise<string> {
  const signed = VersionedTransaction.deserialize(wireBytes).signatures[0];
  if (!signed) throw new TxRejectedError("transaction has no signature");
  const signature = bs58.encode(signed);
  onSigned?.(signature, lastValidBlockHeight);

  try {
    await connection.sendRawTransaction(wireBytes, { maxRetries: 3, skipPreflight: false });
  } catch (err) {
    // The RPC answered with a refusal, so nothing was broadcast. "Already processed" is the
    // exception: a provider retried on our behalf and the first copy landed.
    if (err instanceof SendTransactionError && !/already been processed/i.test(err.message)) {
      throw new TxRejectedError(err.message);
    }
    throw err;
  }

  const confirmation = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (confirmation.value.err) {
    throw new TxRejectedError(`tx ${signature} landed but failed on-chain: ${JSON.stringify(confirmation.value.err)}`);
  }
  return signature;
}

/** "expired" means it was never seen and no longer can land. "unknown" means ask again later. */
export type TxOutcome = "landed" | "failed" | "expired" | "unknown";

export async function getTxOutcome(
  connection: Connection,
  signature: string,
  lastValidBlockHeight: number
): Promise<TxOutcome> {
  // Height first, status second: the other way round, a transaction landing between the two calls
  // would look expired. Finalized height, so a node running ahead can't expire it early.
  const height = await connection.getBlockHeight("finalized");
  const { value } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
  const status = value[0];
  if (status) {
    if (status.confirmationStatus === "processed") return "unknown";
    return status.err ? "failed" : "landed";
  }
  return height > lastValidBlockHeight ? "expired" : "unknown";
}

export interface SimulationResult {
  err: unknown;
  logs: string[];
  unitsConsumed: number;
}

/** Simulates without signature checks, so a transaction can be validated against mainnet state before anything is signed. */
export async function simulateRaw(connection: Connection, wireBytes: Uint8Array): Promise<SimulationResult> {
  const { value } = await connection.simulateTransaction(VersionedTransaction.deserialize(wireBytes), {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: "confirmed",
  });
  return { err: value.err, logs: value.logs ?? [], unitsConsumed: value.unitsConsumed ?? 0 };
}
