import { describe, expect, it } from "vitest";
import { app, EVENING, FRIDAY_CLOSE, FRIDAY_OPEN, history, MORNING, proposal, state, weekend, world } from "./weekend.js";

const DAY = 86_400_000;
const NVIDIA = "0001045810";

/** NVDA with a calm price history, so only its results can make the night risky. */
async function calmNvidia(): Promise<void> {
  await weekend();
  world.positions = [{ symbol: "NVDA", units: 10 }];
  world.quotes.NVDA = { price: 200, time: FRIDAY_CLOSE };
  world.prices.NVDAX = 200;
  world.bars.NVDA = [...history(200, false), { start: FRIDAY_OPEN, open: 199, close: 200 }];
  world.filings[NVIDIA] = [FRIDAY_CLOSE - 360 * DAY, FRIDAY_CLOSE - 95 * DAY];
}
const nvidia = async () => (await state()).holdings.find((h: { ticker: string }) => h.ticker === "NVDA");

describe("company results", () => {
  it("asks before a night with results, however calm the prices were", async () => {
    await calmNvidia();
    world.calendar = [{ Title: "NVIDIA 4th Quarter FY27 Financial Results", StartDate: "01/08/2027 14:00:00" }];
    await app.start(MORNING);
    await app.setClock(EVENING);
    expect((await proposal()).reason).toMatch(/NVDA reports results before the next open/);
    expect((await nvidia()).protection.risk).toMatchObject({ risky: true, results: { state: "tonight" } });
  });

  it("says so instead of calling the night usual when the dates can't be read", async () => {
    await calmNvidia();
    world.down.results = true;
    await app.start(MORNING);
    await app.setClock(EVENING);
    const risk = await app.until("the forecast", async () => (await nvidia())?.protection.risk);
    expect(risk).toMatchObject({ risky: false, results: { state: "unknown", note: expect.stringContaining("Couldn't check") } });
    expect((await state()).proposals).toEqual([]);
  });
});
