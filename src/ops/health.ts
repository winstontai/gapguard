import { config } from "../config.js";
import { logger } from "../logger.js";
import { escapeMd } from "../telegram/format.js";
import { awake, LOOK_EVERY_MS } from "./awake.js";

/** What Afterbell depends on. Each reports in as it works or fails; nothing here makes requests of its own. */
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
/** After a pause, how long a part gets to run again before it counts as broken. */
const CHANCE_MS = Math.min(2 * config.GAP_POLL_INTERVAL_SECONDS * 1000, ALERT_AFTER_MS);

/** `awake` leaves out the time in which nothing could run. */
interface Moment {
  at: number;
  awake: number;
}

interface PartState {
  okAt: Moment | null;
  failingSince: Moment | null;
  error: string | null;
  alerted: boolean;
}

export class Health {
  private readonly parts = new Map<Part, PartState>();

  /**
   * On somebody's own computer both clocks stand still while it sleeps: nothing runs then, and nothing is broken.
   * A hosted copy should never pause, so there `now` keeps going, or pauses would put off the warning about a real fault.
   */
  constructor(
    private readonly now: () => number = () => awake.now(),
    private readonly awakeNow: () => number = now
  ) {}

  private moment(): Moment {
    return { at: this.now(), awake: this.awakeNow() };
  }

  private lasted(since: Moment, ms: number): boolean {
    const { at, awake } = this.moment();
    return at - since.at >= ms && awake - since.awake >= CHANCE_MS;
  }

  ok(part: Part): void {
    const state = this.state(part);
    if (state.failingSince !== null) logger.info({ part, downForMs: this.now() - state.failingSince.at }, "working again");
    Object.assign(state, { okAt: this.moment(), failingSince: null, error: null });
  }

  failed(part: Part, err: unknown): void {
    const state = this.state(part);
    if (state.failingSince === null) {
      state.failingSince = this.moment();
      logger.warn({ part, err }, "stopped working");
    }
    state.error = err instanceof Error ? err.message : String(err);
  }

  /** What has been broken long enough to matter, or null if it is fine. */
  private problem(part: Part): string | null {
    const state = this.parts.get(part);
    if (!state) return null;
    if (state.failingSince !== null && this.lasted(state.failingSince, ALERT_AFTER_MS)) return state.error;
    if (LOOPS.includes(part) && state.okAt !== null && this.lasted(state.okAt, LOOP_STALL_MS)) return "It has stopped running. Restart Afterbell.";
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
      return okAt !== undefined && okAt !== null && this.lasted(okAt, LOOP_STALL_MS);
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

export const health = config.HOSTED ? new Health(() => awake.elapsed(), () => awake.now()) : new Health();

/** Runs `work` on a timer, but never twice at the same time. Returns how to run it now, and how to stop it. */
function regularly(what: string, work: () => Promise<void>): { run: () => void; stop: () => void } {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    work()
      .catch((err) => logger.error({ err }, `${what} failed`))
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(run, config.GAP_POLL_INTERVAL_SECONDS * 1000);
  return { run, stop: () => clearInterval(timer) };
}

/** `tellPauses` tells everyone it concerns about time in which nothing was watched. */
export function startHealthAlerts(notify: (text: string) => Promise<boolean>, tellPauses: () => Promise<void>): () => void {
  const look = setInterval(() => awake.now(), LOOK_EVERY_MS);
  const alerts = regularly("health alert", () => health.tellOwner(notify));
  // Apart from the others, so that a slow message to one user can't hold up a warning to the owner.
  const pauses = regularly("pause notice", tellPauses);
  awake.onGap = () => {
    alerts.run();
    pauses.run();
  };
  return () => {
    awake.onGap = () => {};
    clearInterval(look);
    alerts.stop();
    pauses.stop();
  };
}
