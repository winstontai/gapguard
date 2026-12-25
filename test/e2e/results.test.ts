import { describe, expect, it } from "vitest";
import { app, EVENING, FRIDAY_CLOSE, FRIDAY_OPEN, history, MORNING, proposal, state, weekend, world } from "./weekend.js";

const DAY = 86_400_000;
const NVIDIA = "0001045810";
const TESLA = "0001318605";

/** NVDA with a calm price history, so only its results can make the night risky. */
async function calmNvidia(): Promise<void> {
  await weekend();
  world.positions = [{ symbol: "NVDA", units: 10 }];
  world.quotes.NVDA = { price: 200, time: FRIDAY_CLOSE };
  world.prices.NVDAX = 200;
  world.bars.NVDA = [...history(200, false), { start: FRIDAY_OPEN, open: 199, close: 200 }];
  world.filings[NVIDIA] = [FRIDAY_CLOSE - 360 * DAY, FRIDAY_CLOSE - 95 * DAY];
}
const held = async (ticker: string) => (await state()).holdings.find((h: { ticker: string }) => h.ticker === ticker);
const nvidia = () => held("NVDA");

/** TSLA with calm prices, which last year reported 52 weeks before `days` after this Friday's close. */
async function calmTesla(days: number): Promise<void> {
  await weekend();
  world.positions = [{ symbol: "TSLA", units: 5 }];
  world.quotes.TSLA = { price: 400, time: FRIDAY_CLOSE };
  world.prices.TSLAX = 400;
  world.bars.TSLA = [...history(400, false), { start: FRIDAY_OPEN, open: 399, close: 400 }];
  world.filings[TESLA] = [FRIDAY_CLOSE + (days - 364) * DAY, FRIDAY_CLOSE - 80 * DAY];
}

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

  it("asks when last year's date points to this weekend, and says it isn't confirmed", async () => {
    await calmTesla(2);
    await app.start(MORNING);
    await app.setClock(EVENING);
    expect((await proposal()).reason).toMatch(/TSLA probably reports results tonight, going by last year\. The date isn't confirmed/);
    expect((await held("TSLA")).protection.risk).toMatchObject({ risky: true, results: { state: "likely" } });
  });

  it("warns without asking when results are only due around now", async () => {
    await calmTesla(7);
    await app.start(MORNING);
    await app.setClock(EVENING);
    const risk = await app.until("the forecast", async () => (await held("TSLA"))?.protection.risk);
    expect(risk).toMatchObject({ risky: false, results: { state: "due", note: expect.stringContaining("due around January 15") } });
    await app.settle();
    expect((await state()).proposals).toEqual([]);
  });

  it("carries on with the dates it had when the sources go down later", async () => {
    await calmNvidia();
    world.calendar = [{ Title: "NVIDIA 4th Quarter FY27 Financial Results", StartDate: "01/08/2027 14:00:00" }];
    await app.start(MORNING - 60 * 60_000);
    await app.until("the forecast", async () => (await nvidia())?.protection.risk);
    world.down.results = true;
    await app.setClock(EVENING); // over six hours later, so it asks the sources again
    expect((await proposal()).reason).toMatch(/NVDA reports results before the next open/);
  });
});
