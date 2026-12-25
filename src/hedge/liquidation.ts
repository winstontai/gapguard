import type { DebtPricing } from "./kamino.js";

export type LiquidationLevel = "ok" | "warning" | "urgent";

export interface LiquidationRisk {
  level: LiquidationLevel;
  /** LTV with each debt valued at the higher of Kamino's price and the live one. */
  ltv: number;
  liquidationLtv: number;
  /** How much further the shorted xStocks can rise, in percent, before liquidation. Negative once past it. */
  bufferPct: number;
  /** True when the live market is above the price Kamino is using, so its own LTV looks safer than it is. */
  oracleLagging: boolean;
}

export interface LiquidationThresholds {
  warnBufferPct: number;
  urgentBufferPct: number;
}

interface RiskAccount {
  collateralUsd: number;
  debtUsdBorrowFactorAdjusted: number;
  liquidationLtv: number;
  debtPricing: DebtPricing[];
}

/**
 * How close a Kamino account is to liquidation, or null if it owes nothing.
 *
 * Collateral is USDC, so risk comes from the shorted xStocks rising. Kamino's oracle can sit still on
 * a weekend while the 24/7 market climbs, then catch up all at once at the open. Marking debt at the
 * higher of the two prices warns while there is still time to act.
 */
export function assessLiquidation(
  account: RiskAccount,
  livePrices: Map<string, number>,
  thresholds: LiquidationThresholds
): LiquidationRisk | null {
  if (account.debtUsdBorrowFactorAdjusted <= 0) return null;

  let debt = account.debtUsdBorrowFactorAdjusted;
  for (const d of account.debtPricing) {
    const live = livePrices.get(d.mint) ?? 0;
    if (live > d.oraclePriceUsd) debt += d.qty * (live - d.oraclePriceUsd) * d.borrowFactor;
  }

  const ltv = account.collateralUsd > 0 ? debt / account.collateralUsd : Infinity;
  const bufferPct = (account.liquidationLtv / ltv - 1) * 100;
  const level = bufferPct <= thresholds.urgentBufferPct ? "urgent" : bufferPct <= thresholds.warnBufferPct ? "warning" : "ok";
  return {
    level,
    ltv,
    liquidationLtv: account.liquidationLtv,
    bufferPct,
    oracleLagging: debt > account.debtUsdBorrowFactorAdjusted * 1.005,
  };
}

const RANK: Record<LiquidationLevel, number> = { ok: 0, warning: 1, urgent: 2 };
/** The buffer has to recover this far past the warning line before a new warning can fire. */
const RESET_MARGIN_PCT = 5;

/** Decides when a risk reading is worth a message: on each step up in severity, then on a repeat timer while urgent. */
export class LiquidationAlerter {
  private alerted: LiquidationLevel = "ok";
  private lastSentTs = 0;

  constructor(
    private readonly warnBufferPct: number,
    private readonly urgentRepeatMs: number
  ) {}

  shouldAlert(risk: LiquidationRisk | null, now: number): boolean {
    if (!risk || risk.bufferPct > this.warnBufferPct + RESET_MARGIN_PCT) {
      this.alerted = "ok";
      return false;
    }
    if (RANK[risk.level] > RANK[this.alerted]) return true;
    return risk.level === "urgent" && now - this.lastSentTs >= this.urgentRepeatMs;
  }

  /** Call only once the message was delivered, so a failed send is tried again on the next check. */
  markSent(risk: LiquidationRisk, now: number): void {
    this.alerted = risk.level;
    this.lastSentTs = now;
  }

  /** What was sent may not have been seen, so a risk that is still there is reported again. */
  forgetSent(): void {
    this.alerted = "ok";
    this.lastSentTs = 0;
  }
}
