import { config } from "../config.js";
import { logger } from "../logger.js";
import { escapeMd } from "../telegram/format.js";
import { OWNER_ID } from "../users/context.js";

/** The app looks at the clock far more often than this. A longer gap means that nothing in it ran: the computer slept, or its host froze it. */
const GAP_MS = 60_000;
export const LOOK_EVERY_MS = 10_000;
/** Less than this changes nothing: a check may be this late without anyone being told. */
const WORTH_TELLING_MS = 10 * 60_000;
/** Macs wake up for a few seconds many times in one sleep. Only after this long is the sleep over. */
const SETTLED_MS = 2 * 60_000;
/** A hosted copy should never pause, so there pauses are told at once, but not more often than this. */
const TOLD_EVERY_MS = 60 * 60_000;
/** Hosted: shorter pauses this close together count as one problem. */
const TOGETHER_MS = 60 * 60_000;
/** A message that still hasn't arrived by then is given up on. */
const KEPT_MS = 7 * 24 * 60 * 60_000;

interface Gap {
  id: number;
  from: number;
  to: number;
  ms: number;
  /** How long the app had been awake when it started. */
  awakeAt: number;
}

/** Time that passes only while the app can run, so a night's sleep isn't mistaken for something that broke. */
export class AwakeClock {
  private last: number;
  private awakeMs = 0;
  private pausedMs = 0;
  private lastId = 0;
  /** Oldest first. */
  gaps: Gap[] = [];
  /** Called right after a gap, so that a host that keeps freezing the app can't keep the news from getting out. */
  onGap: () => void = () => {};

  constructor(private readonly wall: () => number = Date.now) {
    this.last = wall();
  }

  /** Milliseconds awake since the app started. */
  now(): number {
    const to = this.wall();
    const from = this.last;
    const ms = to - from;
    this.last = to;
    if (ms > GAP_MS) {
      this.pausedMs += ms;
      this.gaps = [...this.gaps.filter((gap) => to - gap.to < KEPT_MS), { id: ++this.lastId, from, to, ms, awakeAt: this.awakeMs }];
      logger.warn({ from: new Date(from).toISOString(), to: new Date(to).toISOString(), seconds: Math.round(ms / 1000) }, "nothing ran for a while");
      this.onGap();
    } else if (ms > 0) this.awakeMs += ms; // Below zero, somebody set the clock back.
    return this.awakeMs;
  }

  /** Milliseconds since the app started, pauses included. */
  elapsed(): number {
    return this.now() + this.pausedMs;
  }
}

/** Tells each user when nothing was watched. */
export class PauseNotices {
  /** Per user, the last gap they were told about and when that was. */
  private readonly told = new Map<number, { id: number; at: number }>();

  constructor(
    private readonly clock: AwakeClock,
    private readonly hosted: boolean
  ) {}

  /** `watchedSince` is when there was first something to watch for this user. `notify` answers false if it wasn't delivered; the next call tries again. */
  async tell(userId: number, watchedSince: number, notify: (text: string) => Promise<boolean>): Promise<void> {
    const awake = this.clock.now();
    const told = this.told.get(userId);
    const pauses = this.untold(told?.id ?? 0, watchedSince);
    const last = pauses.at(-1);
    if (!last || total(pauses) < WORTH_TELLING_MS) return;
    const due = this.hosted ? !told || this.clock.elapsed() - told.at >= TOLD_EVERY_MS : awake - last.awakeAt >= SETTLED_MS;
    if (!due) return;
    const at = this.clock.elapsed();
    // A pause that starts while this is being sent is told separately.
    if (await notify(this.hosted ? describePauses(pauses, userId === OWNER_ID) : describeSleep(pauses))) this.told.set(userId, { id: last.id, at });
  }

  /** Leaves out short pauses that were over before the next one. */
  private untold(after: number, watchedSince: number): Gap[] {
    let pauses: Gap[] = [];
    for (const gap of this.clock.gaps) {
      if (gap.id <= after || gap.to <= watchedSince) continue;
      const before = pauses.at(-1);
      if (before && gap.awakeAt - before.awakeAt >= (this.hosted ? TOGETHER_MS : SETTLED_MS) && total(pauses) < WORTH_TELLING_MS) pauses = [];
      pauses.push(gap);
    }
    return pauses;
  }
}

const total = (gaps: Gap[]) => gaps.reduce((sum, gap) => sum + gap.ms, 0);

function describeSleep(gaps: Gap[]): string {
  // In the computer's own time zone, because this is about the computer.
  const at = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
  return [
    "*Nothing was watched while the computer slept*",
    escapeMd(`From ${at.format(gaps[0]!.from)} to ${at.format(gaps.at(-1)!.to)}, Afterbell couldn't send alerts, or open or close hedges${gaps.length > 1 ? ", apart from a few short moments" : ""}. It is watching again.`),
    "To avoid this, keep the computer awake, above all around the market's close and opening.",
  ].join("\n");
}

/** It may pause again any moment, so this doesn't say that everything is fine now. */
function describePauses(gaps: Gap[], owner: boolean): string {
  const at = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  const when = `from ${at.format(gaps[0]!.from)} to ${at.format(gaps.at(-1)!.to)}`;
  return [
    "*Afterbell was paused, so nothing was watched*",
    escapeMd(gaps.length === 1 ? `This was ${when}.` : `This happened ${gaps.length} times ${when}, for ${Math.round(total(gaps) / 60_000)} minutes in total.`),
    "While paused it couldn't send alerts, or open or close hedges. Check any hedge you have open.",
    ...(owner ? ["This is a fault of the server or its host, which has to keep Afterbell running all the time. The log lists every pause."] : []),
  ].join("\n");
}

export const awake = new AwakeClock();
export const pauseNotices = new PauseNotices(awake, config.HOSTED);
