/*
 * Connects the user's own Solana wallet (Phantom, Solflare or Backpack) through the Wallet Standard,
 * which all three announce themselves with, so no wallet library is needed.
 *
 * This reads an address and its balance, and nothing else. It never touches a wallet's signing
 * features, and the server doesn't store the address or use it for hedging. A connected address is
 * only what the browser says it is: before it is ever trusted for anything, the user has to prove
 * it is theirs by signing a message.
 */
(() => {
  const MAINNET = "solana:mainnet";
  const STORAGE_KEY = "gapguard.wallet";
  const BALANCE_MAX_AGE_MS = 60_000;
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
    // Gap Guard has already let go of it, so a wallet that fails here changes nothing on this side.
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
    const now = JSON.stringify([current?.wallet.name, current?.address, waitingFor, balance?.sol, balance?.usdc, balance?.error]);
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
      el("p", { className: "prose" }, "Connect your own wallet to see its balance here. Gap Guard gets its address and looks up the balance on a public Solana server. It can't move anything, and it will never ask for your recovery phrase or private key."),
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
      el("p", { className: "small soft prose" }, "Gap Guard can only look at this wallet. It doesn't pay for hedges, and nothing here can move your money."),
      el("div", { className: "actions" }, el("button", { type: "button", className: "quiet", onclick: loadBalance }, "Update balance")),
    ].filter(Boolean);
  }

  function choose() {
    const rows = WALLETS.map(({ name, site }) => `<li class="plain"><div><b>${name}</b><div class="soft small">${found.has(name) ? "Found in this browser" : "Not found in this browser"}</div></div><div></div>
      <div class="right act">${found.has(name) ? `<button type="button" class="main" data-wallet="${name}">Connect</button>` : `<a href="${site}" target="_blank" rel="noreferrer">Get ${name}</a>`}</div></li>`).join("");
    const other = location.hostname === "localhost" ? "" : ` If it still doesn't show, open Gap Guard at <a href="http://localhost:${Number(location.port)}/">localhost:${Number(location.port)}</a> instead.`;
    page.ask(`<h2 id="dialogTitle">Connect your wallet</h2>
      <p>Your wallet asks you to approve. Gap Guard only gets your address, and looks up its balance on a public Solana server.</p>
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
    if (current && balance && Date.now() - balance.at > BALANCE_MAX_AGE_MS) void loadBalance();
  });

  /* ---------- start ---------- */

  render();
  // The two halves of the Wallet Standard handshake: wallets that load after us, and before us.
  const api = Object.freeze({ register });
  window.addEventListener("wallet-standard:register-wallet", (e) => e.detail(api));
  window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api }));
})();
