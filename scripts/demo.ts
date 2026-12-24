/**
 * Runs the real app on a pretend evening, so a whole hedge can be tried in a minute:
 *
 *   npm run demo            # then open http://127.0.0.1:8795
 *
 * - The clock goes back to an hour before the latest real close, so it asks about that night. It is set to
 *   ask every night, because the real one may have looked calm.
 * - Press Enter to jump to the close, when hedges you agreed to open. Press it again to jump to the next open,
 *   with prices 3.5% lower, when they close.
 * - Sample holdings go into a throwaway database. Your own holdings and settings aren't touched.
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
let dropPct = 0;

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

const { closedSession, isMarketOpen } = await import("../src/market/clock.js");
const { addHolding } = await import("../src/portfolio/db.js");
const { SettingsStore } = await import("../src/settings.js");
const { resolveXStockFor } = await import("../src/xstocks/underlying.js");

// While the market is open, the latest close is last night's.
const realNow = RealDate.now();
const night = closedSession(isMarketOpen(new RealDate(realNow)) ? realNow - 12 * HOUR_MS : realNow);
const moveTo = (time: number) => (offsetMs = time - RealDate.now());
moveTo(night.closeAt - HOUR_MS);

for (const [ticker, shares] of [["TSLA", 3], ["NVDA", 8], ["QQQ", 2], ["AAPL", 5]] as const) {
  addHolding(ticker, resolveXStockFor(ticker)!, shares);
}
new SettingsStore().update({ hedgeNights: "every" });

await import("../src/index.js");

console.log(`\nDemo: http://127.0.0.1:${process.env.WEB_PORT}  (an hour before the close, all simulated)`);
console.log("Agree to a hedge, then press Enter to jump to the close. Ctrl+C stops it.\n");

let step = 0;
createInterface({ input: process.stdin }).on("line", () => {
  if (++step === 1) {
    moveTo(night.closeAt - 60_000);
    console.log("\nIt is the close. Hedges you agreed to open within a few seconds. Press Enter for the next open.\n");
  } else if (step === 2) {
    moveTo(night.reopenAt + 60_000);
    dropPct = DROP_PCT;
    console.log("\nThe market has reopened lower. Hedges Gap Guard opened close within a few seconds.\n");
  }
});
