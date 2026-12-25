import { describe, expect, it } from "vitest";
import { app, world, weekend, reopen, proposal, shorts, closedTrade, MORNING, EVENING, MINUTE } from "./weekend.js";

describe("the user stays in charge", () => {
  it("leaves hedges open while paused, and closes them once resumed", async () => {
    await weekend();
    await app.start(MORNING);
    world.prices.QQQX = 480;
    await app.setClock(EVENING);
    await app.post("/api/proposals/approve", { id: (await proposal()).id });
    await app.post("/api/pause", { paused: true });
    await reopen(470, 470);
    await app.settle();
    expect(await shorts()).toHaveLength(1);
    await app.post("/api/pause", { paused: false });
    await closedTrade();
  });

  it("closes a hedge by hand after Stop, and stays stopped", async () => {
    await weekend();
    await app.start(EVENING);
    expect((await app.post("/api/hedge", { ticker: "QQQ", amount: 50 })).status).toBe(200);
    await app.post("/api/pause", { paused: true });
    expect((await app.post("/api/hedge", { ticker: "QQQ", amount: 50 })).body.error).toMatch(/paused/);
    expect((await app.post("/api/unwind", { ticker: "QQQ", amount: "all" })).status).toBe(200);
    expect(await shorts()).toEqual([]);
    expect((await app.get("/api/state")).limits.paused).toBe(true);
  });

  it("refuses amounts over the limits and requests from other sites", async () => {
    await weekend();
    await app.start(MORNING);
    expect((await app.post("/api/hedge", { ticker: "QQQ", amount: 1001 })).body.error).toMatch(/per-hedge cap/);
    const forged = await app.raw("/api/hedge", { method: "POST", headers: { Origin: "https://evil.example" }, body: '{"ticker":"QQQ","amount":50}' });
    expect(forged.status).toBe(403);
    expect(await shorts()).toEqual([]);
  });
});
