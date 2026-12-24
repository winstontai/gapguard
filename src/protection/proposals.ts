import { getDb } from "../portfolio/db.js";
import { currentUserId } from "../users/context.js";

export type ProposalStatus = "pending" | "approved" | "executing" | "executed" | "failed" | "declined" | "expired" | "withdrawn";

export interface Proposal {
  id: number;
  side: "open" | "unwind";
  /** When the market reopens, epoch ms. Identifies the closed session. */
  sessionEnd: number;
  ticker: string;
  xstockTicker: string;
  usdAmount: number;
  shares: number;
  livePrice: number;
  refClose: number;
  gapPct: number;
  /** Expected cost of opening and closing it, in dollars. */
  costUsd: number;
  reason: string;
  status: ProposalStatus;
  blockedReason: string | null;
  createdTs: number;
}

export type ProposalDraft = Omit<Proposal, "id" | "status" | "createdTs">;

const COLUMNS = `id, side, session_end AS sessionEnd, ticker, xstock_ticker AS xstockTicker, usd_amount AS usdAmount, shares,
  live_price AS livePrice, ref_close AS refClose, gap_pct AS gapPct, cost_usd AS costUsd, reason, status, blocked_reason AS blockedReason, created_ts AS createdTs`;

export function insertProposal(draft: ProposalDraft, now: number): number {
  const result = getDb()
    .prepare(
      `INSERT INTO hedge_proposals (user_id, side, session_end, ticker, xstock_ticker, usd_amount, shares, live_price, ref_close, gap_pct, cost_usd, reason, status, blocked_reason, created_ts)
       VALUES (@userId, @side, @sessionEnd, @ticker, @xstockTicker, @usdAmount, @shares, @livePrice, @refClose, @gapPct, @costUsd, @reason, 'pending', @blockedReason, @now)`
    )
    .run({ ...draft, now, userId: currentUserId() });
  return Number(result.lastInsertRowid);
}

/** Refreshes a waiting proposal with current numbers. Does nothing once it has been decided. */
export function refreshProposal(id: number, draft: ProposalDraft): void {
  getDb()
    .prepare(
      `UPDATE hedge_proposals SET usd_amount = @usdAmount, shares = @shares, live_price = @livePrice, ref_close = @refClose,
              gap_pct = @gapPct, cost_usd = @costUsd, reason = @reason, blocked_reason = @blockedReason WHERE id = @id AND user_id = @userId AND status = 'pending'`
    )
    .run({
      id,
      userId: currentUserId(),
      usdAmount: draft.usdAmount,
      shares: draft.shares,
      livePrice: draft.livePrice,
      refClose: draft.refClose,
      gapPct: draft.gapPct,
      costUsd: draft.costUsd,
      reason: draft.reason,
      blockedReason: draft.blockedReason,
    });
}

export function getProposal(id: number): Proposal | undefined {
  return getDb().prepare(`SELECT ${COLUMNS} FROM hedge_proposals WHERE id = ? AND user_id = ?`).get(id, currentUserId()) as Proposal | undefined;
}

export function listPendingProposals(): Proposal[] {
  return getDb().prepare(`SELECT ${COLUMNS} FROM hedge_proposals WHERE user_id = ? AND status = 'pending' ORDER BY id ASC`).all(currentUserId()) as Proposal[];
}

/** Hedges the user has said yes to, waiting for the close. */
export function listApprovedProposals(): Proposal[] {
  return getDb().prepare(`SELECT ${COLUMNS} FROM hedge_proposals WHERE user_id = ? AND status = 'approved' ORDER BY id ASC`).all(currentUserId()) as Proposal[];
}

/** Hedges that broke off in a closed session that hasn't ended yet. */
export function listFailedProposals(now: number): Proposal[] {
  return getDb().prepare(`SELECT ${COLUMNS} FROM hedge_proposals WHERE user_id = ? AND status = 'failed' AND session_end > ? ORDER BY id ASC`).all(currentUserId(), now) as Proposal[];
}

/** The latest proposal for a holding in this closed session, ignoring withdrawn ones. */
export function findSessionProposal(xstockTicker: string, sessionEnd: number): Proposal | undefined {
  return getDb()
    .prepare(
      `SELECT ${COLUMNS} FROM hedge_proposals WHERE user_id = ? AND side = 'open' AND xstock_ticker = ? AND session_end = ? AND status != 'withdrawn' ORDER BY id DESC LIMIT 1`
    )
    .get(currentUserId(), xstockTicker, sessionEnd) as Proposal | undefined;
}

/** Moves a proposal on only if it is still in `from`, so two clicks can't both act on it. */
export function moveProposal(id: number, from: ProposalStatus, to: ProposalStatus, now: number, decidedBy: "user" | "auto" | null = null): boolean {
  return (
    getDb()
      .prepare(`UPDATE hedge_proposals SET status = ?, decided_by = COALESCE(?, decided_by), decided_ts = ? WHERE id = ? AND user_id = ? AND status = ?`)
      .run(to, decidedBy, now, id, currentUserId(), from).changes === 1
  );
}

export function setBlockedReason(id: number, reason: string | null): void {
  getDb().prepare(`UPDATE hedge_proposals SET blocked_reason = ? WHERE id = ? AND user_id = ?`).run(reason, id, currentUserId());
}

/** When the market reopens after the latest session protection acted in for this holding. */
export function lastSessionEnd(xstockTicker: string): number | null {
  const row = getDb()
    .prepare(`SELECT MAX(session_end) AS ts FROM hedge_proposals WHERE user_id = ? AND side = 'open' AND xstock_ticker = ? AND status IN ('executing', 'executed', 'failed')`)
    .get(currentUserId(), xstockTicker) as { ts: number | null };
  return row.ts;
}

/** Drops hedges nobody opened before the market reopened. A request to close one never expires. */
export function expireProposals(now: number): void {
  getDb().prepare(`UPDATE hedge_proposals SET status = 'expired', decided_ts = ? WHERE user_id = ? AND side = 'open' AND status IN ('pending', 'approved') AND session_end <= ?`).run(now, currentUserId(), now);
}

/** A proposal caught mid-hedge by a crash. It may have gone through, so it is never retried. */
export function closeInterruptedProposals(now: number): number {
  return getDb().prepare(`UPDATE hedge_proposals SET status = 'failed', blocked_reason = 'Gapguard stopped in the middle of this hedge.', decided_ts = ? WHERE user_id = ? AND status = 'executing'`).run(now, currentUserId()).changes;
}
