import { describe, expect, it } from "vitest";
import { assessLiquidation, LiquidationAlerter } from "../src/hedge/liquidation.js";

const thresholds = { warnBufferPct: 25, urgentBufferPct: 10 };
// 1 token shorted at $100 with a 1.66 borrow factor, liquidated at 75% LTV.
const account = (collateralUsd: number, oraclePriceUsd = 100) => ({
  collateralUsd,
  debtUsdBorrowFactorAdjusted: oraclePriceUsd * 1.66,
  liquidationLtv: 0.75,
  debtPricing: [{ mint: "Q", qty: 1, oraclePriceUsd, borrowFactor: 1.66 }],
});
const noLive = new Map<string, number>();

describe("assessLiquidation", () => {
  it("has nothing to say without debt", () => {
    expect(assessLiquidation({ ...account(415), debtUsdBorrowFactorAdjusted: 0, debtPricing: [] }, noLive, thresholds)).toBeNull();
  });

  it("is ok at the default 40% opening LTV", () => {
    const risk = assessLiquidation(account(415), noLive, thresholds);
    expect(risk).toMatchObject({ level: "ok", oracleLagging: false });
    expect(risk?.bufferPct).toBeCloseTo(87.5);
  });

  it("moves to warning, then urgent, as collateral thins", () => {
    expect(assessLiquidation(account(270), noLive, thresholds)?.level).toBe("warning");
    expect(assessLiquidation(account(235), noLive, thresholds)?.level).toBe("urgent");
    expect(assessLiquidation(account(200), noLive, thresholds)?.bufferPct).toBeLessThan(0);
  });

  it("uses the live price when Kamino's is lagging below it", () => {
    const risk = assessLiquidation(account(415), new Map([["Q", 175]]), thresholds);
    expect(risk).toMatchObject({ level: "urgent", oracleLagging: true });
    expect(risk?.ltv).toBeCloseTo(0.7);
  });

  it("never lets a lower live price hide risk Kamino already sees", () => {
    expect(assessLiquidation(account(235), new Map([["Q", 50]]), thresholds)?.level).toBe("urgent");
  });

  it("treats debt with no collateral as urgent", () => {
    expect(assessLiquidation(account(0), noLive, thresholds)?.level).toBe("urgent");
  });
});

describe("LiquidationAlerter", () => {
  const risk = (bufferPct: number) => ({
    level: bufferPct <= 10 ? ("urgent" as const) : bufferPct <= 25 ? ("warning" as const) : ("ok" as const),
    ltv: 0.6,
    liquidationLtv: 0.75,
    bufferPct,
    oracleLagging: false,
  });
  const send = (a: LiquidationAlerter, bufferPct: number, now: number) => {
    const should = a.shouldAlert(risk(bufferPct), now);
    if (should) a.markSent(risk(bufferPct), now);
    return should;
  };

  it("alerts once per level, and repeats only while urgent", () => {
    const a = new LiquidationAlerter(25, 1000);
    expect(send(a, 50, 0)).toBe(false);
    expect(send(a, 20, 1)).toBe(true);
    expect(send(a, 19, 5000)).toBe(false);
    expect(send(a, 9, 5001)).toBe(true);
    expect(send(a, 9, 5500)).toBe(false);
    expect(send(a, 9, 6001)).toBe(true);
  });

  it("does not flap around the warning line, but re-arms after a real recovery", () => {
    const a = new LiquidationAlerter(25, 1000);
    expect(send(a, 24, 0)).toBe(true);
    expect(send(a, 26, 1)).toBe(false);
    expect(send(a, 24, 2)).toBe(false);
    expect(send(a, 31, 3)).toBe(false);
    expect(send(a, 24, 4)).toBe(true);
  });

  it("tries again when a message was not delivered", () => {
    const a = new LiquidationAlerter(25, 1000);
    expect(a.shouldAlert(risk(20), 0)).toBe(true);
    expect(a.shouldAlert(risk(20), 1)).toBe(true);
  });
});
