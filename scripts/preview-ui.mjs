// Serves the dashboard with made-up holdings and prices, to look at every state without a broker,
// a wallet or a closed market:  npm run preview:ui  then open http://127.0.0.1:8790/?scene=ask
// Scenes: ask (default), auto, open, empty, paused, failed, real. Nothing here touches the real app or its data.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PREVIEW_PORT ?? 8790);
const page = fileURLToPath(new URL("../src/web/index.html", import.meta.url));
const HOUR = 3_600_000;
const closeTs = Date.now() - 41 * HOUR;
const openTs = closeTs + 65.5 * HOUR;

const stock = (id, ticker, xstockTicker, shares, refClose, gapPct, account, status, note = null) => ({
  id, ticker, xstockTicker, shares, refClose, gapPct, account, addedTs: 0,
  livePrice: refClose * (1 + gapPct / 100), exposure: shares * refClose, protection: { status, note },
});

function makeState(scene) {
  const holdings = scene === "empty" ? [] : [
    stock(1, "TSLA", "TSLAX", 12, 351.2, -4.6, "Moomoo ****4821", { auto: "protected", real: "protected", open: "watching", failed: "watching" }[scene] ?? "proposed", "$100.00 hedged"),
    stock(2, "NVDA", "NVDAX", 20, 182.4, -1.4, "Moomoo ****4821", "watching"),
    stock(3, "SPY", "SPYX", 6, 668.1, -0.5, "Interactive Brokers ****0937", "watching"),
    stock(4, "AAPL", "APPLX", 15, 246.3, 0.7, null, "unavailable", "AAPL can't be hedged, only watched"),
  ];
  const proposal = {
    id: 1, side: "open", ticker: "TSLA", xstockTicker: "TSLAX", usdAmount: 100, gapPct: -4.6, exposure: 4214.4,
    reason: "TSLA is down 4.6% since the last close. This hedges 2% of your TSLA, held down by your per-hedge limit.", createdAt: Date.now() - 6e5, expiresAt: openTs, shares: 0.298, livePrice: 335.04, refClose: 351.2, blockedReason: null,
  };
  const hedge = { ts: Date.now() - 9 * HOUR, xstockTicker: "TSLAX", side: "open", usdAmount: 100, priceUsd: 341.9, status: "dry-run", txSignature: null, notes: null, triggeredBy: "auto" };
  const live = scene === "real";
  return {
    mode: live ? "mainnet-live" : "mainnet-dry-run", live, telegram: false,
    market: { isOpen: scene === "open", countdown: scene === "open" ? "3h 10m" : "1d 0h 30m", nextTransition: new Date(scene === "open" ? Date.now() + 3.17 * HOUR : openTs).toISOString() },
    holdings, totalExposure: holdings.reduce((n, h) => n + h.exposure, 0),
    brokerage: { enabled: true, moomooConnected: scene !== "empty", error: null, accounts: scene === "empty" ? [] : [
      { id: "a", connectionId: "c1", source: "moomoo", label: "Moomoo ****4821", status: "ok", message: null, asOf: new Date(Date.now() - HOUR).toISOString(),
        uncovered: [{ symbol: "FXAIX", description: "Fidelity 500 Index Fund", units: 41.2, reason: "Mutual funds don't trade around the clock." }] },
      { id: "b", connectionId: "c2", source: "snaptrade", label: "Interactive Brokers ****0937", status: "reconnect", message: "The broker sign-in expired, so these holdings may be out of date.", asOf: null, uncovered: [] },
    ] },
    permission: { mode: scene === "auto" ? "auto" : "approve", hedgePct: 50, available: !live, unavailableReason: live ? "Suggested hedges only run in practice mode for now." : null, note: null,
      failure: scene === "failed" ? "The TSLA hedge failed and won't be tried again. Check your open hedges. The price service didn't answer." : null },
    proposals: scene === "ask" || scene === "paused" ? [proposal] : [],
    shorts: scene === "auto" ? { kind: "simulated", positions: [{ ticker: "TSLAX", qty: 0.2925, usd: 98, pnlUsd: 2 }] }
      : live ? { kind: "live", collateralUsd: 415, debtUsd: 166, ltv: 0.66, liquidationLtv: 0.75, risk: { level: "warn", bufferPct: 13.6 }, positions: [{ ticker: "TSLAX", qty: 0.2925, usd: 98 }] }
      : { kind: "simulated", positions: [] },
    wallet: live ? { address: "SampLeWa11etForPreview1111111111", sol: 0.42, usdc: 512.4 } : null,
    limits: { maxUsdPerHedge: 100, maxDailyUsd: 500, hedged24h: scene === "auto" ? 100 : 0, gapAlertThresholdPct: 2, paused: scene === "paused" },
    hedges: scene === "auto" ? [hedge] : [], supportedTickers: ["AAPL", "NVDA", "QQQ", "SPY", "TSLA"],
  };
}

const trade = (ticker, usdAmount, openPrice, price, openedH, closedH, gap, by, status = "closed") => ({
  ticker, xstockTicker: `${ticker}X`, simulated: true, status, failedSide: null, openedTs: Date.now() - openedH * HOUR, closedTs: closedH === null ? null : Date.now() - closedH * HOUR,
  usdAmount, openPrice, price, pnlUsd: (usdAmount / openPrice) * (openPrice - price), movePct: ((price - openPrice) / openPrice) * 100, gapPctAtOpen: gap,
  openedBy: by, closedBy: closedH === null ? null : "auto:reopen", notes: null, openTx: null, closeTx: null,
});
function makeTrades(scene) {
  if (scene === "empty") return [];
  const past = [trade("NVDA", 100, 186.2, 181.9, 112, 98, -2.6, "approved"), trade("TSLA", 100, 352.4, 361.1, 160, 146, -2.2, "auto"), trade("SPY", 80, 671.5, 664.2, 280, 218, -2.1, "approved")];
  return scene === "auto" || scene === "real" ? [{ ...trade("TSLA", 100, 341.9, 335.04, 9, null, -2.7, "auto", "open"), simulated: scene !== "real" }, ...past] : past;
}
const sum = (trades, simulated) => { const c = trades.filter((t) => t.status === "closed" && t.simulated === simulated); return { closed: c.length, pnlUsd: c.reduce((n, t) => n + t.pnlUsd, 0) }; };

const report = [{
  xstockTicker: "TSLAX", underlyingTicker: "TSLA", closeDate: "2026-12-18", reopenDate: "2026-12-21", priorClose: 360.1, realOpen: 352.9,
  actualGapPct: -2, shares: 12, exposureChangeUsd: -86.4, predictedGapPct: -2.4, hedgeCount: 1, hedgePnlUsd: 2, netChangeUsd: -84.4, simulated: true,
}];

const states = new Map();
const sceneOf = (req) => new URL(req.headers.referer ?? req.url, "http://127.0.0.1").searchParams.get("scene") ?? "ask";
const stateFor = (scene) => states.get(scene) ?? states.set(scene, makeState(scene)).get(scene);

function apply(s, path, body) {
  if (path === "/api/permission") return Object.assign(s.permission, body);
  if (path === "/api/limits") return Object.assign(s.limits, body);
  if (path === "/api/pause") return Object.assign(s.limits, { paused: body.paused });
  if (path === "/api/proposals/decline") { s.proposals = []; s.holdings[0].protection.status = "watching"; return {}; }
  if (path === "/api/holdings/remove") { s.holdings = s.holdings.filter((h) => h.id !== body.id); return {}; }
  if (path === "/api/proposals/approve" || path === "/api/hedge") {
    const h = s.holdings.find((x) => x.ticker === (body.ticker ?? "TSLA"));
    const usdAmount = body.amount ?? s.proposals[0].usdAmount;
    if (!body.ticker) s.proposals = [];
    h.protection.status = "protected";
    s.limits.hedged24h += usdAmount;
    s.shorts.positions.push({ ticker: h.xstockTicker, qty: usdAmount / h.livePrice, usd: usdAmount, pnlUsd: 0 });
    (s.trades ??= []).unshift(trade(h.ticker, usdAmount, h.livePrice, h.livePrice, 0, null, h.gapPct, body.ticker ? "manual:web" : "approved", "open"));
    s.hedges.unshift({ ts: Date.now(), xstockTicker: h.xstockTicker, side: "open", usdAmount, priceUsd: h.livePrice, status: "dry-run", txSignature: null, triggeredBy: body.ticker ? "manual:web" : "approved" });
    return { side: "open", ticker: h.xstockTicker, live: s.live, usdAmount, priceUsd: h.livePrice, gapPct: h.gapPct, signatures: [] };
  }
  if (path === "/api/unwind") {
    const p = s.shorts.positions.find((x) => x.ticker === body.ticker);
    s.shorts.positions = s.shorts.positions.filter((x) => x !== p);
    for (const t of s.trades ?? []) if (t.status === "open" && t.xstockTicker === p.ticker) Object.assign(t, { status: "closed", closedTs: Date.now(), closedBy: "manual:web" });
    return { side: "unwind", ticker: p.ticker, live: s.live, usdAmount: p.usd, priceUsd: p.usd / p.qty, signatures: [] };
  }
  return null;
}

createServer(async (req, res) => {
  const send = (status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  const path = new URL(req.url, "http://127.0.0.1").pathname;
  const s = stateFor(sceneOf(req));
  if (path === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(readFileSync(page)); }
  if (path === "/api/state") return send(200, s);
  if (path === "/api/report") return send(200, s.holdings.length ? report : []);
  if (path === "/api/trades") { s.trades ??= makeTrades(sceneOf(req)); return send(200, { trades: s.trades, practice: sum(s.trades, true), real: sum(s.trades, false) }); }
  if (path === "/api/session") {
    const total = s.holdings.reduce((n, h) => n + (h.exposure * h.gapPct) / 100, 0);
    const n = 82;
    const points = Array.from({ length: n }, (_, i) => {
      const t = i / (n - 1);
      return { ts: closeTs + t * 41 * HOUR, changeUsd: total * t ** 1.6 + Math.sin(i / 3.1) * 14 * (1 - t) + Math.sin(i / 7) * 22 * Math.sin(Math.PI * t) };
    });
    return send(200, { closeTs, openTs, now: Date.now(), points: s.market.isOpen ? [] : points, loading: false });
  }
  if (req.method === "POST") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const out = apply(s, path, JSON.parse(raw || "{}"));
    return out ? send(200, out) : send(400, { error: "This preview uses sample data, so that action isn't available here." });
  }
  send(404, { error: "no such route" });
}).listen(PORT, "127.0.0.1", () => console.log(`sample-data preview on http://127.0.0.1:${PORT}/?scene=ask`));
