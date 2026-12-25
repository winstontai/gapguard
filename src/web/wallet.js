/*
 * Connects the user's own Solana wallet (Phantom, Solflare or Backpack) through the Wallet Standard,
 * which all three announce themselves with, so no wallet library is needed.
 *
 * While hedges are practice, this reads an address and its balance and nothing else. With real money on,
 * the wallet can also pay for hedges: the user proves it is theirs by signing a message, and then signs
 * each transaction the server prepares. The server records and sends them, never this page.
 */
(() => {
  const MAINNET = "solana:mainnet";
  const STORAGE_KEY = "gapguard.wallet";
  const BALANCE_MAX_AGE_MS = 60_000;
  const APPROVAL_POLL_MS = 1_500;
  const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const WALLETS = [
    { name: "Phantom", site: "https://phantom.com/download" },
    { name: "Solflare", site: "https://www.solflare.com/download/" },
    { name: "Backpack", site: "https://backpack.app/download" },
  ];

  const slot = document.getElementById("walletSlot");
  const panel = document.getElementById("walletPanel");
  const page = window.gapguard;
  if (!slot || !panel || !page) return;

  /** Wallets found in this browser, by name. */
  const found = new Map();
  /** The connected wallet: { wallet, address, stopListening }, or null. */
  let current = null;
  /** The name of the wallet we're waiting on, or null. */
  let waitingFor = null;
  let balance = null; // { sol, usdc, at } or { error, at }
  /** How hedges are paid for, from the server: { mode, verified, limited }. Null until it has answered. */
  let hedging = null;
  /** The approval request the wallet has already been shown. */
  let shownRequest = null;
  let signing = false;
  /** Tells this tab from another one that may be connected to a different account. */
  const pageId = crypto.randomUUID();
  /** Goes up whenever the user connects or disconnects, so an answer to an older request is dropped. */
  let attempt = 0;

  /* ---------- finding wallets ---------- */

  function register(...wallets) {
    for (const wallet of wallets) {
      const known = WALLETS.some((w) => w.name === wallet?.name);
      // Some wallets register once per blockchain under the same name. Only the Solana one counts.
      if (!known || !wallet.chains?.includes(MAINNET) || !wallet.features?.["standard:connect"] || found.has(wallet.name)) continue;
      found.set(wallet.name, wallet);
      if (!current && !waitingFor && remembered() === wallet.name) void connect(wallet.name, true);
    }
    return () => {};
  }

  /* ---------- connecting ---------- */

  // Storage can be blocked by the browser. The wallet then just isn't remembered.
  function remembered() { try { return localStorage.getItem(STORAGE_KEY); } catch { return null; } }
  function remember(name) {
    try { name ? localStorage.setItem(STORAGE_KEY, name) : localStorage.removeItem(STORAGE_KEY); } catch { /* not remembered */ }
  }

  function solanaAddress(accounts) {
    const account = (accounts ?? []).find((a) => a.chains?.some((c) => c.startsWith("solana:")) && ADDRESS.test(a.address));
    return account?.address ?? null;
  }

  /** Silent: pick up a connection the user already allowed, without opening the wallet. */
  async function connect(name, silent = false) {
    const wallet = found.get(name);
    if (!wallet) return;
    const mine = ++attempt;
    if (!silent) {
      waitingFor = name;
      render();
      page.say(`Approve the connection in ${name}. It only shares your address.`);
    }
    try {
      const out = await wallet.features["standard:connect"].connect(silent ? { silent: true } : undefined);
      if (mine !== attempt) return;
      const address = solanaAddress(out?.accounts ?? wallet.accounts);
      if (!address) {
        if (!silent) page.say(`${name} didn't share a Solana address. Check that it has a Solana account.`, false);
        return;
      }
      forget();
      current = { wallet, address, stopListening: listen(wallet) };
      remember(name);
      if (!silent) page.say(`${name} is connected.`);
      void loadBalance();
      void loadHedging();
    } catch {
      if (mine === attempt && !silent) page.say(`${name} wasn't connected. You can try again whenever you like.`, false);
    } finally {
      if (mine === attempt) waitingFor = null;
      render();
    }
  }

  /** Follows the user when they switch account, or disconnect, inside the wallet itself. */
  function listen(wallet) {
    return wallet.features["standard:events"]?.on("change", ({ accounts }) => {
      if (!accounts || current?.wallet !== wallet) return;
      const address = solanaAddress(accounts);
      if (address === current.address) return;
      if (!address) {
        // Leaves `attempt` alone: another wallet may be waiting for approval, and that still counts.
        forget();
        render();
        return page.say(`${wallet.name} is no longer connected.`);
      }
      current.address = address;
      balance = null;
      render();
      void loadBalance();
    });
  }

  function forget() {
    current?.stopListening?.();
    current = null;
    balance = null;
  }

  async function disconnect() {
    if (!current) return;
    const { wallet } = current;
    attempt++;
    waitingFor = null;
    forget();
    remember(null);
    render();
    page.say(`${wallet.name} is disconnected.`);
    // Afterbell has already let go of it, so a wallet that fails here changes nothing on this side.
    try { await wallet.features["standard:disconnect"]?.disconnect(); } catch { /* see above */ }
  }

  /* ---------- balance ---------- */

  async function loadBalance() {
    const address = current?.address;
    if (!address) return;
    let next;
    try {
      next = { ...(await page.api("/api/wallet/balance", { address })), at: Date.now() };
    } catch (err) {
      next = { error: err.message, at: Date.now() };
    }
    if (current?.address !== address) return;
    balance = next;
    render();
  }

  /* ---------- paying for hedges ---------- */

  const live = () => hedging !== null && hedging.mode !== "practice";
  const paysFrom = () => hedging?.verified?.address;
  const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes));
  const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  const account = () => current.wallet.accounts.find((a) => a.address === current.address);

  async function loadHedging() {
    try { hedging = await page.api("/api/wallet/hedging", {}); } catch { return; }
    render();
  }

  /** Runs something that may take a while and ends with a message, then shows where things stand. */
  async function run(work, done) {
    if (signing) return page.say("Finish what your wallet is asking first.", false);
    signing = true;
    try {
      const result = await work();
      page.say(typeof done === "function" ? done(result) : done);
    } catch (err) {
      page.say(err.message, false);
    } finally {
      signing = false;
      await loadHedging();
      void loadBalance();
    }
  }

  function prove() {
    const { wallet, address } = current;
    const feature = wallet.features["solana:signMessage"];
    if (!feature) return page.say(`${wallet.name} can't sign messages, so it can't be confirmed.`, false);
    void run(async () => {
      const { message } = await page.api("/api/wallet/prove/start", { address });
      page.say(`${wallet.name} asks you to sign a message. It is free and moves nothing.`);
      const [out] = await feature.signMessage({ account: account(), message: new TextEncoder().encode(message) })
        .catch(() => { throw new Error("You didn't sign the message, so the wallet wasn't confirmed."); });
      await page.api("/api/wallet/prove/finish", { signature: toBase64(out.signature), wallet: wallet.name });
    }, "This wallet is confirmed as yours.");
  }

  /** Asks the server whether something is waiting for the wallet, and puts it in front of the user. */
  async function checkApproval() {
    if (!live() || !current) return;
    let request;
    try { request = (await page.api("/api/wallet/approval", { address: current.address, page: pageId })).pending; } catch { return; }
    if (!request) return closeAsk();
    if (request.id === shownRequest) return;
    shownRequest = request.id;
    const { wallet } = current;
    const decline = () => page.api("/api/wallet/approval/decline", { id: request.id }).catch(() => {});
    openAsk(wallet.name, request, decline);
    const chain = MAINNET;
    try {
      const inputs = request.transactions.map((t) => ({ account: account(), chain, transaction: fromBase64(t.base64) }));
      const out = await wallet.features["solana:signTransaction"].signTransaction(...inputs);
      await page.api("/api/wallet/approval/answer", { id: request.id, signed: out.map((o) => toBase64(o.signedTransaction)) }).catch(() => {});
    } catch {
      await decline();
    } finally {
      closeAsk();
    }
  }

  const askDialog = el("dialog", { id: "walletAsk" });
  askDialog.setAttribute("aria-labelledby", "walletAskTitle");
  document.body.append(askDialog);

  function openAsk(name, request, decline) {
    const many = request.transactions.length > 1;
    askDialog.replaceChildren(
      el("h2", { id: "walletAskTitle" }, `Check ${name}`),
      el("p", {}, `${name} is asking you to approve ${many ? `${request.transactions.length} steps` : "this"}:`),
      el("ol", {}, ...request.transactions.map((t) => el("li", {}, t.text))),
      el("p", { className: "small soft" }, "Nothing is sent unless you approve. If your wallet shows something different, say no. You have about a minute."),
      el("div", { className: "choices" }, el("button", { type: "button", className: "quiet", onclick: () => { closeAsk(); void decline(); } }, "Don't approve")));
    askDialog.oncancel = () => void decline();
    if (!askDialog.open) askDialog.showModal();
  }
  function closeAsk() { if (askDialog.open) askDialog.close(); }

  /* ---------- the separate wallet ---------- */

  const usd = (n) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const hours = (n) => `${Math.floor(n)} hours`;
  const whole = (n) => `$${Math.ceil(n).toLocaleString("en-US")}`;

  /** The true worst case, in the place where the user decides. */
  const worstCase = (plan) => `If someone broke into Afterbell and stole its key, they could take up to ${whole(plan.atRiskUsd)} and ${plan.atRiskSol} SOL of this wallet's money at a time, and the same again whenever the limit refills, so in the end all of it. It refills about every ${hours(plan.refillHours)}, and the first two times can come close together. That key can't touch your own wallet. So only put in what you could stand to lose.`;

  async function setUpLimited() {
    let plan;
    try { plan = await page.api("/api/wallet/limited/plan", {}); } catch (err) { return page.say(err.message, false); }
    page.ask(`<h2 id="dialogTitle">Let Afterbell act on its own</h2>
      <p>Your own wallet always asks you, so it can't hedge while you're away. For that, Afterbell needs a separate wallet with some money in it. You own it, and you can cancel or empty it whenever you like. It will only work for ${page.esc(plan.stocks.join(", "))}. If you add another stock later, set it up again to include it.</p>
      <label>Biggest hedge it should handle, in dollars (one about every ${hours(plan.refillHours)})<input id="limitedHedge" type="number" min="10" max="1000" step="1" value="50" required></label>
      <label>USDC to move into it<input id="limitedUsdc" type="number" min="${Number(plan.suggestedUsdc)}" max="100000" step="1" value="${Number(plan.suggestedUsdc)}" required></label>
      <p class="small soft">A hedge needs about four times its size as security. You put that up once with the lender, Kamino, where it stays between hedges until you take it out. Setting up also moves ${Number(plan.sol)} SOL for network costs, more than half of which you can take back.</p>
      <p id="limitedWorst"><b>The worst that can happen</b><br><span></span></p>
      <p class="small soft">Solana itself enforces the limits. It counts them in blocks, so if Solana gets faster they refill sooner. The wallet runs on Swig, a program other people maintain and can update. If a setup stopped halfway, what is already in it counts. Your wallet asks you to approve twice.</p>
      <div class="choices"><button class="main" value="yes">Set it up</button><button class="quiet" value="" formnovalidate>Cancel</button></div>`, async () => {
      const [hedgeUsd, usdc] = [Number(size.value), Number(money.value)];
      await run(() => page.api("/api/wallet/limited/create", { hedgeUsd, usdc, stocks: plan.stocks }), "The separate wallet is ready.");
    });
    const size = document.getElementById("limitedHedge"), money = document.getElementById("limitedUsdc");
    const worst = document.querySelector("#limitedWorst span");
    worst.textContent = worstCase(plan);
    size.addEventListener("change", async () => {
      if (!size.checkValidity()) return;
      worst.textContent = "Working it out…";
      try {
        plan = await page.api("/api/wallet/limited/plan", { hedgeUsd: Number(size.value) });
        money.min = money.value = plan.suggestedUsdc;
        worst.textContent = worstCase(plan);
      } catch (err) { worst.textContent = err.message; }
    });
  }

  function moveMoney(wallet, into) {
    // Shown in whole cents, rounded down. Taking out all that is shown takes the rest with it.
    const total = wallet.usdc + (wallet.hedgeOpen ? 0 : wallet.securityUsd);
    const most = Math.floor(total * 100) / 100;
    page.ask(`<h2 id="dialogTitle">${into ? "Add money" : "Take money out"}</h2>
      <p>${into ? "Moves USDC from your own wallet to the separate wallet, and tops up its SOL for network costs if that has run low." : wallet.hedgeOpen
        ? `The separate wallet has ${usd(wallet.usdc)} USDC free. The security can come out once the open hedge is closed.`
        : `You can take out ${usd(total)} USDC. ${usd(wallet.securityUsd)} of it is security at Kamino. Taking more than ${usd(wallet.usdc)} takes all the security back first, so Afterbell can't hedge until you add it again, and your wallet asks twice.`}</p>
      <label>USDC<input id="moveUsdc" type="number" min="0.01" step="0.01" ${into ? "" : `max="${most}" value="${most}"`} required></label>
      <div class="choices"><button class="main" value="yes">${into ? "Add" : "Take out"}</button><button class="quiet" value="" formnovalidate>Cancel</button></div>`, async () => {
      const usdc = Number(field.value);
      if (into) return run(() => page.api("/api/wallet/limited/add", { usdc }), (r) => r.solStillLow
        ? "The money is in the separate wallet, but it is still low on SOL, because your own wallet has too little to spare. Put some SOL in your own wallet, then add money again."
        : "The money is in the separate wallet.");
      return run(() => page.api("/api/wallet/limited/take", { id: wallet.id, usdc: usdc >= most ? "all" : usdc }), "The money is back in your own wallet.");
    });
    const field = document.getElementById("moveUsdc");
  }

  function cancelLimited(unfinished = false) {
    if (unfinished) {
      return page.ask(`<h2 id="dialogTitle">Cancel the separate wallet?</h2>
      <p>Setting it up stops here. It stays yours, and any money in it stays there until you take it out.</p>
      <div class="choices"><button class="main" value="yes">Cancel it</button><button class="quiet" value="">Keep it</button></div>`,
      () => run(() => page.api("/api/wallet/limited/cancel", {}), "Cancelled."));
    }
    page.ask(`<h2 id="dialogTitle">Take away Afterbell's access?</h2>
      <p>Afterbell can no longer use the separate wallet. The money stays in it until you take it out, and an open hedge stays open until you close it and approve that in your wallet.</p>
      <div class="choices"><button class="main" value="yes">Take away access</button><button class="quiet" value="">Keep it</button></div>`,
      () => run(() => page.api("/api/wallet/limited/cancel", {}), "Afterbell can't use the separate wallet any more."));
  }

  /** Where the money is, for the day Afterbell itself is gone. Both are public. */
  function addresses(w) {
    const text = `Afterbell separate wallet\nWallet address: ${w.address}\nSwig config address: ${w.configAddress}\nOwner: ${w.ownerAddress}`;
    return [
      el("p", { className: "small soft prose" }, "Keep these two addresses somewhere safe. If Afterbell is ever gone, they and your own wallet are what you need to reach the money, with other software that supports Swig."),
      el("p", { className: "small", style: "overflow-wrap:anywhere" }, `Wallet: ${w.address}`, el("br"), `Swig config: ${w.configAddress}`),
      el("div", { className: "actions" }, el("button", {
        type: "button", className: "quiet",
        onclick: () => navigator.clipboard.writeText(text).then(() => page.say("Copied."), () => page.say("Your browser didn't allow copying. Select the addresses instead.", false)),
      }, "Copy the addresses")),
    ];
  }

  /** What the connected wallet does for hedges, with real money on. */
  function hedgingView() {
    const button = (text, onclick, main = false) => el("button", { type: "button", className: main ? "main" : "quiet", onclick }, text);
    const p = (text, small = false) => el("p", { className: small ? "small soft prose" : "prose" }, text);
    const mine = paysFrom() === current.address;
    if (!mine) {
      return [
        p(paysFrom() ? `Hedges are paid from ${short(paysFrom())}, which isn't the account connected here. Switch to it in ${current.wallet.name}, or use this one instead.` : "This wallet can pay for your hedges. First confirm that it is yours by signing a message. That is free and moves nothing."),
        el("div", { className: "actions" }, button(paysFrom() ? "Use this wallet instead" : "Use it for hedges", prove, true)),
      ];
    }
    const active = hedging.limited.find((w) => w.status === "active");
    const out = [];
    const holds = (w) => `${usd(w.usdc)} USDC and ${w.sol.toFixed(3)} SOL of yours, plus ${usd(w.securityUsd)} as security at Kamino`;
    for (const w of hedging.limited) {
      const on = w.status === "active", unfinished = w.status === "creating";
      const dollars = w.usdc + (w.hedgeOpen ? 0 : w.securityUsd) >= 0.01;
      const takeOut = () => dollars ? moveMoney(w, false) : run(() => page.api("/api/wallet/limited/take", { id: w.id, usdc: "all" }), "The SOL is back in your own wallet.");
      const elsewhere = w.ownerAddress !== current.address;
      out.push(
        el("h4", {}, on ? "Separate wallet" : unfinished ? "Separate wallet, not finished" : "Separate wallet, access taken away"),
        p(on
          ? `Afterbell hedges ${w.stocks.join(", ")} from this wallet on its own, up to about ${whole(w.hedgeUsd)} every ${hours(hedging.refillHours)}. It holds ${usd(w.usdc)} USDC, plus ${usd(w.securityUsd)} as security at Kamino.`
          : unfinished ? `Setting it up stopped halfway, so Afterbell can't use it yet. It holds ${holds(w)}.`
          : `Afterbell can't use it any more. It still holds ${holds(w)}.`),
        elsewhere ? p(`It belongs to ${short(w.ownerAddress)}. Connect that wallet and use it for hedges to ${unfinished ? "finish this one, or to " : ""}take the money out.`) : null,
        w.paused ? p(`Paused. ${w.paused.text}. An open hedge is still closed as usual.`) : null,
        w.lowOnSol ? p("It is low on SOL, which pays the network. Without it an open hedge might not be closed. Add money, even just 1 USDC, and the SOL is topped up from your wallet too.") : null,
        el("div", { className: "actions" },
          on ? button("Add money", () => moveMoney(w, true)) : null,
          w.paused?.canGoOn ? button("Let it go on", () => run(() => page.api("/api/wallet/limited/resume", {}), "Afterbell may hedge from the separate wallet again."), true) : null,
          unfinished && !elsewhere && hedging.separateAvailable ? button("Finish setting it up", setUpLimited, true) : null,
          !elsewhere && (dollars || (!on && w.sol >= 0.002)) ? button("Take money out", takeOut, !on && !unfinished) : null,
          unfinished ? button("Cancel it", () => cancelLimited(true)) : null,
          on ? button("Take away access", () => cancelLimited()) : null),
        ...addresses(w));
    }
    if (!active) {
      const started = hedging.limited.some((w) => w.status === "creating");
      out.unshift(
        p(`${current.wallet.name} pays for your hedges and asks you each time: once to open one, and once more to close it.`),
        p("A hedge stays open until you approve closing it. Keep this page open around the market's opening so your wallet can ask.", true),
        hedging.separateAvailable ? null : p("Afterbell can't act on its own with real money yet. That needs a separate wallet, which is still being tested.", true));
      out.push(el("div", { className: "actions" }, hedging.separateAvailable && !started ? button("Let it act while I'm away", setUpLimited) : null, button("Stop using this wallet", () =>
        run(() => page.api("/api/wallet/forget", {}), "This wallet no longer pays for hedges."))));
    }
    return out.filter(Boolean);
  }

  /* ---------- drawing ---------- */

  const short = (address) => `${address.slice(0, 4)}…${address.slice(-4)}`;
  const amount = (n, digits) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: digits });

  /** Builds elements instead of HTML text, because names, icons and addresses come from outside. */
  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter((c) => c !== null));
    return node;
  }

  function icon(wallet) {
    if (!/^data:image\/(svg\+xml|png|webp|gif|jpeg)[;,]/.test(wallet?.icon ?? "")) return null;
    const img = el("img", { src: wallet.icon, alt: "", width: 20, height: 20 });
    img.style.cssText = "vertical-align:-4px;margin-right:8px;border-radius:5px";
    return img;
  }

  let drawn = "";
  function render() {
    // Redrawing would take the keyboard focus off a button, so only do it when something changed.
    const now = JSON.stringify([current?.wallet.name, current?.address, waitingFor, balance?.sol, balance?.usdc, balance?.error, hedging]);
    if (now === drawn) return;
    drawn = now;
    const inSlot = slot.contains(document.activeElement);

    const label = waitingFor ? `Waiting for ${waitingFor}…` : current ? short(current.address) : "Connect wallet";
    const button = el("button", { type: "button", className: "quiet", onclick: () => (current && !waitingFor ? showPanel() : choose()) }, label);
    button.style.whiteSpace = "nowrap";
    if (current && !waitingFor) {
      button.prepend(icon(current.wallet) ?? "");
      button.setAttribute("aria-label", `${current.wallet.name} wallet ${short(current.address)}, see details`);
    }
    slot.replaceChildren(button);
    slot.hidden = false;
    if (inSlot) button.focus();

    panel.replaceChildren(...(current ? connectedView() : emptyView()));
    panel.hidden = false;
  }

  /** Goes to the details, wherever the page has put them. */
  function showPanel() {
    const view = panel.closest("[data-view]")?.dataset.view;
    if (view) location.hash = `#${view}`;
    setTimeout(() => panel.scrollIntoView({ block: "center" }), 0);
  }

  function emptyView() {
    return [
      el("p", { className: "prose" }, "Connect your own wallet to see its balance here. Afterbell gets its address and looks up the balance on a public Solana server. Connecting lets it move nothing, and it will never ask for your recovery phrase or private key."),
      el("div", { className: "actions" },
        el("button", { type: "button", className: "main", onclick: choose }, waitingFor ? `Waiting for ${waitingFor}…` : "Connect wallet")),
    ];
  }

  function connectedView() {
    const { wallet, address } = current;
    const full = el("div", { className: "soft small" }, address);
    full.style.overflowWrap = "anywhere";
    const holds = !balance ? "Loading balance…"
      : balance.error ? el("span", { className: "loss" }, "Balance unavailable")
      : el("span", {}, el("b", {}, `${amount(balance.usdc, 2)} USDC`), el("div", { className: "soft small" }, `${amount(balance.sol, 4)} SOL`));
    return [
      el("ul", { className: "list" },
        el("li", { className: "plain" },
          el("div", {}, icon(wallet), el("b", {}, wallet.name), full),
          el("div", { className: "right" }, holds),
          el("div", { className: "right act" }, el("button", { type: "button", className: "quiet", onclick: disconnect }, "Disconnect")))),
      balance?.error ? el("p", { className: "small loss prose" }, balance.error) : null,
      ...(live() ? hedgingView() : [el("p", { className: "small soft prose" }, "Hedges are practice for now, so this wallet doesn't pay for them. Afterbell can only look at it.")]),
      el("div", { className: "actions" }, el("button", { type: "button", className: "quiet", onclick: loadBalance }, "Update balance")),
    ].filter(Boolean);
  }

  function choose() {
    const rows = WALLETS.map(({ name, site }) => `<li class="plain"><div><b>${name}</b><div class="soft small">${found.has(name) ? "Found in this browser" : "Not found in this browser"}</div></div><div></div>
      <div class="right act">${found.has(name) ? `<button type="button" class="main" data-wallet="${name}">Connect</button>` : `<a href="${site}" target="_blank" rel="noreferrer">Get ${name}</a>`}</div></li>`).join("");
    const other = location.hostname === "localhost" ? "" : ` If it still doesn't show, open Afterbell at <a href="http://localhost:${Number(location.port)}/">localhost:${Number(location.port)}</a> instead.`;
    page.ask(`<h2 id="dialogTitle">Connect your wallet</h2>
      <p>Your wallet asks you to approve. Afterbell only gets your address, and looks up its balance on a public Solana server.</p>
      <ul class="list" style="margin-top:16px">${rows}</ul>
      ${found.size === WALLETS.length ? "" : `<p class="small soft">Just installed one? Reload this page.${other}</p>`}
      <p class="small soft">Never type your recovery phrase or private key into any website, including this one.</p>
      <div class="choices"><button class="quiet" value="">Cancel</button></div>`, () => {});
  }

  document.addEventListener("click", (e) => {
    const picked = e.target.closest?.("dialog [data-wallet]");
    if (!picked) return;
    picked.closest("dialog").close();
    void connect(picked.dataset.wallet);
  });

  window.addEventListener("gapguard:state", () => {
    if (current && balance && Date.now() - balance.at > BALANCE_MAX_AGE_MS) { void loadBalance(); void loadHedging(); }
  });

  /* ---------- start ---------- */

  render();
  void loadHedging();
  setInterval(checkApproval, APPROVAL_POLL_MS);
  // The two halves of the Wallet Standard handshake: wallets that load after us, and before us.
  const api = Object.freeze({ register });
  window.addEventListener("wallet-standard:register-wallet", (e) => e.detail(api));
  window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api }));
})();
