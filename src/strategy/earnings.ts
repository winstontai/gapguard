/**
 * Company results are the biggest overnight risk a single stock has, and past prices can't show them coming.
 * This works out whether a closed session holds results, from dates the company announced and from when it
 * reported before.
 */
const DAY_MS = 24 * 60 * 60_000;
/** Companies keep to the same weekday, 52 weeks on. */
const YEAR_MS = 364 * DAY_MS;
/** How far from last year's date results still count as due. All but a few since 2015 were inside it. */
const WINDOW_MS = 8 * DAY_MS;
/** Nights this close to last year's date are treated as risky even without an announced date. */
const LIKELY_MS = 1.5 * DAY_MS;
const QUARTER_MS = 45 * DAY_MS;
/** No company goes longer than this between quarterly results, so something is missing. */
const OVERDUE_MS = 107 * DAY_MS;

export interface ResultsDates {
  /** When earlier results came out, oldest first. Null when they couldn't be read. */
  past: number[] | null;
  /** Results dates the company has announced. Null when it has no source we can read, or that couldn't be read. */
  announced: number[] | null;
}

export interface ResultsNight {
  /**
   * tonight: results come out before the next open. likely: probably tonight, from last year's date.
   * due: some time around now. unknown: dates couldn't be read. clear: none expected.
   */
  state: "tonight" | "likely" | "due" | "unknown" | "clear";
  /** The date last year's points to, when no date is announced. */
  expected: number | null;
}

export function resultsNight({ past, announced }: ResultsDates, session: { closeAt: number; reopenAt: number }): ResultsNight {
  const { closeAt, reopenAt } = session;
  const night = (state: ResultsNight["state"], expected: number | null = null): ResultsNight => ({ state, expected });

  if ([...(announced ?? []), ...(past ?? [])].some((at) => at >= closeAt && at < reopenAt)) return night("tonight");
  // The next date is known, and it isn't tonight.
  if (announced?.some((at) => at >= reopenAt)) return night("clear");
  if (!past?.length) return night(announced ? "clear" : "unknown");

  const before = past.filter((at) => at < closeAt);
  const last = before.at(-1);
  if (last === undefined) return night("unknown");
  if (closeAt - last < QUARTER_MS) return night("clear");
  const expected = before
    .map((at) => at + YEAR_MS)
    .filter((at) => at - last > QUARTER_MS)
    .sort((a, b) => Math.abs(a - closeAt) - Math.abs(b - closeAt))[0];
  if (expected !== undefined) {
    // A weekend counts from its nearest end, so a Monday date isn't far from Friday's close.
    const away = Math.max(0, closeAt - expected, expected - reopenAt);
    if (away <= LIKELY_MS && Math.abs(expected - closeAt) <= 4 * DAY_MS) return night("likely", expected);
    if (away <= WINDOW_MS) return night("due", expected);
  }
  return closeAt - last > OVERDUE_MS ? night("due", null) : night("clear");
}

/** Whether to treat the night as risky whatever the price history says. */
export const resultsAreRisky = ({ state }: Pick<ResultsNight, "state">): boolean => state === "tonight" || state === "likely";
