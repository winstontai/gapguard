/*
 * Alerts, and where people sign in, the account: password, two-factor sign-in, Telegram and signing out.
 * Without a sign-in there is no account, so that half stays hidden.
 */
(() => {
  const page = window.gapguard;
  const $ = (id) => document.getElementById(id);
  const { api, say, esc } = page;
  const dialog = $("accountDialog"), confirmBox = $("confirmDialog");
  let account = null;

  /* ---------- typing the password again ---------- */

  /** Asks for the password before something sensitive. True once it was right, false if the user gave up. */
  page.confirmPassword = (needsCode) => new Promise((resolve) => {
    confirmBox.innerHTML = `<form>
      <h2 id="confirmTitle">Enter your password</h2>
      <p class="soft">This spends real money, gives Afterbell more room to act or affects your account, so it checks that it's you.</p>
      <label>Password<input name="password" type="password" autocomplete="current-password" required autofocus /></label>
      ${needsCode ? `<label>Code from your authenticator app<input name="code" autocomplete="one-time-code" required /></label>` : ""}
      <p class="loss" role="alert" hidden></p>
      <div class="choices"><button class="main">Continue</button><button type="button" class="quiet" data-cancel>Cancel</button></div></form>`;
    const form = confirmBox.firstElementChild, error = form.querySelector("[role=alert]");
    let ok = false;
    form.querySelector("[data-cancel]").onclick = () => confirmBox.close();
    form.onsubmit = async (e) => {
      e.preventDefault();
      error.hidden = true;
      try {
        await api("/api/auth/confirm", { password: form.elements.password.value, code: form.elements.code?.value });
        ok = true;
        confirmBox.close();
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      }
    };
    confirmBox.onclose = () => { confirmBox.innerHTML = ""; resolve(ok); };
    confirmBox.showModal();
  });

  /* ---------- the account ---------- */

  const row = (title, text, action = "") => `<li class="plain"><div><b>${title}</b><div class="soft small">${text}</div></div><div></div><div class="act">${action}</div></li>`;

  function render() {
    const test = `<button data-do="telegramTest">Send a test</button>`;
    const reached = account.telegramWorks ? "Alerts also go to your Telegram. A test message arrived." : "Alerts also go to your Telegram. Send a test to check that they arrive. Real hedges can't open before that.";
    const telegram = {
      linked: row("Telegram", reached, `${test} <button data-do="telegramOff">Unlink</button>`),
      fixed: row("Telegram", reached, test),
      missing: row("Telegram", "Not set up. Real hedges can't open without it, because a warning has to reach you. The steps are in docs/operations.md."),
      available: row("Telegram", "Get alerts on your phone, and answer them there.", `<button data-do="telegram">Link Telegram</button>`),
    }[account.telegram] ?? "";
    dialog.innerHTML = `<div class="head"><h2 id="accountTitle">Your account</h2><button class="quiet" data-do="close">Close</button></div>
      <p class="soft">${esc(account.email)}</p>
      <ul class="list" style="margin-top:14px">
        ${row("Two-factor sign-in", account.twoFactor ? "On. Signing in needs a code from your phone." : "Off. Turn it on so a stolen password isn't enough.", account.twoFactor ? `<button data-do="twoFactorOff">Turn off</button>` : `<button data-do="twoFactor">Turn on</button>`)}
        ${telegram}
        ${row("Password", `Changing it signs you out everywhere else${account.hosted && account.telegram === "linked" ? " and unlinks Telegram" : ""}.`, `<button data-do="password">Change</button>`)}
      </ul>
      <div class="choices"><button data-do="signOut">Sign out</button>${account.owner ? "" : `<button class="stop" data-do="remove">Delete account</button>`}</div>`;
  }

  const step = (html) => { dialog.innerHTML = `<form>${html}</form>`; return dialog.firstElementChild; };
  const back = `<button type="button" class="quiet" data-do="back">Back</button>`;

  async function reload() {
    account = (await api("/api/state")).account;
    render();
  }

  const actions = {
    close: () => dialog.close(),
    back: render,
    async signOut() { await api("/api/auth/logout", {}); location.replace("/login"); },
    password() {
      step(`<h2>Change your password</h2><label>New password (at least 12 characters)<input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="200" required autofocus /></label>
        <div class="choices"><button class="main">Save password</button>${back}</div>`).onsubmit = submit(async (f) => {
        await api("/api/account/password", { password: f.password.value });
        say(`Password changed. Other devices were signed out${account.hosted ? ", and Telegram was unlinked" : ""}.`);
        await reload();
      });
    },
    async twoFactor() {
      const { key, uri } = await api("/api/account/two-factor/start", {});
      step(`<h2>Turn on two-factor sign-in</h2>
        <p>In an authenticator app, such as Google Authenticator or 1Password, add an account and choose to enter a setup key.</p>
        <p>Setup key:<br /><code style="font-size:16px;overflow-wrap:anywhere">${esc(key.match(/.{1,4}/g).join(" "))}</code></p>
        <p class="small"><a href="${esc(uri)}">Open in an app on this device</a></p>
        <label>Then enter the 6-digit code it shows<input name="code" inputmode="numeric" autocomplete="one-time-code" required /></label>
        <div class="choices"><button class="main">Turn on</button>${back}</div>`).onsubmit = submit(async (f) => {
        const { recoveryCodes } = await api("/api/account/two-factor/finish", { code: f.code.value });
        account.twoFactor = true;
        dialog.innerHTML = `<h2>Save your recovery codes</h2>
          <p>Two-factor sign-in is on. If you lose your phone, each of these gets you in once. Keep them somewhere safe, because they aren't shown again.</p>
          <p><code style="font-size:16px;line-height:1.9">${recoveryCodes.map(esc).join("<br />")}</code></p>
          <div class="choices"><button class="main" data-do="back">I've saved them</button></div>`;
      });
    },
    async twoFactorOff() { await api("/api/account/two-factor/stop", {}); say("Two-factor sign-in is off."); await reload(); },
    async telegram() {
      const { bot, code } = await api("/api/account/telegram", {});
      dialog.innerHTML = `<h2>Link Telegram</h2>
        <p>Open <a href="https://t.me/${encodeURIComponent(bot)}?start=${encodeURIComponent(code)}" target="_blank" rel="noopener">@${esc(bot)}</a> and press Start. Or send it this message within 15 minutes:</p>
        <p><code style="overflow-wrap:anywhere">/start ${esc(code)}</code></p>
        <p class="soft small">Whoever has this message can control hedging on your account, so don't share it.</p>
        <div class="choices"><button class="main" data-do="reload">Done</button></div>`;
    },
    reload,
    async telegramTest() { await api("/api/account/telegram/test", {}); say("Sent. Check that it arrived on your phone."); await reload(); },
    async telegramOff() { await api("/api/account/telegram/remove", {}); await reload(); },
    remove() {
      step(`<h2>Delete your account?</h2>
        <p>This removes your stocks, limits, hedge history and broker connections from the app at once. It can't be undone. Backups keep a copy until newer ones replace it, normally within two weeks.</p>
        <label>Type your email to confirm<input name="email" autocomplete="off" required autofocus /></label>
        <div class="choices"><button class="stop">Delete account</button>${back}</div>`).onsubmit = submit(async (f) => {
        if (f.email.value.trim().toLowerCase() !== account.email) throw new Error("That isn't this account's email.");
        await api("/api/account/delete", {});
        location.replace("/login");
      });
    },
  };

  const attempt = (fn) => fn().catch((err) => say(err.message, false));
  const submit = (fn) => (e) => { e.preventDefault(); void attempt(() => fn(e.target.elements)); };
  dialog.addEventListener("click", (e) => {
    const name = e.target.closest("[data-do]")?.dataset.do;
    if (name) void attempt(async () => actions[name]());
  });
  $("accountBtn").onclick = () => { render(); dialog.showModal(); };

  /* ---------- alerts ---------- */

  async function loadAlerts() {
    const alerts = await api("/api/alerts");
    $("alerts").innerHTML = alerts.length === 0 ? `<p class="soft">Nothing yet. When a stock moves past your limit while the market is closed, it shows here.</p>`
      : `<ul class="list">${alerts.map((a) => `<li><div style="white-space:pre-line">${esc(a.text)}</div><div class="soft small">${esc(new Date(a.ts).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }))}</div></li>`).join("")}</ul>`;
  }
  $("alertsBox").ontoggle = () => { if ($("alertsBox").open) loadAlerts().catch((err) => { $("alerts").textContent = err.message; }); };

  window.addEventListener("gapguard:state", (e) => {
    account = e.detail.account ?? null;
    $("accountBtn").hidden = !account;
    if ($("alertsBox").open) loadAlerts().catch(() => {});
  });
})();
