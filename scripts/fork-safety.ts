/**
 * Proves the live-hedge safety checks against a local mainnet fork, with fake funds:
 *
 *   1. Opens a real Kamino short in a separate process and kills that process (SIGKILL) after the
 *      borrow lands and before the sale, then checks that recovery finishes it.
 *   2. Does the same to an unwind, killing it between the buyback and the repay.
 *   3. Borrows more until the loan sits just under Kamino's limit, and checks that the alert fires.
 *
 * Set up the fork exactly as for fork:e2e (see scripts/fork-e2e.ts), start it fresh, then:
 *   TEST_WALLET=true RUN_MODE=mainnet-live SOLANA_RPC_URL=http://127.0.0.1:8899 SOLANA_WS_URL=ws://127.0.0.1:8900 \
 *   DATABASE_PATH=./data/fork-safety.sqlite npm run fork:safety
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { config } from "../src/config.js";
import { recordHedge } from "../src/hedge/executor.js";
import { USDC_MINT } from "../src/hedge/jupiter.js";
import { currentHedgeWallet } from "../src/hedge/wallets.js";
import { executeKaminoOp, getShortContext } from "../src/hedge/kamino.js";
import { createSafetyChecker, readLiquidationRisk } from "../src/hedge/safety.js";
import { toRaw } from "../src/hedge/shortMath.js";
import { getDb, listHedgeSteps, listPendingHedges, listRecentHedges, type HedgeStepName } from "../src/portfolio/db.js";
import { SettingsStore } from "../src/settings.js";
import { getRawTokenBalance } from "../src/wallet/balances.js";
import { loadKeypair } from "../src/wallet/keypair.js";
import { resolveTicker, type XStockEntry } from "../src/xstocks/resolver.js";

// This script signs and sends transactions, so it must never point at a real cluster.
if (!["127.0.0.1", "localhost"].includes(new URL(config.SOLANA_RPC_URL).hostname)) {
  throw new Error(`fork:safety only runs against a local fork, but SOLANA_RPC_URL is ${config.SOLANA_RPC_URL}`);
}

// A fork freezes each account when it's first touched. Market makers that re-quote every slot refuse to
// trade against that, so quotes here stick to ordinary liquidity pools. Only this script does this.
const FORK_DEXES = "Raydium CLMM,Whirlpool,Meteora DLMM";
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  if (input instanceof URL && input.href.startsWith(`${config.JUPITER_SWAP_BASE_URL}/quote`)) {
    input.searchParams.set("dexes", FORK_DEXES);
  }
  return realFetch(input, init);
};

const TICKER = process.env.FORK_TICKER ?? "QQQX";
const SIZE_USD = Number(process.env.FORK_SIZE ?? 50);
const settingsStore = new SettingsStore();

// Child mode: just place the hedge. The parent kills this process partway through.
const childSide = process.argv[2];
if (childSide === "open" || childSide === "unwind") {
  await recordHedge(childSide, TICKER, childSide === "open" ? SIZE_USD : "all", settingsStore.get(), "fork:safety");
  process.exit(0);
}

const found = resolveTicker(TICKER);
if (!found) throw new Error(`unknown xStock ticker: ${TICKER}`);
const xstock: XStockEntry = found;
const owner = loadKeypair().publicKey;

function check(ok: boolean, what: string): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) process.exit(1);
}

/** Runs a hedge in its own process and SIGKILLs it as soon as `step` is confirmed. */
async function killAfter(side: "open" | "unwind", step: HedgeStepName): Promise<void> {
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), side], { stdio: "inherit" });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const deadline = Date.now() + 120_000;
  let killed = false;
  while (child.exitCode === null && !killed && Date.now() < deadline) {
    const hedge = listPendingHedges()[0];
    if (hedge && listHedgeSteps(hedge.id).some((s) => s.step === step && s.status === "confirmed")) {
      killed = child.kill("SIGKILL");
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  child.kill("SIGKILL");
  await exited;
  check(killed, `${side} was killed right after its ${step} landed`);
}

const steps = (id: number) => listHedgeSteps(id).map((s) => `${s.step}:${s.status}`).join(" ");
const context = () => getShortContext(owner.toBase58(), xstock.mint, xstock.decimals);

const fund = await fetch(config.SOLANA_RPC_URL, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "surfnet_setTokenAccount", params: [owner.toBase58(), USDC_MINT, { amount: 1_000_000_000 }] }),
});
const funded = (await fund.json()) as { error?: unknown };
if (funded.error) throw new Error(`surfnet_setTokenAccount failed: ${JSON.stringify(funded.error)}`);
getDb();

const alerts: string[] = [];
const newChecker = () =>
  createSafetyChecker(settingsStore, async (text) => {
    alerts.push(text);
    console.log(`\n--- alert ---\n${text}\n-------------\n`);
    return true;
  });

async function recoverAndReport(): Promise<{ id: number }> {
  const pending = listPendingHedges();
  check(pending.length === 1, "the killed hedge left a pending record");
  const hedge = pending[0] as { id: number };
  console.log(`      before recovery: ${steps(hedge.id)}`);
  const checker = newChecker();
  for (let i = 0; i < 12 && listPendingHedges().length > 0; i++) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, 5000));
    await checker.check();
  }
  console.log(`      after recovery:  ${steps(hedge.id)}`);
  check(listPendingHedges().length === 0 && listRecentHedges(1)[0]?.status === "confirmed", "recovery finished the hedge");
  return hedge;
}

console.log(`\n1. Interrupted short: $${SIZE_USD} of ${TICKER}`);
await killAfter("open", "borrow");
check((await getRawTokenBalance(owner, xstock.mint)) > 0n, "the wallet holds borrowed xStock it never sold");
await recoverAndReport();
check((await getRawTokenBalance(owner, xstock.mint)) === 0n, "the borrowed xStock is now sold");
check(((await context()).account.debts.get(xstock.mint) ?? 0) > 0, "the short is open on Kamino");

console.log("\n2. Interrupted unwind");
await killAfter("unwind", "buyback");
await recoverAndReport();
const closed = (await context()).account;
check((closed.debts.get(xstock.mint) ?? 0) === 0 && closed.collateralUsd < 0.01, "the loan is repaid and the collateral withdrawn");

console.log("\n3. Liquidation alert");
await recordHedge("open", TICKER, SIZE_USD, settingsStore.get(), "fork:safety");
alerts.length = 0;
const checker = newChecker();
await checker.check();
check(alerts.length === 0, "no alert at the normal opening LTV");

// Kamino itself refuses to lend past its limit, so borrow in shrinking steps until it says no.
let slice = toRaw((await context()).account.debts.get(xstock.mint) ?? 0, xstock.decimals) / 4n;
for (let i = 0; i < 12; i++) {
  try {
    await executeKaminoOp(currentHedgeWallet(), { kind: "borrow", xstockMint: xstock.mint, qtyBase: slice, depositUsdcBase: 0n }, "Borrow more");
  } catch {
    slice /= 2n;
  }
}
const { account } = await context();
const risk = await readLiquidationRisk(account);
console.log(`      LTV ${(account.ltv * 100).toFixed(1)}%, liquidated at ${(account.liquidationLtv * 100).toFixed(1)}%, buffer ${risk?.bufferPct.toFixed(1)}%`);
await checker.check();
check(alerts.some((a) => /near liquidation/.test(a)), "the liquidation alert fired");
await checker.check();
check(alerts.length === 1, "and did not repeat on the next check");

console.log("\nAll fork safety checks passed.");
process.exit(0);
