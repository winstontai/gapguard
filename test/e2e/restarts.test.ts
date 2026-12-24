import { describe, expect, it } from "vitest";
import { app, world, weekend, state, proposal, shorts, closedTrade, SATURDAY, MONDAY_OPEN, MINUTE } from "./weekend.js";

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
});
