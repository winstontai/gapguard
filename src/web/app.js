/* The dashboard's own script. The page is index.html, and wallet.js adds the wallet connection. */
const $ = (id) => document.getElementById(id);
let state = null, session = null, ledger = null, busy = false, syncOnReturn = false, updatedAt = null;

// Everything here goes through innerHTML, so anything that isn't a locally formatted number gets
// escaped: error text and notes come from upstream APIs and the chain, not from this app.
const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ESCAPES[c]);
const known = (n) => n !== null && n !== undefined && Number.isFinite(n);
const usd = (n, digits = 2) => known(n) ? n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits }) : "no price";
const brief = (n) => usd(n, Math.abs(n) >= 100 ? 0 : 2);
const signed = (n, f = usd) => `${Math.abs(n) < 0.005 ? "" : n < 0 ? "−" : "+"}${f(Math.abs(n))}`;
const pct = (n) => known(n) ? `${n < 0 ? "−" : "+"}${Math.abs(n).toFixed(1)}%` : "";
const tone = (n) => n < 0 ? "loss" : "gain";
const shares = (n) => `${Number(n).toLocaleString("en-US", { maximumFractionDigits: 4 })} ${Number(n) === 1 ? "share" : "shares"}`;
const when = (ts) => new Date(ts).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const dayTime = (ts) => new Date(ts).toLocaleString([], { weekday: "long", hour: "numeric", minute: "2-digit" });
const marketDay = (ts) => new Date(ts).toLocaleDateString("en-US", { weekday: "long", timeZone: "America/New_York" });
/** "2026-12-18" as a date, without shifting it a day in time zones behind UTC. */
const date = (ymd) => new Date(`${ymd}T12:00:00`).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
const practice = () => !state.live;
/** Hedges trade the tokenized stock (TSLAX), but people know the stock they own (TSLA). */
const stockName = (x) => state.holdings.find((h) => h.xstockTicker === x)?.ticker ?? x;

/** Writes only when something changed, so a refresh doesn't steal focus from a button. */
function put(el, html) { if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; } }

async function api(path, body) {
  // X-Gap-Guard forces a CORS preflight, so another site in this browser can't POST here.
  const res = await fetch(path, body
    ? { method: "POST", headers: { "Content-Type": "application/json", "X-Gap-Guard": "1" }, body: JSON.stringify(body) }
    : undefined);
  const json = await res.json().catch(() => ({}));
  // Only on a hosted copy: signed out, or a change that needs the password typed again.
  if (res.status === 401) location.replace("/login");
  if (json.confirm && await window.gapguard.confirmPassword(json.needsCode)) return api(path, body);
  if (!res.ok) throw new Error(json.error || `The request failed (${res.status}).`);
  return json;
}

let toastTimer;
function say(text, ok = true) {
  $("toast").textContent = text;
  $("toast").className = ok ? "" : "bad";
  // Shown again each time, so it sits above a drawer or dialog that opened since.
  if ($("toast").matches(":popover-open")) $("toast").hidePopover();
  $("toast").showPopover();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").hidePopover(); }, ok ? 6000 : 12000);
}

/** Set while Close them works through the open hedges. */
let closing = null;

async function act(fn) {
  if (busy) return;
  busy = true;
  document.body.setAttribute("aria-busy", "true");
  try { await fn(); } catch (err) { say(err.message, false); } finally { busy = false; document.body.removeAttribute("aria-busy"); }
}

/* ---------- rendering ---------- */

/** One entry per stock, however many accounts hold it. */
function groupStocks(holdings) {
  const byTicker = new Map();
  for (const h of holdings) {
    const g = byTicker.get(h.ticker) ?? { ...h, shares: 0, exposure: 0, accounts: [] };
    g.shares += h.shares;
    g.exposure += h.exposure ?? 0;
    g.error ??= h.error;
    if (h.account) g.accounts.push(h.account);
    byTicker.set(h.ticker, g);
  }
  return [...byTicker.values()].map((g) => ({ ...g, change: known(g.gapPct) ? (g.exposure * g.gapPct) / 100 : null }));
}

function render() {
  const s = state;
  const stocks = groupStocks(s.holdings);
  const total = stocks.reduce((sum, g) => sum + (g.change ?? 0), 0);

  $("money").className = s.live ? "real" : "";
  put($("money").firstElementChild, s.live
    ? `<b>Real money.</b> Hedges use the funds in ${s.wallet ? `wallet ${esc(s.wallet.address.slice(0, 4))}…${esc(s.wallet.address.slice(-4))}` : "the wallet you confirm"}.`
    : `<b>Practice mode.</b> Prices are real, hedges are simulated, and no money moves.`);

  $("pauseBtn").hidden = $("drawerStop").hidden = s.limits.paused;
  $("paused").hidden = !s.limits.paused;
  const open = s.shorts.positions.length;
  $("pausedText").textContent = `Hedging is stopped. Nothing opens or closes by itself.${s.shorts.error ? " Your open hedges couldn't be loaded, so some may still be open." : open ? ` ${open === 1 ? "1 hedge is" : `${open} hedges are`} still open.` : ""}`;
  $("closeAllBtn").hidden = !open && !closing;
  $("closeAllBtn").textContent = closing ? "Cancel closing" : open === 1 ? "Close it" : "Close them";

  // A hedge that broke off may have left a half-finished position, so it shows on every page and in every mode.
  const failure = s.permission?.failure ?? null;
  $("failed").hidden = !failure;
  $("failedText").textContent = failure ?? "";

  renderCore(s, stocks, total);
  renderStocks(s, stocks);
  renderGuard(s, stocks);
  renderOpenHedges(s);
  renderPermission(s);
  renderAccounts(s);
  renderTrades();

  if ($("tickerList").options.length !== s.supportedTickers.length) {
    $("tickerList").innerHTML = s.supportedTickers.map((t) => `<option>${esc(t)}</option>`).join("");
  }
}

function renderCore(s, stocks, total) {
  const empty = stocks.length === 0;
  const priced = stocks.filter((g) => g.change !== null);
  const missing = stocks.filter((g) => g.change === null).map((g) => g.ticker);
  const next = dayTime(s.market.nextTransition);
  renderSetup(s, empty);

  /** The core reads as one sentence, with the figure set large in the middle. */
  const read = (before, figure, after, cls = "") => {
    $("headline").className = figure ? "" : "words";
    put($("headline"), figure ? `${before} <strong class="${cls}">${figure}</strong> ${after}` : before);
  };
  if (empty) {
    read("See what your stocks do while your broker is closed");
    $("sub").textContent = "Connect your account and Gap Guard watches your stocks through nights, weekends and holidays. It can only read your account, never trade in it.";
  } else if (s.market.isOpen) {
    read("The market is open for", esc(s.market.countdown), "so you can trade as usual");
    $("sub").textContent = `Gap Guard takes over the watch when it closes, ${next} your time.`;
  } else {
    const since = session ? `since ${marketDay(session.closeTs)}'s close` : "since the market closed";
    if (priced.length === 0) read("No prices for your stocks right now");
    else if (Math.abs(total) < 0.5) read(`Your stocks are flat ${since}`);
    else read(`Your stocks are ${total < 0 ? "down" : "up"}`, brief(Math.abs(total)), since, tone(total));
    $("sub").textContent = `The market reopens ${next} your time, in ${s.market.countdown}. Until then your broker's regular trading is closed.`
      + (missing.length && priced.length ? ` ${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} no price right now and ${missing.length === 1 ? "isn't" : "aren't"} counted.` : "");
  }
  drawCore(s, stocks);

  const proposals = s.proposals ?? [];
  $("ask").hidden = proposals.length === 0;
  put($("ask"), proposals.map((p) => askCard(p, s)).join(""));
  drawChart(total);
}

/** What a hedge is worth if the stock keeps falling or bounces, before fees. */
function outcomes(ticker, amount) {
  const swing = amount * 0.05;
  return `<dl class="outcomes">
    <div><dt>${esc(ticker)} falls 5%</dt><dd class="gain">hedge gains ${usd(swing)}</dd></div>
    <div><dt>${esc(ticker)} climbs 5%</dt><dd class="loss">hedge loses ${usd(swing)}</dd></div>
  </dl>`;
}

/** A capped hedge can be a sliver of the holding, and the user should see that before saying yes. */
const coverage = (amount, held) => { const share = (amount / held) * 100; return share < 1 ? "less than 1%" : `about ${Math.min(100, Math.round(share))}%`; };

function askCard(p, s) {
  if (p.side === "unwind") return `<article class="ask">
    <h2>Close the ${esc(p.ticker)} hedge?</h2>
    <p>${esc(p.reason)} Your wallet will ask you to confirm.</p>
    ${p.blockedReason ? `<p class="blocked small">${esc(p.blockedReason)}</p>` : ""}
    <div class="choices"><button class="decide" data-approve="${esc(p.id)}">Close hedge</button></div>
  </article>`;
  const later = !p.opensNow;
  if (p.status === "approved") return `<article class="ask agreed">
    <h2>${esc(p.ticker)} will be hedged at the close</h2>
    <p>You agreed to ${usd(p.usdAmount)}. It opens just before the market closes, ${esc(dayTime(p.opensAt))}, and closes by itself when the market reopens, ${esc(dayTime(p.reopensAt))}.</p>
    ${p.blockedReason ? `<p class="blocked small">${esc(p.blockedReason)}</p>` : ""}
    <div class="choices"><button class="quiet" data-decline="${esc(p.id)}">Don't hedge after all</button></div>
  </article>`;
  return `<article class="ask">
    <h2>Hedge ${usd(p.usdAmount)} of ${esc(p.ticker)}${later ? " tonight" : ""}?</h2>
    <p>${p.reason ? esc(p.reason) : `${esc(p.ticker)} is ${p.gapPct < 0 ? "down" : "up"} ${Math.abs(p.gapPct).toFixed(1)}% since the close. This covers ${coverage(p.usdAmount, p.exposure)} of your ${esc(p.ticker)}.`}</p>
    ${outcomes(p.ticker, p.usdAmount)}
    <p class="small soft">${s.walletMode === "approve" ? `Your wallet asks you to approve it now, and again to close it when the market reopens, ${esc(dayTime(p.reopensAt))}. It stays open until you do.` : `Your yes covers both ends: the hedge opens ${later ? `just before the close, ${esc(dayTime(p.opensAt))},` : "now"} and closes by itself when the market reopens, ${esc(dayTime(p.reopensAt))}.`} It costs about ${usd(p.costUsd)}. It's insurance against a bad opening, so expect to lose a little on most nights.</p>
    ${p.blockedReason ? `<p class="blocked small">${esc(p.blockedReason)}</p>` : ""}
    <div class="choices">
      <button class="decide" data-approve="${esc(p.id)}"${s.limits.paused ? " disabled" : ""}>${practice() ? "Approve practice hedge" : "Approve with real money"}</button>
      <button class="quiet" data-decline="${esc(p.id)}">Not now</button>
    </div>
  </article>`;
}

const STATUS = { watching: "Watching", proposed: "Waiting for your answer", planned: "Hedges at the close", protected: "Hedged", unavailable: "Watch only" };

const resultsTonight = (risk) => risk.risky && (risk.results?.state === "tonight" || risk.results?.state === "likely");

/** One line on the coming night. A results night has a longer note instead, unless the question already says it. */
function nightLine(risk, asked) {
  if (resultsTonight(risk)) return asked ? `Risky night, results ${risk.results.state === "tonight" ? "due out" : "likely"}` : "";
  const size = `ikely within ${risk.sizePct.toFixed(1)}%`;
  return risk.risky ? `Risky night, l${size}` : risk.results ? `L${size} if no results come out` : `Usual night, l${size}`;
}

function renderStocks(s, stocks) {
  $("stocksTotal").textContent = `${usd(s.totalExposure, 0)} at the close`;
  put($("stocks"), stocks.sort((a, b) => (a.change ?? Infinity) - (b.change ?? Infinity)).map((g) => {
    const status = g.protection?.status;
    const risk = g.protection?.risk, asked = status === "proposed";
    const label = (status === "protected" && g.protection.note) || (status === "watching" && risk ? "" : STATUS[status]);
    const canHedge = !g.error && status !== "unavailable" && status !== "proposed" && status !== "planned" && !s.limits.paused;
    return `<li class="stock" data-row="${esc(g.ticker)}">
      <div><b>${esc(g.ticker)}</b>${label ? `<div class="small ${status === "protected" ? "gain" : "soft"}">${esc(label)}</div>` : ""}
        <div class="soft small">${shares(g.shares)}${g.exposure ? `, ${usd(g.exposure, 0)}` : ""}</div>
        ${risk && nightLine(risk, asked) ? `<div class="soft small">${nightLine(risk, asked)}</div>` : ""}</div>
      <div class="right">${known(g.change) ? `<span class="${tone(g.change)}">${signed(g.change)}</span><div class="soft small">${pct(g.gapPct)}</div>` : `<span class="soft">No price</span>`}</div>
      <div class="right act">${canHedge ? `<button data-hedge="${esc(g.ticker)}" aria-label="Hedge ${esc(g.ticker)}">Hedge</button>` : ""}</div>
      ${risk?.results && !g.error && !(asked && resultsTonight(risk)) ? `<div class="row-note small soft">${resultsTonight(risk) ? "Risky night. " : ""}${esc(risk.results.note)}</div>` : ""}
      ${g.error ? `<div class="row-note small loss">${esc(g.error)}</div>` : ""}
    </li>`;
  }).join(""));
}

function renderOpenHedges(s) {
  const sh = s.shorts;
  $("hedgesSection").hidden = !sh.error && sh.positions.length === 0;
  let html = sh.error ? `<p class="loss">Your open hedges couldn't be loaded: ${esc(sh.error)}</p>` : "";
  html += `<ul class="list">${sh.positions.map((p) => `<li class="plain">
    <div><b>${esc(stockName(p.ticker))}</b><div class="soft small">${p.usd === null ? "No price" : `${usd(p.usd)} hedged`}${practice() ? ", practice" : ""}</div></div>
    <div class="right">${known(p.pnlUsd) ? `<span class="${tone(p.pnlUsd)}">${signed(p.pnlUsd)}</span><div class="soft small">so far</div>` : ""}</div>
    <div class="right act"><button data-unwind="${esc(p.ticker)}">Close hedge</button></div>
  </li>`).join("")}</ul>`;
  if (sh.kind === "live" && sh.positions.length && sh.liquidationLtv) {
    if (sh.risk && sh.risk.level !== "ok") {
      html += `<p class="loss" style="margin-top:16px"><b>${sh.risk.level === "urgent" ? "Act now: your" : "Your"} collateral is close to being sold.</b> ${sh.risk.bufferPct > 0 ? `A further ${sh.risk.bufferPct.toFixed(1)}% rise in the stock would do it.` : "The loan is past the lender's limit."} Closing the hedge repays the loan.</p>`;
    }
    const used = Math.min(100, (sh.ltv / sh.liquidationLtv) * 100);
    html += `<p class="small" style="margin-top:16px">The borrowed stock is backed by ${usd(sh.collateralUsd)} of your collateral. The loan is at ${(sh.ltv * 100).toFixed(1)}%, and the lender sells your collateral at ${(sh.liquidationLtv * 100).toFixed(1)}%.</p>
      <div class="meter" aria-hidden="true"><i style="width:${used.toFixed(1)}%"></i></div>`;
  }
  put($("openHedges"), html);
}

function renderPermission(s) {
  const p = s.permission, l = s.limits;
  $("modes").hidden = !p;
  if (p) {
    for (const input of document.querySelectorAll("[name=mode]")) {
      input.checked = input.value === p.mode;
      input.disabled = p.available === false && input.value !== "off";
    }
  }
  const note = p && (p.available === false ? p.unavailableReason : p.failure ? null : p.note);
  $("modeNote").hidden = !note;
  $("modeNote").textContent = note ?? "";
  put($("limitsView"), `<dl>
      <div><dt>Most per hedge</dt><dd>${usd(l.maxUsdPerHedge, 0)}</dd></div>
      <div><dt>Most per day</dt><dd>${usd(l.maxDailyUsd, 0)}</dd></div>
      <div><dt>Most open at once</dt><dd>${usd(l.maxOpenUsd, 0)}</dd></div>
      <div><dt>Used in the last 24 hours</dt><dd>${usd(l.hedged24h)}</dd></div>
      <div><dt>Alerts you after a move of</dt><dd>${Number(l.gapAlertThresholdPct)}%</dd></div>
      ${p && known(p.hedgePct) ? `<div><dt>Share of a holding to hedge</dt><dd>${Number(p.hedgePct)}%</dd></div>
      <div><dt>Nights to hedge</dt><dd>${p.nights === "every" ? "Every night" : "Risky ones"}</dd></div>
      ${known(p.yearlyCostUsd) ? `<div><dt>Expected cost in a year</dt><dd>${usd(p.yearlyCostUsd, 0)}</dd></div>` : ""}` : ""}
    </dl>${p ? `<button class="quiet" id="limitsEdit">Change limits</button>` : ""}`);
}

function renderAccounts(s) {
  const b = s.brokerage ?? { enabled: false, accounts: [] };
  const byHand = s.holdings.filter((h) => !h.account);
  const typed = new Set(byHand.map((h) => h.ticker));
  const twice = [...new Set(s.holdings.filter((h) => h.account && typed.has(h.ticker)).map((h) => h.ticker))];
  const link = (href, text) => `<a href="${href}" target="_blank" rel="noreferrer">${text}</a>`;
  put($("brokerage"),
    (b.error ? `<p class="loss prose" style="margin-bottom:12px">The last update failed: ${esc(b.error)}${b.accounts.length ? " These are the last known holdings." : ""}</p>` : "") +
    (twice.length ? `<p class="loss prose" style="margin-bottom:12px">${esc(twice.join(", "))} ${twice.length === 1 ? "is" : "are"} in your broker account and also added by hand, so the shares count twice. If it's the same holding, remove the one added by hand.</p>` : "") +
    (b.accounts.length === 0 ? `<p class="prose">Connect an account to load your holdings. Gap Guard can only read it. It can't trade there and never sees your broker password.</p>`
      : `<ul class="list">${b.accounts.map((a) => `<li class="plain">
          <div><b>${esc(a.label)}</b><div class="small ${a.status === "ok" || a.status === "pending" ? "soft" : "loss"}">${a.message ? esc(a.message) : a.asOf ? `Updated ${esc(when(a.asOf))}` : "Connected"}</div></div>
          <div></div><div class="right act">${a.status === "reconnect" ? (a.source === "moomoo" ? `<button data-connect="MOOMOO">Reconnect</button>` : `<button data-connect="" data-connection="${esc(a.connectionId)}">Reconnect</button>`) : a.source === "moomoo" ? `<button class="quiet" data-moomoo-off>Disconnect</button>` : ""}${a.removable ? ` <button class="quiet" data-forget="${esc(a.id)}">Remove</button>` : ""}</div>
        </li>`).join("")}</ul>`) +
    `<div class="actions">
      ${b.moomooConnected ? "" : `<button class="main" data-connect="MOOMOO">Connect Moomoo</button>`}
      <button class="main" data-connect="INTERACTIVE-BROKERS-FLEX"${b.enabled ? "" : " disabled"}>Connect Interactive Brokers</button>
      <button data-connect=""${b.enabled ? "" : " disabled"}>Connect another broker</button>
      ${b.enabled || b.moomooConnected ? `<button class="quiet" data-sync>Update now</button>` : ""}
    </div>
    <div class="small soft" style="margin-top:18px">
      ${b.moomooConnected ? (b.accounts.some((a) => a.source === "moomoo") ? "" : `<p class="prose"><button class="quiet" data-moomoo-off>Disconnect Moomoo</button></p>`) : `<p class="prose"><b>Moomoo:</b> on its sign-in page, allow reading only. Gap Guard refuses a sign-in that could place orders.</p>`}
      ${b.enabled
        ? `<p class="prose"><b>Interactive Brokers:</b> first turn on SnapTrade on its website, under Performance &amp; Reports, Third-Party Reports. Its holdings can be up to a business day old.</p>
           <p class="prose">See ${link("https://support.snaptrade.com/brokerages", "all supported brokers")}, or ${link("https://dashboard.snaptrade.com/home", "disconnect a broker at SnapTrade")}.</p>`
        : s.account?.hosted ? `<p class="prose"><b>Interactive Brokers and others</b> can't be connected here yet. You can add those stocks by hand below.</p>`
        : `<p class="prose"><b>Interactive Brokers and others</b> connect through SnapTrade, which isn't set up on this copy yet. Create a free Personal key at ${link("https://dashboard.snaptrade.com/api-key", "SnapTrade")}, add it to the <code>.env</code> file as <code>SNAPTRADE_CLIENT_ID</code> and <code>SNAPTRADE_CONSUMER_KEY</code>, then restart Gap Guard.</p>`}
    </div>`);

  put($("brokerBrief"), (b.accounts ?? []).map((a) => `<div class="link-row${a.status === "ok" || a.status === "pending" ? "" : " bad"}"><span>${esc(a.label)}</span>${a.status === "reconnect" ? (a.source === "moomoo" ? `<button data-connect="MOOMOO">Reconnect</button>` : `<button data-connect="" data-connection="${esc(a.connectionId)}">Reconnect</button>`) : ""}</div>`).join("")
    || `<button class="main wide" style="margin-top:0" data-drawer>Connect a broker</button>`);

  const uncovered = (b.accounts ?? []).flatMap((a) => a.uncovered.map((u) => ({ ...u, account: a.label })));
  $("uncoveredSection").hidden = uncovered.length === 0;
  put($("uncovered"), uncovered.map((u) => `<li class="plain"><div><b>${esc(u.symbol)}</b> ${esc(u.description)}<div class="soft small">${esc(u.reason)}</div></div>
    <div class="right small soft">${u.units === null ? "" : Number(u.units)}</div><div class="right act small soft">${esc(u.account)}</div></li>`).join(""));

  put($("manualList"), byHand.length === 0 ? `<li class="soft">None yet. Add a stock below to watch it without connecting an account.</li>`
    : byHand.map((h) => `<li class="plain"><div><b>${esc(h.ticker)}</b><div class="soft small">${shares(h.shares)}</div></div><div></div>
      <div class="right act"><button class="quiet" data-remove="${h.id}" aria-label="Remove ${esc(h.ticker)}">Remove</button></div></li>`).join(""));

  put($("wallet"), s.wallet
    ? `<p class="prose">${esc(s.wallet.address.slice(0, 4))}…${esc(s.wallet.address.slice(-4))} holds ${usd(s.wallet.usdc)} in USDC and ${s.wallet.sol.toFixed(3)} SOL for fees. Hedges are paid from here, not from your broker.</p>`
    : `<p class="prose">${practice() ? "No wallet needed in practice mode." : s.walletMode === "none" ? "No wallet pays for hedges yet. Connect one below and confirm it is yours." : "The wallet couldn't be loaded."}</p>`);
}

const isLater = (a, b) => new Date(a).toDateString() !== new Date(b).toDateString();
const OPENED_BY = { auto: "Gap Guard opened it", approved: "You approved it" };
const openedBy = (t) => OPENED_BY[t.openedBy] ?? "You opened it";
const closedBy = (t) => t.closedBy === "auto:reopen" ? "Gap Guard closed it at the open" : "You closed it";
const whoRan = (t) => !t.closedTs ? openedBy(t) : t.openedBy === "auto" && t.closedBy === "auto:reopen" ? "Gap Guard opened and closed it" : `${openedBy(t)}, ${closedBy(t).replace(/^You/, "you")}`;
const tx = (sig, text) => sig ? ` <a href="https://solscan.io/tx/${encodeURIComponent(sig)}" target="_blank" rel="noreferrer">${text}</a>` : "";

/** Every hedge with its result next to the stock's own move, because a losing hedge can still have done its job. */
function renderTrades() {
  if (!ledger) return put($("trades"), `<li class="soft">The history couldn't be loaded.</li>`);
  const line = ({ closed, pnlUsd }, kind) => closed ? `<div><b class="${tone(pnlUsd)}">${signed(pnlUsd)}</b> <span class="soft">${kind} result, ${closed} closed ${closed === 1 ? "hedge" : "hedges"}</span></div>` : "";
  put($("historyTotal"), line(ledger.real, "real") + line(ledger.practice, "practice"));
  $("historyNote").hidden = ledger.trades.length === 0;
  put($("trades"), ledger.trades.length === 0 ? `<li class="soft">No hedges yet. Each one will show up here with its profit or loss.</li>` : ledger.trades.map((t) => {
    const tag = t.status === "failed" ? "" : `<span class="tag${t.simulated ? "" : " real"}">${t.simulated ? "Practice" : "Real money"}</span>`;
    if (t.status === "failed") return `<li class="trade"><div><b>${esc(t.ticker)}</b>${tag}<div class="soft small">${esc(when(t.openedTs))}. ${esc(t.notes ?? "")}</div></div><div class="move"></div><div class="right size">${usd(t.usdAmount)}</div><div class="right result loss">${t.failedSide === "unwind" ? "Close failed" : "Failed"}</div></li>`;
    const time = t.closedTs ? `${when(t.openedTs)} to ${isLater(t.openedTs, t.closedTs) ? when(t.closedTs) : new Date(t.closedTs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : `Since ${when(t.openedTs)}`;
    return `<li class="trade">
      <div><b>${esc(t.ticker)}</b>${tag}<div class="soft small">${esc(time)}. ${whoRan(t)}.${tx(t.openTx, "Opening transaction")}${tx(t.closeTx, "Closing transaction")}</div></div>
      <div class="right move">${known(t.movePct) ? pct(t.movePct) : "No price"}<div class="soft small">${esc(t.ticker)} moved</div></div>
      <div class="right size">${usd(t.usdAmount)}<div class="soft small">hedged</div></div>
      <div class="right">${known(t.pnlUsd) ? `<span class="result ${tone(t.pnlUsd)}">${signed(t.pnlUsd)}</span>` : `<span class="soft">No price</span>`}<div class="soft small">${t.status === "open" ? "so far" : t.pnlUsd <= -0.005 ? "loss" : t.pnlUsd >= 0.005 ? "profit" : "even"}</div></div>
    </li>`;
  }).join(""));
}

/** What it is doing now, why, and the last few things it did. */
function renderGuard(s, stocks) {
  const proposals = s.proposals ?? [], holding = s.shorts.positions, mode = s.permission?.mode ?? "off", auto = mode === "auto";
  const asking = proposals.filter((p) => p.status !== "approved"), next = dayTime(s.market.nextTransition);
  const names = (list) => new Intl.ListFormat("en").format([...new Set(list)]);
  const canHedge = stocks.filter((g) => known(g.gapPct) && g.protection?.status !== "unavailable");
  const risky = canHedge.filter((g) => g.protection?.risk?.risky), unsure = canHedge.filter((g) => g.protection?.risk?.results);
  let now, why = "", stage = -1;
  if (s.limits.paused) now = "Stopped. It won't open or close anything by itself.";
  else if (asking.length) {
    now = `Waiting for your answer on ${names(asking.map((p) => p.ticker))}`; stage = 1;
  } else if (proposals.length) {
    now = `Will hedge ${names(proposals.map((p) => p.ticker))} at the close`; stage = 2;
  } else if (s.shorts.error) {
    now = "Can't read your open hedges right now"; why = "It tries again every 20 seconds.";
  } else if (holding.length) {
    const openTrades = holding.map((p) => ledger?.trades.filter((t) => t.status === "open" && t.xstockTicker.toUpperCase() === p.ticker.toUpperCase()) ?? []);
    const unknown = openTrades.some((list) => list.length === 0), byHand = openTrades.flat().some((t) => t.openedBy !== "auto" && t.openedBy !== "approved");
    now = `Holding ${holding.length === 1 ? "a hedge" : "hedges"} on ${names(holding.map((p) => stockName(p.ticker)))}`; stage = 2;
    why = unknown ? "Couldn't check who opened " + (holding.length === 1 ? "it" : "them") + ". A hedge you opened yourself stays open until you close it."
      : s.walletMode === "approve" ? "It stays open until you approve closing it in your wallet. Keep this page open around the market's opening so your wallet can ask."
      : byHand ? "Hedges you opened yourself stay open until you close them. Ones it opened close when the market reopens." : `${holding.length === 1 ? "The hedge closes by itself" : "The hedges close by themselves"} when the market reopens, ${next}.`;
  } else if (s.market.isOpen) {
    now = "Checking tonight's risk"; stage = 0;
    why = mode === "off" ? "You chose Only watch, so it won't suggest a hedge."
      : s.permission.nights === "every" ? `It ${auto ? "hedges at" : "asks before"} the close, ${next}.`
      : risky.length ? `${names(risky.map((g) => g.ticker))} ${risky.length === 1 ? "looks" : "look"} riskier than usual tonight. It ${auto ? "hedges at" : "asks before"} the close, ${next}.`
      : `${unsure.length ? `Past prices look calm, but ${names(unsure.map((g) => g.ticker))} may have results it can't confirm.` : "Nothing looks riskier than usual so far."} It decides before the close, ${next}.`;
  } else {
    now = `Watching ${stocks.length} ${stocks.length === 1 ? "stock" : "stocks"}`; stage = 0;
    why = mode === "off" ? "You chose Only watch, so it won't suggest a hedge."
      : canHedge.length ? `It alerts you after a ${Number(s.limits.gapAlertThresholdPct)}% move. It decides on hedges before each close, not after a fall, because waiting for one didn't help in tests.` : "None of these stocks can be hedged, so it only shows you how they move.";
  }
  $("guardNow").textContent = now;
  $("guardWhy").textContent = why;
  $("guardWhy").hidden = !why;
  put($("stages"), ["Watch", auto ? "Decide" : "Ask you", "Hedge", "Close"].map((name, i) => `<li${i === stage ? ` aria-current="step"` : ""}${i === 1 && !auto ? ` class="yours"` : ""}>${name}</li>`).join(""));

  const events = (ledger?.trades ?? []).flatMap((t) => {
    const size = usd(t.usdAmount, 0);
    if (t.status === "failed") return [{ ts: t.openedTs, html: `<span class="loss">The ${size} ${esc(t.ticker)} hedge failed to ${t.failedSide === "unwind" ? "close" : "open"}.</span>` }];
    const opened = { ts: t.openedTs, html: `Hedged ${size} of ${esc(t.ticker)}. ${openedBy(t)}.` };
    return t.closedTs ? [opened, { ts: t.closedTs, html: `Closed the ${esc(t.ticker)} hedge for <span class="${tone(t.pnlUsd)}">${signed(t.pnlUsd)}</span>${t.closedBy === "auto:reopen" ? " when the market reopened" : ""}.` }] : [opened];
  }).sort((a, b) => b.ts - a.ts).slice(0, 3);
  $("activitySection").hidden = events.length === 0;
  put($("activity"), events.map((e) => `<li>${e.html}<div class="soft small">${esc(when(e.ts))}</div></li>`).join(""));
}

const MODE_TEXT = { approve: "Ask me first is on: it suggests a hedge before the close and waits for your yes.", auto: "Act on its own is on: it hedges within your limits, without asking.", off: "Only watch is on: it never suggests a hedge." };

/** A first visit shows three steps in place of empty panels. */
function renderSetup(s, empty) {
  $("setup").hidden = !empty;
  $("deck").classList.toggle("fresh", empty);
  if (!empty) return;
  $("setupWallet").textContent = practice() ? "Optional. It shows your wallet balance here. Practice hedges don't use it." : "This is what pays for your hedges. Connect it, then confirm it is yours.";
  const wallet = $("walletSlot").querySelector("button"), linked = Boolean(wallet?.ariaLabel);
  $("setupWalletGo").hidden = !wallet || linked;
  $("setupWalletGo").closest("li").classList.toggle("done", linked);
  $("setupMode").textContent = `${MODE_TEXT[s.permission?.mode] ?? MODE_TEXT.off} You can change it at the side at any time.`;
}

function renderReport(rows) {
  put($("report"), rows.length === 0 ? `<p class="soft">Add a stock to see how it moved between the last close and the next open.</p>`
    : `<ul class="list">${rows.map((r) => r.error
      ? `<li><div><b>${esc(r.xstockTicker)}</b><div class="soft small">${esc(r.error)}</div></div></li>`
      : `<li class="plain"><div><b>${esc(r.underlyingTicker)}</b>
          <div class="small">Closed at ${usd(r.priorClose)} on ${esc(date(r.closeDate))}, opened at ${usd(r.realOpen)} on ${esc(date(r.reopenDate))}.
          ${r.predictedGapPct === null ? "There were no prices in between." : `Gap Guard's overnight price had moved ${pct(r.predictedGapPct)}.`}
          ${r.hedgeCount === 0 ? "" : `${r.simulated ? "Your practice hedge" : "Your hedge"} ${r.hedgePnlUsd < 0 ? "lost" : "made"} ${usd(Math.abs(r.hedgePnlUsd))}, so you ended ${signed(r.netChangeUsd)} overall.`}</div></div>
          <div class="right"><span class="${tone(r.exposureChangeUsd)}">${signed(r.exposureChangeUsd)}</span><div class="soft small">${pct(r.actualGapPct)}</div></div></li>`).join("")}</ul>`);
}

/* ---------- the core ring ---------- */

const C = 280;
/** A point on the ring. Turns run clockwise from the top, 0 to 1. */
const polar = (r, turn) => [C + r * Math.sin(turn * 2 * Math.PI), C - r * Math.cos(turn * 2 * Math.PI)];
function arc(r, from, to) {
  if (to - from >= 0.9999) to = from + 0.9999;
  const [x1, y1] = polar(r, from), [x2, y2] = polar(r, to);
  return `M${x1.toFixed(2)} ${y1.toFixed(2)}A${r} ${r} 0 ${to - from > 0.5 ? 1 : 0} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}
function drawCore(s, stocks) {
  // Outer ring: the stretch we are in, from the last change between open and closed to the next, filling up as it passes.
  const end = new Date(s.market.nextTransition).getTime(), now = session?.now ?? Date.now();
  const start = s.market.isOpen ? end - 6.5 * 3600e3 : session?.closeTs ?? now;
  const done = Math.min(1, Math.max(0, (now - start) / (end - start)));
  const [px, py] = polar(266, done);
  put($("ringTime"), `<circle cx="280" cy="280" r="266" fill="none" stroke="#29313e" stroke-width="3"/>
    <path d="${arc(266, 0, done)}" fill="none" stroke="#a4c4f4" stroke-width="3" stroke-linecap="round"/>
    <circle cx="${px}" cy="${py}" r="6" fill="#eef1f6"/>`);

  // Thick ring: holdings by size, coloured by how far they moved. The thin arc inside a holding is what is hedged.
  const held = stocks.filter((g) => g.exposure > 0).sort((a, b) => b.exposure - a.exposure);
  const sum = held.reduce((n, g) => n + g.exposure, 0);
  const strongest = Math.max(2, ...held.map((g) => Math.abs(g.gapPct ?? 0)));
  let at = 0, ring = "";
  for (const g of held) {
    const size = g.exposure / sum, pad = held.length > 1 ? Math.min(0.011, size / 3) : 0;
    const from = at + pad, to = at + size - pad;
    at += size;
    const color = g.change === null ? "#6a7688" : g.change < 0 ? "#e8857a" : "#67c598";
    const strength = 0.4 + 0.6 * Math.min(1, Math.abs(g.gapPct ?? 0) / strongest);
    ring += `<path class="seg" data-seg="${esc(g.ticker)}" d="${arc(232, from, to)}" fill="none" stroke="${color}" stroke-opacity="${strength.toFixed(2)}" stroke-width="24" stroke-linecap="round"/>`;
    const hedged = s.shorts.positions.filter((p) => stockName(p.ticker) === g.ticker).reduce((n, p) => n + (p.usd ?? 0), 0);
    if (hedged > 0) ring += `<path d="${arc(208, from, from + (to - from) * Math.max(0.06, Math.min(1, hedged / g.exposure)))}" fill="none" stroke="#7fd6ab" stroke-width="4" stroke-linecap="round"/>`;
    if (g.protection?.status === "proposed") ring += `<path class="waiting" d="${arc(208, from, to)}" fill="none" stroke="#f0bf6a" stroke-width="4" stroke-linecap="round"/>`;
    if (size > 0.055) { const [x, y] = polar(182, (from + to) / 2); ring += `<text class="seg-name" x="${x.toFixed(1)}" y="${y.toFixed(1)}">${esc(g.ticker)}</text>`; }
  }
  if (!held.length) ring = `<circle cx="280" cy="280" r="232" fill="none" stroke="#232a36" stroke-width="24"/>`;
  put($("ringHold"), ring);
}

// Pointing at a holding in the list lights it up in the ring.
for (const [type, on] of [["pointerover", true], ["pointerout", false], ["focusin", true], ["focusout", false]]) {
  $("stocks").addEventListener(type, (e) => {
    const row = e.target.closest("[data-row]");
    if (row) document.querySelector(`[data-seg="${CSS.escape(row.dataset.row)}"]`)?.classList.toggle("lit", on);
  });
}

/* ---------- the closed-hours chart ---------- */

function niceStep(range) {
  const raw = range / 3, mag = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * mag).find((x) => x >= raw);
}

function drawChart(total) {
  const box = $("chart");
  const show = session && !state.market.isOpen && state.holdings.length > 0;
  box.hidden = !show;
  if (!show) return;

  const width = (box.clientWidth || 644) - 44, height = width < 520 ? 190 : 210;
  const left = 1, right = width - 1, top = 12, bottom = height - 30;
  const points = session.points.length ? [...session.points, { ts: session.now, changeUsd: total }] : [];
  const x = (ts) => left + ((ts - session.closeTs) / (session.openTs - session.closeTs)) * (right - left);

  const values = [0, ...points.map((p) => p.changeUsd)];
  let lo = Math.min(...values), hi = Math.max(...values);
  const step = niceStep(Math.max(hi - lo, 3));
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  if (hi === lo) hi = lo + step;
  const y = (v) => bottom - ((v - lo) / (hi - lo)) * (bottom - top - 14);

  let svg = "";
  for (let v = lo; v <= hi + step / 2; v += step) {
    const zero = Math.abs(v) < step / 2;
    svg += `<line x1="${left}" x2="${right}" y1="${y(v)}" y2="${y(v)}" stroke="${zero ? "#4a5668" : "#252c38"}" stroke-width="1"/>
      <text x="${right - 8}" y="${y(v) - 5}" text-anchor="end">${zero ? "At the close" : signed(v, (n) => usd(n, step < 1 ? 2 : 0))}</text>`;
  }
  // Midnights in the viewer's own time zone.
  const midnight = new Date(session.closeTs); midnight.setHours(24, 0, 0, 0);
  const days = [];
  for (const d = midnight; d.getTime() < session.openTs; d.setDate(d.getDate() + 1)) days.push(new Date(d));
  for (const d of days) {
    svg += `<line x1="${x(d)}" x2="${x(d)}" y1="${bottom}" y2="${bottom + 6}" stroke="#4a5668"/>`;
    if (right - x(d) > 120 && x(d) - left > 90) svg += `<text x="${x(d) + 5}" y="${bottom + 18}">${d.toLocaleDateString([], { weekday: "short" })}</text>`;
  }
  svg += `<text x="${left}" y="${bottom + 18}">Market closed</text><text x="${right}" y="${bottom + 18}" text-anchor="end">Market opens</text>`;

  if (points.length) {
    const line = points.map((p, i) => `${i ? "L" : "M"}${x(p.ts).toFixed(1)} ${y(p.changeUsd).toFixed(1)}`).join(""), at = points.at(-1);
    const color = total < 0 ? "#e8857a" : "#67c598";
    svg += `<defs><linearGradient id="under" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="${y(0)}" y2="${y(total < 0 ? lo : hi)}"><stop stop-color="${color}" stop-opacity=".02"/><stop offset="1" stop-color="${color}" stop-opacity=".3"/></linearGradient></defs>
      <path d="${line}L${x(at.ts).toFixed(1)} ${y(0)}L${x(points[0].ts).toFixed(1)} ${y(0)}Z" fill="url(#under)"/>
      <path d="${line}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>`;
    svg += `<circle cx="${x(at.ts)}" cy="${y(at.changeUsd)}" r="6" fill="#eef1f6" stroke="#191f29" stroke-width="2"/>
      <g id="cross" visibility="hidden"><line y1="0" y2="${bottom}" stroke="#4a5668"/><circle r="5" fill="#eef1f6" stroke="#191f29" stroke-width="2"/></g>`;
  } else {
    svg += `<text x="${left + 14}" y="${top + 22}">${session.loading ? "Loading prices since the close…" : "The line starts with the next price check."}</text>`;
  }
  const label = points.length ? `Your stocks since the market closed: now ${signed(total)}, lowest ${signed(Math.min(...values))}, highest ${signed(Math.max(...values))}.` : "No prices recorded since the close yet.";
  box.innerHTML = `<svg viewBox="0 0 ${width} ${height}" height="${height}" role="img" aria-label="${esc(label)}">${svg}</svg><div id="tip" hidden></div>`;
  if (!points.length) return;

  const el = box.firstElementChild, cross = $("cross"), tip = $("tip");
  el.onpointermove = (e) => {
    const px = e.clientX - el.getBoundingClientRect().left;
    const p = points.reduce((a, b) => Math.abs(x(b.ts) - px) < Math.abs(x(a.ts) - px) ? b : a);
    cross.setAttribute("visibility", "visible");
    cross.firstElementChild.setAttribute("x1", x(p.ts)); cross.firstElementChild.setAttribute("x2", x(p.ts));
    cross.lastElementChild.setAttribute("cx", x(p.ts)); cross.lastElementChild.setAttribute("cy", y(p.changeUsd));
    tip.hidden = false;
    tip.textContent = `${signed(p.changeUsd)}, ${new Date(p.ts).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}`;
    tip.style.left = `${Math.max(0, Math.min(width - tip.offsetWidth, x(p.ts) - tip.offsetWidth / 2))}px`;
  };
  el.onpointerleave = () => { cross.setAttribute("visibility", "hidden"); tip.hidden = true; };
}

/* ---------- loading ---------- */

let refreshes = 0;
async function refresh() {
  // An answer that was asked for before a newer one could show hedging as on just after it was stopped.
  const mine = ++refreshes;
  try {
    const [s, sess, trades] = await Promise.all([api("/api/state"), api("/api/session").catch(() => session), api("/api/trades").catch(() => ledger)]);
    if (mine !== refreshes) return;
    state = s; session = sess; ledger = trades; updatedAt = new Date();
    $("offline").hidden = true;
    render();
    window.dispatchEvent(new CustomEvent("gapguard:state", { detail: s }));
  } catch (err) {
    if (mine !== refreshes) return;
    $("offline").hidden = false;
    $("offlineText").textContent = updatedAt
      ? `Can't reach Gap Guard, so these numbers are from ${updatedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. Check that it's still running.`
      : `Can't load your stocks: ${err.message}`;
  }
}

async function loadReport() {
  try { renderReport(await api("/api/report")); } catch (err) { put($("report"), `<p class="loss">${esc(err.message)}</p>`); }
}

const drawer = $("drawer");
function openDrawer(part) {
  if (!drawer.open) drawer.showModal();
  // Keeps a message that is already showing above the drawer.
  if ($("toast").matches(":popover-open")) { $("toast").hidePopover(); $("toast").showPopover(); }
  if (part === "manual") $("addTicker").focus();
}
$("drawerClose").onclick = () => drawer.close();
drawer.addEventListener("click", (e) => { if (e.target === drawer) drawer.close(); });

/* ---------- actions ---------- */

const dialog = $("dialog");
/** Shows a dialog and calls onYes with its form when confirmed. */
function ask(html, onYes, onNo) {
  dialog.innerHTML = `<form method="dialog">${html}</form>`;
  dialog.returnValue = "";
  dialog.onclose = () => dialog.returnValue === "yes" ? act(onYes) : onNo?.();
  dialog.showModal();
}
const buttons = (yes, no = "Cancel") => `<div class="choices"><button class="main" value="yes">${yes}</button><button class="quiet" value="" formnovalidate>${no}</button></div>`;
const done = (out, verb) => `${verb} a ${usd(out.usdAmount)} ${out.live ? "" : "practice "}hedge on ${stockName(out.ticker)} at ${usd(out.priceUsd)}.${out.rest ? ` ${out.rest}.` : ""}`;

function hedgeDialog(ticker) {
  const s = state, held = groupStocks(s.holdings).find((g) => g.ticker === ticker);
  const today = s.limits.maxDailyUsd - s.limits.hedged24h, open = s.limits.maxOpenUsd - s.shorts.positions.reduce((sum, p) => sum + (p.usd ?? 0), 0);
  // Rounded down, because an amount a fraction of a cent over the limit is refused.
  const room = Math.floor(Math.max(0, Math.min(s.limits.maxUsdPerHedge, today, open)) * 100) / 100;
  if (room <= 0 && open < today) return say("You've reached your limit on open hedges. Close one first, or raise the limit.", false);
  if (room <= 0) return say("You've reached your daily limit, so no new hedge can open yet.", false);
  const most = Math.floor(Math.min(room, held?.exposure || room) * 100) / 100;
  ask(`<h2 id="dialogTitle">Hedge ${esc(ticker)}</h2>
    <p>You hold ${usd(held?.exposure)}. Your limits allow up to ${usd(room)} right now.</p>
    <label>Amount to hedge ($)<input id="amount" type="number" min="0.01" max="${room}" step="any" value="${most}" required /></label>
    <div class="presets">${[0.25, 0.5, 1].map((f) => `<button type="button" data-amount="${(most * f).toFixed(2)}">${usd(most * f)}</button>`).join("")}</div>
    <div id="preview"></div>
    <p class="small soft">You close this hedge yourself. Fees are extra.</p>
    ${buttons(practice() ? "Open practice hedge" : "Open with real money")}`, async () => {
    const amount = Number($("amount").value);
    say(`Opening the ${ticker} hedge…`);
    say(done(await api("/api/hedge", { ticker, amount }), "Opened"));
    await refresh();
  });
  $("amount").oninput = () => {
    const amount = Number($("amount").value) || 0;
    $("preview").innerHTML = (held?.exposure ? `<p>This covers ${coverage(amount, held.exposure)} of what you hold.</p>` : "") + outcomes(ticker, amount);
  };
  $("amount").oninput();
}

document.addEventListener("click", (e) => {
  const hit = (name) => e.target.closest(`[data-${name}]`)?.dataset[name];
  let v;
  if ((v = hit("amount")) !== undefined) { $("amount").value = v; $("amount").oninput(); return; }
  if ((v = hit("hedge")) !== undefined) return hedgeDialog(v);
  if ((v = hit("approve")) !== undefined) {
    const p = state.proposals.find((x) => String(x.id) === v);
    return act(async () => {
      say(p?.side === "unwind" ? `Closing the ${p.ticker} hedge…` : `Setting up the ${p?.ticker ?? ""} hedge…`);
      try {
        const out = await api("/api/proposals/approve", { id: p?.id ?? v });
        say(out.scheduled ? `Agreed. The ${out.ticker} hedge opens just before the close.` : done(out, p?.side === "unwind" ? "Closed" : "Opened"));
      } finally { await refresh(); }
    });
  }
  if ((v = hit("decline")) !== undefined) {
    const p = state.proposals.find((x) => String(x.id) === v);
    return act(async () => { await api("/api/proposals/decline", { id: p?.id ?? v }); say(`No ${p?.ticker ?? ""} hedge was opened.`); await refresh(); });
  }
  if ((v = hit("unwind")) !== undefined) {
    return ask(`<h2 id="dialogTitle">Close the ${esc(stockName(v))} hedge?</h2><p>This locks in its result so far. After that, a further fall is no longer offset.</p>
      ${buttons(practice() ? "Close practice hedge" : "Close with real money", "Keep it open")}`, async () => {
      say(`Closing the ${stockName(v)} hedge…`);
      say(done(await api("/api/unwind", { ticker: v, amount: "all" }), "Closed"));
      await refresh();
    });
  }
  if ((v = hit("remove")) !== undefined) return act(async () => { await api("/api/holdings/remove", { id: Number(v) }); await refresh(); void loadReport(); });
  if ((v = hit("connect")) !== undefined) return connectBroker(v, hit("connection"));
  if (e.target.closest("[data-moomoo-off]")) {
    return ask(`<h2 id="dialogTitle">Disconnect Moomoo?</h2><p>Its holdings are removed from Gap Guard and are no longer watched.</p>${buttons("Disconnect Moomoo", "Keep it connected")}`, async () => {
      await api("/api/brokerage/moomoo/disconnect", {});
      say("Moomoo is disconnected.");
      await refresh(); void loadReport();
    });
  }
  if ((v = hit("forget")) !== undefined) {
    const label = state.brokerage.accounts.find((a) => a.id === v)?.label ?? "this account";
    return ask(`<h2 id="dialogTitle">Remove ${esc(label)}?</h2><p>Its holdings are removed from Gap Guard and are no longer watched. If the broker lists the account again, it comes back.</p>${buttons("Remove account", "Keep it")}`, async () => {
      await api("/api/brokerage/remove", { id: v });
      say(`${label} is removed.`);
      await refresh(); void loadReport();
    });
  }
  if (hit("sync") !== undefined) return act(syncBrokerage);
  if ((v = hit("drawer")) !== undefined) return openDrawer(v);
  if (e.target.id === "limitsEdit") return editLimits(true);
});

function connectBroker(broker, connectionId) {
  // Opened before the request, because browsers block pop-ups that aren't a direct result of a click.
  const tab = window.open("about:blank", "_blank");
  return act(async () => {
    try {
      const { url } = await api("/api/brokerage/connect", { broker: broker || undefined, connectionId: connectionId || undefined });
      if (!tab) throw new Error("Your browser blocked the sign-in tab. Allow pop-ups for this page and try again.");
      tab.opener = null;
      tab.location.href = url;
      syncOnReturn = true;
      say("Sign in to your broker in the new tab, then come back here. Your holdings load when you return.");
    } catch (err) { tab?.close(); throw err; }
  });
}

async function syncBrokerage() {
  say("Reading your brokerage accounts…");
  const out = await api("/api/brokerage/sync", {});
  await refresh();
  if (out.accounts === 0) say("No brokerage accounts found. If you just connected one, wait a minute and press Update now.");
  else say(`Read ${out.accounts - out.failed} of ${out.accounts} brokerage account${out.accounts === 1 ? "" : "s"}.`, out.failed === 0);
  void loadReport();
}

window.addEventListener("focus", () => {
  if (!syncOnReturn || busy) return;
  syncOnReturn = false;
  act(syncBrokerage);
});

// A connected wallet's button leads to its details, which are in the drawer.
$("walletSlot").addEventListener("click", (e) => { if (e.target.closest("button[aria-label]")) openDrawer(); });
$("setupWalletBtn").onclick = () => $("walletSlot").querySelector("button")?.click();

$("addForm").onsubmit = (e) => { e.preventDefault(); act(async () => {
  const ticker = $("addTicker").value.trim().toUpperCase(), count = Number($("addShares").value);
  await api("/api/holdings", { ticker, shares: count });
  say(`Added ${shares(count)} of ${ticker}.`);
  $("addForm").reset();
  await refresh(); void loadReport();
}); };

async function setPaused(paused) {
  await api("/api/pause", { paused });
  say(paused ? "Hedging is stopped." : "Hedging is on again.");
  await refresh();
}
// Not through act(), which ignores clicks while something is running: that is when stopping matters most.
$("pauseBtn").onclick = $("drawerStop").onclick = () => setPaused(true).catch((err) => say(err.message, false));
$("closeAllBtn").onclick = () => {
  // Pressing Stop again cancels the one that is running, if nothing was sent for it. The rest aren't started.
  if (closing) { closing.cancelled = true; return void api("/api/pause", { paused: true }).catch((err) => say(err.message, false)); }
  const tickers = state.shorts.positions.map((p) => p.ticker), names = new Intl.ListFormat("en").format(tickers.map(stockName));
  ask(`<h2 id="dialogTitle">Close ${tickers.length === 1 ? `the ${esc(names)} hedge` : "every open hedge"}?</h2>
    <p>${tickers.length === 1 ? "It closes" : `${esc(names)} close one after another`} at today's price${state.walletMode === "approve" ? ", and your wallet asks you to confirm each one" : ""}. Hedging stays stopped.</p>${buttons(tickers.length === 1 ? "Close hedge" : "Close all")}`, async () => {
    const failed = [], run = closing = { cancelled: false };
    $("closeAllBtn").textContent = "Cancel closing";
    for (const ticker of tickers) {
      if (run.cancelled) { failed.push(`${stockName(ticker)} is still open`); continue; }
      say(`Closing the ${stockName(ticker)} hedge…`);
      // One that fails mustn't keep the others open.
      try { say(done(await api("/api/unwind", { ticker, amount: "all" }), "Closed")); } catch (err) { failed.push(`${stockName(ticker)} is still open: ${err.message}`); }
    }
    closing = null;
    await refresh();
    if (failed.length) say(`${failed.map((f) => f.replace(/\.$/, "")).join(". ")}.`, false);
  });
};
$("resumeBtn").onclick = () => act(() => setPaused(false));

$("modes").onchange = (e) => {
  const mode = e.target.value, l = state.limits, p = state.permission;
  const save = async () => {
    try {
      await api("/api/permission", { mode });
      say({ approve: "Gap Guard will ask before every hedge.", auto: "Gap Guard will act on its own, within your limits.", off: "Gap Guard will only watch." }[mode]);
    } finally { await refresh(); }
  };
  if (mode !== "auto") return act(save);
  ask(`<h2 id="dialogTitle">Let Gap Guard act on its own?</h2>
    <p>${p.nights === "every" ? "Before every close" : "Before the close on nights that look riskier than usual"}, it will open ${practice() ? "practice hedges" : "hedges"} without asking. It closes them when the market reopens.</p>
    <p>Hedging is insurance, not a way to earn. ${known(p.yearlyCostUsd) ? `At these settings, expect to pay about ${usd(p.yearlyCostUsd, 0)} a year.` : "Expect it to cost money on most nights."}</p>
    <p>It stays within ${usd(l.maxUsdPerHedge, 0)} per hedge, ${usd(l.maxDailyUsd, 0)} per day and ${usd(l.maxOpenUsd, 0)} open at once. ${practice() ? "No money moves in practice mode." : "This uses real money, and a hedge loses money if the price climbs back."}</p>
    <p>You can stop it at any time with Stop hedging.</p>
    ${buttons("Let it act on its own", "Keep asking me")}`, save, () => renderPermission({ ...state, permission: p }));
};

function editLimits(on) {
  const f = $("limitsForm");
  f.hidden = !on; $("limitsView").hidden = on;
  if (!on) return;
  for (const k of ["maxUsdPerHedge", "maxDailyUsd", "maxOpenUsd", "gapAlertThresholdPct"]) f.elements[k].value = state.limits[k];
  f.elements.hedgePct.value = state.permission.hedgePct;
  f.elements.nights.value = state.permission.nights;
  f.elements.maxUsdPerHedge.focus();
}
$("limitsCancel").onclick = () => editLimits(false);
$("limitsForm").onsubmit = (e) => { e.preventDefault(); act(async () => {
  const f = $("limitsForm").elements, n = (k) => Number(f[k].value);
  await api("/api/limits", { maxUsdPerHedge: n("maxUsdPerHedge"), maxDailyUsd: n("maxDailyUsd"), maxOpenUsd: n("maxOpenUsd"), gapAlertThresholdPct: n("gapAlertThresholdPct") });
  const nights = f.nights.value;
  if (n("hedgePct") !== state.permission.hedgePct || nights !== state.permission.nights) await api("/api/permission", { hedgePct: n("hedgePct"), nights });
  editLimits(false);
  say("Limits saved.");
  await refresh();
}); };

let resizeTimer;
window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => state && render(), 120); });

// What /wallet.js and /account.js build on. The first fills #walletSlot and #walletPanel.
window.gapguard = { api, say, ask, esc };

document.body.classList.add("boot");
setTimeout(() => document.body.classList.remove("boot"), 2200);
refresh().then(() => { if (session?.loading) setTimeout(refresh, 8000); });
loadReport();
setInterval(refresh, 20000);
