import { describe, expect, it } from "vitest";
import { ny, telegramEnv } from "./app.js";
import { app, history, world, weekend, reopen, state, proposal, shorts, closedTrade, FRIDAY_CLOSE, SATURDAY, MONDAY_OPEN, MINUTE } from "./weekend.js";

const AFTERNOON = FRIDAY_CLOSE - 60 * MINUTE;
const AT_THE_CLOSE = FRIDAY_CLOSE - 5 * MINUTE;
const told = (what: RegExp) => app.until(`a message matching ${what}`, () => world.messages.find((m) => what.test(m.text)));

/** Says yes on Friday afternoon, an hour before the close. */
async function agree() {
  await weekend(telegramEnv);
  await app.start(AFTERNOON);
  const asked = await proposal();
  const yes = await app.post("/api/proposals/approve", { id: asked.id });
  expect(yes).toMatchObject({ status: 200, body: { scheduled: true, ticker: "QQQ", opensAt: FRIDAY_CLOSE - 10 * MINUTE } });
  return asked;
}

describe("a yes given before the close", () => {
  it("opens the hedge at the close, for no more than was shown, and closes it at the reopening", async () => {
    const asked = await agree();
    expect(asked).toMatchObject({ usdAmount: 1000, opensNow: false, expiresAt: FRIDAY_CLOSE + 120 * MINUTE, reopensAt: MONDAY_OPEN });
    await app.setClock(FRIDAY_CLOSE - 11 * MINUTE);
    await app.settle();
    expect(await shorts()).toEqual([]);
    const waiting = await state();
    expect(waiting.proposals).toMatchObject([{ id: asked.id, status: "approved" }]);
    expect(waiting.holdings.find((h: { ticker: string }) => h.ticker === "QQQ").protection.status).toBe("planned");

    world.prices.QQQX = 505;
    await app.setClock(AT_THE_CLOSE);
    await told(/hedged QQQ, as you agreed/);
    expect(await shorts()).toMatchObject([{ ticker: "QQQX", usd: 1000 }]);
    await app.setClock(FRIDAY_CLOSE + 30 * MINUTE);
    await app.settle();
    expect(await shorts()).toHaveLength(1);

    await reopen(470, 470);
    const { trades } = await closedTrade();
    expect(trades).toHaveLength(1);
    expect(trades[0].pnlUsd).toBeCloseTo((1000 / 505) * 35, 6);
  });

  it("can be taken back until the close", async () => {
    const { id } = await agree();
    expect((await app.post("/api/proposals/decline", { id })).status).toBe(200);
    await app.setClock(AT_THE_CLOSE);
    await app.settle();
    expect(await shorts()).toEqual([]);
    expect((await state()).proposals).toEqual([]);
  });

  it("is asked again when the token has left the stock behind by the close", async () => {
    const { id } = await agree();
    world.prices.QQQX = 480;
    await app.setClock(AT_THE_CLOSE);
    await told(/Still hedge QQQ\?/);
    expect(await shorts()).toEqual([]);
    expect((await state()).proposals).toMatchObject([{ id, status: "pending" }]);
    expect((await app.post("/api/proposals/approve", { id })).body.usdAmount).toBe(960);
  });

  it("follows an early close", async () => {
    await weekend(telegramEnv);
    const open = ny("2026-12-24 09:30");
    const close = ny("2026-12-24 13:00");
    world.quotes.QQQ = { price: 500, time: close };
    world.bars.QQQ = [...history(500, true, open), { start: open, open: 498, close: 500 }];
    world.positions = [{ symbol: "QQQ", units: 4 }];
    await app.start(ny("2026-12-24 10:00"));
    const { id } = await proposal();
    expect((await app.post("/api/proposals/approve", { id })).body.opensAt).toBe(close - 10 * MINUTE);
    await app.setClock(close - 11 * MINUTE);
    await app.settle();
    expect(await shorts()).toEqual([]);
    await app.setClock(close - 9 * MINUTE);
    await app.until("the hedge", async () => (await shorts())[0]);
  });
});

describe("when the app is off at the close", () => {
  it("opens an agreed hedge if it is back within two hours", async () => {
    await agree();
    await app.kill();
    await app.start(FRIDAY_CLOSE + 60 * MINUTE);
    await told(/hedged QQQ, as you agreed/);
    expect(await shorts()).toHaveLength(1);
  });

  it.each([
    ["later that night", SATURDAY],
    ["after the reopening", MONDAY_OPEN + 60 * MINUTE],
  ])("opens nothing %s, and says so", async (_, back) => {
    await agree();
    await app.kill();
    await app.start(back);
    await told(/The QQQ hedge didn't open/);
    await app.settle();
    expect(await shorts()).toEqual([]);
    expect(world.messages.filter((m) => /didn't open/.test(m.text))).toHaveLength(1);
  });
});

describe("when prices are missing", () => {
  it("opens an agreed hedge once they are back", async () => {
    await agree();
    world.down.prices = true;
    await app.setClock(AT_THE_CLOSE);
    await app.settle();
    expect(await shorts()).toEqual([]);
    world.down.prices = false;
    await app.setClock(FRIDAY_CLOSE + 60 * MINUTE);
    await app.until("the hedge", async () => (await shorts())[0]);
  });

  it("gives up two hours after the close, and says so", async () => {
    await agree();
    world.down.prices = true;
    await app.setClock(AT_THE_CLOSE);
    await app.settle();
    await app.setClock(FRIDAY_CLOSE + 121 * MINUTE);
    await told(/The QQQ hedge didn't open/);
    world.down.prices = false;
    await app.settle();
    expect(await shorts()).toEqual([]);
  });

  it("asks nothing, even on Auto, without the daily prices the forecast needs, and asks once they are back", async () => {
    await weekend();
    world.down.closes = true;
    await app.start(AFTERNOON);
    await app.until("holdings", async () => (await state()).holdings[0]);
    await app.post("/api/permission", { mode: "auto" });
    await app.setClock(AT_THE_CLOSE);
    await app.settle();
    const s = await state();
    expect(s.proposals).toEqual([]);
    expect(s.holdings.find((h: { ticker: string }) => h.ticker === "QQQ").protection.risk).toBeNull();
    expect(await shorts()).toEqual([]);
    world.down.closes = false;
    await app.until("the hedge", async () => (await shorts())[0]);
  });
});
