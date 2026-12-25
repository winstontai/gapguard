export interface ShortSizing {
  collateralUsd: number;
  debtUsdBorrowFactorAdjusted: number;
  newDebtUsd: number;
  borrowFactor: number;
  targetLtv: number;
}

/** USDC to add so borrow-factor-adjusted debt, including the new short, sits at `targetLtv`. */
export function collateralTopUpUsd(s: ShortSizing): number {
  const required = (s.debtUsdBorrowFactorAdjusted + s.newDebtUsd * s.borrowFactor) / s.targetLtv;
  return Math.max(0, required - s.collateralUsd);
}

export function projectedLtv(s: ShortSizing & { topUpUsd: number }): number {
  return (s.debtUsdBorrowFactorAdjusted + s.newDebtUsd * s.borrowFactor) / (s.collateralUsd + s.topUpUsd);
}

/** Base units to buy so `repayRaw` clears, with `bufferBps` of headroom for interest accrued before the repay lands. */
export function buybackRaw(repayRaw: bigint, walletRaw: bigint, bufferBps: bigint): bigint {
  const target = repayRaw + (repayRaw * bufferBps + 9_999n) / 10_000n;
  return target > walletRaw ? target - walletRaw : 0n;
}

/**
 * How much of a loan can be bought back and repaid when what may be spent doesn't cover all of it. A little under
 * the exact share, because a smaller amount gets a new quote.
 */
export function affordableRepay(p: { repayRaw: bigint; walletRaw: bigint; bufferBps: bigint; costUsdc: bigint; usdcLeft: bigint; xstockLeft: bigint }): bigint {
  const share = Math.min(1, (Number(p.usdcLeft) / Number(p.costUsdc)) * 0.99);
  const bought = Number(buybackRaw(p.repayRaw, p.walletRaw, p.bufferBps)) * share;
  const byUsdc = (bought + Number(p.walletRaw)) / (1 + Number(p.bufferBps) / 10_000);
  return BigInt(Math.floor(Math.max(0, Math.min(Number(p.repayRaw), byUsdc, Number(p.xstockLeft) / 1.005))));
}

export function toRaw(amount: number, decimals: number): bigint {
  return BigInt(Math.floor(amount * 10 ** decimals));
}

export function toRawCeil(amount: number, decimals: number): bigint {
  return BigInt(Math.ceil(amount * 10 ** decimals));
}
