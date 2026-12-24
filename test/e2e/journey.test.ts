import { describe, expect, it } from "vitest";
import { app, history, world, weekend, reopen, state, proposal, shorts, closedTrade, MORNING, EVENING, SATURDAY, MINUTE } from "./weekend.js";

describe("the whole journey", () => {
  it("loads a broker's holdings, asks before a risky night, closes at the reopening and shows the result", async () => {
    await weekend();
    await app.start(MORNING);

    const loaded = await app.until("the broker's holdings", async () => {
      const s = await state();
      return s.holdings.length === 2 ? s : null;
    });
    expect(loaded.holdings.map((h: { ticker: string; shares: number }) => [h.ticker, h.shares])).toEqual(
      expect.arrayContaining([["QQQ", 4], ["AAPL", 10]])
    );
    expect(loaded.totalExposure).toBe(4 * 500 + 10 * 200);
    expect(JSON.stringify(loaded.brokerage.accounts[0].uncovered)).toContain("F");
    expect(loaded.live).toBe(false);
    expect(loaded.market.isOpen).toBe(true);
    expect(loaded.proposals).toEqual([]);

    await app.until("the cost of these settings", async () => (await state()).permission.yearlyCostUsd > 0);

    // QQQ's gaps have been large lately, so it asks at the close. AAPL can't be shorted, so it is only watched.
    // The token has already slipped 4%, which the question points out.
    world.prices = { QQQX: 480, APPLX: 190 };
    await app.setClock(EVENING);
    const asked = await proposal();
    expect(asked).toMatchObject({ ticker: "QQQ", gapPct: -4, usdAmount: 960 }); // half of 4 x 480
    expect(asked.reason).toMatch(/4\.0% below/);
    expect((await state()).proposals).toHaveLength(1);
    expect(await shorts()).toEqual([]);

    const yes = await app.post("/api/proposals/approve", { id: asked.id });
    expect(yes).toMatchObject({ status: 200, body: { live: false, usdAmount: 960, priceUsd: 480, signatures: [] } });
    expect(await shorts()).toMatchObject([{ ticker: "QQQX", usd: 960 }]);
    expect((await app.post("/api/proposals/approve", { id: asked.id })).status).toBe(400);

    // Monday opens 6% down, so the short gains 2 shares x 10.
    await reopen(470, 470);
    const done = await closedTrade();
    expect(done.trades[0]).toMatchObject({ ticker: "QQQ", simulated: true, openPrice: 480, price: 470, openedBy: "approved", closedBy: "auto:reopen" });
    expect(done.trades[0].pnlUsd).toBeCloseTo(20, 6);
    expect(done.practice.pnlUsd).toBeCloseTo(20, 6);
    expect(done.real).toEqual({ closed: 0, pnlUsd: 0 });
    expect(await shorts()).toEqual([]);

    const report = (await app.get("/api/report")).find((r: { underlyingTicker: string }) => r.underlyingTicker === "QQQ");
    expect(report).toMatchObject({ priorClose: 500, realOpen: 470, exposureChangeUsd: -120, simulated: true });
    expect(report.hedgePnlUsd).toBeCloseTo(20, 6);
  });

  it("hedges by itself on Auto, and shows a loss when the price bounces back", async () => {
    await weekend();
    await app.start(MORNING);
    expect((await app.post("/api/permission", { mode: "auto" })).status).toBe(200);
    world.prices.QQQX = 495;
    await app.setClock(EVENING);
    await app.until("the automatic hedge", async () => (await shorts())[0]);

    await reopen(505, 505);
    const done = await closedTrade();
    expect(done.trades[0].openedBy).toBe("auto");
    expect(done.trades[0].pnlUsd).toBeCloseTo(-20, 6);
  });

  it("does nothing before a usual night or over the weekend, when off, or after a no", async () => {
    await weekend();
    const { QQQ } = world.bars;
    world.bars.QQQ = [...history(500, false), QQQ!.at(-1)!];
    await app.start(MORNING);
    await app.setClock(EVENING);
    await app.settle();
    expect((await state()).proposals).toEqual([]);

    // Restless now, but it is Saturday, and hedging after a fall was no help in the research.
    world.bars.QQQ = QQQ!;
    world.prices.QQQX = 480;
    await app.setClock(SATURDAY);
    await app.settle();
    expect((await state()).proposals).toEqual([]);

    await app.post("/api/permission", { mode: "off" });
    world.prices.QQQX = 480;
    await app.setClock(EVENING + 2 * MINUTE);
    await app.settle();
    expect((await state()).proposals).toEqual([]);

    await app.post("/api/permission", { mode: "approve" });
    const asked = await proposal();
    expect((await app.post("/api/proposals/decline", { id: asked.id })).status).toBe(200);
    world.prices.QQQX = 470;
    await app.setClock(EVENING + 3 * MINUTE);
    await app.settle();
    expect((await state()).proposals).toEqual([]);
    expect(await shorts()).toEqual([]);
  });

  it("connects Moomoo through its sign-in page and loads its holdings", async () => {
    await weekend(() => ({ SNAPTRADE_CLIENT_ID: "", SNAPTRADE_CONSUMER_KEY: "" }));
    await app.start(MORNING);
    const { body } = await app.post("/api/brokerage/connect", { broker: "MOOMOO" });
    const back = new URL(new URL(body.url).searchParams.get("redirect_uri")!);

    const forged = await app.raw(`${back.pathname}?code=ok&state=forged`);
    expect(forged.status).toBe(400);

    const ok = await app.raw(`${back.pathname}?code=ok&state=${new URL(body.url).searchParams.get("state")}`);
    expect(await ok.text()).toContain("Moomoo is connected");
    const s = await state();
    expect(s.holdings.map((h: { ticker: string }) => h.ticker).sort()).toEqual(["AAPL", "QQQ"]);
    expect(s.holdings[0].account).toBe("Moomoo Malaysia ****5678");

    await app.post("/api/brokerage/moomoo/disconnect");
    expect((await state()).holdings).toEqual([]);
  });
});
