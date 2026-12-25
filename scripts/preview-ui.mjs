// Serves the dashboard with made-up holdings and prices, to look at every state without a broker,
// a wallet or a closed market:  npm run preview:ui  then open http://127.0.0.1:8790/?scene=ask
// Scenes: ask (default), auto, open, empty, paused, failed, real, missing (accounts whose holdings are in doubt). Add &wallets=1 for stand-in crypto wallets, or &wallets=refuse for ones that say no. Add &pays= to scene=real for how hedges are paid: see walletAnswer. Nothing here touches the real app or its data.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PREVIEW_PORT ?? 8790);
const page = fileURLToPath(new URL("../src/web/index.html", import.meta.url));
const appScript = fileURLToPath(new URL("../src/web/app.js", import.meta.url));
const accountScript = fileURLToPath(new URL("../src/web/account.js", import.meta.url));
const walletScript = fileURLToPath(new URL("../src/web/wallet.js", import.meta.url));

/** Runs in the page before wallet.js: Phantom and Solflare as the real extensions announce themselves, Backpack missing. */
function standInWallets(refuse) {
  const chains = ["solana:mainnet", "solana:devnet"];
  const make = (name, colour, addresses) => {
    const accounts = addresses.map((address) => ({ address, publicKey: new Uint8Array(32), chains, features: [] }));
    const listeners = new Set();
    const key = `standin.${name}`;
    const wallet = {
      version: "1.0.0", name, chains, accounts: [],
      icon: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20" height="20" fill="${colour}"/></svg>`)}`,
      switchTo(i) { wallet.accounts = i === null ? [] : [accounts[i]]; for (const f of listeners) f({ accounts: wallet.accounts }); },
      features: {
        "standard:connect": { version: "1.0.0", connect: async ({ silent } = {}) => {
          if (silent && !localStorage.getItem(key)) return { accounts: [] };
          if (!silent) await new Promise((done) => setTimeout(done, 1200));
          if (refuse) throw new Error("User rejected the request.");
          localStorage.setItem(key, "1");
          wallet.accounts = [accounts[0]];
          return { accounts: wallet.accounts };
        } },
        "standard:disconnect": { version: "1.0.0", disconnect: async () => { localStorage.removeItem(key); wallet.switchTo(null); } },
        "solana:signMessage": { version: "1.1.0", signMessage: async () => { await new Promise((done) => setTimeout(done, 900)); return [{ signature: new Uint8Array(64) }]; } },
        "solana:signTransaction": { version: "1.0.0", signTransaction: () => new Promise(() => {}) },
        "standard:events": { version: "1.0.0", on: (_, f) => { listeners.add(f); return () => listeners.delete(f); } },
      },
    };
    return wallet;
  };
  const wallets = [
    // Phantom also registers its other blockchains under the same name.
    { ...make("Phantom", "#000", ["x"]), chains: ["sui:mainnet"] },
    make("Phantom", "#ab9ff2", ["SampLePhantomAddress1111111111111111", "SampLePhantomAddress2222222222222222"]),
    make("Solflare", "#ffef46", ["SampLeSoLfLareAddress111111111111111"]),
  ];
  window.standIns = wallets;
  const announce = (api) => api.register(...wallets);
  window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: announce }));
  window.addEventListener("wallet-standard:app-ready", (e) => announce(e.detail));
}
const HOUR = 3_600_000;
const closeTs = Date.now() - 41 * HOUR;
const openTs = closeTs + 65.5 * HOUR;
// Hedges are decided before the close, so the scenes that ask are a trading afternoon.
const DAYTIME = ["ask", "planned", "paused", "open", "results"];
const nextClose = Date.now() + 3.17 * HOUR;

const stock = (id, ticker, xstockTicker, shares, refClose, gapPct, account, status, note = null, risk = null) => ({
  id, ticker, xstockTicker, shares, refClose, gapPct, account, addedTs: 0,
  livePrice: refClose * (1 + gapPct / 100), exposure: shares * refClose, protection: { status, note, risk },
});

const TESLA_RESULTS = "TSLA probably reports results tonight, going by last year. The date isn't confirmed. It opened 7.9% away on average after recent results.";

function makeState(scene) {
  const day = DAYTIME.includes(scene);
  const holdings = scene === "empty" ? [] : [
    stock(1, "TSLA", "TSLAX", 12, 351.2, day ? -1.2 : -4.6, "Moomoo ****4821", { ask: "proposed", results: "proposed", paused: "proposed", planned: "planned", auto: "protected", real: "protected" }[scene] ?? "watching", "$100.00 hedged", scene === "results" ? { sizePct: 7.9, calmerPct: 62, risky: true, results: { state: "likely", note: TESLA_RESULTS } } : { sizePct: 3.4, calmerPct: 91, risky: scene !== "open", results: null }),
    stock(2, "NVDA", "NVDAX", 20, 182.4, -1.4, "Moomoo ****4821", "watching", null, { sizePct: 2.1, calmerPct: 55, risky: false, results: scene === "results" ? { state: "unknown", note: "Couldn't check when NVDA reports results. A night with results would be much riskier than this forecast." } : null }),
    stock(3, "SPY", "SPYX", 6, 668.1, -0.5, "Interactive Brokers ****0937", "watching", null, { sizePct: 0.6, calmerPct: 38, risky: false, results: null }),
    stock(4, "AAPL", "APPLX", 15, 246.3, 0.7, null, "unavailable", "AAPL can't be hedged, only watched"),
  ];
  const proposal = {
    id: 1, side: "open", status: scene === "planned" ? "approved" : "pending", ticker: "TSLA", xstockTicker: "TSLAX", usdAmount: 100, shares: 0.288, livePrice: 347, refClose: 351.2, gapPct: -1.2, costUsd: 0.16, exposure: 4214.4,
    reason: (scene === "results" ? TESLA_RESULTS : "TSLA stays within about 3.4% on most nights like this, a wider range than on 91% of nights in the past year.") + " This hedges 2% of your TSLA, held down by your per-hedge limit.",
    blockedReason: null, createdAt: Date.now() - 6e5, opensAt: nextClose - HOUR / 6, opensNow: false, expiresAt: nextClose + 2 * HOUR, reopensAt: nextClose + 17.5 * HOUR,
  };
  const hedge = { ts: Date.now() - 9 * HOUR, xstockTicker: "TSLAX", side: "open", usdAmount: 100, priceUsd: 341.9, status: "dry-run", txSignature: null, notes: null, triggeredBy: "auto" };
  const live = scene === "real";
  return {
    mode: live ? "mainnet-live" : "mainnet-dry-run", live, telegram: false,
    market: { isOpen: day, countdown: day ? "3h 10m" : "1d 0h 30m", nextTransition: new Date(day ? nextClose : openTs).toISOString() },
    holdings, totalExposure: holdings.reduce((n, h) => n + h.exposure, 0),
    brokerage: { enabled: true, moomooConnected: scene !== "empty", error: null, accounts: scene === "empty" ? [] : [
      { id: "a", connectionId: "c1", source: "moomoo", label: "Moomoo ****4821", status: "ok", message: null, asOf: new Date(Date.now() - HOUR).toISOString(),
        uncovered: [{ symbol: "FXAIX", description: "Fidelity 500 Index Fund", units: 41.2, reason: "Mutual funds don't trade around the clock." }] },
      { id: "b", connectionId: "c2", source: "snaptrade", label: "Interactive Brokers ****0937", status: "reconnect", message: "The broker sign-in expired, so these holdings may be out of date.", asOf: null, uncovered: [] },
      ...(scene === "missing" ? [
        { id: "c", connectionId: "c3", source: "snaptrade", label: "Fidelity ****3310", status: "error", removable: true, asOf: null, uncovered: [], message: "The broker's list came back without this account, so these holdings may be out of date. If you disconnected it, remove it here." },
        { id: "d", connectionId: "c3", source: "moomoo", label: "Moomoo ****7702", status: "error", removable: true, asOf: null, uncovered: [], message: "The broker reports no holdings in this account any more. The last known ones stay until a later update confirms it." },
      ] : []),
    ] },
    permission: { mode: scene === "auto" ? "auto" : "approve", hedgePct: 50, nights: "risky", yearlyCostUsd: 21, available: !live, unavailableReason: live ? "Suggested hedges only run in practice mode for now." : null, note: null,
      failure: scene === "failed" ? "The TSLA hedge failed and won't be tried again. Check your open hedges. The price service didn't answer." : null },
    proposals: ["ask", "planned", "paused", "results"].includes(scene) ? [proposal] : [],
    shorts: scene === "auto" || scene === "paused" ? { kind: "simulated", positions: [{ ticker: "TSLAX", qty: 0.2925, usd: 98, pnlUsd: 2 }] }
      : live ? { kind: "live", collateralUsd: 415, debtUsd: 166, ltv: 0.66, liquidationLtv: 0.75, risk: { level: "warn", bufferPct: 13.6 }, positions: [{ ticker: "TSLAX", qty: 0.2925, usd: 98 }] }
      : { kind: "simulated", positions: [] },
    wallet: live ? { address: "SampLeWa11etForPreview1111111111", sol: 0.42, usdc: 512.4 } : null,
    limits: { maxUsdPerHedge: 100, maxDailyUsd: 500, maxOpenUsd: 500, hedged24h: scene === "auto" ? 100 : 0, gapAlertThresholdPct: 2, paused: scene === "paused" },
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
  const past = [trade("NVDA", 100, 186.2, 181.9, 112, 98, -0.2, "approved"), trade("TSLA", 100, 352.4, 361.1, 160, 146, 0.1, "auto"), trade("SPY", 80, 671.5, 664.2, 280, 218, -0.1, "approved")];
  return scene === "auto" || scene === "real" ? [{ ...trade("TSLA", 100, 341.9, 335.04, 9, null, -0.3, "auto", "open"), simulated: scene !== "real" }, ...past] : past;
}
const sum = (trades, simulated) => { const c = trades.filter((t) => t.status === "closed" && t.simulated === simulated); return { closed: c.length, pnlUsd: c.reduce((n, t) => n + t.pnlUsd, 0) }; };

const report = [{
  xstockTicker: "TSLAX", underlyingTicker: "TSLA", closeDate: "2026-12-18", reopenDate: "2026-12-21", priorClose: 360.1, realOpen: 352.9,
  actualGapPct: -2, shares: 12, exposureChangeUsd: -86.4, predictedGapPct: -2.4, hedgeCount: 1, hedgePnlUsd: 2, netChangeUsd: -84.4, simulated: true,
}];

const states = new Map();
const param = (req, name) => new URL(req.headers.referer ?? req.url, "http://127.0.0.1").searchParams.get(name);
const sceneOf = (req) => param(req, "scene") ?? "ask";
const stateFor = (scene) => states.get(scene) ?? states.set(scene, makeState(scene)).get(scene);

function apply(s, path, body) {
  if (path === "/api/permission") return Object.assign(s.permission, body);
  if (path === "/api/limits") return Object.assign(s.limits, body);
  if (path === "/api/pause") return Object.assign(s.limits, { paused: body.paused });
  if (path === "/api/proposals/decline") { s.proposals = []; s.holdings[0].protection.status = "watching"; return {}; }
  if (path === "/api/holdings/remove") { s.holdings = s.holdings.filter((h) => h.id !== body.id); return {}; }
  if (path === "/api/brokerage/remove") { s.brokerage.accounts = s.brokerage.accounts.filter((a) => a.id !== body.id); return { removed: true }; }
  if (path === "/api/proposals/approve" && !s.proposals[0].opensNow) {
    const p = Object.assign(s.proposals[0], { status: "approved" });
    s.holdings[0].protection.status = "planned";
    return { scheduled: true, ticker: p.ticker, usdAmount: p.usdAmount, opensAt: p.opensAt };
  }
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
  if (path === "/api/wallet/hedging") return { mode: s.live ? "none" : "practice", verified: null, limited: [] };
  if (path === "/api/wallet/balance") return { sol: 1.2034, usdc: 842.5 };
  if (path === "/api/unwind") {
    const p = s.shorts.positions.find((x) => x.ticker === body.ticker);
    s.shorts.positions = s.shorts.positions.filter((x) => x !== p);
    for (const t of s.trades ?? []) if (t.status === "open" && t.xstockTicker === p.ticker) Object.assign(t, { status: "closed", closedTs: Date.now(), closedBy: "manual:web" });
    return { side: "unwind", ticker: p.ticker, live: s.live, usdAmount: p.usd, priceUsd: p.usd / p.qty, signatures: [] };
  }
  return null;
}

const PLAN = (hedgeUsd) => ({ stocks: ["NVDA", "SPY", "TSLA"], hedgeUsd, refillHours: 36.4, suggestedUsdc: hedgeUsd * 5, sol: 0.05, atRiskUsd: hedgeUsd * 3.5, atRiskSol: 0.035 });
const APPROVAL = { id: "sample", transactions: [{ text: "Lock up $210.00 USDC as security and borrow $50.00 of TSLA", base64: "AA==" }, { text: "Sell the borrowed TSLA for about $49.90 USDC", base64: "AA==" }] };

/** How hedges are paid for, with scene=real: pays=new (not confirmed yet), own, ask (it is asking now), offer (a separate wallet can be set up), away (one is on), low (one is on and short of SOL; closing leaves a few cents), paused (Swig changed), half (setting it up stopped halfway) or cancelled. */
function walletAnswer(pays, path, body) {
  const separate = (status) => ({ id: 1, status, stocks: ["NVDA", "SPY", "TSLA"], hedgeUsd: 50, usdc: 42.5, sol: 0.041, securityUsd: 208, hedgeOpen: false, lowOnSol: pays === "low",
    address: "SampLeSeparateWa11et11111111111111111111111", configAddress: "SampLeSwigConfig111111111111111111111111111", ownerAddress: "SampLePhantomAddress1111111111111111",
    paused: pays === "paused" ? { text: "Swig, the program that enforces the limits, was updated by its makers", canGoOn: true } : null });
  const status = { away: "active", low: "active", paused: "active", half: "creating", cancelled: "cancelled" }[pays];
  if (path === "/api/wallet/hedging") return !pays ? { mode: "practice", verified: null, limited: [], separateAvailable: false }
    : { mode: status === "active" ? "limited" : "approve", verified: pays === "new" ? null : { address: "SampLePhantomAddress1111111111111111" }, refillHours: 36.4,
        separateAvailable: pays === "offer" || status !== undefined, limited: status ? [separate(status)] : [] };
  if (path === "/api/wallet/limited/plan") return PLAN(body.hedgeUsd ?? 50);
  if (path === "/api/wallet/limited/add") return { signature: "sample", solStillLow: pays === "low" };
  if (path === "/api/wallet/approval") return { pending: pays === "ask" ? APPROVAL : null };
  if (path === "/api/wallet/prove/start") return { message: "Sample" };
  return path.startsWith("/api/wallet/") && path !== "/api/wallet/balance" ? {} : null;
}

createServer(async (req, res) => {
  const send = (status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  const path = new URL(req.url, "http://127.0.0.1").pathname;
  const s = stateFor(sceneOf(req));
  if (path === "/") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(readFileSync(page)); }
  if (path === "/start") { res.writeHead(302, { Location: "/" }); return res.end(); }
  const file = { "/welcome": "welcome.html", "/login": "login.html" }[path] ?? path.slice(1);
  if (/^(welcome|login)\.(html|js)$|^style\.css$|^fonts\/[a-z-]+\.woff2$/.test(file)) {
    res.writeHead(200, { "Content-Type": { html: "text/html; charset=utf-8", js: "text/javascript", css: "text/css", woff2: "font/woff2" }[file.split(".").at(-1)], "Cache-Control": "no-store" });
    return res.end(readFileSync(new URL(`../src/web/${file}`, import.meta.url)));
  }
  if (path === "/api/auth/options") return send(200, { signup: "invite", onePerson: false, live: false });
  if (path === "/api/gaps") return send(200, { open: false, gaps: [["CRCL", 47.91, 48.5], ["NVDA", 141.83, 140.32], ["META", 736.89, 731.22], ["MSFT", 466.63, 463.97], ["QQQ", 680.84, 677.66], ["TSLA", 393.52, 391.81], ["SPY", 740.23, 738.97], ["AAPL", 345.67, 345.08]]
    .map(([ticker, close, live]) => ({ ticker, close, live, closeDate: "2026-12-24", gapPct: (live / close - 1) * 100 })) });
  if (path === "/app.js") { res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" }); return res.end(readFileSync(appScript)); }
  if (path === "/account.js") { res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" }); return res.end(readFileSync(accountScript)); }
  if (path === "/api/alerts") return send(200, []);
  if (path === "/wallet.js") {
    const wallets = param(req, "wallets");
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
    return res.end((wallets ? `(${standInWallets})(${wallets === "refuse"});\n` : "") + readFileSync(walletScript, "utf-8"));
  }
  if (path === "/api/state") return send(200, { ...s, walletMode: !s.live ? "practice" : ["away", "low", "paused"].includes(param(req, "pays")) ? "limited" : "approve" });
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
    const body = JSON.parse(raw || "{}");
    const out = walletAnswer(param(req, "pays"), path, body) ?? apply(s, path, body);
    if (path === "/api/unwind" && out && param(req, "pays") === "low") out.rest = "About $0.15 of the hedge is still open. That is too little to close by itself, so it closes together with the next one";
    return out ? send(200, out) : send(400, { error: "This preview uses sample data, so that action isn't available here." });
  }
  send(404, { error: "no such route" });
}).listen(PORT, "127.0.0.1", () => console.log(`sample-data preview on http://127.0.0.1:${PORT}/?scene=ask`));
