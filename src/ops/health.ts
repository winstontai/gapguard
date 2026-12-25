import { config } from "../config.js";
import { logger } from "../logger.js";
import { escapeMd } from "../telegram/format.js";
import { awake, LOOK_EVERY_MS } from "./awake.js";

/** What Gap Guard depends on. Each reports in as it works or fails; nothing here makes requests of its own. */
const PARTS = {
  checks: { name: "The regular check of your holdings", effect: "Drops aren't noticed until this is fixed." },
  protection: { name: "Automatic protection", effect: "No hedge is proposed, opened or closed until this is fixed." },
  prices: { name: "Live prices (Jupiter)", effect: "Drops aren't noticed and hedges can't open or close until this is fixed." },
  closes: { name: "Stock market prices (Yahoo Finance)", effect: "Drops can't be measured until this is fixed." },
  broker: { name: "Reading your brokerage account", effect: "The last known holdings are still used." },
  telegram: { name: "Telegram", effect: "Alerts only appear on the dashboard and in the log." },
} as const;
export type Part = keyof typeof PARTS;

/** Short outages fix themselves. Past this they need a person. */
const ALERT_AFTER_MS = 10 * 60_000;
const LOOP_STALL_MS = Math.max(ALERT_AFTER_MS, config.GAP_POLL_INTERVAL_SECONDS * 5_000);
/** These run on a timer, so silence is a failure too. */
const LOOPS: Part[] = ["checks", "protection"];

interface PartState {
  okAt: number | null;
  failingSince: number | null;
  error: string | null;
  alerted: boolean;
}

export class Health {
  private readonly parts = new Map<Part, PartState>();

  /** `now` stands still while the computer sleeps: nothing runs then, and nothing is broken. */
  constructor(private readonly now: () => number = () => awake.now()) {}

  ok(part: Part): void {
    const state = this.state(part);
    if (state.failingSince !== null) logger.info({ part, downForMs: this.now() - state.failingSince }, "working again");
    Object.assign(state, { okAt: this.now(), failingSince: null, error: null });
  }

  failed(part: Part, err: unknown): void {
    const state = this.state(part);
    if (state.failingSince === null) {
      state.failingSince = this.now();
      logger.warn({ part, err }, "stopped working");
    }
    state.error = err instanceof Error ? err.message : String(err);
  }

  /** What has been broken long enough to matter, or null if it is fine. */
  private problem(part: Part): string | null {
    const state = this.parts.get(part);
    if (!state) return null;
    if (state.failingSince !== null && this.now() - state.failingSince >= ALERT_AFTER_MS) return state.error;
    if (LOOPS.includes(part) && state.okAt !== null && this.now() - state.okAt >= LOOP_STALL_MS) return "It has stopped running. Restart Gap Guard.";
    return null;
  }

  /** For a monitoring tool. Says which part is broken, not why, because the reason can quote other services. */
  view(): { ok: boolean; parts: Partial<Record<Part, "ok" | "failing" | "broken">> } {
    const parts: Partial<Record<Part, "ok" | "failing" | "broken">> = {};
    for (const [part, state] of this.parts) parts[part] = this.problem(part) !== null ? "broken" : state.failingSince !== null ? "failing" : "ok";
    return { ok: !Object.values(parts).includes("broken"), parts };
  }

  /** Whether one of the loops has stopped, which only a restart fixes. */
  stalled(): boolean {
    return LOOPS.some((part) => {
      const okAt = this.parts.get(part)?.okAt;
      return okAt !== undefined && okAt !== null && this.now() - okAt >= LOOP_STALL_MS;
    });
  }

  /** Tells the owner once when a part breaks and once when it works again. `notify` answers false if it wasn't delivered. */
  async tellOwner(notify: (text: string) => Promise<boolean>): Promise<void> {
    for (const [part, state] of this.parts) {
      const problem = this.problem(part);
      const { name, effect } = PARTS[part];
      if (problem !== null && !state.alerted) {
        logger.error({ part, problem }, "needs attention");
        if (await notify(`*${name}: not working*\n${effect}\nReason: ${escapeMd(problem.slice(0, 300))}`)) state.alerted = true;
      } else if (problem === null && state.alerted && state.failingSince === null) {
        if (await notify(`*${name}: working again*`)) state.alerted = false;
      }
    }
  }

  private state(part: Part): PartState {
    let state = this.parts.get(part);
    if (!state) this.parts.set(part, (state = { okAt: null, failingSince: null, error: null, alerted: false }));
    return state;
  }
}

export const health = new Health();

export function startHealthAlerts(notify: (text: string) => Promise<boolean>): () => void {
  let running = false;
  const look = setInterval(() => awake.now(), LOOK_EVERY_MS);
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    health
      .tellOwner(notify)
      .then(() => awake.tellOwner(notify))
      .catch((err) => logger.error({ err }, "health alert failed"))
      .finally(() => {
        running = false;
      });
  }, config.GAP_POLL_INTERVAL_SECONDS * 1000);
  return () => {
    clearInterval(look);
    clearInterval(timer);
  };
}
