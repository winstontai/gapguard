/**
 * Runs the real app on a pretend weekend, so the approval step can be tried without waiting for a
 * holding to fall:
 *
 *   npm run demo            # then open http://127.0.0.1:8795
 *
 * - The clock is moved to the coming Saturday, and xStock prices are lowered by 3.5%.
 * - Sample holdings go into a throwaway database. Your own holdings and settings aren't touched.
 * - Press Enter to jump to Monday's open, when Gap Guard closes the hedges it opened.
 *
 * Always simulated: the wallet, Telegram and brokerage settings are blanked before the app loads.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const DROP_PCT = Number(process.env.DEMO_DROP_PCT ?? 3.5);
const HOUR_MS = 3_600_000;

// Set before the app is imported. dotenv doesn't override variables that already exist.
Object.assign(process.env, {
  RUN_MODE: "mainnet-dry-run",
  HOSTED: "false",
  REQUIRE_SIGN_IN: "false",
  WALLET_PRIVATE_KEY: "",
  WALLET_KEYPAIR_PATH: "",
  TELEGRAM_BOT_TOKEN: "",
  TELEGRAM_OWNER_CHAT_ID: "",
  SNAPTRADE_CLIENT_ID: "",
  SNAPTRADE_CONSUMER_KEY: "",
  DATABASE_PATH: join(mkdtempSync(join(tmpdir(), "gapguard-demo-")), "demo.sqlite"),
  WEB_PORT: process.env.DEMO_PORT ?? "8795",
  SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com",
  SOLANA_WS_URL: "wss://api.mainnet-beta.solana.com",
  MAX_USD_PER_HEDGE: "1000",
  MAX_DAILY_USD: "2500",
  MIN_SECONDS_BETWEEN_HEDGES: "0",
  GAP_ALERT_THRESHOLD_PCT: "2",
  GAP_POLL_INTERVAL_SECONDS: "5",
});

const RealDate = Date;
let offsetMs = 0;
let dropPct = DROP_PCT;

globalThis.Date = class extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(RealDate.now() + offsetMs);
    else super(...(args as [number]));
  }
  static override now(): number {
    return RealDate.now() + offsetMs;
  }
} as DateConstructor;

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const res = await realFetch(input, init);
  const url = input instanceof Request ? input.url : String(input);
  if (!url.includes("/price/v3") || !res.ok) return res;
  const prices = (await res.json()) as Record<string, { usdPrice?: number } | null>;
  for (const p of Object.values(prices)) if (p?.usdPrice) p.usdPrice *= 1 - dropPct / 100;
  return Response.json(prices);
};

/** The first moment from `from` on, in half-hour steps, that satisfies `test`. */
function findTime(from: number, test: (d: Date) => boolean): number {
  let t = Math.ceil(from / (HOUR_MS / 2)) * (HOUR_MS / 2);
  while (!test(new RealDate(t))) t += HOUR_MS / 2;
  return t;
}

const { isMarketOpen } = await import("../src/market/clock.js");
const { addHolding } = await import("../src/portfolio/db.js");
const { resolveXStockFor } = await import("../src/xstocks/underlying.js");

const saturday = findTime(RealDate.now(), (d) => d.getUTCDay() === 6 && d.getUTCHours() === 16);
offsetMs = saturday - RealDate.now();

for (const [ticker, shares] of [["TSLA", 12], ["NVDA", 30], ["QQQ", 4], ["AAPL", 20]] as const) {
  addHolding(ticker, resolveXStockFor(ticker)!, shares);
}

await import("../src/index.js");

console.log(`\nDemo: http://127.0.0.1:${process.env.WEB_PORT}  (pretend Saturday, prices down ${DROP_PCT}%, all simulated)`);
console.log("Press Enter to jump to the next market open. Ctrl+C stops it.\n");

createInterface({ input: process.stdin }).once("line", () => {
  offsetMs = findTime(Date.now(), isMarketOpen) + 60_000 - RealDate.now();
  dropPct = DROP_PCT + 1;
  console.log("\nThe market has reopened. Hedges Gap Guard opened close within a few seconds.\n");
});
