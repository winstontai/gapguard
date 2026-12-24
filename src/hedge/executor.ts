import { config, isLiveMode } from "../config.js";
import { logger } from "../logger.js";
import { resolveTicker, type XStockEntry } from "../xstocks/resolver.js";
import { getGapReading } from "../market/gap.js";
import { hedgePnlAt } from "../market/reconcileMath.js";
import { assertNothingHalfFinished, simulatedOpenUsd } from "./openShorts.js";
import { assertHedgeAllowed, assertLtvAllowed, assertOpenTotalAllowed, assertUnwindAllowed, RiskLimitError } from "./riskLimits.js";
import type { Settings } from "../settings.js";
import { finishHedge, insertHedge, listHedgeFillsBetween, listPendingHedges } from "../portfolio/db.js";
import { executeSwap, getQuote, precheckSwap, USDC_MINT, type JupiterQuote } from "./jupiter.js";
import { assertBuybackPrice, assertSalePrice, closingPrice, openingPrice } from "./priceCheck.js";
import { OutcomeUnknownError, runStep, withHedgeLock } from "./journal.js";
import { executeKaminoOp, getShortContext, type KaminoAccount } from "./kamino.js";
import { buybackRaw, collateralTopUpUsd, projectedLtv, toRaw, toRawCeil } from "./shortMath.js";
import { getRawTokenBalance } from "../wallet/balances.js";
import { getConnection } from "../wallet/connection.js";
import { loadKeypair } from "../wallet/keypair.js";

export type HedgeSide = "open" | "unwind";

export interface HedgeOutcome {
  side: HedgeSide;
  ticker: string;
  live: boolean;
  usdAmount: number;
  priceUsd: number;
  gapPct: number;
  signatures: string[];
  detail?: string;
}

const USDC_DECIMALS = 6;
const SLIPPAGE_BPS = 100;
// Headroom when buying back to repay: interest accrues between the quote and the repay landing.
const BUYBACK_BUFFER_BPS = 50n;

export interface LiveResult {
  usdAmount: number;
  priceUsd: number;
  signatures: string[];
  detail: string;
}

function usdcFromRaw(raw: bigint): string {
  return `$${(Number(raw) / 10 ** USDC_DECIMALS).toFixed(2)}`;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Quote for selling an xStock, refused if even its worst case is far below `referencePrice`. */
async function saleQuote(xstock: XStockEntry, qtyBase: bigint, referencePrice: number): Promise<JupiterQuote> {
  const quote = await getQuote(xstock.mint, USDC_MINT, qtyBase, SLIPPAGE_BPS);
  assertSalePrice(Number(quote.otherAmountThreshold) / 10 ** USDC_DECIMALS / (Number(quote.inAmount) / 10 ** xstock.decimals), referencePrice);
  return quote;
}

/** Second half of opening a short: sells the borrowed xStock for USDC through Jupiter. Also used by recovery. */
export async function sellBorrowed(
  hedgeId: number,
  xstock: XStockEntry,
  qtyBase: bigint,
  referencePrice: number
): Promise<{ signature: string; priceUsd: number }> {
  const keypair = loadKeypair();
  const quote = await saleQuote(xstock, qtyBase, referencePrice);
  const priceUsd = Number(quote.outAmount) / 10 ** USDC_DECIMALS / (Number(quote.inAmount) / 10 ** xstock.decimals);
  const signature = await runStep(
    hedgeId,
    "sell",
    { owner: keypair.publicKey.toBase58(), qtyBase: qtyBase.toString(), priceUsd },
    async (onSigned) => (await executeSwap(getConnection(), keypair, quote, onSigned)).signature
  );
  return { signature, priceUsd };
}

/**
 * Opens a real short: tops USDC collateral up to HEDGE_TARGET_LTV, borrows the
 * xStock from Kamino's xStocks Market, then sells it for USDC through Jupiter.
 */
async function openShort(
  hedgeId: number,
  xstock: XStockEntry,
  usdAmount: number,
  livePrice: number,
  settings: () => Settings,
  beforeSend: () => void
): Promise<LiveResult> {
  const owner = loadKeypair().publicKey;
  const ctx = await getShortContext(owner.toBase58(), xstock.mint, xstock.decimals);
  if (!ctx.borrowable) {
    throw new RiskLimitError(`${ctx.notBorrowableReason} - hedge that exposure through SPY or QQQ instead`);
  }

  // Kamino's own total, so interest, price rises and loans taken outside this app count too.
  assertOpenTotalAllowed(ctx.account.debtUsd, usdAmount, settings());

  const qty = usdAmount / openingPrice(livePrice, ctx.oraclePriceUsd);
  if (qty > ctx.availableQty) {
    throw new RiskLimitError(`Kamino only has ${ctx.availableQty.toFixed(4)} ${xstock.ticker} available to borrow`);
  }

  const sizing = {
    collateralUsd: ctx.account.collateralUsd,
    debtUsdBorrowFactorAdjusted: ctx.account.debtUsdBorrowFactorAdjusted,
    newDebtUsd: usdAmount,
    borrowFactor: ctx.borrowFactor,
    targetLtv: config.HEDGE_TARGET_LTV,
  };
  const topUpUsd = collateralTopUpUsd(sizing);
  const ltvAfter = projectedLtv({ ...sizing, topUpUsd });
  assertLtvAllowed(ltvAfter);

  const depositUsdcBase = toRawCeil(topUpUsd, USDC_DECIMALS);
  const usdcHeld = await getRawTokenBalance(owner, USDC_MINT);
  if (depositUsdcBase > usdcHeld) {
    throw new RiskLimitError(
      `a $${usdAmount} short needs ${usdcFromRaw(depositUsdcBase)} more USDC collateral at ${(config.HEDGE_TARGET_LTV * 100).toFixed(0)}% LTV ` +
        `(borrow factor ${ctx.borrowFactor}); the wallet holds ${usdcFromRaw(usdcHeld)}`
    );
  }

  const qtyBase = toRaw(qty, xstock.decimals);
  // Tried before borrowing, so a sale that would be refused is found while there is still no loan.
  await precheckSwap(getConnection(), owner, await saleQuote(xstock, qtyBase, livePrice));

  const borrowSig = await runStep(
    hedgeId,
    "borrow",
    { owner: owner.toBase58(), qtyBase: qtyBase.toString(), debtBefore: ctx.account.debts.get(xstock.mint) ?? 0 },
    (onSigned) => executeKaminoOp({ kind: "borrow", xstockMint: xstock.mint, qtyBase, depositUsdcBase }, onSigned),
    beforeSend
  );

  try {
    const { signature: sellSig, priceUsd } = await sellBorrowed(hedgeId, xstock, qtyBase, livePrice);
    return {
      usdAmount,
      priceUsd,
      signatures: [borrowSig, sellSig],
      detail: `deposited ${usdcFromRaw(depositUsdcBase)} USDC collateral, LTV now ${(ltvAfter * 100).toFixed(1)}%`,
    };
  } catch (err) {
    if (err instanceof OutcomeUnknownError) throw err;
    throw new Error(
      `borrowed ${qty.toFixed(6)} ${xstock.ticker} (tx ${borrowSig}) but selling it failed, so the position is flat, not short. ` +
        `/unwind ${xstock.ticker} all repays the loan. Cause: ${errMessage(err)}`
    );
  }
}

/**
 * Quote for buying at least `needRaw`. The first guess comes from the reference price and the next ones
 * from what Jupiter actually offers, so a wrong price can't make this spend more than the buyback needs.
 */
async function buybackQuote(xstock: XStockEntry, needRaw: bigint, refPrice: number): Promise<JupiterQuote> {
  const needQty = Number(needRaw) / 10 ** xstock.decimals;
  let usdcBase = toRawCeil(needQty * refPrice * (1 + SLIPPAGE_BPS / 10_000), USDC_DECIMALS);
  for (let attempt = 0; attempt < 4; attempt++) {
    const quote = await getQuote(USDC_MINT, xstock.mint, usdcBase, SLIPPAGE_BPS);
    // otherAmountThreshold is the worst-case output after slippage - it has to cover the repay on its own.
    const worst = BigInt(quote.otherAmountThreshold);
    if (worst >= needRaw && worst * 100n <= needRaw * 103n) {
      assertBuybackPrice(Number(usdcBase) / 10 ** USDC_DECIMALS / (Number(worst) / 10 ** xstock.decimals), refPrice);
      return quote;
    }
    if (worst <= 0n) break;
    usdcBase = (usdcBase * needRaw * 1005n) / (worst * 1000n) + 1n;
  }
  throw new RiskLimitError(`couldn't get a steady price for buying back ${needQty.toFixed(6)} ${xstock.ticker}, so nothing was bought`);
}

/**
 * Closes a short: buys the xStock back through Jupiter, repays Kamino, and withdraws collateral once
 * nothing is owed. It works from what is owed and held right now, so running it again after an
 * interruption does only what is left.
 */
export async function closeShort(
  hedgeId: number,
  xstock: XStockEntry,
  amount: number | "all",
  livePrice: number,
  buybackBufferBps = BUYBACK_BUFFER_BPS,
  beforeSend?: () => void
): Promise<LiveResult> {
  const keypair = loadKeypair();
  const owner = keypair.publicKey;
  const closeAll = amount === "all";
  const ctx = await getShortContext(owner.toBase58(), xstock.mint, xstock.decimals);
  const debtQty = ctx.account.debts.get(xstock.mint) ?? 0;
  const onlyCollateralLeft = closeAll && debtQty <= 0 && canWithdrawAll(ctx.account);
  if (debtQty <= 0 && !onlyCollateralLeft) throw new Error(`no open Kamino short on ${xstock.ticker}`);

  const signatures: string[] = [];
  let priceUsd = livePrice;
  const refPrice = closingPrice(livePrice, ctx.oraclePriceUsd);
  const repayQty = closeAll ? debtQty : Math.min(debtQty, amount / refPrice);
  let detail = "nothing was owed";

  if (!onlyCollateralLeft) {
    const repayRaw = toRaw(repayQty, xstock.decimals);
    const needRaw = buybackRaw(repayRaw, await getRawTokenBalance(owner, xstock.mint), buybackBufferBps);
    if (needRaw > 0n) {
      const needQty = Number(needRaw) / 10 ** xstock.decimals;
      const quote = await buybackQuote(xstock, needRaw, refPrice);
      const usdcBase = BigInt(quote.inAmount);
      const usdcHeld = await getRawTokenBalance(owner, USDC_MINT);
      if (usdcBase > usdcHeld) {
        throw new RiskLimitError(
          `buying back ${needQty.toFixed(6)} ${xstock.ticker} needs ${usdcFromRaw(usdcBase)}; the wallet holds ${usdcFromRaw(usdcHeld)}`
        );
      }
      priceUsd = Number(quote.inAmount) / 10 ** USDC_DECIMALS / (Number(quote.outAmount) / 10 ** xstock.decimals);
      signatures.push(
        await runStep(
          hedgeId,
          "buyback",
          { owner: owner.toBase58(), qtyBase: repayRaw.toString(), priceUsd, closeAll },
          async (onSigned) => (await executeSwap(getConnection(), keypair, quote, onSigned)).signature,
          beforeSend
        )
      );
    }

    try {
      signatures.push(await repayLoan(hedgeId, xstock, closeAll ? "all" : repayRaw, repayRaw, priceUsd, signatures.length === 0 ? beforeSend : undefined));
    } catch (err) {
      if (err instanceof OutcomeUnknownError || signatures.length === 0) throw err;
      throw new Error(
        `bought back ${repayQty.toFixed(6)} ${xstock.ticker} but repaying Kamino failed, so the loan is still open and the wallet holds ` +
          `the xStock to repay it. /unwind ${xstock.ticker} ${closeAll ? "all" : amount} finishes it. Cause: ${errMessage(err)}`
      );
    }
    detail = `repaid ${repayQty.toFixed(6)} ${xstock.ticker}`;
  }

  if (closeAll) {
    const { account } = await getShortContext(owner.toBase58(), xstock.mint, xstock.decimals);
    if (canWithdrawAll(account)) {
      try {
        signatures.push(
          await runStep(hedgeId, "withdraw", { owner: owner.toBase58(), closeAll }, (onSigned) =>
            executeKaminoOp({ kind: "withdrawCollateral", usdcBase: "all" }, onSigned),
            onlyCollateralLeft ? beforeSend : undefined
          )
        );
        detail += " and withdrew all USDC collateral";
      } catch (err) {
        // The short is closed at this point, so the unwind succeeded: only the collateral is left behind.
        if (err instanceof OutcomeUnknownError || onlyCollateralLeft) throw err;
        detail += `, but the USDC collateral is still on Kamino - /unwind ${xstock.ticker} all withdraws it. Cause: ${errMessage(err)}`;
      }
    }
  }

  return { usdAmount: repayQty * priceUsd, priceUsd, signatures, detail };
}

function canWithdrawAll(account: KaminoAccount): boolean {
  return account.debtUsdBorrowFactorAdjusted < 0.01 && account.collateralUsd > 0.01;
}

/** Repays `amount` of a Kamino loan from xStock already in the wallet. Also used by recovery. */
export function repayLoan(
  hedgeId: number,
  xstock: XStockEntry,
  amount: bigint | "all",
  qtyBase: bigint,
  priceUsd: number,
  beforeSend?: () => void
): Promise<string> {
  const data = { owner: loadKeypair().publicKey.toBase58(), qtyBase: qtyBase.toString(), priceUsd, closeAll: amount === "all" };
  return runStep(hedgeId, "repay", data, (onSigned) =>
    executeKaminoOp({ kind: "repay", xstockMint: xstock.mint, qtyBase: amount }, onSigned),
    beforeSend
  );
}

/** USD value of the simulated short still open on a ticker, from the dry-run ledger. */
function simulatedShortUsd(xstockTicker: string, livePrice: number): number {
  const { netShares } = hedgePnlAt(listHedgeFillsBetween(xstockTicker, 0, Date.now() + 1), livePrice);
  if (netShares >= 0) throw new Error(`no simulated short open on ${xstockTicker}`);
  return -netShares * livePrice;
}

/**
 * Opens ("open") or closes ("unwind") a short hedge on an xStock. mainnet-live
 * executes it through Kamino + Jupiter; every other mode records the same
 * trade at the live xStock price without signing anything.
 *
 * Pass `settings` as a function where possible: Pause and the limits are read again after the price
 * arrives and once more before the first transaction is sent, so a change made meanwhile counts.
 * A RiskLimitError always means nothing was sent.
 */
export async function recordHedge(
  side: HedgeSide,
  ticker: string,
  amount: number | "all",
  settings: Settings | (() => Settings),
  triggeredBy: string
): Promise<HedgeOutcome> {
  const upperTicker = ticker.toUpperCase();
  const xstock = resolveTicker(upperTicker);
  if (!xstock) throw new Error(`unknown xStock ticker: ${upperTicker}`);

  const current = typeof settings === "function" ? settings : () => settings;
  const assertAllowed = (price?: number) => {
    if (side === "open") {
      if (amount === "all") throw new Error("a hedge needs a USD amount");
      assertHedgeAllowed({ usdAmount: amount, ticker: upperTicker, triggeredBy }, current());
      // Live hedges are held to this in openShort, against the real loan.
      if (!isLiveMode) assertOpenTotalAllowed(simulatedOpenUsd(price ? { ticker: upperTicker, price } : undefined), amount, current());
    } else {
      assertUnwindAllowed(current());
    }
  };
  // Asked now so a refusal is quick. What counts is asking again below, in the same step as recording the hedge.
  assertAllowed();

  const gap = await getGapReading(upperTicker);
  const entry = { xstockTicker: upperTicker, mint: xstock.mint, side, gapPctAtHedge: gap.gapPct, triggeredBy };

  if (!isLiveMode) {
    assertAllowed(gap.livePrice);
    const usdAmount = amount === "all" ? simulatedShortUsd(upperTicker, gap.livePrice) : amount;
    insertHedge({ ...entry, ts: Date.now(), usdAmount, priceUsd: gap.livePrice, txSignature: null, status: "dry-run", notes: null });
    logger.info({ side, ticker: upperTicker, usdAmount }, "dry-run hedge recorded, nothing signed");
    return { side, ticker: upperTicker, live: false, usdAmount, priceUsd: gap.livePrice, gapPct: gap.gapPct, signatures: [] };
  }

  return withHedgeLock(async () => {
    if (listPendingHedges().length > 0) {
      throw new RiskLimitError("an earlier hedge was interrupted and is still being recovered - try again once that is settled");
    }
    if (side === "open") await assertNothingHalfFinished();

    assertAllowed();

    // Recorded before anything is signed, so a crash at any point leaves a trace to recover from.
    const hedgeId = insertHedge({
      ...entry,
      ts: Date.now(),
      usdAmount: amount === "all" ? 0 : amount,
      priceUsd: gap.livePrice,
      txSignature: null,
      status: "pending",
      notes: null,
    });
    // Pause still counts up to the first broadcast. After that, stopping halfway would leave a loan with no hedge.
    const notPaused = () => assertUnwindAllowed(current());
    try {
      const r =
        side === "open" && amount !== "all"
          ? await openShort(hedgeId, xstock, amount, gap.livePrice, current, notPaused)
          : await closeShort(hedgeId, xstock, amount, gap.livePrice, undefined, notPaused);
      finishHedge(hedgeId, {
        usdAmount: r.usdAmount,
        priceUsd: r.priceUsd,
        txSignature: r.signatures.at(-1) ?? null,
        status: "confirmed",
        notes: `${r.detail}; txs ${r.signatures.join(" ")}`,
      });
      logger.info({ side, ticker: upperTicker, ...r }, "live hedge executed");
      return { side, ticker: upperTicker, live: true, gapPct: gap.gapPct, ...r };
    } catch (err) {
      // Left pending on purpose: recovery settles it once the transaction's fate is known.
      if (err instanceof OutcomeUnknownError) throw err;
      finishHedge(hedgeId, {
        usdAmount: amount === "all" ? 0 : amount,
        priceUsd: gap.livePrice,
        txSignature: null,
        status: "failed",
        notes: errMessage(err),
      });
      throw err;
    }
  });
}
