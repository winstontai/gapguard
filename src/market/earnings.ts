import { resultsNight, type ResultsDates, type ResultsNight } from "../strategy/earnings.js";
import { logger } from "../logger.js";
import type { ClosedSession } from "./clock.js";
import { fetchPatiently, shareFor } from "./http.js";

const HOUR_MS = 3_600_000;
const REFRESH_MS = 6 * HOUR_MS;
/** Dates already read are still good for a while if a source goes down. */
const KEEP_MS = 7 * 24 * HOUR_MS;

/** The stocks that can be hedged and report results. Funds don't, and nothing else gets a forecast. */
const COMPANIES: Record<string, { cik: string; events?: string }> = {
  // NVIDIA's own investor calendar, which lists its results dates weeks ahead. It matched all 36 since 2018.
  NVDA: { cik: "0001045810", events: "https://investor.nvidia.com/feed/Event.svc/GetEventList?eventSelection=3&pageSize=400&languageId=1" },
  // Tesla publishes its dates only on pages that turn programs away.
  TSLA: { cik: "0001318605" },
};
const HEADERS = { "User-Agent": "gapguard/0.1", Accept: "application/json" };

export interface Filings {
  form: string[];
  items: string[];
  acceptanceDateTime: string[];
}

/** When quarterly results were filed with the SEC (8-K, item 2.02), after the close. */
export function resultsFilings(filings: Filings): number[] {
  return filings.form
    .flatMap((form, i) => {
      const at = Date.parse(filings.acceptanceDateTime[i]!);
      const time = new Date(at);
      const evening = time.getUTCHours() >= 19 || time.getUTCHours() < 4;
      // Tesla files its delivery counts under the same item in the first days of a quarter.
      const deliveries = time.getUTCMonth() % 3 === 0 && time.getUTCDate() <= 10;
      return form === "8-K" && filings.items[i]!.includes("2.02") && evening && !deliveries ? [at] : [];
    })
    .sort((a, b) => a - b);
}

const pacific = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "2-digit", hourCycle: "h23" });

/** Reads a time such as "02/24/2027 14:00:00", which NVIDIA gives in Pacific time. */
function pacificTime(text: string): number {
  const m = /^(\d\d)\/(\d\d)\/(\d{4}) (\d\d):(\d\d)/.exec(text);
  if (!m) return NaN;
  const [, month, day, year, hour, minute] = m.map(Number) as [number, number, number, number, number, number];
  const at = (offset: number) => Date.UTC(year, month - 1, day, hour + offset, minute);
  return Number(pacific.format(at(8))) === hour ? at(8) : at(7);
}

export function announcedResults(feed: { GetEventListResult?: { Title: string; StartDate: string }[] }): number[] {
  const events = feed.GetEventListResult;
  if (!events?.length) throw new Error("the investor calendar came back empty");
  const dates = events.filter((e) => /quarter.*results/i.test(e.Title)).map((e) => pacificTime(e.StartDate));
  // It lists every quarter since 2018, so none at all, or one without a readable date, means the feed has changed.
  if (dates.length === 0 || dates.some(Number.isNaN)) throw new Error("the investor calendar can't be understood any more");
  return dates;
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetchPatiently(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res.json();
}

const shared = shareFor<number[]>(REFRESH_MS);
const kept = new Map<string, { at: number; dates: number[] }>();

/** Reads one source, falling back on what it said earlier this week. Null when there is nothing to go on. */
async function read(key: string, load: () => Promise<number[]>): Promise<number[] | null> {
  try {
    const dates = await shared(key, load);
    if (kept.get(key)?.dates !== dates) kept.set(key, { at: Date.now(), dates });
    return dates;
  } catch (err) {
    logger.warn({ err, source: key }, "can't read results dates");
    const old = kept.get(key);
    return old && Date.now() - old.at < KEEP_MS ? old.dates : null;
  }
}

export async function getResultsDates(ticker: string): Promise<ResultsDates | null> {
  const company = COMPANIES[ticker];
  if (!company) return null;
  const { cik, events } = company;
  const [past, announced] = await Promise.all([
    read(`${ticker} filings`, async () => {
      const body = (await getJson(`https://data.sec.gov/submissions/CIK${cik}.json`)) as { filings: { recent: Filings } };
      return resultsFilings(body.filings.recent);
    }),
    events ? read(`${ticker} calendar`, async () => announcedResults((await getJson(events)) as Parameters<typeof announcedResults>[0])) : null,
  ]);
  return { past, announced };
}

/** Whether a stock reports before the next open. Null for funds, which don't report. */
export async function getResultsNight(ticker: string, session: ClosedSession): Promise<{ night: ResultsNight; past: number[] } | null> {
  const dates = await getResultsDates(ticker);
  return dates && { night: resultsNight(dates, session), past: dates.past ?? [] };
}
