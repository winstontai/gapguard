# Afterbell

Formerly called Gap Guard. The repository, commands and file names still say `gapguard`.

A weekend/overnight gap-risk guard for a **real** stock portfolio, built for the
[Stocklana hackathon](https://hackathons.solana.com/hackathons/stocklana).

Your broker is only open ~6.5 hours a day, Monday-Friday. The rest of the time (nights, weekends,
holidays) your real positions sit there exposed, with no way to react until the market reopens.
[xStocks](https://docs.xstocks.fi/docs) are tokenized US equities on Solana, 1:1 backed and trading
24/7. They don't have that problem: price discovery for AAPL, TSLA, NVDA and the rest keeps happening
around the clock.

Afterbell turns that into a tool:
- You tell it what you actually hold.
- It watches the matching xStock drift from the real market's last close while your broker is dark,
  and alerts you past a threshold.
- It hedges with a **real on-chain short**: borrow the xStock from Kamino, sell it.
- After the open, it reconciles what really happened: how far the stock gapped, what your position
  moved while you couldn't act, how well the 24/7 market called the open, and what the hedge was
  worth.

It runs as a **local dashboard**, a **Telegram bot**, or both — Telegram is optional, so you can try
the whole thing with no accounts and no money.

## Quickstart

```bash
npm install && cp .env.example .env
npm run dev                # dashboard on http://127.0.0.1:8788
```

Needs Node 22.12 or newer. That's the whole setup. No account, no key, no money: dry-run mode uses live xStock and stock prices
and simulates hedges. From there:

```bash
npm run backtest           # score the core claim against real historical gaps
npm test                   # unit tests and the whole app against stand-in services, no network needed
npm run fork:e2e           # the real hedge path on a local mainnet fork, with fake funds
```

## For more than one person

On your own computer Afterbell has one user and no sign-in, and only that computer can open it. Set `HOSTED=true` and
it becomes a site with accounts: each person has their own stocks, limits, broker connections, hedges and alerts, and
hedges are always simulated. `REQUIRE_SIGN_IN=true` adds a password to a one-person copy, and `mainnet-live` won't start
without it ([how to set the first one](docs/operations.md#asking-for-a-password)). [docs/hosting.md](docs/hosting.md) has the Docker setup, backups and admin commands.

Running it for real, health checks, logs, backups and what to do when something breaks:
[docs/operations.md](docs/operations.md).

## Does the tape actually predict the open?

`npm run backtest` scores the core claim. For every close → open window it compares how far the
xStock moved while the market was shut against how far the stock actually gapped, in percentage
points. The baseline is assuming no gap at all — which is what you're stuck with when your broker
is closed.

252 windows across 3 months (to 24 Dec 2026):

| Ticker | Windows | Mean abs error | Baseline | Direction called |
| --- | --- | --- | --- | --- |
| SPY | 63 | 0.45pp | 0.56pp | 40/56 (71%) |
| QQQ | 63 | 0.59pp | 0.98pp | 51/61 (84%) |
| NVDA | 63 | 1.31pp | 2.68pp | 51/60 (85%) |
| TSLA | 63 | 1.51pp | 1.67pp | 49/61 (80%) |
| **All** | **252** | **0.97pp** | **1.47pp** | **191/238 (80%)** |

Read honestly:
- **Direction is the real signal.** 80% of the time the tape called which way the stock would open.
- **The size is only roughly right.** The usual miss is still two thirds of the gap itself, so sizing a hedge off the raw
  predicted move is a bad idea.
- **TSLA is the weakest.** It beat the baseline only slightly here, and in the three months to Sept 2026 it did worse than
  assuming no gap (1.22pp against 1.06pp). TSLAx's thinner off-hours liquidity overshoots.
- **xStocks carry a small persistent premium** to the underlying (SPYx +0.67%, QQQx +0.26% on
  average). That's why the report measures move-vs-move rather than comparing price levels, which
  would silently bake the premium into every "error".

## Status

Implemented and verified against live data:
- **Live xStock pricing** via Jupiter Price API v3.
- **Real-market prices and official daily open/close** via Yahoo Finance's chart endpoint (free,
  no key).
- **NYSE market clock** with an algorithmic holiday calendar.
- **Gap per holding and a background monitor.** It records a price snapshot every poll and sends one
  alert per ticker per closed session.
- **Close → open reconciliation** (`/report`, also pushed automatically once the official open
  prints). If the monitor wasn't running for that window, it backfills the tape once from DEX
  history, so the report works without days of prior uptime.
- **Real shorts on Kamino** in `mainnet-live` (see "How a hedge works").
- **Local dashboard** on `http://127.0.0.1:8788` with the same state and actions as the bot. The first visit opens on an
  introduction (`/welcome`), until you press **Open Afterbell** or add a stock.
- **Risk limits**: per-hedge cap, daily cap, cap on all open hedges, minimum interval, `/pause`, and an LTV ceiling.

### Verified end to end on a mainnet fork

The whole hedge cycle has been run against a local [surfpool](https://github.com/solana-foundation/surfpool)
fork of mainnet — real Kamino and Jupiter programs, real signed transactions, fake funds. Reproduce
it with `npm run fork:e2e` (see "Testing without money"). A $50 QQQ short:

| Step | Result |
| --- | --- |
| `/hedge QQQ 50` | Deposited $207.50 USDC collateral, borrowed 0.0698 QQQx, sold it on Jupiter. LTV landed on exactly 40.0%, debt $83.06 (= $50 × the 1.66 borrow factor). 2 transactions. |
| `/unwind QQQ all` | Bought the xStock back, repaid Kamino, withdrew all collateral. 3 transactions. |
| Round trip | USDC $500 → $498.31 with 0.0023 QQQx (~$1.66) of buyback dust left over, so about $0.03 in fees, price impact and interest. |
| SOL | 5.0 → 4.966 for first-time account rent, refunded to 4.990 when the accounts closed. |

That run covered the first-time Kamino account setup, which is the path a plain mainnet simulation
can't reach. What a fork can't prove: real fills at real depth, and oracle behaviour on a real
weekend.

`npm run fork:safety` was run the same way on 24 Dec 2026 with a $50 QQQ short. The process was killed
right after the borrow, and again right after the buyback on the way out; both were finished on
recovery. Borrowing up to Kamino's limit then took the loan to 79.7% LTV against a 90% liquidation
line, and the first liquidation alert fired. The urgent (10%) alert is covered by unit tests only.
Swaps in that script use ordinary liquidity pools, because market makers that re-quote every slot
reject a frozen fork.

## Dashboard

```bash
npm run dev          # then open http://127.0.0.1:8788
```

Everything is on one page, and it refreshes every 20 seconds.
- **The ring** shows what your stocks have done since the close. Each segment is a holding, and the thin line
  around it fills up as the open gets closer.
- **Your stocks** lists each holding with its move and whether it is hedged.
- **What Afterbell is doing** shows the current step, any hedge waiting for your answer, open hedges and the
  latest actions and who decided each one.
- **Hedge history** has every hedge with its profit or loss before fees, next to how far the stock itself moved.
  Practice and real results are never added together.
- **The side panel** has the wallet and broker connections, what Afterbell may do on its own, and your limits.
  "Manage stocks and accounts" opens the details.
- **Alerts** keeps the messages Afterbell sent you, whether or not you use Telegram.
- **Stop hedging** is always in the header. The strip at the very top says whether hedges are practice or real money.

To see every state with sample data, run `npm run preview:ui` and open
http://127.0.0.1:8790/?scene=ask (also `results`, `planned`, `auto`, `open`, `empty`, `paused`, `failed` and `real`).

The server binds to loopback only, and action routes additionally require a loopback client, because
in `mainnet-live` those buttons sign transactions. Refusals from the risk limits surface in the UI
exactly as they do in Telegram (e.g. asking for a $150 short against a $100 per-hedge cap).

## How a hedge works

**Opening a short** (`/hedge QQQ 50`):
1. Checks spending caps, the kill switch, and that Kamino will lend the xStock. As of Sept 2026 that's
   SPYx, QQQx, NVDAx, and TSLAx. AAPLx and the others are collateral-only, so hedge those holdings
   through SPY or QQQ.
2. Sizes USDC collateral so the loan sits at `HEDGE_TARGET_LTV` after the borrow, including Kamino's
   borrow factor. Refuses anything that would open above 60% LTV.
3. Deposits any collateral shortfall and borrows the xStock, in one transaction.
4. Sells the borrowed xStock for USDC through Jupiter. If this leg fails you're flat, not short
   (the wallet holds what it borrowed), and `/unwind <TICKER> all` repays it.

**Closing a short** (`/unwind QQQ all`, or a USD amount):
1. Buys the xStock back through Jupiter. It adds 0.5% for accrued interest and subtracts anything
   already in the wallet.
2. Repays Kamino.
3. On a full close with no other debt, withdraws all USDC collateral.

**If it's interrupted** (crash, power loss, dropped RPC), nothing is lost track of. The hedge is
recorded before anything is signed, and each transaction's signature is saved before it is sent. On
restart, and every poll after that, Afterbell looks up what really landed and then:

| Where it stopped | What happens |
| --- | --- |
| Nothing landed | Marked failed. No funds moved, and nothing is sent. |
| Borrowed, not sold, under 15 minutes ago | The sale is finished, so the short you asked for is open. |
| Borrowed, not sold, longer ago | Left alone, with an alert that you are not hedged. `/unwind <TICKER> all` repays it. |
| Bought back, not repaid | The repay, and the collateral withdrawal on a full close, are finished. |
| Sent, result not known yet | Waits until it lands or can no longer land. New hedges are refused meanwhile. |

You get a message either way. While `/pause` is on, recovery signs nothing. Once it is
known what landed, it ends the hedge and says what is left, so you can close it yourself.

**Liquidation alerts.** In `mainnet-live` the loan is checked every poll, day and night. You're
alerted when a further 25% rise in the shorted xStock would liquidate it, and again, repeating every
30 minutes, at 10%. Debt is valued at the higher of Kamino's price and the live one, because Kamino's
can stand still over a weekend and then catch up at the open. You're also told if the check itself
keeps failing. Change the lines with `LIQUIDATION_WARN_BUFFER_PCT` and `LIQUIDATION_URGENT_BUFFER_PCT`.
Afterbell only alerts: it never closes a short or adds collateral by itself.

Dry-run modes record the same trades at the live price without signing. `/report`'s P&L math is
identical in both modes.

## What a hedge needs

You don't need any money to try Afterbell: dry-run mode uses live prices without signing, and
`npm run fork:e2e` exercises the real hedge path with fake funds. The numbers below only matter for
`mainnet-live` with real money.

Kamino weights xStock debt by a borrow factor, so collateral is several times the short's size.
These are live values from Sept 2026, at the default 40% target LTV:

| Short on | Borrow factor | USDC collateral for a $50 short |
| --- | --- | --- |
| SPY, QQQ | 1.66 | $207.50 |
| NVDA, TSLA | 2.25 | $281.25 |

Also keep:
- **~0.04 SOL** for first-time account rent (mostly refunded when the position closes), plus fees.
- **Spare USDC**, about 20% of the short's size, beyond the collateral. If the stock rises, the
  buyback costs more than the sale brought in, and the collateral stays locked until the loan is
  repaid.

`/wallet`, or the dashboard header, shows the address and balances.

## Connecting a brokerage account

Afterbell can read your real holdings instead of having you type them in. Use the buttons under
**Brokerage accounts** on the dashboard. Afterbell never sees your broker password.

**Moomoo** connects directly through [moomoo's web API](https://open.moomoo.com/api/overview/), with no key and
no extra program. It covers every moomoo entity, including Malaysia. Press **Connect Moomoo**, sign in on
moomoo's page and allow only reading (`trade:read`). A sign-in that could place orders is refused. If Afterbell
is off for two weeks, sign in again.

**Interactive Brokers and [every other broker SnapTrade reads](https://support.snaptrade.com/brokerages)** connect
through [SnapTrade](https://snaptrade.com/personal):

1. Create a Personal account at [dashboard.snaptrade.com](https://dashboard.snaptrade.com/home) and turn on
   two-factor authentication. It's free for your own accounts.
2. Create a key on the [API Key page](https://dashboard.snaptrade.com/api-key). Put it in `.env` as
   `SNAPTRADE_CLIENT_ID` and `SNAPTRADE_CONSUMER_KEY`, then restart Afterbell.
3. For Interactive Brokers, sign in to its website first and turn on SnapTrade under Performance & Reports >
   Third-Party Reports. Holdings arrive 1 to 3 days later, and after that are up to a business day old.
4. Press **Connect Interactive Brokers** or **Connect another broker**.

SnapTrade also offers Moomoo, for US and Canadian accounts only. Use one route, or the shares count twice.

- **Read-only.** SnapTrade connections are requested as `read`, and neither client has a call that places a trade.
- **What's loaded.** Long positions in the supported tickers. Everything else in the account except cash is
  listed under "Not protected" with the reason, so a gap in coverage is visible.
- **When.** At startup, every `BROKERAGE_SYNC_MINUTES` (default 60), and on **Sync now**. How fresh the data
  is depends on the broker, so each account shows its own "as of" time.
- **If a read fails**, the last known holdings stay in place and the dashboard says so.
- **Disconnecting** Moomoo is a button on the dashboard. Other brokers are disconnected in the SnapTrade
  dashboard, and their holdings disappear here at the next sync, except after the last one (see below).
- **If the broker's list comes back without an account**, that can be a fault on their side, so its last known
  holdings stay. The account is marked as possibly out of date, you get one alert, automatic protection asks before
  acting on it, and a **Remove** button appears. A SnapTrade account goes by itself only when its connection was deleted
  while others are still listed, and you get an alert with the shares that are no longer watched. If the same account
  comes back under a new id in the same connection, its shares count twice until you remove the old one, and the alert
  says so. If you connect it again, the old holdings stay until the new connection has loaded. If you disconnect your
  last broker there, press **Remove** here.
- **If an account that held stocks suddenly reports none**, the last known holdings stay, marked as possibly out of date,
  until a report at least 30 minutes newer says the same. Then they are dropped and you get an alert.
- **Where the moomoo sign-in is kept:** encrypted in the database. The key is in `data/secret.key`, readable only by
  your user account and gitignored, so a copy of the database alone gives nothing away.
- **With accounts on,** everyone can connect their own moomoo. A SnapTrade Personal key reaches its owner's accounts, so
  only the owner can use it. A Commercial key (`SNAPTRADE_PLAN=commercial`) gives each person separate connections.

## Automatic protection

Afterbell can hedge part of your holdings through the hours your broker is closed. You choose how much to trust it:

| Permission | What happens |
| --- | --- |
| Approve (default) | It asks before a risky night and waits for your yes. |
| Auto | It opens the hedge by itself, within your limits. |
| Off | Alerts only. |

**It only works in simulation.** In `mainnet-live` it does nothing, whatever the setting says.

- **Which nights.** Before each close it forecasts the size of the coming gap from the stock's recent moves. It acts when
  that is in the top fifth of the past year, or every night if you choose so.
- **Company results** make a night risky however calm the prices were. NVIDIA's dates come from its investor calendar. Tesla's can't
  be read by a program, so they are estimated from last year's SEC filing and marked as not confirmed. When a date is
  missing or a source is down, the stock says so instead of showing a usual night.
- **When.** It asks up to 5 hours before the close, so you don't have to be awake for it. The hedge opens from 10 minutes
  before the close. After a close it can still open for 2 hours, then never: it doesn't chase a fall.
- **How much.** `hedgePct` of the holding's value (default 50%), then cut to the per-hedge, daily and open-hedge limits.
  When a limit can't cover everything, the holding with the most dollars at risk goes first.
- **What it costs** is on every question, and the cost of a year at your settings is shown with your limits.
- **One yes covers the round trip.** The hedge closes by itself when the market reopens, or at the next start if
  the app was off. Hedges you opened by hand are left alone.
- **A yes is checked again at the close.** The amount can be lower than the one shown, never higher. Until it opens you
  can take the yes back. A no is final for that night.
- **Even on Auto, it asks** when the token is over 2% away from the stock at the close (news, a stock split or a wrong
  price), or when a brokerage account couldn't be read, so the share count may be old.
- **Pause stops everything automatic**, including the close at the reopening, so open hedges stay open until you resume or
  close them yourself.
- **A hedge that breaks off is never retried.** It may already have borrowed, so it stops there and tells you.
- **Only SPY, QQQ, NVDA and TSLA** can be hedged, because those are what Kamino lends. Others are watched only.

`npm run demo` starts a separate copy on http://127.0.0.1:8795 with sample holdings, an hour before a pretend close, so
there is something to approve. It doesn't touch your data.

### Does it help?

As insurance, yes, at a price. Tested on token prices since July 2025, hedging whole holdings on risky nights removed 22% of
the average loss in the worst 5% of openings (95% interval 9% to 34%). In a later test, adding company results nights raised that to 27% (14% to 39%).
Afterbell hedges half a holding unless you change it, which removed 19% (10% to 27%) for half the cost, and your dollar limits
can make a hedge smaller still.
It isn't proven that it picks nights better than chance, and it costs money on most of them. Hedging $1,000 on risky nights costs roughly $71 (TSLA) to $307 (QQQ) a year.
Holding less of a stock lowers the same risk without those costs.

The first version waited for a 2% drop. That made bad openings worse in one half of the data and better in the other, so it
was replaced. Method, results, weaknesses and how to rerun it: [research/README.md](research/README.md).

## Telegram commands

Optional — leave the token blank to run dashboard-only.

| Command | What it does |
| --- | --- |
| `/holdings add <TICKER> <SHARES>` | Track a real position, e.g. `/holdings add AAPL 100` |
| `/holdings`, `/holdings remove <id>`, `/holdings clear` | List or remove tracked positions |
| `/status` | Market state, live gap and exposure per holding, and open shorts |
| `/hedge <TICKER> <USD>` | Open a simulated short. In `mainnet-live`, hedges are only opened on the dashboard |
| `/unwind <TICKER> <USD\|all>` | Close some or all of a short |
| `/protect ask\|auto\|off` | How much automatic protection may do by itself |
| `/approve <ID>`, `/decline <ID>` | Answer a proposed hedge |
| `/report` | Reconciliation for the most recent close → open |
| `/wallet` | The wallet that pays for hedges, and its balances |
| `/pause`, `/resume` | Kill switch |
| `/limits maxPerHedge <USD>`, `/limits maxDaily <USD>`, `/limits maxOpen <USD>`, `/limits gapThreshold <PCT>` | Adjust limits |

With accounts on, or in `mainnet-live`, the chat can stop and tighten but not loosen: resuming, raising limits and `/protect auto`
have to be done on the dashboard.

## Real-market ticker coverage

Only xStocks with a **confidently verified** mapping to a real, publicly listed ticker are tracked
(see the `_comment` in `data/underlying-map.json`).

**Supported now:** AAPL, TSLA, NVDA, GOOGL, AMZN, META, MSFT, SPY, QQQ, GLD, COIN, HOOD, PLTR, MSTR,
GME, MCD, KO, INTC, CRCL. Shorting additionally depends on Kamino lending the xStock (see "How a hedge works").

**Deliberately excluded:**
- BRKX, SPCXX, STRCX: the mapping isn't verified.
- The Tessera/PreStocks/Sunrise entries in `data/xstocks.json`: private companies or non-equity
  instruments with no real NYSE/Nasdaq close to gap against.

## Paying for hedges

Hedges are simulated unless `RUN_MODE=mainnet-live`. With real money on, a user connects Phantom,
Solflare or Backpack and signs a one-time message to show the wallet is theirs. Then either:

- **Their own wallet pays, and asks them each time**, for opening and again for closing. A hedge stays
  open until they approve closing it. Afterbell sends exactly what was approved, or nothing.
- **A separate wallet pays, so Afterbell can act while they are away.** It is a [Swig](https://github.com/anagrambuild/swig-protocol-sdk)
  smart wallet that the user owns. **Not available with real money
  yet:** it needs more testing first, so it only works on a local copy of Solana. Afterbell holds a key to it that Solana limits to lending, swaps and a
  limited amount of USDC and of each stock the user holds, which refills about every 36 hours. The user can cancel that key or take the money out at any time.

The user puts up the security for hedges once, when they set the wallet up, and it stays with Kamino between
hedges. So Afterbell's key only needs enough to sell, buy back and repay.

**The worst case for the separate wallet:** the limits can't say where a swap pays out, so someone who stole
Afterbell's key could take up to the limit each time it refills, and in the end everything in it. For $50 hedges
of QQQ that is about $175 and 0.035 SOL each time, and more with more stocks. The first two times can come close
together. The limits count Solana's slots, so they refill sooner if Solana gets faster: under a day once slots
take less than 144 ms (217 ms in December 2026). They can't touch the user's own wallet.

Swig and Kamino can be updated by their makers. When that happens, no new hedges are opened from the separate wallet until
the user agrees to go on. If Kamino turns on orders, which the limits don't cover, none are opened at all. Closing one always works.

If setting it up breaks off, the dashboard shows what is already in it and its addresses. The user can carry on, take the money
out or cancel it. A new one can't be started from another wallet until then.

A hedge is only opened from the separate wallet if it has the SOL to close it again too. Adding money tops that up, and the
user is told when it runs low. It pays the network at most 0.0015 SOL extra per swap and 0.0004 per loan step. The USDC limit is 1.2 times the biggest hedge. If the stock rises by more than that covers,
Afterbell closes as much as the limit allows and the rest once it refills, and tells the user, who can also close the rest themselves.
A higher limit would close more at once, but would let a stolen key take more.

Afterbell only closes loans it opened. It won't hedge from a wallet that already has a loan or money of its own
in Kamino's xStocks market.

`npm run fork:wallets -- approve|away|limited|cancel-open|night-approve|night-limited|own-loan|interest|broken-setup|low-sol|refused-buyback|price-jump` tests all of this on a local copy of mainnet, and
`npm run fork:refusals` plays a thief with the key and shows what Solana refuses.

## Setup

```bash
npm install
cp .env.example .env
npm run dev
```

Every value in `.env.example` has a working default, so the file runs as-is. Worth setting:
- `TEST_WALLET`, `WALLET_PRIVATE_KEY`, `WALLET_KEYPAIR_PATH`: a throwaway key for tests on a local copy
  of Solana. Leave them alone otherwise. Real hedges are paid from the wallet a user connects and
  confirms on the dashboard (see "Paying for hedges").
- `TELEGRAM_BOT_TOKEN` / `TELEGRAM_OWNER_CHAT_ID`: **optional**. Leave blank for dashboard-only;
  fill them in (free, via [@BotFather](https://t.me/BotFather) and
  [@userinfobot](https://t.me/userinfobot)) to get push alerts and bot commands.
- `SOLANA_RPC_URL` / `SOLANA_WS_URL`: a paid provider (Helius, Triton, etc.) for `mainnet-live`.
  Public RPC rate-limits Kamino market loads.
- `WEB_PORT`: dashboard port, default 8788.
- `HEDGE_TARGET_LTV`: defaults to 0.4; code refuses anything above 0.6.
- `RUN_MODE`: start in `mainnet-dry-run`.

## Run modes

- `mainnet-dry-run` is the default. It does real reads and gap math, and simulates hedges.
- `mainnet-live` opens and closes real Kamino shorts. It needs `REQUIRE_SIGN_IN=true`, and
  opens nothing until Telegram has received a test message, so that liquidation warnings reach you.
- `devnet` covers generic Solana plumbing only, since xStocks, Kamino and Jupiter are mainnet-only.

## Testing without money (mainnet fork)

[surfpool](https://github.com/solana-foundation/surfpool) runs a local validator that lazily copies
real mainnet accounts, so Kamino, Jupiter and the xStock mints all behave like the real thing while
the funds are fake.

```bash
# 1. Download surfpool for your platform from the releases page, then start a fresh fork:
surfpool start --network mainnet --no-tui --no-studio --no-deploy -y \
  --airdrop <YOUR_WALLET_PUBKEY> --airdrop-amount 5000000000

# 2. Run the full open -> unwind cycle against it (mints its own fake USDC):
RUN_MODE=mainnet-live SOLANA_RPC_URL=http://127.0.0.1:8899 SOLANA_WS_URL=ws://127.0.0.1:8900 \
  DATABASE_PATH=./data/fork-e2e.sqlite npm run fork:e2e
```

**Start the fork immediately before running.** It snapshots each mainnet account the first time it's
touched while its own clock keeps advancing, so a fork left idle for a few minutes serves oracle
prices that Kamino rejects as stale (`PriceTooOld` / `ObligationStale`). The script refuses to run
against any non-local RPC, since it signs and sends real transactions.

## Safety rails

- **Kill switch:** `/pause`, or the dashboard button, blocks every new hedge and everything automatic until
  resumed. A close you ask for after pressing it still goes ahead. One already running is cancelled if nothing was sent.
- **Spending caps are enforced in code.** Editing `.env` only changes the cap values; the
  enforcement lives in `src/hedge/riskLimits.ts`. Unwinds skip the caps because closing a short only
  reduces risk.
- **Breakdowns are reported.** If prices, the broker, Telegram or the checks themselves stop working for 10 minutes,
  you're told, and told again when they're back. `/healthz` gives the same to a monitoring tool.
- **Nothing is watched while the computer sleeps.** No alert is sent and no hedge opens or closes. After a sleep of 10 minutes
  or more you're told from when until when. Keep the computer awake around the market's close and opening.
- **Interrupted hedges are recovered** and **shorts near liquidation raise an alert** (see "How a hedge
  works"). Without Telegram, alerts appear only on the dashboard.
- **LTV ceiling:** a short can't open above 60% LTV, regardless of config.
- **The dashboard is loopback-only**, since its buttons can sign transactions. In `mainnet-live` it also
  asks for a password. With `HOSTED=true` it is public, and live mode and
  wallet keys are refused.
- Never commit `.env` or any wallet keypair JSON. Both are already gitignored.

## Security

With real money on, this moves funds from people's wallets, so the threat model is taken seriously.

**The dashboard is the sharpest edge.** Binding to loopback is not enough on its own: a malicious
page in your own browser can also reach `127.0.0.1`, and a "simple" cross-origin POST (a `text/plain`
body) skips the CORS preflight entirely — so a website you happen to visit could fire a hedge without
ever reading the response. `src/web/guard.ts` closes that:

| Check | Stops |
| --- | --- |
| Socket must be loopback | Anything off-box |
| `Host` must name loopback | DNS rebinding (the attacker's domain shows up here) |
| `Origin`, when sent, must be this dashboard | Cross-origin calls |
| Mutating requests need `X-Gap-Guard: 1` | CSRF — a custom header forces a preflight this server never approves |

With accounts on, the first check is replaced by a sign-in, and `Host` and `Origin` must be `PUBLIC_URL`.
All of it is unit-tested in `test/guard.test.ts` and `test/accounts.test.ts`. Everything the page renders through `innerHTML` is
escaped, since error text comes from upstream APIs rather than from this app.

**Accounts** (with `HOSTED=true`, and for the owner alone with `REQUIRE_SIGN_IN=true`).
- Everything personal carries its owner's id, and every query asks the current user's. Code that runs without a user
  fails instead of falling back to somebody. `test/isolation.test.ts` signs in as two people and tries to reach one's
  data from the other through every route.
- Passwords are hashed with scrypt. Sign-in attempts are limited, and two-factor sign-in is available.
- Sessions are random tokens in an `HttpOnly`, `Secure` cookie, stored hashed. They end after 7 days unused or 30 in all.
- Raising a limit, turning on automatic hedging or changing the account needs a password typed in the last 15 minutes.
  So does opening a real hedge when Afterbell signs by itself. Closing one never does.
- An account can't be deleted while it has an open real hedge or a separate wallet, which may still hold money.
- Broker sign-ins and two-factor keys are encrypted (AES-256-GCM), each tied to its user and purpose.

**Wallets.** Users' own keys never reach Afterbell. A connected address counts for nothing until its owner
signs a one-time message. What a wallet sends back has to match what it was asked to sign: only fee settings
and the wallet's own safety checks may differ. The key to a separate wallet is encrypted like broker sign-ins,
is different for every user, and is held to the limits in `src/wallet/limitedWallet.ts` by Solana itself. A key
in `.env` works only with `TEST_WALLET=true` and a local copy of Solana. The logger redacts key-shaped values.

**Spending.** Per-hedge, daily and total open caps (the last follows the daily cap until you set it), a minimum interval, an LTV ceiling and the `/pause` kill
switch are enforced in `src/hedge/riskLimits.ts`, not in config — editing `.env` changes the numbers,
not whether they're checked. Unwinds deliberately skip the caps, since closing a short only reduces
risk, but still respect the kill switch.

**Database.** Every query is a parameterized prepared statement; no SQL is built by string
concatenation. There is no `eval`, no shell execution, and no user-controlled file path anywhere in
the codebase.

**Dependencies.** `npm audit` reports 21 advisories (12 high, 9 moderate), all through
`@kamino-finance/klend-sdk`, `@solana/web3.js` and the Swig SDK that uses it — mostly `bigint-buffer`,
`toml`, `uuid` and `stream-json`. None are reachable from untrusted input in this app's usage, and
`npm audit fix --force` downgrades the Kamino SDK past the API this project is built on. They're
documented rather than silently "fixed".

## Known limitations

- **The signal is directional, not a magnitude.** See the backtest: the tape is only roughly right
  about how far the stock will gap, and on TSLA it has been worse than assuming no gap at all.
- **Brokerage import depends on moomoo and SnapTrade.** Share counts are only as fresh as the broker's own
  data, and a connection can expire until you sign in again. It hasn't been run against a real account yet.
- **A short's legs are separate transactions, not atomic.** Opening is borrow then sell; closing is
  buy then repay. A failure or crash in between is recovered or reported (see "How a hedge works"),
  but until then you can be holding borrowed xStock without being short.
- **Protection only runs while Afterbell does.** If the computer is off, nothing recovers a hedge or
  watches for liquidation.
- **Closing leaves dust.** The buyback adds 0.5% for accrued interest, so a full unwind leaves a
  small xStock balance in the wallet (~$1.66 on a $50 short). Kamino's flash-loan "repay with
  collateral" isn't integrated.
- **Closing needs USDC in the wallet for the buyback**, since collateral is locked until the loan is
  repaid.
- **Weekend oracle risk.** Kamino accepts off-hours xStock prices only within a band around the last
  close, so a large weekend move could stall its oracle exactly when a hedge is wanted. Afterbell
  detects that failure and explains it rather than surfacing a raw program error.
- **Backfilled history is one pool's tape** (the deepest DEX pool), while the live path uses
  Jupiter's aggregate price. Close, but not identical.
- **Dividend multiplier.** xStocks apply a dividend multiplier to UI amounts, while Kamino and
  Jupiter work in base units. Afterbell uses base units throughout, so sizing a short from the
  Jupiter USD price can be off by that multiplier.
- **`/report` uses current share counts**, not your holdings as they were during the closed session.
  It counts a hedge only in the close → open window where it was placed.

## Tests

```bash
npm test           # unit tests and the whole app against stand-in services, no network or wallet needed
npm run backtest   # score the tape against real gaps (see above); accepts tickers, e.g. -- QQQ SPY
npm run fork:e2e   # full hedge cycle against a local mainnet fork
npm run fork:safety # kill a hedge midway, recover it, and trigger a liquidation alert, on the same fork
```

Different npm versions disagree about `package-lock.json`. If `npm install` changed it and you didn't change a package, don't
commit that: `git checkout package-lock.json`. The tests on GitHub install with npm 10 and 11.

Unit tests cover:
- the dashboard request guard (CSRF, DNS rebinding, cross-origin, loopback)
- accounts: that nobody can reach anyone else's data, sign-in, sessions, two-factor, encrypted secrets
- the database: upgrades from older versions, backups, restoring, and one process at a time
- the market clock (session boundaries, holidays, half days)
- automatic protection: permissions, limits, double approval, price recovery, closing after the reopening
- hedge P&L accounting
- close → open window selection and tape lookups
- brokerage import: request signing, the moomoo sign-in, which positions are covered, and syncs that fail, shrink or disconnect
- crash recovery: a hedge killed before, during and after each transaction, against a simulated chain
- liquidation risk and when an alert is sent, repeated or retried
- short sizing: collateral top-up through the borrow factor, buyback headroom, and base-unit
  rounding

## Project layout

**Market data and signal**
- `src/market/clock.ts`: NYSE open/closed state and holiday calendar.
- `src/market/priceFeed.ts`: live xStock USD price (Jupiter Price API v3).
- `src/market/referenceClose.ts`: real-market reference price and official daily bars (Yahoo).
- `src/market/priceHistory.ts`: historical xStock tape from DEX pools (GeckoTerminal), rate-limited.
- `src/market/gap.ts`: combines those into a `GapReading` per ticker.
- `src/market/monitor.ts`: background poll, threshold alerts, and the post-open report.
- `src/market/reconcile.ts`, `src/market/reconcileMath.ts`: close → open reconciliation and its
  pure math.

**Brokerage holdings**
- `src/brokerage/snaptrade.ts`: read-only SnapTrade client and request signing.
- `src/brokerage/moomoo.ts`: read-only moomoo sign-in and client.
- `src/brokerage/classify.ts`: splits positions into the ones Afterbell can watch and the ones it can't.
- `src/brokerage/sync.ts`, `src/brokerage/store.ts`: the periodic sync, and applying it to the database.

**Automatic protection**
- `src/strategy/`: the gap forecast and the costs, shared with `research/`.
- `src/protection/plan.ts`: whether a holding should be hedged tonight, and how big.
- `src/protection/engine.ts`: the periodic check, approvals, opening at the close and closing after the reopening.
- `src/protection/proposals.ts`: stored proposals and what was decided.
- `scripts/demo.ts`: the pretend evening. `research/`: how the rule was tested.

**Hedging**
- `src/hedge/executor.ts`: opens and closes shorts (live) or records them (dry-run).
- `src/hedge/journal.ts`: records each transaction of a hedge around sending it.
- `src/hedge/recovery.ts`: settles hedges that were interrupted.
- `src/hedge/liquidation.ts`, `src/hedge/safety.ts`: liquidation risk, and the loop that checks it.
- `src/hedge/kamino.ts`: Kamino xStocks Market reads, transaction building, simulation, and sending.
- `src/hedge/jupiter.ts`: Jupiter Swap API v1 quote/sign/send.
- `src/hedge/shortMath.ts`: collateral sizing, buyback headroom, base-unit conversion.
- `src/hedge/riskLimits.ts`: spending caps, kill switch, and LTV ceiling.

**Interfaces, wallet, tickers, storage**
- `src/web/server.ts`, `src/web/index.html`: the local dashboard and its JSON API.
- `src/telegram/`: bot (optional), commands, and message formatting.
- `src/wallet/`: keypair, RPC connection, balances, and send/confirm/simulate helpers.
- `src/xstocks/`: xStock ticker → mint registry and xStock ↔ real ticker mapping.
- `src/portfolio/db.ts`: holdings, hedge ledger, and price snapshots (SQLite).
- `src/portfolio/migrations/`, `src/portfolio/migrate.ts`: the database structure, one numbered file per change.
- `src/alerts.ts`: messages to a user, on the dashboard and Telegram.

**Accounts and hosting**
- `src/users/context.ts`: whose data the running code may touch.
- `src/users/users.ts`, `src/users/password.ts`, `src/users/totp.ts`: accounts, sessions, passwords and two-factor sign-in.
- `src/users/secrets.ts`, `src/users/crypto.ts`: encrypted storage.
- `src/web/auth.ts`, `src/web/login.html`, `src/web/account.js`: the sign-in and account routes and pages.
- `src/admin.ts`: the admin commands. `src/backup.ts`, `src/health.ts`, `src/instanceLock.ts`: running it safely.
- `Dockerfile`, `deploy/`: the image, and a setup for your own server.

- `scripts/backtest.ts`: scores the tape against real gaps.
- `scripts/fork-e2e.ts`: the mainnet-fork end-to-end check.
- `scripts/fork-safety.ts`: the mainnet-fork crash recovery and liquidation alert check.
- `scripts/copy-assets.mjs`: copies runtime assets (SQL schema, dashboard HTML) into `dist` on build.
