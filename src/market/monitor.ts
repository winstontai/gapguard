import { listAllHeldTickers, listHoldings, insertGapSnapshot } from "../portfolio/db.js";
import { getGapReading, type GapReading } from "./gap.js";
import { getMarketState, formatCountdown, type MarketState } from "./clock.js";
import { reconcile } from "./reconcile.js";
import { notifyUser } from "../alerts.js";
import { beat } from "../health.js";
import { formatReconciliation, pct, usd } from "../telegram/format.js";
import { logger } from "../logger.js";
import type { SettingsStore } from "../settings.js";
import { config } from "../config.js";
import { forEachUser } from "../users/users.js";

// The official open can take a few minutes to appear, and Yahoo occasionally rate-limits.
const REPORT_ATTEMPTS = 30;

export interface MonitorDeps {
  market: () => MarketState;
  gap: (xstockTicker: string) => Promise<GapReading>;
  report: typeof reconcile;
  notify: (text: string) => Promise<unknown>;
}

const defaultDeps: MonitorDeps = { market: () => getMarketState(), gap: getGapReading, report: reconcile, notify: notifyUser };

/**
 * One pass over every stock anyone holds, then over every user. Each price is read and recorded once
 * (the raw material for /report) and shared. While the real market is closed, a user is alerted once
 * per ticker per closed session when the gap crosses their own threshold. When it reopens, that starts
 * over, and each user gets their reconciliation report as soon as the official open has printed.
 */
export function createGapMonitor(settingsStore: SettingsStore, deps: MonitorDeps = defaultDeps): () => Promise<void> {
  const alertedThisClosedSession = new Set<string>();
  /** Users still owed a report for the last reopening, and how many more times to try. */
  const reportsDue = new Map<number, number>();
  let wasOpen: boolean | null = null;

  async function sendGapAlerts(userId: number, tickers: string[], market: MarketState, readings: Map<string, GapReading>): Promise<void> {
    const threshold = settingsStore.get().gapAlertThresholdPct;
    for (const ticker of tickers) {
      const gap = readings.get(ticker);
      const key = `${userId}:${ticker}`;
      if (!gap || Math.abs(gap.gapPct) < threshold || alertedThisClosedSession.has(key)) continue;
      alertedThisClosedSession.add(key);
      await deps.notify(
        [
          `*Gap alert: ${gap.xstockTicker}*`,
          `${gap.underlyingTicker} last close ${usd(gap.referenceClose)}, live ${usd(gap.livePrice)} (${pct(gap.gapPct)})`,
          `Market reopens in ${formatCountdown(market.msUntilNextTransition)}.`,
          `/hedge ${gap.underlyingTicker} <USD> to hedge it.`,
        ].join("\n")
      );
    }
  }

  async function sendReport(userId: number, tickers: string[]): Promise<void> {
    const left = reportsDue.get(userId);
    if (left === undefined || tickers.length === 0) return;
    if (left <= 1) reportsDue.delete(userId);
    else reportsDue.set(userId, left - 1);
    try {
      const reports = await Promise.all(tickers.map((t) => deps.report(t)));
      reportsDue.delete(userId);
      await deps.notify(["*Market's open — here's what happened while it was closed*", ...reports.map(formatReconciliation)].join("\n\n"));
    } catch (err) {
      logger.warn({ err, userId, attemptsLeft: left - 1 }, "reconciliation report not ready, will retry");
    }
  }

  return async function tick() {
    const market = deps.market();
    if (wasOpen === false && market.isOpen) {
      alertedThisClosedSession.clear();
      await forEachUser("queueing a report", async (userId) => reportsDue.set(userId, REPORT_ATTEMPTS));
      logger.info("market reopened - alert cooldown reset, reconciliation reports queued");
    }
    wasOpen = market.isOpen;

    // Per-ticker try/catch: one ticker's API failure shouldn't skip the rest this tick.
    const readings = new Map<string, GapReading>();
    for (const ticker of listAllHeldTickers()) {
      try {
        const gap = await deps.gap(ticker);
        insertGapSnapshot(gap);
        readings.set(ticker, gap);
      } catch (err) {
        logger.error({ err, ticker }, "gap check failed");
      }
    }

    await forEachUser("gap check", async (userId) => {
      const tickers = [...new Set(listHoldings().map((h) => h.xstockTicker))];
      if (!market.isOpen) await sendGapAlerts(userId, tickers, market, readings);
      await sendReport(userId, tickers);
    });
  };
}

export function startGapMonitor(settingsStore: SettingsStore): () => void {
  const tick = createGapMonitor(settingsStore);
  let running = false;
  const timer = setInterval(() => {
    // With many users a pass can outlast the interval, and overlapping passes would alert twice.
    if (running) return;
    running = true;
    tick()
      .then(() => beat("monitor"))
      .catch((err) => logger.error({ err }, "gap monitor tick failed"))
      .finally(() => {
        running = false;
      });
  }, config.GAP_POLL_INTERVAL_SECONDS * 1000);
  return () => clearInterval(timer);
}
