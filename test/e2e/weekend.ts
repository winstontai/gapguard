import { afterEach } from "vitest";
import { App, ny, snapTradeEnv, type Json } from "./app.js";
import { StandIn, type Bar } from "./standIn.js";

/**
 * A pretend weekend for the whole app, run as a user would run it: its own process, its dashboard, its
 * database. Only the clock and the outside services are stand-ins (see standIn.ts and preload.mjs).
 */

export const FRIDAY_OPEN = ny("2027-01-08 09:30");
export const FRIDAY_CLOSE = ny("2027-01-08 16:00");
/** Before Gap Guard asks about the coming night. */
export const MORNING = ny("2027-01-08 10:30");
/** Just after the close, when a hedge can still open. */
export const EVENING = ny("2027-01-08 16:30");
export const SATURDAY = ny("2027-01-09 12:00");
export const MONDAY_OPEN = ny("2027-01-11 09:30");
export const MINUTE = 60_000;

export let app: App;
export let world: StandIn;

/** Four years of weekday sessions before `before`. Small gaps, and larger ones over the last two weeks if `restless`. */
export function history(price: number, restless: boolean, before = FRIDAY_OPEN): Bar[] {
  const starts: number[] = [];
  for (let at = before - 24 * 60 * MINUTE; starts.length < 1000; at -= 24 * 60 * MINUTE) {
    if (![0, 6].includes(new Date(at).getUTCDay())) starts.unshift(at);
  }
  return starts.map((start, i) => {
    const gap = restless && i >= starts.length - 10 ? 0.03 : 0.002 + 0.001 * (i % 3);
    return { start, open: price * (1 + (i % 2 ? gap : -gap)), close: price * (1 + (i % 3 ? 0.001 : -0.001)) };
  });
}

/** A Friday close at 500 with QQQ held at a broker, and the xStock level with it. */
export async function weekend(env: (world: StandIn) => Record<string, string> = () => ({})): Promise<void> {
  world = new StandIn();
  await world.start();
  world.positions = [
    { symbol: "QQQ", units: 4 },
    { symbol: "AAPL", units: 10 },
    { symbol: "F", units: 50 },
  ];
  world.quotes = { QQQ: { price: 500, time: FRIDAY_CLOSE }, AAPL: { price: 200, time: FRIDAY_CLOSE } };
  world.prices = { QQQX: 500, APPLX: 200 };
  world.bars = {
    QQQ: [...history(500, true), { start: FRIDAY_OPEN, open: 498, close: 500 }],
    AAPL: [...history(200, false), { start: FRIDAY_OPEN, open: 199, close: 200 }],
  };
  app = new App(world, { ...snapTradeEnv, ...env(world) });
}

export function reopen(qqqOpen: number, xstock: number): Promise<void> {
  world.quotes.QQQ = { price: qqqOpen, time: MONDAY_OPEN + MINUTE };
  world.quotes.AAPL = { price: 200, time: MONDAY_OPEN + MINUTE };
  world.prices.QQQX = xstock;
  world.bars.QQQ!.push({ start: MONDAY_OPEN, open: qqqOpen, close: null });
  world.bars.AAPL!.push({ start: MONDAY_OPEN, open: 200, close: null });
  return app.setClock(MONDAY_OPEN + MINUTE);
}

export const state = () => app.get("/api/state") as Promise<Json>;
export const proposal = () => app.until("a proposed hedge", async () => (await state()).proposals[0]);
export const shorts = async () => (await state()).shorts.positions as { ticker: string; usd: number | null }[];
export const closedTrade = () =>
  app.until("the hedge to close", async () => {
    const view = await app.get("/api/trades");
    return view.trades[0]?.status === "closed" ? view : null;
  });

afterEach(async () => {
  await app.dispose();
  await world.stop();
});
