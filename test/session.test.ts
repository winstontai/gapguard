import { describe, expect, it } from "vitest";
process.env.RUN_MODE ??= "mainnet-dry-run";
process.env.SOLANA_RPC_URL ??= "https://example.com";
process.env.SOLANA_WS_URL ??= "wss://example.com";
process.env.MAX_USD_PER_HEDGE ??= "100";
process.env.MAX_DAILY_USD ??= "500";
process.env.MIN_SECONDS_BETWEEN_HEDGES ??= "30";
const { combineTapes, lastCloseBefore } = await import("../src/web/session.js");

describe("lastCloseBefore", () => {
  it("finds Friday's close from a Sunday", () => {
    expect(new Date(lastCloseBefore(new Date("2026-09-20T12:00:00Z"))).toISOString()).toBe("2026-09-18T20:00:00.000Z");
  });
  it("finds the previous session's close while the market is open", () => {
    expect(new Date(lastCloseBefore(new Date("2026-09-21T15:00:00Z"))).toISOString()).toBe("2026-09-18T20:00:00.000Z");
  });
  it("returns the close itself in the first minute after it", () => {
    expect(new Date(lastCloseBefore(new Date("2026-09-18T20:00:30Z"))).toISOString()).toBe("2026-09-18T20:00:00.000Z");
  });
});

describe("combineTapes", () => {
  const a = { shares: 2, referenceClose: 100, prices: [{ ts: 1, price: 101 }, { ts: 3, price: 98 }] };
  const b = { shares: 1, referenceClose: 50, prices: [{ ts: 2, price: 51 }, { ts: 4, price: 49 }] };

  it("starts when every position has a price and carries each price forward", () => {
    expect(combineTapes([a, b])).toEqual([
      { ts: 2, changeUsd: 3 },
      { ts: 3, changeUsd: -3 },
      { ts: 4, changeUsd: -5 },
    ]);
  });
  it("keeps the latest point when thinning", () => {
    const prices = Array.from({ length: 1000 }, (_, i) => ({ ts: i, price: 100 + i }));
    const out = combineTapes([{ shares: 1, referenceClose: 100, prices }], 100);
    expect(out.length).toBeLessThanOrEqual(101);
    expect(out.at(-1)).toEqual({ ts: 999, changeUsd: 999 });
  });
  it("draws nothing when a position has no prices", () => {
    expect(combineTapes([a, { ...b, prices: [] }])).toEqual([]);
  });
});
