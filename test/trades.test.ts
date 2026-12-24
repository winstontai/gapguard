import { describe, expect, it } from "vitest";
process.env.RUN_MODE ??= "mainnet-dry-run";
process.env.SOLANA_RPC_URL ??= "https://example.com";
process.env.SOLANA_WS_URL ??= "wss://example.com";
process.env.MAX_USD_PER_HEDGE ??= "100";
process.env.MAX_DAILY_USD ??= "500";
process.env.MIN_SECONDS_BETWEEN_HEDGES ??= "30";
const { buildTrades, totals } = await import("../src/web/trades.js");

type Row = Parameters<typeof buildTrades>[0][number];
const row = (ts: number, side: "open" | "unwind", usdAmount: number, priceUsd: number, extra: Partial<Row> = {}): Row => ({
  ts, side, usdAmount, priceUsd, xstockTicker: "TSLAX", status: "dry-run", txSignature: null, notes: null, gapPctAtHedge: -3, triggeredBy: "auto", ...extra,
});

describe("buildTrades", () => {
  it("gives a closed hedge its profit and the stock's own move", () => {
    const [t] = buildTrades([row(1, "open", 1000, 400), row(2, "unwind", 975, 390, { triggeredBy: "auto:reopen" })], () => 500);
    expect(t).toMatchObject({ ticker: "TSLA", status: "closed", closedTs: 2, closedBy: "auto:reopen", simulated: true });
    expect(t!.pnlUsd).toBeCloseTo(25);
    expect(t!.movePct).toBeCloseTo(-2.5);
  });
  it("shows a loss when the stock bounced", () => {
    expect(buildTrades([row(1, "open", 100, 100), row(2, "unwind", 105, 105)], () => null)[0]!.pnlUsd).toBeCloseTo(-5);
  });
  it("values an open hedge at the price now, or leaves it blank without one", () => {
    const rows = [row(1, "open", 100, 100)];
    expect(buildTrades(rows, () => 90)[0]).toMatchObject({ status: "open", closedTs: null });
    expect(buildTrades(rows, () => 90)[0]!.pnlUsd).toBeCloseTo(10);
    expect(buildTrades(rows, () => null)[0]!.pnlUsd).toBeNull();
  });
  it("splits partial closes, oldest hedge first, and adds up to the whole", () => {
    const trades = buildTrades([row(1, "open", 100, 100), row(2, "open", 200, 100), row(3, "unwind", 180, 90)], () => 90);
    expect(trades.map((t) => [t.status, t.openedTs, Math.round(t.usdAmount)])).toEqual([["closed", 1, 100], ["closed", 2, 100], ["open", 2, 100]]);
    expect(trades.reduce((n, t) => n + t.pnlUsd!, 0)).toBeCloseTo(30);
  });
  it("doesn't leave rounding dust open", () => {
    expect(buildTrades([row(1, "open", 1000, 400), row(2, "unwind", 974.5, 390)], () => 390).map((t) => t.status)).toEqual(["closed"]);
  });
  it("keeps failed attempts out of the results", () => {
    const trades = buildTrades([row(1, "open", 100, 100, { status: "failed" })], () => 50);
    expect(trades[0]).toMatchObject({ status: "failed", pnlUsd: null });
    expect(totals(trades, true)).toEqual({ closed: 0, pnlUsd: 0 });
  });
  it("never pairs or adds up practice and real hedges together", () => {
    const trades = buildTrades([row(1, "open", 100, 100, { status: "confirmed" }), row(2, "open", 100, 100), row(3, "unwind", 90, 90)], () => 100);
    expect(totals(trades, true)).toEqual({ closed: 1, pnlUsd: expect.closeTo(10) });
    expect(totals(trades, false).closed).toBe(0);
    expect(trades.find((t) => !t.simulated)!.status).toBe("open");
  });
});
