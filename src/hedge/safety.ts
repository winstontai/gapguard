import { config, isLiveMode } from "../config.js";
import { logger } from "../logger.js";
import { getLivePrices } from "../market/priceFeed.js";
import { listPendingHedges } from "../portfolio/db.js";
import type { SettingsStore } from "../settings.js";
import { forgetAlert, notifyUser } from "../alerts.js";
import { telegramTestsPassed } from "../telegram/bot.js";
import { currentUserId } from "../users/context.js";
import { escapeMd } from "../telegram/format.js";
import { resolveTicker, type XStockEntry } from "../xstocks/resolver.js";
import { listMappedXStockTickers } from "../xstocks/underlying.js";
import type { KaminoAccount } from "./kamino.js";
import { assessLiquidation, LiquidationAlerter, type LiquidationRisk } from "./liquidation.js";
import { recoverInterruptedHedges, type RecoveryResult } from "./recovery.js";
import { currentLimitedWallet, lowOnSol, pausedBecause } from "../wallet/limitedWallet.js";
import { readHedgeAccounts } from "./wallets.js";

const URGENT_REPEAT_MS = 30 * 60 * 1000;
// Being unable to see the loan is itself a risk, so the owner hears about it after this many misses.
const BLIND_AFTER_FAILURES = 5;

/** Every xStock Gap Guard can short, for reading the loan. */
export function trackedXStocks(): XStockEntry[] {
  return listMappedXStockTickers()
    .map((ticker) => resolveTicker(ticker))
    .filter((x): x is XStockEntry => x !== undefined);
}

/** Current risk for a Kamino account, using live prices when they're available and Kamino's own when not. */
export async function readLiquidationRisk(account: KaminoAccount): Promise<LiquidationRisk | null> {
  const live = new Map<string, number>();
  try {
    for (const [mint, price] of await getLivePrices(account.debtPricing.map((d) => d.mint))) live.set(mint, price.token.usd);
  } catch (err) {
    logger.warn({ err }, "no live prices for the liquidation check, using Kamino's prices alone");
  }
  return assessLiquidation(account, live, {
    warnBufferPct: config.LIQUIDATION_WARN_BUFFER_PCT,
    urgentBufferPct: config.LIQUIDATION_URGENT_BUFFER_PCT,
  });
}

export function describeLiquidationRisk(risk: LiquidationRisk, tickers: string[]): string {
  const ltv = `LTV ${(risk.ltv * 100).toFixed(1)}%, liquidated at ${(risk.liquidationLtv * 100).toFixed(1)}%`;
  return [
    `*${risk.level === "urgent" ? "🚨 URGENT: short" : "⚠️ Short"} near liquidation: ${tickers.join(", ")}*`,
    risk.bufferPct > 0 ? `A further ${risk.bufferPct.toFixed(1)}% rise liquidates it (${ltv}).` : `It is past the liquidation line (${ltv}).`,
    ...(risk.oracleLagging ? ["The live price is above the one Kamino is using, so Kamino may catch up suddenly."] : []),
    `/unwind ${tickers[0] ?? "<TICKER>"} all closes it. Adding USDC collateral on Kamino also lowers the risk.`,
  ].join("\n");
}

function describeRecovery(r: RecoveryResult): string {
  const what = `${r.hedge.side === "open" ? "Short" : "Unwind"} on ${r.hedge.xstockTicker}`;
  const state = { completed: "was interrupted and has been finished", stopped: "was interrupted and stopped", waiting: "was interrupted" };
  return `*${what} ${state[r.outcome]}*\n${escapeMd(r.message)}`;
}

export interface SafetyChecker {
  check(): Promise<void>;
}

/** One pass of the live-hedge safety checks: recover interrupted hedges, then look at liquidation risk. */
export function createSafetyChecker(settingsStore: SettingsStore, notify: (text: string, retryKey?: string) => Promise<boolean> = notifyUser): SafetyChecker {
  // One per wallet, because each has its own loan.
  const alerters = new Map<string, LiquidationAlerter>();
  const alerterFor = (address: string) => {
    let alerter = alerters.get(address);
    if (!alerter) alerters.set(address, (alerter = new LiquidationAlerter(config.LIQUIDATION_WARN_BUFFER_PCT, URGENT_REPEAT_MS)));
    return alerter;
  };
  const announcedWaiting = new Set<number>();
  const announcedPauses = new Set<string>();
  let announcedLow = false;
  let failures = 0;
  let tests = telegramTestsPassed(currentUserId());

  /** Someone who had blocked the bot missed what was sent meanwhile. Once a test message arrives, what is still true is sent again. */
  function retellAfterTest(): void {
    const passed = telegramTestsPassed(currentUserId());
    if (passed === tests) return;
    tests = passed;
    for (const alerter of alerters.values()) alerter.forgetSent();
    announcedPauses.clear();
    announcedLow = false;
  }

  async function recover(): Promise<void> {
    for (const result of await recoverInterruptedHedges(settingsStore.get())) {
      if (result.outcome === "waiting") {
        if (announcedWaiting.has(result.hedge.id)) continue;
        announcedWaiting.add(result.hedge.id);
      }
      await notify(describeRecovery(result));
    }
  }

  async function checkLiquidation(): Promise<void> {
    const xstocks = trackedXStocks();
    for (const { address, account } of await readHedgeAccounts(xstocks.map((x) => x.mint))) {
      const risk = await readLiquidationRisk(account);
      const now = Date.now();
      if (!alerterFor(address).shouldAlert(risk, now) || !risk) continue;

      const tickers = xstocks.filter((x) => account.debts.has(x.mint)).map((x) => x.ticker);
      logger.warn({ risk, tickers }, "short is near liquidation");
      if (await notify(describeLiquidationRisk(risk, tickers), `liquidation:${address}`)) alerterFor(address).markSent(risk, now);
    }
  }

  async function checkNetworkCosts(): Promise<void> {
    const wallet = currentLimitedWallet();
    if (wallet?.status !== "active" || !(await lowOnSol(wallet))) {
      announcedLow = false;
      if (wallet) forgetAlert(`low-sol:${wallet.id}`);
      return;
    }
    if (announcedLow) return;
    announcedLow = await notify(
      "*The separate wallet is low on SOL*\nIt pays the network with it. If it runs out, no new hedges are opened and an open one might not be closed. Add money to the wallet, which tops up the SOL as well.",
      `low-sol:${wallet.id}`
    );
  }

  async function checkSeparateWallet(): Promise<void> {
    const wallet = currentLimitedWallet();
    const paused = wallet?.status === "active" ? await pausedBecause(wallet) : null;
    const key = `${wallet?.id}:${paused?.key}`;
    if (!paused || announcedPauses.has(key)) return;
    if (await notify(`*Acting on its own is paused*\n${escapeMd(paused.text)}. A hedge that is open is still closed as usual.`, `paused:${key}`)) announcedPauses.add(key);
  }

  return {
    async check() {
      retellAfterTest();
      await checkSeparateWallet().catch((err) => logger.error({ err }, "couldn't check the separate wallet"));
      await checkNetworkCosts().catch((err) => logger.error({ err }, "couldn't check the separate wallet's SOL"));
      await recover().catch((err) => logger.error({ err }, "hedge recovery failed"));
      try {
        await checkLiquidation();
        failures = 0;
      } catch (err) {
        failures++;
        logger.error({ err, failures }, "liquidation check failed");
        if (failures === BLIND_AFTER_FAILURES) {
          await notify(
            `*Can't check liquidation risk*\nThe last ${failures} checks failed, so no liquidation alert can fire until this is fixed. ` +
              `Check your loan on Kamino directly. Last error: ${escapeMd(err instanceof Error ? err.message : String(err)).slice(0, 300)}`
          );
        }
      }
    },
  };
}

/**
 * Runs the safety checks at startup and then on the monitor's interval, whether or not the stock
 * market is open: xStocks trade around the clock, and so do liquidations. Only mainnet-live has
 * real loans, so other modes do nothing.
 */
export function startHedgeSafety(settingsStore: SettingsStore): () => void {
  if (!isLiveMode) {
    const pending = listPendingHedges().length;
    if (pending > 0) logger.warn({ pending }, "interrupted live hedges found - they are only recovered in mainnet-live");
    return () => {};
  }

  const checker = createSafetyChecker(settingsStore);
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void checker.check().finally(() => {
      running = false;
    });
  };
  run();
  const timer = setInterval(run, config.GAP_POLL_INTERVAL_SECONDS * 1000);
  return () => clearInterval(timer);
}
