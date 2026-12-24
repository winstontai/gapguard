import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config, isLiveMode } from "../config.js";
import { logger } from "../logger.js";
import { health } from "../ops/health.js";
import { InvalidSettingError, openLimitUsd, type Settings, type SettingsStore } from "../settings.js";
import { ProtectionError, type Protection } from "../protection/engine.js";
import { formatCountdown, getMarketState } from "../market/clock.js";
import { getGapReading, getTrackedPrice } from "../market/gap.js";
import { getLivePrice } from "../market/priceFeed.js";
import { reconcile, type Reconciliation } from "../market/reconcile.js";
import { hedgePnlAt } from "../market/reconcileMath.js";
import {
  addHolding,
  getRollingHedgeUsd,
  listHedgeFillsBetween,
  listHedgedTickers,
  listHoldings,
  listRecentHedges,
  removeHolding,
} from "../portfolio/db.js";
import { recordHedge } from "../hedge/executor.js";
import { RiskLimitError } from "../hedge/riskLimits.js";
import { getKaminoAccount } from "../hedge/kamino.js";
import {
  brokerageStatus,
  createConnectLink,
  disconnectMoomoo,
  finishMoomooSignIn,
  MOOMOO_CALLBACK_PATH,
  startMoomooSignIn,
  syncNow,
} from "../brokerage/sync.js";
import { MoomooError } from "../brokerage/moomoo.js";
import { listBrokerAccounts } from "../brokerage/store.js";
import { SnapTradeError } from "../brokerage/snaptrade.js";
import { readLiquidationRisk, trackedXStocks } from "../hedge/safety.js";
import type { LiquidationRisk } from "../hedge/liquidation.js";
import { checkRequest } from "./guard.js";
import { buildSession } from "./session.js";
import { tradesView } from "./trades.js";
import { USDC_MINT } from "../hedge/jupiter.js";
import { resolveTicker } from "../xstocks/resolver.js";
import { listSupportedUnderlyingTickers, resolveXStockFor } from "../xstocks/underlying.js";
import { getRawTokenBalance, getSolBalance } from "../wallet/balances.js";
import { loadKeypair } from "../wallet/keypair.js";
import { readUserWalletBalance, WalletAddressError, WalletBalanceError } from "../wallet/userWallet.js";
import { telegramEnabled } from "../telegram/bot.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 4096;

interface ShortPositionView {
  ticker: string;
  qty: number;
  usd: number | null;
  pnlUsd?: number;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
}

function numberIn(value: unknown, min: number, max: number, what: string): number {
  if (typeof value !== "number" || !(value >= min && value <= max)) throw new InvalidSettingError(`${what} must be a number from ${min} to ${max}.`);
  return value;
}

function isRefusal(err: unknown): boolean {
  return [RiskLimitError, ProtectionError, InvalidSettingError, WalletAddressError, SyntaxError].some((type) => err instanceof type);
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}

async function walletView(): Promise<{ address: string; sol: number; usdc: number } | null> {
  try {
    const owner = loadKeypair().publicKey;
    const [sol, usdc] = await Promise.all([getSolBalance(owner), getRawTokenBalance(owner, USDC_MINT)]);
    return { address: owner.toBase58(), sol, usdc: Number(usdc) / 1e6 };
  } catch (err) {
    logger.debug({ err }, "wallet view unavailable");
    return null;
  }
}

/** Open shorts: Kamino's real position in live mode, the ledger's net simulated shorts otherwise. */
async function shortsView(): Promise<{
  kind: "live" | "simulated";
  collateralUsd?: number;
  debtUsd?: number;
  ltv?: number;
  liquidationLtv?: number;
  risk?: LiquidationRisk | null;
  positions: ShortPositionView[];
  error?: string;
}> {
  try {
    if (isLiveMode) {
      const xstocks = trackedXStocks();
      const account = await getKaminoAccount(
        loadKeypair().publicKey.toBase58(),
        xstocks.map((x) => x.mint)
      );
      const positions: ShortPositionView[] = [];
      for (const xstock of xstocks) {
        const qty = account.debts.get(xstock.mint);
        if (!qty) continue;
        const price = (await getLivePrice(xstock.mint))?.usdPrice ?? null;
        positions.push({ ticker: xstock.ticker, qty, usd: price === null ? null : qty * price });
      }
      return {
        kind: "live",
        collateralUsd: account.collateralUsd,
        debtUsd: account.debtUsdBorrowFactorAdjusted,
        ltv: account.ltv,
        liquidationLtv: account.liquidationLtv,
        risk: await readLiquidationRisk(account),
        positions,
      };
    }

    const positions: ShortPositionView[] = [];
    for (const ticker of listHedgedTickers()) {
      const xstock = resolveTicker(ticker);
      // An open hedge is always listed, even while its price can't be read.
      const price = xstock ? (await getTrackedPrice(xstock.mint).catch(() => undefined))?.usdPrice : undefined;
      const { netShares, pnlUsd } = hedgePnlAt(listHedgeFillsBetween(ticker, 0, Date.now() + 1), price ?? 0);
      if (netShares < -1e-9) {
        positions.push(price ? { ticker, qty: -netShares, usd: -netShares * price, pnlUsd } : { ticker, qty: -netShares, usd: null });
      }
    }
    return { kind: "simulated", positions };
  } catch (err) {
    return { kind: isLiveMode ? "live" : "simulated", positions: [], error: errMessage(err) };
  }
}

async function buildState(settingsStore: SettingsStore, protection: Protection): Promise<unknown> {
  const market = getMarketState();
  const settings = settingsStore.get();

  const holdings = await Promise.all(
    listHoldings().map(async (holding) => {
      try {
        const gap = await getGapReading(holding.xstockTicker);
        return {
          ...holding,
          refClose: gap.referenceClose,
          exposure: holding.shares * gap.referenceClose,
          livePrice: gap.livePrice,
          gapPct: gap.gapPct,
        };
      } catch (err) {
        return { ...holding, refClose: null, exposure: null, livePrice: null, gapPct: null, error: errMessage(err) };
      }
    })
  );

  const [shorts, wallet] = await Promise.all([shortsView(), walletView()]);

  return {
    mode: config.RUN_MODE,
    live: isLiveMode,
    telegram: telegramEnabled,
    market: {
      isOpen: market.isOpen,
      countdown: formatCountdown(market.msUntilNextTransition),
      nextTransition: market.nextTransition.toISOString(),
    },
    holdings: holdings.map((h) => ({
      ...h,
      protection: protection.holdingView(h.ticker, h.xstockTicker, shorts.positions.find((p) => p.ticker === h.xstockTicker)?.usd ?? 0),
    })),
    permission: protection.permissionView(),
    proposals: protection.proposalsView(),
    totalExposure: holdings.reduce((sum, h) => sum + (h.exposure ?? 0), 0),
    brokerage: { ...brokerageStatus(), accounts: listBrokerAccounts() },
    shorts,
    wallet,
    limits: {
      maxUsdPerHedge: settings.maxUsdPerHedge,
      maxDailyUsd: settings.maxDailyUsd,
      maxOpenUsd: openLimitUsd(settings),
      hedged24h: getRollingHedgeUsd(DAY_MS),
      gapAlertThresholdPct: settings.gapAlertThresholdPct,
      paused: settings.paused,
    },
    hedges: listRecentHedges(12),
    supportedTickers: listSupportedUnderlyingTickers(),
  };
}

async function buildReport(): Promise<Array<Reconciliation | { xstockTicker: string; error: string }>> {
  const tickers = [...new Set(listHoldings().map((h) => h.xstockTicker))];
  return Promise.all(
    tickers.map(async (ticker) => {
      try {
        return await reconcile(ticker);
      } catch (err) {
        return { xstockTicker: ticker, error: errMessage(err) };
      }
    })
  );
}

/**
 * Local dashboard: the same state and actions as the Telegram bot, for demoing without a bot token.
 * Binds to 127.0.0.1 only, and mutating routes additionally require a loopback client, because
 * these endpoints can sign transactions in mainnet-live.
 */
export function startWebServer(settingsStore: SettingsStore, protection: Protection, onListening: () => void): () => void {
  const page = join(__dirname, "index.html");
  const scripts: Record<string, string> = { "GET /app.js": join(__dirname, "app.js"), "GET /wallet.js": join(__dirname, "wallet.js") };

  const server = createServer((req, res) => {
    // No other site may show the dashboard inside its own page, where a disguised click could approve a hedge.
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
    res.setHeader("X-Frame-Options", "DENY");
    void (async () => {
      // A path like "//" isn't a valid URL. Left to throw here, it would take the whole process down.
      const base = `http://127.0.0.1:${config.WEB_PORT}`;
      if (!URL.canParse(req.url ?? "/", base)) return json(res, 400, { error: "bad request path" });
      const url = new URL(req.url ?? "/", base);
      const route = `${req.method} ${url.pathname}`;

      const guard = checkRequest({
        method: req.method ?? "GET",
        host: header(req, "host"),
        origin: header(req, "origin"),
        guardHeader: header(req, "x-gap-guard"),
        remoteAddress: req.socket.remoteAddress ?? undefined,
        port: config.WEB_PORT,
      });
      if (!guard.ok) {
        logger.warn({ route, host: header(req, "host"), origin: header(req, "origin") }, "dashboard request refused");
        return json(res, guard.status, { error: guard.error });
      }

      try {
        if (route === "GET /") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(readFileSync(page, "utf-8"));
          return;
        }
        const script = Object.hasOwn(scripts, route) ? scripts[route] : undefined;
        if (script) {
          res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
          res.end(readFileSync(script, "utf-8"));
          return;
        }
        if (route === "GET /healthz") {
          const view = health.view();
          return json(res, view.ok ? 200 : 503, view);
        }
        if (route === "GET /api/state") return json(res, 200, await buildState(settingsStore, protection));
        if (route === `GET ${MOOMOO_CALLBACK_PATH}`) {
          // moomoo sends the browser back here. The one-time state inside is checked before anything is saved.
          const failure = await finishMoomooSignIn({ code: url.searchParams.get("code"), state: url.searchParams.get("state") }).then(
            () => null,
            errMessage
          );
          const text = (failure ?? "Moomoo is connected. You can close this tab.").replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
          res.writeHead(failure ? 400 : 200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          });
          res.end(`<!doctype html><meta charset="utf-8"><title>Gap Guard</title><p style="font:16px system-ui;margin:3em">${text}</p>`);
          return;
        }
        if (route === "GET /api/report") return json(res, 200, await buildReport());
        if (route === "GET /api/trades") return json(res, 200, await tradesView());
        if (route === "GET /api/session") return json(res, 200, await buildSession());

        if (req.method === "POST") {
          const body = await readJsonBody(req);

          if (url.pathname === "/api/hedge" || url.pathname === "/api/unwind") {
            const side = url.pathname === "/api/hedge" ? "open" : "unwind";
            const ticker = String(body.ticker ?? "").toUpperCase();
            const amount = body.amount === "all" ? "all" : Number(body.amount);
            if (!ticker || (amount !== "all" && (!Number.isFinite(amount) || amount <= 0))) {
              return json(res, 400, { error: "ticker and a positive amount (or 'all' to unwind) are required" });
            }
            const outcome = await recordHedge(side, resolveXStockFor(ticker) ?? ticker, amount, () => settingsStore.get(), "manual:web");
            return json(res, 200, outcome);
          }

          if (url.pathname === "/api/holdings") {
            const ticker = String(body.ticker ?? "").toUpperCase();
            const shares = Number(body.shares);
            if (!Number.isFinite(shares) || shares <= 0) return json(res, 400, { error: "shares must be a positive number" });
            const xstockTicker = resolveXStockFor(ticker);
            if (!xstockTicker) return json(res, 400, { error: `no verified xStock mapping for ${ticker}` });
            return json(res, 200, { id: addHolding(ticker, xstockTicker, shares) });
          }

          if (url.pathname === "/api/holdings/remove") {
            const id = Number(body.id);
            if (!Number.isFinite(id)) return json(res, 400, { error: "id is required" });
            return json(res, 200, { removed: removeHolding(id) });
          }

          if (url.pathname === "/api/brokerage/connect") {
            if (body.broker === "MOOMOO") return json(res, 200, { url: await startMoomooSignIn() });
            const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
            return json(res, 200, { url: await createConnectLink({ reconnect: text(body.connectionId), broker: text(body.broker) }) });
          }

          if (url.pathname === "/api/brokerage/moomoo/disconnect") {
            disconnectMoomoo();
            return json(res, 200, { disconnected: true });
          }

          if (url.pathname === "/api/brokerage/sync") return json(res, 200, await syncNow());

          // A read, but a POST: the address stays out of URLs, and other sites can't trigger lookups.
          if (url.pathname === "/api/wallet/balance") return json(res, 200, await readUserWalletBalance(body.address));

          if (url.pathname === "/api/permission") {
            const mode = body.mode ?? settingsStore.get().protectionMode;
            if (mode !== "off" && mode !== "approve" && mode !== "auto") return json(res, 400, { error: "mode must be off, approve or auto" });
            const hedgePct = body.hedgePct === undefined ? undefined : numberIn(body.hedgePct, 1, 100, "The share to hedge");
            protection.setMode(mode, hedgePct);
            return json(res, 200, protection.permissionView());
          }

          if (url.pathname === "/api/proposals/approve" || url.pathname === "/api/proposals/decline") {
            const id = Number(body.id);
            if (!Number.isInteger(id)) return json(res, 400, { error: "id is required" });
            if (url.pathname.endsWith("approve")) return json(res, 200, await protection.approve(id));
            protection.decline(id);
            return json(res, 200, { declined: true });
          }

          if (url.pathname === "/api/limits") {
            const changes: Partial<Settings> = {};
            if (body.maxUsdPerHedge !== undefined) changes.maxUsdPerHedge = numberIn(body.maxUsdPerHedge, 1, 1_000_000, "The per-hedge limit");
            if (body.maxDailyUsd !== undefined) changes.maxDailyUsd = numberIn(body.maxDailyUsd, 1, 1_000_000, "The daily limit");
            if (body.maxOpenUsd !== undefined) changes.maxOpenUsd = numberIn(body.maxOpenUsd, 1, 1_000_000, "The limit on all open hedges");
            if (body.gapAlertThresholdPct !== undefined) changes.gapAlertThresholdPct = numberIn(body.gapAlertThresholdPct, 0.1, 50, "The drop that triggers a hedge");
            settingsStore.update(changes);
            logger.warn({ changes }, "limits changed from dashboard");
            const saved = settingsStore.get();
            const { maxUsdPerHedge, maxDailyUsd, gapAlertThresholdPct } = saved;
            return json(res, 200, { maxUsdPerHedge, maxDailyUsd, maxOpenUsd: openLimitUsd(saved), gapAlertThresholdPct });
          }

          if (url.pathname === "/api/pause") {
            const paused = Boolean(body.paused);
            settingsStore.set("paused", paused);
            logger.warn({ paused }, "kill switch toggled from dashboard");
            return json(res, 200, { paused });
          }
        }

        json(res, 404, { error: "no such route" });
      } catch (err) {
        // Refusals and bad input are the caller's problem; anything else is ours.
        const status = isRefusal(err) ? 400 : [SnapTradeError, MoomooError, WalletBalanceError].some((type) => err instanceof type) ? 502 : 500;
        logger.warn({ err, route, status }, "dashboard request failed");
        json(res, status, { error: errMessage(err) });
      }
    })();
  });

  server.on("error", (err) => {
    logger.fatal({ err, port: config.WEB_PORT }, "the dashboard can't start. Is another copy of Gap Guard using this port?");
    process.exit(1);
  });

  server.listen(config.WEB_PORT, "127.0.0.1", () => {
    logger.info(`dashboard on http://127.0.0.1:${config.WEB_PORT}`);
    onListening();
  });

  return () => server.close();
}
