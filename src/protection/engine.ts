import { config, isLiveMode } from "../config.js";
import { listBrokerAccounts } from "../brokerage/store.js";
import { brokerageStatus } from "../brokerage/sync.js";
import { recordHedge, type HedgeOutcome } from "../hedge/executor.js";
import { simulatedOpenUsd } from "../hedge/openShorts.js";
import { RiskLimitError } from "../hedge/riskLimits.js";
import { logger } from "../logger.js";
import { health } from "../ops/health.js";
import { getMarketState, type MarketState } from "../market/clock.js";
import { getGapReading, type GapReading } from "../market/gap.js";
import { getRollingHedgeUsd, listHedgedTickers, listHedgeFillsBetween, listHoldings } from "../portfolio/db.js";
import type { Settings, SettingsStore } from "../settings.js";
import { currentUserId } from "../users/context.js";
import { forEachUser } from "../users/users.js";
import { notifyUser } from "../alerts.js";
import { escapeMd, pct, usd } from "../telegram/format.js";
import { groupHoldings, planHedge, protectionShortShares, SHORTABLE, staleAccountLabels, type Plan, type Position } from "./plan.js";
import {
  closeInterruptedProposals,
  expireProposals,
  findSessionProposal,
  getProposal,
  insertProposal,
  lastSessionEnd,
  listFailedProposals,
  listPendingProposals,
  moveProposal,
  refreshProposal,
  setBlockedReason,
  type Proposal,
  type ProposalDraft,
} from "./proposals.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// One odd price shouldn't start a hedge, so a drop has to be there on this many checks in a row.
const CONFIRMING_CHECKS = 2;
const DUST_USD = 1;

/** A request that can't be carried out, with a message meant for the user. */
export class ProtectionError extends Error {}

export interface ProtectionDeps {
  now: () => number;
  market: () => MarketState;
  gap: (xstockTicker: string) => Promise<GapReading>;
  execute: typeof recordHedge;
  /** Labels of brokerage accounts whose share counts may be out of date. */
  staleAccounts: () => Set<string>;
  notify: (text: string) => Promise<unknown>;
  /** False switches everything off, whatever the settings say. */
  available: boolean;
}

const defaultDeps: ProtectionDeps = {
  now: Date.now,
  market: () => getMarketState(),
  gap: getGapReading,
  execute: recordHedge,
  staleAccounts: () => staleAccountLabels(listBrokerAccounts(), brokerageStatus().error !== null, Date.now()),
  notify: notifyUser,
  // Simulation only for now. Hedging real money unattended needs more than this: see README.
  available: !isLiveMode,
};

export interface HoldingProtection {
  status: "none" | "watching" | "proposed" | "protected" | "unavailable";
  note: string;
}

/**
 * Watches holdings while the market is closed and hedges the ones that are falling: by asking first
 * ("approve") or by itself ("auto"). One yes covers the round trip, so whatever it opened it also closes
 * once the market is open again. Every hedge goes through recordHedge, so the caps and the kill switch
 * apply exactly as they do to one placed by hand.
 */
export class Protection {
  private readonly deps: ProtectionDeps;
  private readonly checksInARow = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly settingsStore: SettingsStore,
    deps: Partial<ProtectionDeps> = {}
  ) {
    this.deps = { ...defaultDeps, ...deps };
    const interrupted = closeInterruptedProposals(this.deps.now());
    if (interrupted > 0) logger.warn({ interrupted }, "found proposals interrupted mid-hedge, not offering them again");
  }

  /** One pass: close what is due, then look for holdings that need a hedge. */
  tick(): Promise<void> {
    return this.exclusive(async () => {
      if (!this.deps.available) return;
      const now = this.deps.now();
      expireProposals(now);
      const settings = this.settingsStore.get();
      if (settings.paused) return;

      await this.closeDue(now);

      const market = this.deps.market();
      if (market.isOpen || settings.protectionMode === "off") {
        this.checksInARow.clear();
        return;
      }
      for (const position of this.positions()) {
        try {
          await this.check(position, market, settings);
        } catch (err) {
          logger.error({ err, ticker: position.ticker }, "protection check failed");
        }
      }
      this.withdrawSold();
    });
  }

  /** Runs a waiting hedge because the user said yes. */
  approve(id: number): Promise<HedgeOutcome> {
    return this.exclusive(() => this.run(id, "user"));
  }

  decline(id: number): void {
    this.requirePending(id);
    if (!moveProposal(id, "pending", "declined", this.deps.now(), "user")) throw new ProtectionError("This hedge has already been decided.");
    logger.info({ id }, "proposed hedge declined");
  }

  setMode(mode: Settings["protectionMode"], hedgePct?: number): void {
    this.settingsStore.update({ protectionMode: mode, ...(hedgePct === undefined ? {} : { hedgePct }) });
    logger.warn({ mode, hedgePct }, "protection permission changed");
    if (mode === "off") for (const p of listPendingProposals()) moveProposal(p.id, "pending", "withdrawn", this.deps.now());
  }

  permissionView(): Record<string, unknown> {
    const { protectionMode, hedgePct } = this.settingsStore.get();
    return {
      mode: protectionMode,
      hedgePct,
      available: this.deps.available,
      unavailableReason: this.deps.available ? null : "Automatic protection only works in simulation for now.",
      note: this.note(),
      failure: this.failure(),
    };
  }

  proposalsView(): Array<Record<string, unknown>> {
    if (!this.deps.available) return [];
    return listPendingProposals()
      .filter((p) => p.sessionEnd > this.deps.now())
      .map((p) => ({
        id: p.id,
        side: "open",
        ticker: p.ticker,
        xstockTicker: p.xstockTicker,
        usdAmount: p.usdAmount,
        shares: p.shares,
        livePrice: p.livePrice,
        refClose: p.refClose,
        gapPct: p.gapPct,
        exposure: p.shares * p.refClose,
        reason: p.reason,
        blockedReason: p.blockedReason,
        createdAt: p.createdTs,
        expiresAt: p.sessionEnd,
      }));
  }

  holdingView(ticker: string, xstockTicker: string, shortUsd: number): HoldingProtection {
    if (shortUsd >= DUST_USD) return { status: "protected", note: `${usd(shortUsd)} hedged` };
    if (!SHORTABLE.has(ticker)) return { status: "unavailable", note: `${ticker} can't be hedged, only watched` };
    if (listPendingProposals().some((p) => p.xstockTicker === xstockTicker)) return { status: "proposed", note: "A hedge is waiting for your answer" };
    if (!this.deps.available || this.settingsStore.get().protectionMode === "off") return { status: "none", note: "Alerts only" };
    return { status: "watching", note: "Watched whenever the market is closed" };
  }

  /** A hedge that broke off needs a person whatever the mode, and even while paused. */
  private failure(): string | null {
    if (!this.deps.available) return null;
    const failed = listFailedProposals(this.deps.now());
    if (failed.length === 0) return null;
    return `The ${failed.map((p) => p.ticker).join(" and ")} hedge failed and won't be tried again. Check your open hedges. ${failed.at(-1)?.blockedReason ?? ""}`.trim();
  }

  private note(): string | null {
    const s = this.settingsStore.get();
    if (!this.deps.available) return null;
    if (s.paused) return "Paused. Nothing will be opened or closed, and hedges already open stay open.";
    const failure = this.failure();
    if (failure) return failure;
    if (s.protectionMode === "off") return "Off. You get alerts, but no hedges are proposed.";
    if (this.deps.market().isOpen) return "The market is open. Protection starts when it closes.";
    return null;
  }

  private positions(): Position[] {
    return groupHoldings(listHoldings(), this.deps.staleAccounts());
  }

  private async evaluate(
    position: Position,
    market: MarketState,
    settings: Settings,
    alreadyProposed: boolean
  ): Promise<{ plan: Plan; draft: Omit<ProposalDraft, "usdAmount" | "reason" | "blockedReason"> }> {
    const gap = await this.deps.gap(position.xstockTicker);
    const now = this.deps.now();
    const short = protectionShortShares(listHedgeFillsBetween(position.xstockTicker, 0, now + 1));
    const plan = planHedge({
      position,
      gap,
      shortUsd: short.total * gap.livePrice,
      hedged24hUsd: getRollingHedgeUsd(DAY_MS, now),
      openUsd: simulatedOpenUsd({ ticker: position.xstockTicker, price: gap.livePrice }),
      msUntilOpen: sessionEndOf(market) - now,
      settings,
      alreadyProposed,
    });
    return {
      plan,
      draft: {
        sessionEnd: sessionEndOf(market),
        ticker: position.ticker,
        xstockTicker: position.xstockTicker,
        shares: position.shares,
        livePrice: gap.livePrice,
        refClose: gap.referenceClose,
        gapPct: gap.gapPct,
      },
    };
  }

  private async check(position: Position, market: MarketState, settings: Settings): Promise<void> {
    if (!SHORTABLE.has(position.ticker)) return;
    const existing = findSessionProposal(position.xstockTicker, sessionEndOf(market));
    if (existing && existing.status !== "pending") return; // already decided for this closed session

    const { plan, draft } = await this.evaluate(position, market, settings, existing !== undefined);
    if (plan.kind === "none") {
      this.checksInARow.delete(position.xstockTicker);
      if (!existing) return;
      if (plan.limit) setBlockedReason(existing.id, sentence(plan.why));
      else moveProposal(existing.id, "pending", "withdrawn", this.deps.now());
      return;
    }

    const auto = settings.protectionMode === "auto";
    const full: ProposalDraft = {
      ...draft,
      // Never raised once shown, so a yes can't end up covering more than the user read.
      usdAmount: Math.min(plan.usdAmount, existing?.usdAmount ?? Infinity),
      reason: plan.needsPerson && !auto ? `${plan.reason} ${plan.needsPerson}` : plan.reason,
      blockedReason: auto ? plan.needsPerson : null,
    };

    let id = existing?.id;
    if (id !== undefined) {
      refreshProposal(id, full);
    } else {
      const checks = (this.checksInARow.get(position.xstockTicker) ?? 0) + 1;
      this.checksInARow.set(position.xstockTicker, checks);
      if (checks < CONFIRMING_CHECKS) return;
      this.checksInARow.delete(position.xstockTicker);
      id = insertProposal(full, this.deps.now());
      logger.info({ id, ticker: position.ticker, usdAmount: full.usdAmount, auto }, "hedge proposed");
      if (!auto || plan.needsPerson) await this.deps.notify(describeProposal(id, full));
    }

    if (!auto || plan.needsPerson) return;
    try {
      const outcome = await this.run(id, "auto");
      await this.deps.notify(
        `*${outcome.live ? "" : "Simulated: "}hedged ${position.ticker} automatically*\nShorted ${usd(outcome.usdAmount)} at ${usd(outcome.priceUsd)}. It closes when the market reopens.`
      );
    } catch (err) {
      // Stays pending with the reason shown, and is tried again on the next check.
      if (err instanceof RiskLimitError || err instanceof ProtectionError) logger.info({ id, reason: err.message }, "automatic hedge held back");
      else throw err;
    }
  }

  private async run(id: number, by: "user" | "auto"): Promise<HedgeOutcome> {
    if (!this.deps.available) throw new ProtectionError("Automatic protection only works in simulation for now.");
    const proposal = this.requirePending(id);
    const settings = this.settingsStore.get();
    if (settings.paused) throw new ProtectionError("Gapguard is paused. Resume it first.");

    const market = this.deps.market();
    if (market.isOpen || proposal.sessionEnd !== sessionEndOf(market)) {
      moveProposal(id, "pending", "expired", this.deps.now());
      throw new ProtectionError("The market has reopened, so this hedge has expired.");
    }

    // The price, the holding and the limits may all have changed since this was shown.
    const position = this.positions().find((p) => p.xstockTicker === proposal.xstockTicker);
    const { plan } = position ? await this.evaluate(position, market, settings, true) : { plan: { kind: "none", why: "you no longer hold it" } as Plan };
    if (plan.kind === "none") {
      if (plan.limit) setBlockedReason(id, sentence(plan.why));
      else moveProposal(id, "pending", "withdrawn", this.deps.now());
      throw new ProtectionError(plan.limit ? sentence(plan.why) : `This hedge is no longer needed: ${plan.why}.`);
    }

    if (!moveProposal(id, "pending", "executing", this.deps.now(), by)) throw new ProtectionError("This hedge has already been decided.");
    try {
      const amount = Math.min(plan.usdAmount, proposal.usdAmount);
      const outcome = await this.deps.execute("open", proposal.xstockTicker, amount, () => this.settingsStore.get(), by === "user" ? "approved" : "auto");
      moveProposal(id, "executing", "executed", this.deps.now(), by);
      return outcome;
    } catch (err) {
      const reason = sentence(err instanceof Error ? err.message : String(err));
      setBlockedReason(id, reason);
      if (err instanceof RiskLimitError) {
        // Refused before anything was sent, so it can wait for the limit to clear.
        moveProposal(id, "executing", "pending", this.deps.now());
      } else {
        // Anything else may have sent a transaction. Trying again could borrow twice, so it ends here.
        moveProposal(id, "executing", "failed", this.deps.now());
        logger.error({ err, id, ticker: proposal.ticker }, "hedge broke off, not retrying");
        await this.deps.notify(`*The ${proposal.ticker} hedge failed*\n${escapeMd(reason)}\nIt won't be tried again. Check your open hedges before doing anything else.`);
      }
      throw err;
    }
  }

  /**
   * Closes hedges protection opened once their market has reopened. If the app wasn't running at the
   * reopening, that is the first check after it starts again.
   */
  private async closeDue(now: number): Promise<void> {
    for (const xstockTicker of listHedgedTickers()) {
      try {
        const { protection, total } = protectionShortShares(listHedgeFillsBetween(xstockTicker, 0, now + 1));
        if (protection === 0 || (lastSessionEnd(xstockTicker) ?? 0) > now) continue;
        const { livePrice, underlyingTicker } = await this.deps.gap(xstockTicker);
        if (protection * livePrice < DUST_USD) continue;
        const amount = total - protection < 1e-6 ? "all" : protection * livePrice;
        const outcome = await this.deps.execute("unwind", xstockTicker, amount, () => this.settingsStore.get(), "auto:reopen");
        logger.info({ xstockTicker, usdAmount: outcome.usdAmount }, "hedge closed after the reopening");
        await this.deps.notify(`*${outcome.live ? "" : "Simulated: "}closed the ${underlyingTicker} hedge*\nThe market has reopened. Bought back ${usd(outcome.usdAmount)} at ${usd(outcome.priceUsd)}.`);
      } catch (err) {
        logger.error({ err, xstockTicker }, "closing a hedge failed, will retry on the next check");
      }
    }
  }

  private withdrawSold(): void {
    const held = new Set(this.positions().map((p) => p.xstockTicker));
    for (const p of listPendingProposals()) if (!held.has(p.xstockTicker)) moveProposal(p.id, "pending", "withdrawn", this.deps.now());
  }

  private requirePending(id: number): Proposal {
    const proposal = getProposal(id);
    if (!proposal) throw new ProtectionError("There is no such hedge to decide on.");
    if (proposal.status !== "pending") throw new ProtectionError("This hedge has already been decided, or is no longer needed.");
    return proposal;
  }

  /** One thing at a time, so an approval can't land in the middle of a check and spend the same limit twice. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn, fn);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

/** The clock steps forward from the current second, so the reopening is only exact to the minute. */
function sessionEndOf(market: MarketState): number {
  return Math.floor(market.nextTransition.getTime() / 60_000) * 60_000;
}

function sentence(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}${text.endsWith(".") ? "" : "."}`;
}

export function describeProposal(id: number, p: Pick<Proposal, "ticker" | "usdAmount" | "gapPct" | "reason" | "blockedReason">): string {
  return [
    `*Hedge ${p.ticker}?* (${pct(p.gapPct)})`,
    // Broker account labels contain asterisks, which would break the message.
    escapeMd([p.reason, p.blockedReason].filter(Boolean).join(" ")),
    `Yes shorts ${usd(p.usdAmount)} now and closes it when the market reopens. It loses money if the price bounces back.`,
    `/approve ${id} or /decline ${id}`,
  ].join("\n");
}

/** Each user's own Protection, made the first time they need it. They share nothing, so one user's hedge never waits for another's. */
export function protectionPerUser(settingsStore: SettingsStore, deps: Partial<ProtectionDeps> = {}): () => Protection {
  const byUser = new Map<number, Protection>();
  return () => {
    const userId = currentUserId();
    let protection = byUser.get(userId);
    if (!protection) byUser.set(userId, (protection = new Protection(settingsStore, deps)));
    return protection;
  };
}

export function startProtection(protection: () => Protection): () => void {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    forEachUser("protection check", () => protection().tick())
      .then(() => health.ok("protection"))
      .catch((err) => {
        health.failed("protection", err);
        logger.error({ err }, "protection check failed");
      })
      .finally(() => {
        running = false;
      });
  };
  run();
  const timer = setInterval(run, config.GAP_POLL_INTERVAL_SECONDS * 1000);
  return () => clearInterval(timer);
}
