import { z } from "zod";
import { config } from "./config.js";
import { currentUserId } from "./users/context.js";
import { getSettingsOverrides, setSettingOverride } from "./portfolio/db.js";

/**
 * Tunable operating parameters, distinct from config.ts (secrets/env plumbing).
 * Adjustable at runtime via Telegram /limits commands; persisted overrides
 * live in portfolio/db.ts and are merged over these defaults.
 */
export const settingsSchema = z.object({
  maxUsdPerHedge: z.number().positive(),
  maxDailyUsd: z.number().positive(),
  /** Most that may be hedged at once, across every open hedge. Follows the daily limit until it is set. */
  maxOpenUsd: z.number().positive().optional(),
  minSecondsBetweenHedges: z.number().nonnegative(),
  gapAlertThresholdPct: z.number().nonnegative(),
  paused: z.boolean().default(false),
  /** off = alerts only, approve = propose each hedge and wait for a yes, auto = hedge without asking. */
  protectionMode: z.enum(["off", "approve", "auto"]).default("approve"),
  /** Which nights to protect: the riskiest fifth, or all of them. */
  hedgeNights: z.enum(["risky", "every"]).default("risky"),
  /** Share of a holding's value that automatic protection hedges. */
  hedgePct: z.number().positive().max(100).default(50),
});

/** A setting the user asked for that can't be accepted, with a message meant for them. */
export class InvalidSettingError extends Error {}

export type Settings = z.infer<typeof settingsSchema>;

export function openLimitUsd(settings: Settings): number {
  return settings.maxOpenUsd ?? settings.maxDailyUsd;
}

/** Whether a change lets Gap Guard hedge more, sooner or with less asking. Someone who got in must not be able to do that easily. */
export function loosens(before: Settings, changes: Partial<Settings>): boolean {
  const after = { ...before, ...changes };
  return (
    after.maxUsdPerHedge > before.maxUsdPerHedge ||
    after.maxDailyUsd > before.maxDailyUsd ||
    openLimitUsd(after) > openLimitUsd(before) ||
    after.hedgePct > before.hedgePct ||
    after.minSecondsBetweenHedges < before.minSecondsBetweenHedges ||
    (after.protectionMode === "auto" && (before.protectionMode !== "auto" || (after.hedgeNights === "every" && before.hedgeNights !== "every"))) ||
    (before.paused && !after.paused)
  );
}

export function defaultSettings(): Settings {
  return settingsSchema.parse({
    maxUsdPerHedge: config.MAX_USD_PER_HEDGE,
    maxDailyUsd: config.MAX_DAILY_USD,
    minSecondsBetweenHedges: config.MIN_SECONDS_BETWEEN_HEDGES,
    gapAlertThresholdPct: config.GAP_ALERT_THRESHOLD_PCT,
    paused: false,
  });
}

const stops = new Map<number, number>();

/** How often this user has pressed Stop since the app started, also while it was stopped already. */
export const stopsPressed = (): number => stops.get(currentUserId()) ?? 0;

/** How things stood when a person asked for something, so that a Stop pressed while it waits its turn still counts against it. */
export interface AskedAt {
  paused: boolean;
  stops: number;
}
export const askedNow = (settings: Settings): AskedAt => ({ paused: settings.paused, stops: stopsPressed() });

/**
 * The current user's settings: their own changes on top of the defaults. Read from the database each
 * time, so one store serves every user and a change counts everywhere at once.
 */
export class SettingsStore {
  get(): Settings {
    return settingsSchema.parse({ ...defaultSettings(), ...getSettingsOverrides() });
  }

  set<K extends keyof Settings>(key: K, value: Settings[K]): void {
    settingsSchema.parse({ ...this.get(), [key]: value });
    setSettingOverride(key, value);
    if (key === "paused" && value) stops.set(currentUserId(), stopsPressed() + 1);
  }

  /** Changes several settings together, or none of them if any value is invalid. */
  update(changes: Partial<Settings>): void {
    const updated = settingsSchema.parse({ ...this.get(), ...changes });
    if (updated.maxUsdPerHedge > updated.maxDailyUsd) throw new InvalidSettingError("The per-hedge limit can't be above the daily limit.");
    if (updated.maxUsdPerHedge > openLimitUsd(updated)) throw new InvalidSettingError("The per-hedge limit can't be above the limit on all open hedges.");
    for (const [key, value] of Object.entries(changes)) setSettingOverride(key, value);
  }
}
