import { describe, expect, it } from "vitest";
import { ny } from "./app.js";
import { app, history, world, weekend, state, proposal, shorts, closedTrade, MINUTE } from "./weekend.js";

describe("the market calendar", () => {
  it("covers Christmas: an early close on Thursday, closed Friday, open again on Monday", async () => {
    await weekend();
    const thursday = ny("2026-12-24 09:30");
    const earlyClose = ny("2026-12-24 13:00");
    const monday = ny("2026-12-28 09:30");
    world.quotes.QQQ = { price: 500, time: earlyClose };
    world.bars.QQQ = [...history(500, true, thursday), { start: thursday, open: 498, close: 500 }];
    world.positions = [{ symbol: "QQQ", units: 4 }];

    await app.start(ny("2026-12-24 12:55"));
    world.prices.QQQX = 495;
    expect((await state()).market.isOpen).toBe(true);
    // Asked before the early close, with the times that belong to it.
    expect(await proposal()).toMatchObject({ opensAt: earlyClose - 10 * MINUTE, opensNow: true, expiresAt: earlyClose + 120 * MINUTE, reopensAt: monday });

    await app.setClock(earlyClose + MINUTE);
    expect((await state()).market).toMatchObject({ isOpen: false });
    await app.settle();
    world.prices.QQQX = 480;
    await app.setClock(ny("2026-12-24 14:00"));
    const asked = await proposal();
    await app.post("/api/proposals/approve", { id: asked.id });

    // Christmas Day at 11:00 is an ordinary weekday morning, but the market is shut.
    await app.setClock(ny("2026-12-25 11:00"));
    await app.settle();
    expect(await shorts()).toHaveLength(1);

    world.quotes.QQQ = { price: 470, time: monday + MINUTE };
    world.prices.QQQX = 470;
    world.bars.QQQ.push({ start: monday, open: 470, close: null });
    await app.setClock(monday + MINUTE);
    await closedTrade();
    // Measured from the early close at 495, not from 16:00 when it was already at 480.
    const [report] = await app.get("/api/report");
    expect(report.predictedGapPct).toBeCloseTo((480 / 495 - 1) * 100, 6);
    expect(report.hedgeCount).toBe(1);
  });
});
