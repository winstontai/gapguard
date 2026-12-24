import { describe, expect, it } from "vitest";
import { telegramEnv } from "./app.js";
import { app, world, weekend, reopen, state, proposal, shorts, closedTrade, SATURDAY, MONDAY_OPEN, MINUTE } from "./weekend.js";

describe("when the app is killed", () => {
  it("finishes the round trip after being killed with a hedge open", async () => {
    await weekend();
    await app.start(SATURDAY);
    world.prices.QQQX = 480;
    await app.setClock(SATURDAY + MINUTE);
    await app.post("/api/proposals/approve", { id: (await proposal()).id });
    await app.kill();

    // Back up while still closed: the hedge is remembered and not opened a second time.
    await app.start(SATURDAY + 60 * MINUTE);
    await app.settle();
    expect(await shorts()).toMatchObject([{ ticker: "QQQX", usd: 960 }]);
    expect((await state()).proposals).toEqual([]);
    await app.kill();

    // Off during the reopening itself.
    world.quotes.QQQ = { price: 470, time: MONDAY_OPEN + 120 * MINUTE };
    world.prices.QQQX = 470;
    await app.start(MONDAY_OPEN + 120 * MINUTE);
    expect((await closedTrade()).trades).toHaveLength(1);
  });

  it("keeps a waiting question, the pause and the limits through a restart", async () => {
    await weekend();
    await app.start(SATURDAY);
    world.prices.QQQX = 480;
    await app.setClock(SATURDAY + MINUTE);
    const asked = await proposal();
    await app.post("/api/limits", { maxUsdPerHedge: 300 });
    await app.post("/api/pause", { paused: true });
    await app.kill();

    await app.start(SATURDAY + 5 * MINUTE);
    const s = await state();
    expect(s.limits).toMatchObject({ maxUsdPerHedge: 300, paused: true });
    expect(s.proposals[0].id).toBe(asked.id);
    expect((await app.post("/api/proposals/approve", { id: asked.id })).status).toBe(400);

    await app.post("/api/pause", { paused: false });
    const yes = await app.post("/api/proposals/approve", { id: asked.id });
    expect(yes.body.usdAmount).toBe(300); // cut to the limit set after it was proposed
  });

  it("does not repeat a gap alert or the reopening report", async () => {
    await weekend(telegramEnv);
    const heard = (what: RegExp) => world.messages.filter((m) => what.test(m.text)).length;
    const alert = /Gap alert: QQQX/;
    const report = /here's what happened while it was closed/;
    await app.start(SATURDAY);
    world.prices.QQQX = 480;
    await app.setClock(SATURDAY + MINUTE);
    await app.until("the alert", () => heard(alert));
    await app.settle(); // killed in the instant between sending and noting it, it would send again
    await app.kill();
    await app.start(SATURDAY + 60 * MINUTE);
    await app.settle();
    expect(heard(alert)).toBe(1);

    await reopen(470, 470);
    await app.until("the report", () => heard(report));
    await app.settle();
    await app.kill();
    await app.start(MONDAY_OPEN + 30 * MINUTE);
    await app.settle();
    expect(heard(report)).toBe(1);
  });

  it("still sends the reopening report when it was off as the market opened", async () => {
    await weekend(telegramEnv);
    await app.start(SATURDAY);
    // Imported from the broker before the weekend's end.
    await app.until("the holdings", async () => (await state()).holdings.length > 0);
    await app.kill();
    world.quotes.QQQ = { price: 470, time: MONDAY_OPEN + 40 * MINUTE };
    world.quotes.AAPL = { price: 200, time: MONDAY_OPEN + 40 * MINUTE };
    world.bars.QQQ!.push({ start: MONDAY_OPEN, open: 470, close: null });
    world.bars.AAPL!.push({ start: MONDAY_OPEN, open: 200, close: null });
    world.prices.QQQX = 470;
    await app.start(MONDAY_OPEN + 40 * MINUTE);
    await app.until("the report", () => world.messages.find((m) => /here's what happened while it was closed/.test(m.text)));
  });
});
