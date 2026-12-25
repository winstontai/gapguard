import type { CommandContext, Context } from "grammy";
import { getBot } from "./bot.js";
import { appUrl, config, isLiveMode } from "../config.js";
import { askedNow, loosens, openLimitUsd, type Settings, type SettingsStore } from "../settings.js";
import type { Protection } from "../protection/engine.js";
import {
  addHolding,
  clearHoldings,
  getRollingHedgeUsd,
  HoldingError,
  listHedgedTickers,
  listHedgeFillsBetween,
  listHoldings,
  removeHolding,
} from "../portfolio/db.js";
import { getMarketState, formatCountdown } from "../market/clock.js";
import { getGapReading } from "../market/gap.js";
import { getLivePrice } from "../market/priceFeed.js";
import { reconcile } from "../market/reconcile.js";
import { hedgePnlAt } from "../market/reconcileMath.js";
import { resolveXStockFor, listSupportedUnderlyingTickers } from "../xstocks/underlying.js";
import { getProposal } from "../protection/proposals.js";
import { resolveTicker } from "../xstocks/resolver.js";
import { recordHedge, type HedgeOutcome, type HedgeSide } from "../hedge/executor.js";
import { hedgeAddresses, readHedgeAccounts } from "../hedge/wallets.js";
import { readLiquidationRisk, trackedXStocks } from "../hedge/safety.js";
import { USDC_MINT } from "../hedge/jupiter.js";
import { getRawTokenBalance, getSolBalance } from "../wallet/balances.js";
import { PublicKey } from "@solana/web3.js";
import { escapeMd, formatReconciliation, pct, signedUsd, usd } from "./format.js";
import { logger } from "../logger.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describeHedge(o: HedgeOutcome): string {
  const verb = o.side === "open" ? "Shorted" : "Bought back";
  const head = `${o.live ? "" : "[dry-run] "}${verb} ${usd(o.usdAmount)} of ${o.ticker} at ${usd(o.priceUsd)} (gap ${pct(o.gapPct)})`;
  if (!o.live) {
    return o.side === "open"
      ? `${head}. Nothing was signed — /report after the next open shows what it would have made.`
      : `${head}. Nothing was signed.`;
  }
  return [`${head} — ${o.detail}`, ...o.signatures.map((sig) => `https://solscan.io/tx/${sig}`)].join("\n");
}

/** The xStocks with a hedge open, without needing a price. */
async function openTickers(): Promise<string[]> {
  if (!isLiveMode) return listHedgedTickers().filter((t) => hedgePnlAt(listHedgeFillsBetween(t, 0, Date.now() + 1), 1).netShares < -1e-9);
  const xstocks = trackedXStocks();
  const accounts = await readHedgeAccounts(xstocks.map((x) => x.mint));
  return xstocks.filter((x) => accounts.some(({ account }) => (account.debts.get(x.mint) ?? 0) > 0)).map((x) => x.ticker);
}

/** Open shorts: Kamino's actual position in live mode, the ledger's net simulated shorts otherwise. */
async function shortLines(): Promise<string[]> {
  if (isLiveMode) {
    const xstocks = trackedXStocks();
    const lines: string[] = [];
    for (const { account } of await readHedgeAccounts(xstocks.map((x) => x.mint))) {
      if (!account.obligationExists) continue;
      const risk = await readLiquidationRisk(account);
      lines.push(
        `*Kamino:* ${usd(account.collateralUsd)} collateral, LTV ${(account.ltv * 100).toFixed(1)}% (liquidates at ${(account.liquidationLtv * 100).toFixed(1)}%)`,
        ...(risk && risk.level !== "ok" ? [`${risk.level === "urgent" ? "🚨" : "⚠️"} *Near liquidation:* ${risk.bufferPct.toFixed(1)}% further rise liquidates it`] : []),
        ...xstocks.filter((x) => account.debts.has(x.mint)).map((x) => `  short ${account.debts.get(x.mint)?.toFixed(4)} ${x.ticker}`)
      );
    }
    return lines.length > 0 ? lines : ["*Kamino:* no position"];
  }

  const lines: string[] = [];
  for (const ticker of listHedgedTickers()) {
    const xstock = resolveTicker(ticker);
    const price = xstock ? (await getLivePrice(xstock.mint))?.usdPrice : undefined;
    if (!price) continue;
    const { netShares, pnlUsd } = hedgePnlAt(listHedgeFillsBetween(ticker, 0, Date.now() + 1), price);
    if (netShares < -1e-9) {
      lines.push(`*Simulated short:* ${(-netShares).toFixed(4)} ${ticker} (${usd(-netShares * price)}, P&L ${signedUsd(pnlUsd)})`);
    }
  }
  return lines;
}

export function registerCommands(settingsStore: SettingsStore, protection: () => Protection): void {
  const bot = getBot();

  bot.command("start", (ctx) =>
    ctx.reply(
      [
        "*Afterbell* — protects your real stock portfolio during the hours your broker is closed but the xStock market isn't.",
        `Mode: ${config.RUN_MODE}`,
        `Dashboard: ${appUrl}`,
        "",
        "/holdings — tell it what you own",
        "/status — live gap, exposure, and open shorts",
        "/hedge, /unwind — short an xStock through Kamino (real in mainnet-live, simulated otherwise)",
        "/protect — ask before each hedge, hedge automatically, or off",
        "/report — what happened across the last close → open",
        "/wallet — the wallet that pays for hedges, and its balances",
      ].join("\n"),
      { parse_mode: "Markdown" }
    )
  );

  bot.command("holdings", async (ctx) => {
    const [sub, ...rest] = ctx.match.trim().split(/\s+/);

    if (sub === "add") {
      const ticker = rest[0]?.toUpperCase();
      const shares = Number(rest[1]);
      if (!ticker || !Number.isFinite(shares) || shares <= 0) {
        return ctx.reply("Usage: /holdings add <TICKER> <SHARES>  e.g. /holdings add AAPL 100");
      }
      const xstockTicker = resolveXStockFor(ticker);
      if (!xstockTicker) {
        return ctx.reply(`No verified xStock mapping for ${ticker}. Supported: ${listSupportedUnderlyingTickers().join(", ")}`);
      }
      try {
        addHolding(ticker, xstockTicker, shares);
      } catch (err) {
        if (err instanceof HoldingError) return ctx.reply(err.message);
        throw err;
      }
      return ctx.reply(`Added: ${shares} sh ${ticker} (tracked via ${xstockTicker}).`);
    }

    if (sub === "remove") {
      const id = Number(rest[0]);
      if (!Number.isFinite(id)) return ctx.reply("Usage: /holdings remove <id>  (see /holdings for ids)");
      return ctx.reply(removeHolding(id) ? `Removed holding #${id}.` : `No hand-entered holding with id ${id}. Brokerage holdings update by themselves.`);
    }

    if (sub === "clear") {
      return ctx.reply(`Cleared ${clearHoldings()} hand-entered holding(s).`);
    }

    const holdings = listHoldings();
    if (holdings.length === 0) {
      return ctx.reply("No holdings tracked yet. Add one: /holdings add AAPL 100");
    }
    return ctx.reply(holdings.map((h) => `#${h.id}  ${h.shares} sh ${h.ticker} (${h.xstockTicker})${h.account ? ` from ${h.account}` : ""}`).join("\n"));
  });

  bot.command("status", async (ctx) => {
    const market = getMarketState();
    const holdings = listHoldings();
    const s = settingsStore.get();

    const lines: string[] = [
      market.isOpen
        ? `*Market:* 🟢 OPEN (closes in ${formatCountdown(market.msUntilNextTransition)})`
        : `*Market:* 🔴 CLOSED (reopens in ${formatCountdown(market.msUntilNextTransition)}) — your broker can't act until then`,
      "",
    ];

    if (holdings.length === 0) {
      lines.push("No holdings tracked. Add one: /holdings add AAPL 100");
    } else {
      let totalExposure = 0;
      for (const h of holdings) {
        try {
          const gap = await getGapReading(h.xstockTicker);
          const exposure = h.shares * gap.referenceClose;
          totalExposure += exposure;
          lines.push(
            `*${h.ticker}* ${h.shares} sh — ${market.isOpen ? "real" : "last close"} ${usd(gap.referenceClose)} (${usd(exposure)}) — ${
              gap.xstockTicker
            } ${usd(gap.livePrice)} (${pct(gap.gapPct)})`
          );
        } catch (err) {
          lines.push(`*${h.ticker}* — gap unavailable: ${escapeMd(errMessage(err))}`);
        }
      }
      lines.push("", `*Total exposure:* ${usd(totalExposure)}`);
    }

    try {
      const shorts = await shortLines();
      if (shorts.length > 0) lines.push("", ...shorts);
    } catch (err) {
      lines.push("", `*Shorts:* unavailable — ${escapeMd(errMessage(err))}`);
    }

    lines.push(
      "",
      `*Hedged (24h):* ${usd(getRollingHedgeUsd(DAY_MS))} / ${usd(s.maxDailyUsd)}`,
      `*Paused:* ${s.paused ? "yes (kill switch active)" : "no"}`
    );

    return ctx.reply(lines.join("\n"), { parse_mode: "Markdown" });
  });

  async function handleHedge(ctx: CommandContext<Context>, side: HedgeSide): Promise<void> {
    const [tickerRaw, amountRaw] = ctx.match.trim().split(/\s+/);
    const ticker = tickerRaw?.toUpperCase();
    const amount = side === "unwind" && amountRaw?.toLowerCase() === "all" ? "all" : Number(amountRaw);
    if (!ticker || (amount !== "all" && (!Number.isFinite(amount) || amount <= 0))) {
      await ctx.reply(
        side === "open" ? "Usage: /hedge <TICKER> <USD>  e.g. /hedge QQQ 100" : "Usage: /unwind <TICKER> <USD|all>  e.g. /unwind QQQ all"
      );
      return;
    }

    // Noted before anything is waited for, so a /pause sent after this still cancels it.
    const asked = askedNow(settingsStore.get());
    // A live hedge is several transactions and can take 20-30s; acknowledge before it starts.
    if (isLiveMode) await ctx.reply(`Executing ${side === "open" ? "short" : "unwind"} on ${ticker}…`);

    try {
      const outcome = await recordHedge(side, resolveXStockFor(ticker) ?? ticker, amount, () => settingsStore.get(), "manual:telegram", asked);
      await ctx.reply(describeHedge(outcome));
    } catch (err) {
      logger.warn({ err, ticker, amount, side }, "hedge command refused");
      await ctx.reply(`Refused: ${errMessage(err)}`);
    }
  }

  /**
   * A chat has no password to ask for, so where others can sign up or money is real it may only stop and
   * tighten. True if it answered with a refusal.
   */
  async function refused(ctx: Context, changes: Partial<Settings>): Promise<boolean> {
    if (!(config.HOSTED || isLiveMode) || !loosens(settingsStore.get(), changes)) return false;
    await ctx.reply(`Not changed. That gives me more room to act, so do it on the dashboard, where it asks for your password: ${appUrl}`);
    return true;
  }

  /** Whoever holds the phone could spend real money, so in live mode hedges are only opened on the dashboard. True if it answered with a refusal. */
  async function refusedLive(ctx: Context): Promise<boolean> {
    if (!isLiveMode) return false;
    await ctx.reply(`Real hedges can only be opened on the dashboard: ${appUrl}`);
    return true;
  }

  bot.command("protect", async (ctx) => {
    const modes = { ask: "approve", auto: "auto", off: "off" } as const;
    const word = ctx.match.trim().toLowerCase();
    if (word === "ask" || word === "auto" || word === "off") {
      if (await refused(ctx, { protectionMode: modes[word] })) return;
      protection().setMode(modes[word]);
    } else if (word) return ctx.reply("Usage: /protect ask | auto | off");
    const s = settingsStore.get();
    const nights = s.hedgeNights === "every" ? "every night" : "nights that look riskier than usual";
    const meaning = {
      approve: `Asking first. Some hours before the close on ${nights}, I propose a hedge and wait for your yes.`,
      auto: `Automatic. On ${nights}, I hedge at the close without asking.`,
      off: "Off. You get alerts only.",
    }[s.protectionMode];
    return ctx.reply(
      `${meaning}\nA hedge covers ${s.hedgePct}% of the holding, at most ${usd(s.maxUsdPerHedge)} each, ${usd(s.maxDailyUsd)} a day and ${usd(openLimitUsd(s))} open at once.` +
        (isLiveMode ? "\nIt only works in simulation for now, so it is inactive in live mode." : "")
    );
  });

  async function decide(ctx: CommandContext<Context>, yes: boolean): Promise<void> {
    const id = Number(ctx.match.trim());
    if (!ctx.match.trim() || !Number.isInteger(id)) {
      await ctx.reply(`Usage: /${yes ? "approve" : "decline"} <id>`);
      return;
    }
    try {
      if (yes) {
        const result = await protection().approve(id);
        await ctx.reply("scheduled" in result ? `Agreed. The ${result.ticker} hedge opens just before the close. /decline ${id} takes it back.` : describeHedge(result));
      } else {
        protection().decline(id);
        await ctx.reply("Declined. I won't ask about it again until the market has opened and closed.");
      }
    } catch (err) {
      await ctx.reply(errMessage(err));
    }
  }
  bot.command("approve", async (ctx) => {
    // Closing is always allowed from here.
    if (getProposal(Number(ctx.match.trim()))?.side === "unwind" || !(await refusedLive(ctx))) await decide(ctx, true);
  });
  bot.command("decline", (ctx) => decide(ctx, false));

  bot.command("hedge", async (ctx) => {
    if (!(await refusedLive(ctx))) await handleHedge(ctx, "open");
  });
  bot.command("unwind", (ctx) => handleHedge(ctx, "unwind"));

  bot.command("report", async (ctx) => {
    const tickers = [...new Set(listHoldings().map((h) => h.xstockTicker))];
    if (tickers.length === 0) {
      return ctx.reply("No holdings tracked. Add one: /holdings add AAPL 100");
    }
    const sections: string[] = [];
    for (const ticker of tickers) {
      try {
        sections.push(formatReconciliation(await reconcile(ticker)));
      } catch (err) {
        sections.push(`*${ticker}* — report unavailable: ${escapeMd(errMessage(err))}`);
      }
    }
    return ctx.reply(sections.join("\n\n"), { parse_mode: "Markdown" });
  });

  bot.command("wallet", async (ctx) => {
    const address = hedgeAddresses()[0];
    if (!address) {
      return ctx.reply(isLiveMode ? "No wallet is set up to pay for hedges yet. Connect one on the dashboard." : `No wallet pays for hedges while they are simulated. Mode: ${config.RUN_MODE}`);
    }
    try {
      const owner = new PublicKey(address);
      const [sol, usdcRaw] = await Promise.all([getSolBalance(owner), getRawTokenBalance(owner, USDC_MINT)]);
      return await ctx.reply(
        [`Pays for hedges: ${address}`, `SOL: ${sol.toFixed(4)}`, `USDC: ${usd(Number(usdcRaw) / 1e6)}`, `Mode: ${config.RUN_MODE}`].join("\n")
      );
    } catch (err) {
      logger.warn({ err }, "wallet command failed");
      return ctx.reply("The wallet couldn't be read just now. The log has the reason.");
    }
  });

  bot.command("pause", async (ctx) => {
    settingsStore.set("paused", true);
    logger.warn("kill switch activated via telegram");
    const open = await openTickers().catch(() => null);
    const left = open === null ? " I couldn't check your open hedges. /status shows them." : open.length > 0 ? ` Still open: ${open.join(", ")}. To close one: /unwind ${open[0]} all` : "";
    await ctx.reply(`Paused. Nothing will open or close by itself until /resume.${left}`);
  });

  bot.command("resume", async (ctx) => {
    if (await refused(ctx, { paused: false })) return;
    settingsStore.set("paused", false);
    logger.warn("kill switch deactivated via telegram");
    await ctx.reply("Resumed.");
  });

  bot.command("limits", async (ctx) => {
    const [sub, ...rest] = ctx.match.trim().split(/\s+/);
    const n = Number(rest.join(" "));
    const save = async (changes: Partial<Settings>, done: string) => {
      if (await refused(ctx, changes)) return;
      try {
        settingsStore.update(changes);
      } catch (err) {
        return ctx.reply(`Not changed: ${errMessage(err)}`);
      }
      return ctx.reply(done);
    };

    switch (sub) {
      case "maxPerHedge":
        if (!Number.isFinite(n) || n <= 0) return ctx.reply("Usage: /limits maxPerHedge <USD>");
        return save({ maxUsdPerHedge: n }, `Per-hedge cap set to ${usd(n)}.`);
      case "maxDaily":
        if (!Number.isFinite(n) || n <= 0) return ctx.reply("Usage: /limits maxDaily <USD>");
        return save({ maxDailyUsd: n }, `Daily cap set to ${usd(n)}.`);
      case "maxOpen":
        if (!Number.isFinite(n) || n <= 0) return ctx.reply("Usage: /limits maxOpen <USD>");
        return save({ maxOpenUsd: n }, `Cap on all open hedges set to ${usd(n)}.`);
      case "gapThreshold":
        if (!Number.isFinite(n) || n < 0) return ctx.reply("Usage: /limits gapThreshold <PCT>");
        return save({ gapAlertThresholdPct: n }, `Gap alert threshold set to ${n}%.`);
      default:
        return ctx.reply(
          `Mode: ${config.RUN_MODE}\nUsage:\n/limits maxPerHedge <USD>\n/limits maxDaily <USD>\n/limits maxOpen <USD>\n/limits gapThreshold <PCT>`
        );
    }
  });
}
