import {
  finishHedge,
  listHedgeSteps,
  listPendingHedges,
  settleHedgeStep,
  type HedgeStep,
  type HedgeStepName,
  type PendingHedge,
} from "../portfolio/db.js";
import { getLivePrice } from "../market/priceFeed.js";
import type { Settings } from "../settings.js";
import { getRawTokenBalance } from "../wallet/balances.js";
import { getConnection } from "../wallet/connection.js";
import type { HedgeWallet } from "../wallet/hedgeWallet.js";
import { getTxOutcome } from "../wallet/send.js";
import { resolveTicker, type XStockEntry } from "../xstocks/resolver.js";
import { closeShort, repayLoan, sellBorrowed } from "./executor.js";
import { isHedgeRunning, withHedgeLock } from "./journal.js";
import { getShortContext } from "./kamino.js";
import { hedgeWalletAt } from "./wallets.js";
import { logger } from "../logger.js";

/** Finishing a short means selling at today's price, so it's only done while the request is still fresh. */
export const FINISH_OPEN_WITHIN_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;
// Tokens for the repay were already bought with headroom; only top up if interest has outgrown it.
const RESUME_BUFFER_BPS = 5n;

export interface RecoveryResult {
  hedge: PendingHedge;
  /** "waiting" leaves the hedge pending for the next pass; the other two are final. */
  outcome: "completed" | "stopped" | "waiting";
  message: string;
}

const attempts = new Map<number, number>();

/**
 * Settles every live hedge that started and never recorded an ending. What each transaction did is
 * looked up on-chain first. Then:
 *  - nothing landed: the hedge is closed out as failed, and nothing is sent
 *  - borrowed but not sold: the sale is finished if the request is recent, otherwise left flat for the owner
 *  - bought back but not repaid: the repay (and collateral withdrawal) is finished
 * The kill switch still applies: while paused this signs nothing. It still ends the hedge once every transaction's
 * fate is known, because a pending one would block the user from closing by hand.
 */
export async function recoverInterruptedHedges(settings: Settings, now = Date.now()): Promise<RecoveryResult[]> {
  if (isHedgeRunning() || listPendingHedges().length === 0) return [];
  return withHedgeLock(async () => {
    const results: RecoveryResult[] = [];
    for (const hedge of listPendingHedges()) {
      const result = await recoverOne(hedge, settings, now);
      logger.warn({ hedgeId: hedge.id, outcome: result.outcome }, result.message);
      results.push(result);
      // The next hedge may depend on the same wallet balance, so don't step over an unsettled one.
      if (result.outcome === "waiting") break;
    }
    return results;
  });
}

async function recoverOne(hedge: PendingHedge, settings: Settings, now: number): Promise<RecoveryResult> {
  try {
    const result = hedge.side === "open" ? await recoverOpen(hedge, settings, now) : await recoverUnwind(hedge, settings);
    if (result.outcome !== "waiting") attempts.delete(hedge.id);
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const tried = (attempts.get(hedge.id) ?? 0) + 1;
    attempts.set(hedge.id, tried);
    logger.error({ err, hedgeId: hedge.id, tried }, "hedge recovery attempt failed");
    // A step still marked sent has an unknown fate, so giving up on it would be a guess.
    const unsettled = listHedgeSteps(hedge.id).some((s) => s.status === "sent");
    if (tried < MAX_ATTEMPTS || unsettled) {
      return { hedge, outcome: "waiting", message: `recovery attempt ${tried} failed and will be retried: ${message}` };
    }
    attempts.delete(hedge.id);
    return stop(
      hedge,
      `recovery failed ${tried} times. Check the position with /status; /unwind ${hedge.xstockTicker} all repays and closes it. Last error: ${message}`
    );
  }
}

function stop(hedge: PendingHedge, message: string): RecoveryResult {
  finishHedge(hedge.id, { status: "failed", usdAmount: hedge.usdAmount, priceUsd: hedge.priceUsd, txSignature: null, notes: message });
  return { hedge, outcome: "stopped", message };
}

function complete(hedge: PendingHedge, fill: { usdAmount: number; priceUsd: number }, message: string): RecoveryResult {
  const signatures = listHedgeSteps(hedge.id)
    .filter((s) => s.status === "confirmed" && s.signature)
    .map((s) => s.signature);
  finishHedge(hedge.id, {
    status: "confirmed",
    ...fill,
    txSignature: signatures.at(-1) ?? null,
    notes: `${message}; txs ${signatures.join(" ")}`,
  });
  return { hedge, outcome: "completed", message };
}

/** Looks up every step whose result wasn't recorded. False if one of them still can't be determined. */
async function settleSteps(hedgeId: number): Promise<boolean> {
  for (const step of listHedgeSteps(hedgeId)) {
    if (step.status === "started") {
      settleHedgeStep(step.id, "failed", "interrupted before it was sent");
    } else if (step.status === "sent") {
      const outcome = await getTxOutcome(getConnection(), step.signature ?? "", step.lastValidBlockHeight ?? 0);
      if (outcome === "unknown") return false;
      settleHedgeStep(step.id, outcome === "landed" ? "confirmed" : "failed", outcome === "landed" ? null : outcome);
    }
  }
  return true;
}

function lastStep(steps: HedgeStep[], name: HedgeStepName): HedgeStep | undefined {
  return steps.filter((s) => s.step === name).at(-1);
}

interface Loaded {
  steps: HedgeStep[];
  xstock: XStockEntry;
  wallet: HedgeWallet;
}

/** Shared first half of recovery. A RecoveryResult back means there is nothing further to do. */
async function load(hedge: PendingHedge): Promise<Loaded | RecoveryResult> {
  const xstock = resolveTicker(hedge.xstockTicker);
  if (!xstock) return stop(hedge, `${hedge.xstockTicker} is no longer a known xStock`);
  if (!(await settleSteps(hedge.id))) {
    return { hedge, outcome: "waiting", message: "a transaction is still in flight; checking again shortly" };
  }
  const steps = listHedgeSteps(hedge.id);
  const address = steps[0]?.data.owner;
  if (!address) return stop(hedge, "it stopped before anything was sent, so no funds moved.");
  const wallet = hedgeWalletAt(address);
  if (!wallet) {
    return stop(hedge, `it was paid from a wallet that isn't connected any more (${address}), so it can't be finished from here. Check that wallet's position.`);
  }
  return { steps, xstock, wallet };
}

/** Finishing needs a signature, and nobody may be there to give one, so this doesn't sit waiting for it. */
const NEEDS_YOU = "Your wallet has to approve the rest.";

const STOPPED = "Hedging is stopped, so nothing more was signed.";

/** Why the rest has to wait for a person, or null if it can be finished now. */
const needsPerson = (wallet: HedgeWallet, settings: Settings): string | null => (settings.paused ? STOPPED : wallet.interactive ? NEEDS_YOU : null);

async function recoverOpen(hedge: PendingHedge, settings: Settings, now: number): Promise<RecoveryResult> {
  const loaded = await load(hedge);
  if ("outcome" in loaded) return loaded;
  const { steps, xstock, wallet } = loaded;
  const { owner } = wallet;
  const fill = (priceUsd: number | undefined) => ({ usdAmount: hedge.usdAmount, priceUsd: priceUsd ?? hedge.priceUsd });

  const borrow = lastStep(steps, "borrow");
  const qtyBase = BigInt(borrow?.data.qtyBase ?? "0");
  const qty = Number(qtyBase) / 10 ** xstock.decimals;
  if (!borrow?.signature) return stop(hedge, "it stopped before anything was borrowed. Nothing was sent, so no funds moved.");

  if (borrow.status !== "confirmed") {
    // An RPC that has pruned its history also reports "never seen", so check the debt itself.
    const { account } = await getShortContext(owner.toBase58(), xstock.mint, xstock.decimals);
    const debtNow = account.debts.get(xstock.mint) ?? 0;
    if (debtNow < (borrow.data.debtBefore ?? 0) + qty * 0.99) {
      return stop(hedge, "the borrow never went through, so no funds moved.");
    }
    settleHedgeStep(borrow.id, "confirmed");
  }

  const sell = lastStep(steps, "sell");
  if (sell?.status === "confirmed") {
    return complete(hedge, fill(sell.data.priceUsd), `both transactions had landed: ${qty.toFixed(6)} ${xstock.ticker} is sold short`);
  }

  if ((await getRawTokenBalance(owner, xstock.mint)) < qtyBase) {
    const signedSell = steps.filter((s) => s.step === "sell" && s.signature).at(-1);
    return signedSell
      ? complete(hedge, fill(signedSell.data.priceUsd), "the borrowed xStock has left the wallet, so the sale is taken as done")
      : stop(hedge, `${qty.toFixed(6)} ${xstock.ticker} was borrowed but is no longer in the wallet, and no sale was recorded. Check the wallet's history.`);
  }

  if (now - hedge.ts > FINISH_OPEN_WITHIN_MS) {
    return stop(
      hedge,
      `${qty.toFixed(6)} ${xstock.ticker} was borrowed but not sold, so you are NOT hedged. The request is too old to finish at today's price. ` +
        `/unwind ${xstock.ticker} all repays the loan, then /hedge again if you still want it.`
    );
  }
  const why = needsPerson(wallet, settings);
  if (why) {
    return stop(hedge, `${qty.toFixed(6)} ${xstock.ticker} was borrowed but not sold, so you are NOT hedged. ${why} Close the hedge to repay the loan, then hedge again if you still want it.`);
  }

  const live = await getLivePrice(xstock.mint);
  if (!live) throw new Error(`no live price for ${xstock.ticker} to check the sale against`);
  const { priceUsd } = await sellBorrowed(hedge.id, wallet, xstock, qtyBase, live.token);
  return complete(hedge, fill(priceUsd), `sold the borrowed ${qty.toFixed(6)} ${xstock.ticker}, so the short is open`);
}

async function recoverUnwind(hedge: PendingHedge, settings: Settings): Promise<RecoveryResult> {
  const loaded = await load(hedge);
  if ("outcome" in loaded) return loaded;
  const { steps, xstock, wallet } = loaded;
  const { owner } = wallet;

  const landed = steps.filter((s) => s.status === "confirmed");
  if (landed.length === 0) {
    return stop(hedge, `no transaction in it went through. Check /status; /unwind ${xstock.ticker} again closes whatever is still open.`);
  }

  // The first landed step carries the size and price the owner's unwind actually got.
  const first = landed.find((s) => s.data.qtyBase !== undefined);
  const target = BigInt(first?.data.qtyBase ?? "0");
  const targetQty = Number(target) / 10 ** xstock.decimals;
  const priceUsd = first?.data.priceUsd ?? hedge.priceUsd;
  const shares = first?.data.shares ?? 1;
  const fill = { usdAmount: targetQty * shares * priceUsd, priceUsd };
  const closeAll = landed.some((s) => s.data.closeAll);
  const repaid = landed.some((s) => s.step === "repay");

  if ((repaid && !closeAll) || landed.some((s) => s.step === "withdraw")) {
    return complete(hedge, fill, "every transaction had landed");
  }

  const { account } = await getShortContext(owner.toBase58(), xstock.mint, xstock.decimals);
  const debt = account.debts.get(xstock.mint) ?? 0;
  if (repaid && debt > 0) return complete(hedge, fill, "the loan was repaid; another loan on this xStock is open and was left alone");
  if (debt <= 0 && (!closeAll || wallet.keepsSecurity || account.debtUsdBorrowFactorAdjusted >= 0.01 || account.collateralUsd <= 0.01)) {
    return complete(hedge, fill, "the loan is repaid");
  }
  if (closeAll && debt > targetQty * 1.02) {
    return stop(hedge, `the loan is now larger than the one being closed, so it was left alone. /unwind ${xstock.ticker} all closes it.`);
  }
  const why = needsPerson(wallet, settings);
  if (why) return stop(hedge, `the ${xstock.ticker} hedge is only partly closed. ${why} Close it again to finish.`);

  if (closeAll) {
    const live = await getLivePrice(xstock.mint);
    const { detail } = await closeShort(hedge.id, wallet, xstock, "all", live?.token ?? { usd: priceUsd * shares, shares }, RESUME_BUFFER_BPS);
    return complete(hedge, fill, detail);
  }

  const held = await getRawTokenBalance(owner, xstock.mint);
  const amount = held < target ? held : target;
  if (amount === 0n) return stop(hedge, "the xStock bought for the repay is no longer in the wallet, so the loan is still open.");
  await repayLoan(hedge.id, wallet, xstock, { amount, qtyBase: amount, withdraw: false }, { priceUsd, shares });
  return complete(hedge, { usdAmount: (Number(amount) / 10 ** xstock.decimals) * shares * priceUsd, priceUsd }, "repaid the loan with the xStock already bought");
}
