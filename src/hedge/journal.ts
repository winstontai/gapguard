import {
  insertHedgeStep,
  markHedgeStepSent,
  settleHedgeStep,
  type HedgeStepData,
  type HedgeStepName,
} from "../portfolio/db.js";
import { getConnection } from "../wallet/connection.js";
import { getTxOutcome, TxRejectedError, type OnSigned } from "../wallet/send.js";
import { logger } from "../logger.js";
import { currentUserId } from "../users/context.js";

/** A transaction was sent and its result can't be determined yet. The hedge stays pending and recovery settles it. */
export class OutcomeUnknownError extends Error {}

const SETTLE_ATTEMPTS = 5;
const SETTLE_INTERVAL_MS = 2_000;

/**
 * Runs one transaction of a hedge, writing it to the journal around every point where the process
 * could die: before anything is signed, after signing but before broadcast, and once settled. So on
 * restart a step with no signature certainly never happened, and one with a signature can be looked up.
 */
export async function runStep(
  hedgeId: number,
  step: HedgeStepName,
  data: HedgeStepData,
  send: (onSigned: OnSigned) => Promise<string>,
  /** Last check before broadcast. If it throws, the transaction is never sent. */
  beforeSend?: () => void
): Promise<string> {
  const stepId = insertHedgeStep(hedgeId, step, data);
  let sent: { signature: string; lastValidBlockHeight: number } | null = null;

  try {
    const signature = await send((sig, lastValidBlockHeight) => {
      beforeSend?.();
      markHedgeStepSent(stepId, sig, lastValidBlockHeight);
      sent = { signature: sig, lastValidBlockHeight };
    });
    settleHedgeStep(stepId, "confirmed");
    return signature;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // TypeScript can't see the assignment inside the callback.
    const tx = sent as { signature: string; lastValidBlockHeight: number } | null;
    if (!tx || err instanceof TxRejectedError) {
      settleHedgeStep(stepId, "failed", message);
      throw err;
    }

    logger.warn({ err, step, signature: tx.signature }, "lost track of a sent transaction, checking whether it landed");
    for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, SETTLE_INTERVAL_MS));
      const outcome = await getTxOutcome(getConnection(), tx.signature, tx.lastValidBlockHeight).catch(() => "unknown" as const);
      if (outcome === "landed") {
        settleHedgeStep(stepId, "confirmed");
        return tx.signature;
      }
      if (outcome === "failed" || outcome === "expired") {
        settleHedgeStep(stepId, "failed", `${outcome}: ${message}`);
        throw err;
      }
    }
    throw new OutcomeUnknownError(
      `the ${step} transaction ${tx.signature} was sent but its result isn't known yet. ` +
        `Gap Guard will keep checking and finish or cancel this hedge; don't repeat it. Cause: ${message}`
    );
  }
}

const busy = new Set<number>();

export function isHedgeRunning(): boolean {
  return busy.has(currentUserId());
}

/** One live hedge or recovery at a time for each user: they share a wallet, so two at once could spend each other's tokens. */
export async function withHedgeLock<T>(fn: () => Promise<T>): Promise<T> {
  const userId = currentUserId();
  if (busy.has(userId)) throw new Error("another hedge is still running - try again when it finishes");
  busy.add(userId);
  try {
    return await fn();
  } finally {
    busy.delete(userId);
  }
}
