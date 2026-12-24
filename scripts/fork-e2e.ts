/**
 * End-to-end check of the live hedge path against a local mainnet fork, with fake funds:
 * open a real Kamino short (deposit USDC -> borrow xStock -> sell on Jupiter), then unwind it
 * (buy back -> repay -> withdraw collateral). Real programs, real signatures, no real money.
 *
 *   1. Download surfpool (https://github.com/solana-foundation/surfpool/releases)
 *   2. surfpool start --network mainnet --no-tui --no-studio --no-deploy -y \
 *        --airdrop <YOUR_WALLET_PUBKEY> --airdrop-amount 5000000000
 *   3. TEST_WALLET=true RUN_MODE=mainnet-live SOLANA_RPC_URL=http://127.0.0.1:8899 \
 *      SOLANA_WS_URL=ws://127.0.0.1:8900 DATABASE_PATH=./data/fork-e2e.sqlite npm run fork:e2e
 *
 * Start the fork immediately before running: it snapshots mainnet accounts when first touched
 * while its clock keeps advancing, so a fork left running for minutes serves oracle prices that
 * Kamino rejects as stale (PriceTooOld / ObligationStale).
 */
import { recordHedge } from "../src/hedge/executor.js";
import { getShortContext } from "../src/hedge/kamino.js";
import { USDC_MINT } from "../src/hedge/jupiter.js";
import { SettingsStore } from "../src/settings.js";
import { resolveTicker, type XStockEntry } from "../src/xstocks/resolver.js";
import { getRawTokenBalance, getSolBalance } from "../src/wallet/balances.js";
import { loadKeypair } from "../src/wallet/keypair.js";
import { listHedgeFillsBetween } from "../src/portfolio/db.js";
import { giveTokens } from "./fork-setup.js";

const TICKER = process.env.FORK_TICKER ?? "QQQX";
const SIZE_USD = Number(process.env.FORK_SIZE ?? 50);
const FUND_USDC = Number(process.env.FORK_USDC ?? 500);

const owner = loadKeypair().publicKey;
const found = resolveTicker(TICKER);
if (!found) throw new Error(`unknown xStock ticker: ${TICKER}`);
const xstock: XStockEntry = found;
const settings = new SettingsStore().get();

async function snapshot(label: string): Promise<void> {
  const [sol, usdc, xtok] = await Promise.all([
    getSolBalance(owner),
    getRawTokenBalance(owner, USDC_MINT),
    getRawTokenBalance(owner, xstock.mint),
  ]);
  const ctx = await getShortContext(owner.toBase58(), xstock.mint, xstock.decimals);
  console.log(`\n--- ${label} ---`);
  console.log(
    `wallet: SOL ${sol.toFixed(4)} | USDC $${(Number(usdc) / 1e6).toFixed(2)} | ${TICKER} ${(Number(xtok) / 10 ** xstock.decimals).toFixed(6)}`
  );
  console.log(
    `kamino: collateral $${ctx.account.collateralUsd.toFixed(2)} | debt(BF-adj) $${ctx.account.debtUsdBorrowFactorAdjusted.toFixed(2)} | ` +
      `LTV ${(ctx.account.ltv * 100).toFixed(1)}% | debts ${JSON.stringify(Object.fromEntries(ctx.account.debts))}`
  );
}

await giveTokens(owner.toBase58(), USDC_MINT, Math.round(FUND_USDC * 1e6));
await snapshot("before");

console.log(`\n>>> /hedge ${TICKER} ${SIZE_USD}`);
console.log(JSON.stringify(await recordHedge("open", TICKER, SIZE_USD, settings, "fork:e2e"), null, 2));
await snapshot("after opening the short");

console.log(`\n>>> /unwind ${TICKER} all`);
console.log(JSON.stringify(await recordHedge("unwind", TICKER, "all", settings, "fork:e2e"), null, 2));
await snapshot("after unwinding");

console.log("\nledger:", JSON.stringify(listHedgeFillsBetween(TICKER, 0, Date.now() + 1)));
