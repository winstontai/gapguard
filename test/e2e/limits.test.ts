import { describe, expect, it } from "vitest";
import { app, world, weekend, reopen, proposal, shorts, closedTrade, SATURDAY, MINUTE } from "./weekend.js";

describe("the user stays in charge", () => {
  it("leaves hedges open while paused, and closes them once resumed", async () => {
    await weekend();
    await app.start(SATURDAY);
    world.prices.QQQX = 480;
    await app.setClock(SATURDAY + MINUTE);
    await app.post("/api/proposals/approve", { id: (await proposal()).id });
    await app.post("/api/pause", { paused: true });
    await reopen(470, 470);
    await app.settle();
    expect(await shorts()).toHaveLength(1);
    await app.post("/api/pause", { paused: false });
    await closedTrade();
  });

  it("refuses amounts over the limits and requests from other sites", async () => {
    await weekend();
    await app.start(SATURDAY);
    expect((await app.post("/api/hedge", { ticker: "QQQ", amount: 1001 })).body.error).toMatch(/per-hedge cap/);
    const forged = await app.raw("/api/hedge", { method: "POST", headers: { Origin: "https://evil.example" }, body: '{"ticker":"QQQ","amount":50}' });
    expect(forged.status).toBe(403);
    expect(await shorts()).toEqual([]);
  });
});
