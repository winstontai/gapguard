import { describe, expect, it } from "vitest";
import { app, world, weekend, reopen, state, proposal, shorts, closedTrade, MORNING, EVENING, MINUTE } from "./weekend.js";

describe("when a service goes down", () => {
  it("proposes nothing without prices, and carries on when they return", async () => {
    await weekend();
    await app.start(MORNING);
    await app.until("holdings", async () => (await state()).holdings[0]);
    world.down.prices = true;
    world.prices.QQQX = 480;
    await app.setClock(EVENING);
    await app.settle();
    const s = await state();
    expect(s.proposals).toEqual([]);
    expect(s.holdings[0].error).toBeTruthy();
    world.down.prices = false;
    await proposal();
  });

  it("keeps an open hedge through a price outage at the reopening, then closes it", async () => {
    await weekend();
    await app.start(MORNING);
    world.prices.QQQX = 480;
    await app.setClock(EVENING);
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
    await app.start(MORNING);
    await app.until("holdings", async () => (await state()).holdings[0]);
    await app.post("/api/permission", { mode: "auto" });
    world.down.broker = true;
    expect((await app.post("/api/brokerage/sync")).status).toBe(502);
    const s = await state();
    expect(s.holdings).toHaveLength(2);
    expect(s.brokerage.error).toBeTruthy();

    world.prices.QQQX = 480;
    await app.setClock(EVENING);
    expect((await proposal()).blockedReason).toMatch(/couldn't be read/);
    expect(await shorts()).toEqual([]);
  });

  it("says after a sleep that nothing was watched, instead of reporting a breakdown", async () => {
    await weekend();
    await app.start(MORNING);
    await app.settle();
    let now = MORNING + 3 * 60 * MINUTE;
    await app.setClock(now);
    await app.settle();
    expect((await app.get("/healthz")).ok).toBe(true);
    // Awake for a few minutes, in steps too short to be a sleep.
    for (let i = 0; i < 4; i++) {
      await app.setClock((now += 50_000));
      await new Promise((done) => setTimeout(done, 500));
    }
    const alerts = await app.until("the message about the sleep", async () => {
      const alerts = await app.get("/api/alerts");
      return alerts.some((a: { text: string }) => /Nothing was watched while the computer slept/.test(a.text)) && alerts;
    });
    expect(alerts.some((a: { text: string }) => /not working/.test(a.text))).toBe(false);
    expect(app.logs).not.toContain("needs attention");
  });
});
