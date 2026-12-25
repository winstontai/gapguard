import { config, isLiveMode } from "../config.js";
import { listBrokerAccounts } from "../brokerage/store.js";
import { brokerageStatus } from "../brokerage/sync.js";
import { recordHedge, type HedgeOutcome } from "../hedge/executor.js";
import { hedgeWalletMode, type HedgeWalletMode } from "../hedge/wallets.js";
import { simulatedOpenUsd } from "../hedge/openShorts.js";
import { RiskLimitError, WalletSpentError } from "../hedge/riskLimits.js";
import { logger } from "../logger.js";
import { health } from "../ops/health.js";
import { closedSession, type ClosedSession } from "../market/clock.js";
import { getGapReading, type GapReading } from "../market/gap.js";
import { getRollingHedgeUsd, listHedgedTickers, listHedgeFillsBetween, listHoldings } from "../portfolio/db.js";
import { askedNow, type AskedAt, type Settings, type SettingsStore } from "../settings.js";
import { currentUserId } from "../users/context.js";
import { forEachUser } from "../users/users.js";
import { forgetAlert, notifyUser } from "../alerts.js";
import { escapeMd, usd } from "../telegram/format.js";
import type { GapRisk } from "../strategy/risk.js";
import {
  ASK_BEFORE_CLOSE_MS,
  byDollarsAtRisk,
  groupHoldings,
  OPEN_AFTER_CLOSE_MS,
  OPEN_BEFORE_CLOSE_MS,
  planHedge,
  protectionShortShares,
  SHORTABLE,
  staleAccountLabels,
  yearlyCostUsd,
  type Plan,
  type Position,
} from "./plan.js";
import {
  closeInterruptedProposals,
  findSessionProposal,
  getProposal,
  insertProposal,
  lastSessionEnd,
  listApprovedProposals,
  listFailedProposals,
  listPendingProposals,
  moveProposal,
  refreshProposal,
  setBlockedReason,
  type Proposal,
  type ProposalDraft,
} from "./proposals.js";
import { getGapRisk } from "./riskFeed.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const REMIND_EVERY_MS = 60 * 60_000;
const DUST_USD = 1;
/** A message that doesn't arrive is tried less often, but never less than this, and for a day at most. */
const RESEND_WITHIN_MS = 15 * 60_000;
const RESEND_FOR_MS = 24 * 60 * 60_000;
interface Unsent {
  text: string;
  whileOpen?: string;
  since: number;
  times: number;
  retryAt: number;
}
/** A close that keeps being refused is tried less often, but never less than this. */
const RETRY_CLOSE_WITHIN_MS = 10 * 60_000;
const REPEAT_REFUSED_MS = 6 * 60 * 60_000;

/** A request that can't be carried out, with a message meant for the user. */
export class ProtectionError extends Error {}

/** The user's yes came before the close, so the hedge opens then. */
export interface Scheduled {
  scheduled: true;
  ticker: string;
  usdAmount: number;
  opensAt: number;
}

export interface ProtectionDeps {
  now: () => number;
  /** The closed session going on now, or the next one while the market is open. */
  session: (now: number) => ClosedSession;
  risk: (ticker: string, session: ClosedSession) => Promise<GapRisk>;
  gap: (xstockTicker: string) => Promise<GapReading>;
  execute: typeof recordHedge;
  /** Labels of brokerage accounts whose share counts may be out of date. */
  staleAccounts: () => Set<string>;
  /** False: it should have reached the user and didn't, and is worth trying again with the same `retryKey`. */
  notify: (text: string, retryKey?: string) => Promise<boolean>;
  /** Gives up on a message that didn't arrive. */
  forget: (retryKey: string) => void;
  walletMode: () => HedgeWalletMode;
  /** False switches everything off, whatever the settings say. */
  available: boolean;
}

const defaultDeps: ProtectionDeps = {
  now: Date.now,
  session: closedSession,
  risk: getGapRisk,
  gap: getGapReading,
  execute: recordHedge,
  staleAccounts: () => staleAccountLabels(listBrokerAccounts(), brokerageStatus().error !== null, Date.now()),
  notify: notifyUser,
  forget: forgetAlert,
  walletMode: hedgeWalletMode,
  // Simulation only for now. Hedging real money unattended needs more than this: see README.
  available: !isLiveMode,
};

interface Candidate {
  position: Position;
  gap: GapReading;
  risk: GapRisk;
  valueUsd: number;
}

export interface HoldingProtection {
  status: "none" | "watching" | "proposed" | "planned" | "protected" | "unavailable";
  note: string;
  /** How the coming night looks, or null while that isn't known. */
  risk: GapRisk | null;
}

/**
 * Insurance for the hours when a broker is closed. On nights that look risky (or every night, if the user
 * prefers) it hedges part of each holding at the close, by asking first ("approve") or by itself ("auto").
 * One yes covers the round trip, so whatever it opened it also closes once the market is open again. Every hedge goes through recordHedge, so the caps and the kill switch
 * apply exactly as they do to one placed by hand.
 */
export class Protection {
  private readonly deps: ProtectionDeps;
  private readonly tonight = new Map<string, { risk: GapRisk; valueUsd: number }>();
  private readonly reminded = new Map<string, number>();
  /** Messages that didn't arrive, by retry key. */
  private readonly unsent = new Map<string, Unsent>();
  /** Hedges the user was told the separate wallet can't pay for tonight. */
  private readonly toldSpent = new Set<number>();
  /** Automatic closes that were refused, per xStock. */
  private readonly refused = new Map<string, { times: number; retryAt: number; toldAt: number }>();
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
      await this.resend(now);
      await this.expire((p) => p.sessionEnd <= now);
      const settings = this.settingsStore.get();
      if (settings.paused) return;

      await this.closeDue(now);
      this.dropClosed();

      const session = this.deps.session(now);
      const wanted = byDollarsAtRisk(await this.look(session));
      if (settings.protectionMode === "off") return;
      if (now >= session.closeAt + OPEN_AFTER_CLOSE_MS) return this.expire((p) => p.sessionEnd === session.reopenAt);
      if (now < this.askFrom(session)) return;
      for (const candidate of wanted) {
        try {
          await this.check(candidate, session, settings);
        } catch (err) {
          logger.error({ err, ticker: candidate.position.ticker }, "protection check failed");
        }
      }
      this.withdrawSold();
    });
  }

  /** Runs a waiting hedge because the user said yes. */
  approve(id: number): Promise<HedgeOutcome | Scheduled> {
    // Noted before waiting for a turn and for a price.
    const asked = askedNow(this.settingsStore.get());
    return this.exclusive(async () => {
      if (!this.deps.available) throw new ProtectionError("Automatic protection only works in simulation for now.");
      const proposal = this.requireUndecided(id);
      if (proposal.side === "unwind") return this.runUnwind(proposal, asked);
      const now = this.deps.now();
      const opensAt = this.deps.session(now).closeAt - OPEN_BEFORE_CLOSE_MS;
      if (now >= opensAt) return this.run(id, "user");
      if (this.settingsStore.get().paused) throw new ProtectionError("Afterbell is paused. Resume it first.");
      if (!moveProposal(id, "pending", "approved", now, "user")) throw new ProtectionError("This hedge has already been decided.");
      return { scheduled: true, ticker: proposal.ticker, usdAmount: proposal.usdAmount, opensAt };
    });
  }

  /** A no, which also takes back a yes until the hedge has opened. */
  decline(id: number): void {
    const { status, side } = this.requireUndecided(id, true);
    if (side === "unwind") throw new ProtectionError("This hedge stays open until you close it.");
    if (!moveProposal(id, status, "declined", this.deps.now(), "user")) throw new ProtectionError("This hedge has already been decided.");
    logger.info({ id }, "proposed hedge declined");
  }

  setMode(mode: Settings["protectionMode"], changes: Partial<Pick<Settings, "hedgePct" | "hedgeNights">> = {}): void {
    if (mode === "auto" && !this.canActAlone()) {
      throw new ProtectionError("Your wallet asks you to confirm every transaction, so Afterbell can't act on its own with it.");
    }
    this.settingsStore.update({ protectionMode: mode, ...changes });
    logger.warn({ mode, ...changes }, "protection permission changed");
    if (mode === "off") for (const p of this.undecidedOpens()) moveProposal(p.id, p.status, "withdrawn", this.deps.now());
  }

  permissionView(): Record<string, unknown> {
    const settings = this.settingsStore.get();
    const { closeAt, reopenAt } = this.deps.session(this.deps.now());
    return {
      mode: settings.protectionMode,
      hedgePct: settings.hedgePct,
      nights: settings.hedgeNights,
      canActAlone: this.canActAlone(),
      closeAt,
      reopenAt,
      /** What hedging costs in a year at these settings, before anything hedges gain or lose. */
      yearlyCostUsd: this.tonight.size > 0 ? yearlyCostUsd([...this.tonight].map(([ticker, t]) => ({ ticker, valueUsd: t.valueUsd })), settings) : null,
      available: this.deps.available,
      unavailableReason: this.deps.available ? null : "Automatic protection only works in simulation for now.",
      note: this.note(),
      failure: this.failure(),
    };
  }

  proposalsView(): Array<Record<string, unknown>> {
    if (!this.deps.available) return [];
    return [...listPendingProposals(), ...listApprovedProposals()]
      .filter((p) => p.side === "unwind" || p.sessionEnd > this.deps.now())
      .map((p) => ({
        id: p.id,
        side: p.side,
        /** "approved" means the user said yes and it opens at `opensAt`. */
        status: p.status,
        ticker: p.ticker,
        xstockTicker: p.xstockTicker,
        usdAmount: p.usdAmount,
        shares: p.shares,
        livePrice: p.livePrice,
        refClose: p.refClose,
        gapPct: p.gapPct,
        costUsd: p.costUsd,
        exposure: p.shares * p.refClose,
        reason: p.reason,
        blockedReason: p.blockedReason,
        createdAt: p.createdTs,
        ...this.times(p),
      }));
  }

  private times(p: Proposal): { opensAt: number | null; opensNow: boolean; expiresAt: number | null; reopensAt: number } {
    if (p.side === "unwind") return { opensAt: null, opensNow: false, expiresAt: null, reopensAt: p.sessionEnd };
    const { closeAt } = this.deps.session(p.createdTs);
    const opensAt = closeAt - OPEN_BEFORE_CLOSE_MS;
    return { opensAt, opensNow: this.deps.now() >= opensAt, expiresAt: closeAt + OPEN_AFTER_CLOSE_MS, reopensAt: p.sessionEnd };
  }

  holdingView(ticker: string, xstockTicker: string, shortUsd: number): HoldingProtection {
    const risk = this.tonight.get(ticker)?.risk ?? null;
    const view = (status: HoldingProtection["status"], note: string): HoldingProtection => ({ status, note, risk });
    if (shortUsd >= DUST_USD) return view("protected", `${usd(shortUsd)} hedged`);
    if (!SHORTABLE.has(ticker)) return view("unavailable", `${ticker} can't be hedged, only watched`);
    const proposal = this.undecidedOpens().find((p) => p.xstockTicker === xstockTicker);
    if (proposal?.status === "approved") return view("planned", "Will be hedged at the close");
    if (proposal) return view("proposed", "A hedge is waiting for your answer");
    if (!this.deps.available || this.settingsStore.get().protectionMode === "off") return view("none", "Alerts only");
    return view("watching", "Checked before every close");
  }

  private canActAlone(): boolean {
    const mode = this.deps.walletMode();
    return mode === "practice" || mode === "limited";
  }

  /** A wallet that has to confirm each transaction can't be asked hours ahead, because nothing can sign at the close. */
  private askFrom(session: ClosedSession): number {
    return session.closeAt - (this.canActAlone() ? ASK_BEFORE_CLOSE_MS : OPEN_BEFORE_CLOSE_MS);
  }

  private undecidedOpens(): Proposal[] {
    return [...listPendingProposals(), ...listApprovedProposals()].filter((p) => p.side === "open");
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
    if (s.paused) return "Paused. Nothing opens or closes by itself. You can still close open hedges yourself.";
    const failure = this.failure();
    if (failure) return failure;
    if (s.protectionMode === "off") return "Off. You get alerts, but no hedges are proposed.";
    return null;
  }

  private positions(): Position[] {
    return groupHoldings(listHoldings(), this.deps.staleAccounts());
  }

  /** Reads the price and tonight's risk of everything that can be hedged. One that can't be read is left out. */
  private async look(session: ClosedSession): Promise<Candidate[]> {
    const candidates = await Promise.all(
      this.positions()
        .filter((p) => SHORTABLE.has(p.ticker))
        .map(async (position): Promise<Candidate[]> => {
          try {
            const [gap, risk] = await Promise.all([this.deps.gap(position.xstockTicker), this.deps.risk(position.ticker, session)]);
            return [{ position, gap, risk, valueUsd: position.shares * gap.livePrice }];
          } catch (err) {
            logger.error({ err, ticker: position.ticker }, "can't judge tonight's risk");
            return [];
          }
        })
    );
    this.tonight.clear();
    for (const c of candidates.flat()) this.tonight.set(c.position.ticker, { risk: c.risk, valueUsd: c.valueUsd });
    return candidates.flat();
  }

  private plan({ position, gap, risk }: Candidate, session: ClosedSession, settings: Settings, alreadyProposed: boolean): Plan {
    const now = this.deps.now();
    const short = protectionShortShares(listHedgeFillsBetween(position.xstockTicker, 0, now + 1));
    return planHedge({
      position,
      gap,
      risk,
      session,
      shortUsd: short.total * gap.livePrice,
      hedged24hUsd: getRollingHedgeUsd(DAY_MS, now),
      openUsd: simulatedOpenUsd({ ticker: position.xstockTicker, price: gap.livePrice }),
      settings,
      alreadyProposed,
    });
  }

  private async check(candidate: Candidate, session: ClosedSession, settings: Settings): Promise<void> {
    const { position, gap } = candidate;
    const now = this.deps.now();
    const canOpen = now >= session.closeAt - OPEN_BEFORE_CLOSE_MS;
    const existing = findSessionProposal(position.xstockTicker, session.reopenAt);
    if (existing?.status === "approved") {
      if (canOpen) await this.tryRun(existing.id, "user", position.ticker);
      return;
    }
    if (existing && existing.status !== "pending") return; // already decided for this closed session

    const plan = this.plan(candidate, session, settings, existing !== undefined);
    if (plan.kind === "none") {
      if (!existing) return;
      if (plan.limit) setBlockedReason(existing.id, sentence(plan.why));
      else moveProposal(existing.id, "pending", "withdrawn", now);
      return;
    }

    const auto = settings.protectionMode === "auto" && this.canActAlone();
    if (auto && !canOpen) return;
    const draft: ProposalDraft = {
      side: "open",
      sessionEnd: session.reopenAt,
      ticker: position.ticker,
      xstockTicker: position.xstockTicker,
      shares: position.shares,
      livePrice: gap.livePrice,
      refClose: gap.referenceClose,
      gapPct: gap.gapPct,
      // Never raised once shown, so a yes can't end up covering more than the user read.
      usdAmount: Math.min(plan.usdAmount, existing?.usdAmount ?? Infinity),
      costUsd: plan.costUsd,
      reason: plan.needsPerson && !auto ? `${plan.reason} ${plan.needsPerson}` : plan.reason,
      blockedReason: auto ? plan.needsPerson : null,
    };

    let id = existing?.id;
    if (id !== undefined) {
      refreshProposal(id, draft);
    } else {
      id = insertProposal(draft, now);
      logger.info({ id, ticker: position.ticker, usdAmount: draft.usdAmount, auto }, "hedge proposed");
      if (!auto || plan.needsPerson) await this.deps.notify(describeProposal(id, draft, canOpen));
    }
    if (auto && !plan.needsPerson) await this.tryRun(id, "auto", position.ticker);
  }

  /** Opens a hedge nobody is waiting for on screen, and reports it. What only waits for a limit is tried again. */
  private async tryRun(id: number, by: "user" | "auto", ticker: string): Promise<void> {
    try {
      const outcome = await this.run(id, by);
      await this.deps.notify(
        `*${outcome.live ? "" : "Simulated: "}hedged ${ticker}${by === "auto" ? " automatically" : ", as you agreed"}*\nShorted ${usd(outcome.usdAmount)} at ${usd(outcome.priceUsd)}. It closes when the market reopens.`
      );
    } catch (err) {
      // Stays waiting with the reason shown, and is tried again on the next check.
      if (!(err instanceof RiskLimitError || err instanceof ProtectionError)) throw err;
      logger.info({ id, reason: err.message }, "hedge held back");
      if (!(err instanceof WalletSpentError) || this.toldSpent.has(id)) return;
      this.toldSpent.add(id);
      await this.tell(`unopened:${id}`, `*The ${ticker} hedge didn't open*\n${escapeMd(sentence(err.message))}\nUntil then, ${ticker} has no new hedge.`);
    }
  }

  /** Drops hedges it is too late to open, because what they were for may already have happened. Someone who said yes is told. */
  private async expire(isLate: (p: Proposal) => boolean): Promise<void> {
    for (const p of this.undecidedOpens().filter(isLate)) {
      if (!moveProposal(p.id, p.status, "expired", this.deps.now())) continue;
      if (p.status === "approved" && !this.toldSpent.has(p.id)) await this.tell(`unopened:${p.id}`, `*The ${p.ticker} hedge didn't open*\n${escapeMd(p.blockedReason ?? "Afterbell couldn't open it in the two hours after the close.")}`);
    }
  }

  private async run(id: number, by: "user" | "auto"): Promise<HedgeOutcome> {
    if (!this.deps.available) throw new ProtectionError("Automatic protection only works in simulation for now.");
    const proposal = this.requireUndecided(id, true);
    const settings = this.settingsStore.get();
    if (settings.paused) throw new ProtectionError("Afterbell is paused. Resume it first.");

    const now = this.deps.now();
    const session = this.deps.session(now);
    if (proposal.sessionEnd !== session.reopenAt || now >= session.closeAt + OPEN_AFTER_CLOSE_MS) {
      moveProposal(id, proposal.status, "expired", now);
      throw new ProtectionError("It's too late to open this hedge, so it has expired.");
    }

    // The price, the holding and the limits may all have changed since this was shown.
    const position = this.positions().find((p) => p.xstockTicker === proposal.xstockTicker);
    let plan: Plan = { kind: "none", why: "you no longer hold it" };
    if (position) {
      const [gap, risk] = await Promise.all([this.deps.gap(position.xstockTicker), this.deps.risk(position.ticker, session)]);
      plan = this.plan({ position, gap, risk, valueUsd: 0 }, session, settings, true);
    }
    if (plan.kind === "none") {
      if (plan.limit) setBlockedReason(id, sentence(plan.why));
      else moveProposal(id, proposal.status, "withdrawn", now);
      throw new ProtectionError(plan.limit ? sentence(plan.why) : `This hedge is no longer needed: ${plan.why}.`);
    }
    if (proposal.status === "approved" && plan.needsPerson && !proposal.reason.includes(plan.needsPerson)) {
      // Something the user couldn't have known when they said yes.
      moveProposal(id, "approved", "pending", now);
      setBlockedReason(id, plan.needsPerson);
      await this.deps.notify(`*Still hedge ${proposal.ticker}?*\n${escapeMd(plan.needsPerson)}\n/approve ${id} or /decline ${id}`);
      throw new ProtectionError(plan.needsPerson);
    }

    if (!moveProposal(id, proposal.status, "executing", now, by)) throw new ProtectionError("This hedge has already been decided.");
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
        moveProposal(id, "executing", proposal.status, this.deps.now());
      } else {
        // Anything else may have sent a transaction. Trying again could borrow twice, so it ends here.
        moveProposal(id, "executing", "failed", this.deps.now());
        logger.error({ err, id, ticker: proposal.ticker }, "hedge broke off, not retrying");
        await this.tell(`failed:${id}`, `*The ${proposal.ticker} hedge failed*\n${escapeMd(reason)}\nIt won't be tried again. Check your open hedges before doing anything else.`);
      }
      throw err;
    }
  }

  private drop(key: string): void {
    if (this.unsent.delete(key)) this.deps.forget(key);
  }

  /** Tries again what didn't arrive, less and less often, and drops what is no longer true or too old to matter. */
  private async resend(now: number): Promise<void> {
    for (const [key, message] of [...this.unsent]) {
      const over = message.whileOpen !== undefined && protectionShortShares(listHedgeFillsBetween(message.whileOpen, 0, now + 1)).protection === 0;
      if (over || now - message.since >= RESEND_FOR_MS) this.drop(key);
      else if (now >= message.retryAt) await this.tell(key, message.text, message.whileOpen, message);
    }
  }

  /**
   * For what the user has to know: tried again until it arrives. A newer message with the same key replaces it.
   * `whileOpen` is the hedge that has to be open still for the message to be true.
   */
  private async tell(key: string, text: string, whileOpen?: string, earlier?: Unsent): Promise<void> {
    const arrived = await this.deps.notify(text, key).catch((err: unknown) => {
      logger.error({ err, key }, "couldn't send a message");
      return false;
    });
    if (arrived) {
      this.unsent.delete(key);
      return;
    }
    const now = this.deps.now();
    const times = (earlier?.times ?? 0) + 1;
    this.unsent.set(key, { text, whileOpen, since: earlier?.since ?? now, times, retryAt: now + Math.min(RESEND_WITHIN_MS, 60_000 * 2 ** (times - 1)) });
  }

  /**
   * Closes hedges protection opened once their market has reopened. If the app wasn't running at the
   * reopening, that is the first check after it starts again.
   */
  private async closeDue(now: number): Promise<void> {
    for (const xstockTicker of listHedgedTickers()) {
      try {
        const { protection, total } = protectionShortShares(listHedgeFillsBetween(xstockTicker, 0, now + 1));
        const reopenedAt = lastSessionEnd(xstockTicker) ?? 0;
        if (protection === 0) {
          this.refused.delete(xstockTicker);
          this.drop(`refused:${xstockTicker}`);
        }
        if (protection === 0 || reopenedAt > now) continue;
        const gap = await this.deps.gap(xstockTicker);
        const { livePrice, underlyingTicker } = gap;
        if (protection * livePrice < DUST_USD) continue;
        if (!this.canActAlone()) {
          await this.askToClose(gap, protection, reopenedAt, now);
          continue;
        }
        const before = this.refused.get(xstockTicker);
        if (before && now < before.retryAt) continue;
        const amount = total - protection < 1e-6 ? "all" : protection * livePrice;
        const outcome = await this.deps
          .execute("unwind", xstockTicker, amount, () => this.settingsStore.get(), "auto:reopen")
          .catch(async (err: unknown) => {
            await this.closeRefused(xstockTicker, underlyingTicker, err, now);
            throw err;
          });
        this.refused.delete(xstockTicker);
        // The rest can't close straight away, and the user hears about it now.
        if (outcome.rest) this.refused.set(xstockTicker, { times: 1, retryAt: now + RETRY_CLOSE_WITHIN_MS, toldAt: now });
        logger.info({ xstockTicker, usdAmount: outcome.usdAmount }, "hedge closed after the reopening");
        // Whatever was said about it being refused is out of date.
        this.drop(`refused:${xstockTicker}`);
        await this.tell(
          `closed:${xstockTicker}`,
          `*${outcome.live ? "" : "Simulated: "}closed ${outcome.rest ? "part of " : ""}the ${underlyingTicker} hedge*\nThe market has reopened. Bought back ${usd(outcome.usdAmount)} at ${usd(outcome.priceUsd)}.` +
            (outcome.rest ? `\n${escapeMd(outcome.rest)}.` : ""),
          outcome.rest ? xstockTicker : undefined
        );
      } catch (err) {
        logger.error({ err, xstockTicker }, "closing a hedge failed, will retry on the next check");
      }
    }
  }

  /** Tells the user straight away, because until it closes the hedge loses money whenever the stock rises. */
  private async closeRefused(xstockTicker: string, ticker: string, err: unknown, now: number): Promise<void> {
    const before = this.refused.get(xstockTicker);
    const times = (before?.times ?? 0) + 1;
    const tell = !before || now - before.toldAt >= REPEAT_REFUSED_MS;
    this.refused.set(xstockTicker, { times, retryAt: now + Math.min(RETRY_CLOSE_WITHIN_MS, 60_000 * 2 ** (times - 1)), toldAt: tell ? now : before.toldAt });
    if (!tell) return;
    const why = sentence(err instanceof Error ? err.message : String(err));
    await this.tell(`refused:${xstockTicker}`, `*The ${ticker} hedge is still open*\nThe market has reopened, but closing it didn't work. ${escapeMd(why)}\nAfterbell keeps trying. Until it closes, it loses money whenever ${ticker} rises.`, xstockTicker);
  }

  /** For a wallet only the user can sign with. The hedge counts as open until their close has gone through. */
  private async askToClose(gap: GapReading, shares: number, reopenedAt: number, now: number): Promise<void> {
    const { xstockTicker, underlyingTicker: ticker, livePrice } = gap;
    const draft: ProposalDraft = {
      side: "unwind",
      sessionEnd: reopenedAt,
      ticker,
      xstockTicker,
      shares,
      livePrice,
      refClose: gap.referenceClose,
      gapPct: gap.gapPct,
      usdAmount: shares * livePrice,
      costUsd: 0,
      reason: `The market has reopened, so the ${ticker} hedge has done its job. Until you close it, it loses money whenever ${ticker} rises.`,
      blockedReason: null,
    };
    const existing = listPendingProposals().find((p) => p.side === "unwind" && p.xstockTicker === xstockTicker);
    if (existing) refreshProposal(existing.id, { ...draft, blockedReason: existing.blockedReason });
    const id = existing?.id ?? insertProposal(draft, now);
    if (now - (this.reminded.get(xstockTicker) ?? -Infinity) < REMIND_EVERY_MS) return;
    const text = `*Close the ${ticker} hedge?*\n${escapeMd(draft.reason)}\n/approve ${id} closes it. Your wallet will ask you to confirm.`;
    if (await this.deps.notify(text, `close:${id}`)) this.reminded.set(xstockTicker, now);
  }

  private async runUnwind(proposal: Proposal, asked: AskedAt): Promise<HedgeOutcome> {
    const { id, xstockTicker } = proposal;
    const { protection, total } = protectionShortShares(listHedgeFillsBetween(xstockTicker, 0, this.deps.now() + 1));
    if (protection === 0) {
      moveProposal(id, "pending", "withdrawn", this.deps.now());
      throw new ProtectionError("This hedge is already closed.");
    }
    const { livePrice } = await this.deps.gap(xstockTicker);
    if (!moveProposal(id, "pending", "executing", this.deps.now(), "user")) throw new ProtectionError("This hedge has already been decided.");
    try {
      const amount = total - protection < 1e-6 ? "all" : protection * livePrice;
      const outcome = await this.deps.execute("unwind", xstockTicker, amount, () => this.settingsStore.get(), "approved", asked);
      moveProposal(id, "executing", "executed", this.deps.now(), "user");
      this.reminded.delete(xstockTicker);
      return outcome;
    } catch (err) {
      // Closing only ever reduces the hedge, so it is safe to ask again, for example after a no in the wallet.
      moveProposal(id, "executing", "pending", this.deps.now());
      setBlockedReason(id, sentence(err instanceof Error ? err.message : String(err)));
      throw err;
    }
  }

  /** Requests to close a hedge that has been closed some other way. */
  private dropClosed(): void {
    for (const p of listPendingProposals()) {
      if (p.side === "unwind" && protectionShortShares(listHedgeFillsBetween(p.xstockTicker, 0, this.deps.now() + 1)).protection === 0) {
        moveProposal(p.id, "pending", "withdrawn", this.deps.now());
      }
    }
  }

  private withdrawSold(): void {
    const held = new Set(this.positions().map((p) => p.xstockTicker));
    for (const p of this.undecidedOpens()) if (!held.has(p.xstockTicker)) moveProposal(p.id, p.status, "withdrawn", this.deps.now());
  }

  private requireUndecided(id: number, orApproved = false): Proposal {
    const proposal = getProposal(id);
    if (!proposal) throw new ProtectionError("There is no such hedge to decide on.");
    if (proposal.status !== "pending" && !(orApproved && proposal.status === "approved")) throw new ProtectionError("This hedge has already been decided, or is no longer needed.");
    return proposal;
  }

  /** One thing at a time, so an approval can't land in the middle of a check and spend the same limit twice. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn, fn);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

function sentence(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}${text.endsWith(".") ? "" : "."}`;
}

export function describeProposal(id: number, p: Pick<Proposal, "ticker" | "usdAmount" | "costUsd" | "reason" | "blockedReason">, now: boolean): string {
  return [
    `*Hedge ${p.ticker} ${now ? "until the next open" : "tonight"}?*`,
    // Broker account labels contain asterisks, which would break the message.
    escapeMd([p.reason, p.blockedReason].filter(Boolean).join(" ")),
    `Yes shorts ${usd(p.usdAmount)} ${now ? "now" : "just before the close"} and closes it when the market reopens. It costs about ${usd(p.costUsd)}, and it loses what the stock gains if it rises.`,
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
