import type { ClosedSession } from "../market/clock.js";
import { getResultsNight } from "../market/earnings.js";
import { shareFor } from "../market/http.js";
import { getDailyBars } from "../market/referenceClose.js";
import { gapAfterResults, gapRisk, withResults, type GapRisk } from "../strategy/risk.js";

const REFRESH_MS = 15 * 60_000;
// The forecast needs two years of history for each night of the past year.
const HISTORY = "5y";
// A close is at most 6.5 hours after the session began.
const SAME_DAY_MS = 7 * 3_600_000;

const shared = shareFor<GapRisk>(REFRESH_MS);

/** Tonight's risk for a stock, from its daily prices and its results dates. The same for every user, so it is looked up once. */
export function getGapRisk(ticker: string, session: ClosedSession): Promise<GapRisk> {
  return shared(`${ticker}:${session.reopenAt}`, async () => {
    const [daily, results] = await Promise.all([getDailyBars(ticker, HISTORY), getResultsNight(ticker, session)]);
    const bars = daily.flatMap(({ sessionStartTs, open, close, dividend = 0 }) =>
      open !== null && close !== null && sessionStartTs < session.closeAt ? [{ sessionStartTs, open, close, dividend }] : []
    );
    const last = bars.at(-1);
    if (!last || session.closeAt - last.sessionStartTs > SAME_DAY_MS) throw new Error(`${ticker} has no price for its latest session yet`);
    const risk = gapRisk(bars, session.reopenAt);
    if (!risk) throw new Error(`${ticker} hasn't traded long enough for a risk forecast`);
    return results ? withResults(risk, ticker, results.night, gapAfterResults(bars, results.past)) : risk;
  });
}
