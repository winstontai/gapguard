import { describe, expect, it } from "vitest";
import { app, world, weekend, reopen, state, proposal, shorts, closedTrade, SATURDAY, MINUTE } from "./weekend.js";

describe("when a service goes down", () => {
  it("proposes nothing without prices, and carries on when they return", async () => {
    await weekend();
    await app.start(SATURDAY);
    await app.until("holdings", async () => (await state()).holdings[0]);
    world.down.prices = true;
    world.prices.QQQX = 480;
    await app.setClock(SATURDAY + MINUTE);
    await app.settle();
    const s = await state();
    expect(s.proposals).toEqual([]);
    expect(s.holdings[0].error).toBeTruthy();
    world.down.prices = false;
    await proposal();
  });

  it("keeps an open hedge through a price outage at the reopening, then closes it", async () => {
    await weekend();
    await app.start(SATURDAY);
    world.prices.QQQX = 480;
    await app.setClock(SATURDAY + MINUTE);
    await app.post("/api/proposals/approve", { id: (await proposal()).id });

    world.down.prices = true;
    await reopen(470, 470);
    await app.settle();
    expect(await shorts()).toMatchObject([{ ticker: "QQQX", usd: null }]);
    world.down.prices = false;
    const done = await closedTrade();
    expect(done.trades[0].pnlUsd).toBeCloseTo(20, 6);
  });

  it("keeps the last known holdings when the broker is down, and asks even on Auto", async () => {
    await weekend();
    await app.start(SATURDAY);
    await app.until("holdings", async () => (await state()).holdings[0]);
    await app.post("/api/permission", { mode: "auto" });
    world.down.broker = true;
    expect((await app.post("/api/brokerage/sync")).status).toBe(502);
    const s = await state();
    expect(s.holdings).toHaveLength(2);
    expect(s.brokerage.error).toBeTruthy();

    world.prices.QQQX = 480;
    await app.setClock(SATURDAY + MINUTE);
    expect((await proposal()).blockedReason).toMatch(/couldn't be read/);
    expect(await shorts()).toEqual([]);
  });
});
