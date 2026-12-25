import { escapeMd } from "../telegram/format.js";

/** The app looks at the clock far more often than this. A longer gap means that nothing in it ran, mostly because the computer slept. */
const GAP_MS = 60_000;
export const LOOK_EVERY_MS = 10_000;
/** Shorter sleeps change nothing: a check may be this late without anyone being told. */
const WORTH_TELLING_MS = 10 * 60_000;
/** Macs wake up for a few seconds many times in one sleep. Only after this long is the sleep over. */
const SETTLED_MS = 2 * 60_000;

/** Time that passes only while the app can run, so a night's sleep isn't mistaken for something that broke. */
export class AwakeClock {
  private last: number;
  private awakeMs = 0;
  private sleep: { from: number; to: number; ms: number; wokeAtMs: number; times: number } | null = null;

  constructor(private readonly wall: () => number = Date.now) {
    this.last = wall();
  }

  /** Milliseconds awake since the app started. */
  now(): number {
    const wall = this.wall();
    const gap = wall - this.last;
    if (gap > GAP_MS) {
      this.sleep = { from: this.sleep?.from ?? this.last, to: wall, ms: (this.sleep?.ms ?? 0) + gap, wokeAtMs: this.awakeMs, times: (this.sleep?.times ?? 0) + 1 };
    } else if (gap > 0) this.awakeMs += gap; // Below zero, somebody set the clock back.
    this.last = wall;
    return this.awakeMs;
  }

  /** Tells the owner once about a sleep that is over, and tries again if the message wasn't delivered. */
  async tellOwner(notify: (text: string) => Promise<boolean>): Promise<void> {
    const awake = this.now();
    const sleep = this.sleep;
    if (!sleep || awake - sleep.wokeAtMs < SETTLED_MS) return;
    // A sleep that starts while this is being sent is told separately.
    this.sleep = null;
    if (sleep.ms < WORTH_TELLING_MS || (await notify(describe(sleep)))) return;
    const later = this.sleep as typeof sleep | null;
    this.sleep = later ? { ...later, from: sleep.from, ms: sleep.ms + later.ms, times: sleep.times + later.times } : sleep;
  }
}

function describe({ from, to, times }: { from: number; to: number; times: number }): string {
  // In the computer's own time zone, because this is about the computer.
  const at = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
  return [
    "*Nothing was watched while the computer slept*",
    escapeMd(`From ${at.format(from)} to ${at.format(to)}, Gap Guard couldn't send alerts, or open or close hedges${times > 1 ? ", apart from a few short moments" : ""}. It is watching again.`),
    "To avoid this, keep the computer awake, above all around the market's close and opening.",
  ].join("\n");
}

export const awake = new AwakeClock();
