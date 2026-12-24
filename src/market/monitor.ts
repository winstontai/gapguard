import { listAllHeldTickers, listHoldings, insertGapSnapshot } from "../portfolio/db.js";
import { getGapReading, type GapReading } from "./gap.js";
import { getMarketState, formatCountdown, sessionOpenTs, type MarketState } from "./clock.js";
import { markNoticed, wasNoticed } from "./notices.js";
import { reconcile } from "./reconcile.js";
import { notifyUser } from "../alerts.js";
import { formatReconciliation, pct, usd } from "../telegram/format.js";
import { logger } from "../logger.js";
import { health } from "../ops/health.js";
import type { SettingsStore } from "../settings.js";
import { config } from "../config.js";
import { forEachUser } from "../users/users.js";

// The official open can take a few minutes to appear, and Yahoo occasionally rate-limits.
const REPORT_ATTEMPTS = 30;

export interface MonitorDeps {
  market: () => MarketState;
  gap: (xstockTicker: string) => Promise<GapReading>;
  report: typeof reconcile;
  /** `retryKey` marks a message that is sent again until it arrives. False: it didn't. */
  notify: (text: string, retryKey?: string) => Promise<boolean>;
}

const defaultDeps: MonitorDeps = { market: () => getMarketState(), gap: getGapReading, report: reconcile, notify: notifyUser };

/**
 * One pass over every stock anyone holds, then over every user. Each price is read and recorded once
 * (the raw material for /report) and shared. While the real market is closed, a user is alerted once
 * per ticker per closed session when the gap crosses their own threshold. When it reopens, each user gets
 * one reconciliation report as soon as the official open has printed. What was sent is kept in the
 * database, so a restart in between changes neither.
 */
export function createGapMonitor(settingsStore: SettingsStore, deps: MonitorDeps = defaultDeps): () => Promise<void> {
  /** Tries at each user's report for one reopening. */
  const reportTries = new Map<string, number>();

  async function sendGapAlerts(tickers: string[], market: MarketState, readings: Map<string, GapReading>): Promise<void> {
    const reopenTs = Math.floor(market.nextTransition.getTime() / 60_000) * 60_000;
    const threshold = settingsStore.get().gapAlertThresholdPct;
    for (const ticker of tickers) {
      const gap = readings.get(ticker);
      const notice = `gap:${ticker}`;
      if (!gap || Math.abs(gap.gapPct) < threshold || wasNoticed(reopenTs, notice)) continue;
      const delivered = await deps.notify(
        [
          `*Gap alert: ${gap.xstockTicker}*`,
          `${gap.underlyingTicker} last close ${usd(gap.referenceClose)}, live ${usd(gap.livePrice)} (${pct(gap.gapPct)})`,
          `Market reopens in ${formatCountdown(market.msUntilNextTransition)}.`,
          `/hedge ${gap.underlyingTicker} <USD> to hedge it.`,
        ].join("\n"),
        notice
      );
      // Not counted as sent until it is, so an alert lost to a Telegram outage goes out on a later check.
      if (delivered) markNoticed(reopenTs, notice);
    }
  }

  /** `tickers` are the stocks held since before the reopening at `reopenTs`: there is nothing to report on the others. */
  async function sendReport(userId: number, tickers: string[], reopenTs: number): Promise<void> {
    const key = `${userId}:${reopenTs}`;
    const tries = reportTries.get(key) ?? 0;
    if (tickers.length === 0 || tries >= REPORT_ATTEMPTS || wasNoticed(reopenTs, "report")) return;
    reportTries.set(key, tries + 1);
    try {
      const reports = await Promise.all(tickers.map((t) => deps.report(t)));
      if (await deps.notify(["*Market's open — here's what happened while it was closed*", ...reports.map(formatReconciliation)].join("\n\n"), "report")) {
        markNoticed(reopenTs, "report");
      }
    } catch (err) {
      logger.warn({ err, userId, attemptsLeft: REPORT_ATTEMPTS - tries - 1 }, "reconciliation report not ready, will retry");
    }
  }

  return async function tick() {
    const market = deps.market();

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
      const holdings = listHoldings();
      const tickersOf = (held: typeof holdings) => [...new Set(held.map((h) => h.xstockTicker))];
      if (!market.isOpen) return sendGapAlerts(tickersOf(holdings), market, readings);
      const reopenTs = sessionOpenTs(new Date());
      await sendReport(userId, tickersOf(holdings.filter((h) => h.addedTs < reopenTs)), reopenTs);
    });
  };
}

export function startGapMonitor(settingsStore: SettingsStore): () => void {
  const tick = createGapMonitor(settingsStore);
  let running = false;
  const run = () => {
    // A slow price service must not stack checks up, or the same alert goes out twice.
    if (running) return;
    running = true;
    tick()
      .then(() => health.ok("checks"))
      .catch((err) => {
        health.failed("checks", err);
        logger.error({ err }, "gap monitor tick failed");
      })
      .finally(() => {
        running = false;
      });
  };
  run();
  const timer = setInterval(run, config.GAP_POLL_INTERVAL_SECONDS * 1000);

  return () => clearInterval(timer);
}
