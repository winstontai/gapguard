import { describe, expect, it } from "vitest";
import { closedSession } from "../src/market/clock.js";
import { announcedResults, resultsFilings } from "../src/market/earnings.js";
import { resultsAreRisky, resultsNight } from "../src/strategy/earnings.js";
import { gapAfterResults, withResults, type GapRisk } from "../src/strategy/risk.js";

const at = (iso: string) => Date.parse(iso);
const nightOf = (day: string) => closedSession(at(`${day}T18:00:00Z`));
// Tesla's real filings.
const TESLA = ["2025-01-29T21:09Z", "2025-04-22T20:10Z", "2025-07-23T20:14Z", "2025-10-22T20:06Z", "2026-01-28T21:11Z", "2026-04-22T20:10Z", "2026-07-22T20:35Z", "2026-10-21T20:41Z"].map(at);
const judge = (day: string, past: number[] | null, announced: number[] | null = null) => resultsNight({ past, announced }, nightOf(day));
const before = (day: string) => TESLA.filter((t) => t < at(`${day}T00:00:00Z`));

describe("nights with company results", () => {
  it("knows the night from an announced date, after the close or before the open", () => {
    const nvidia = [at("2027-02-24T22:00:00Z")];
    expect(judge("2027-02-24", TESLA, nvidia).state).toBe("tonight");
    expect(judge("2027-02-23", TESLA, nvidia).state).toBe("clear");
    expect(judge("2027-02-23", TESLA, [at("2027-02-24T12:00:00Z")]).state).toBe("tonight");
    expect(judge("2027-02-24", null, nvidia).state).toBe("tonight"); // the filings are down, the calendar isn't
  });

  it("without one, goes by the same weekday a year earlier and says it isn't sure", () => {
    expect(judge("2026-07-22", before("2026-07-22")).state).toBe("likely");
    expect(judge("2027-01-27", TESLA).state).toBe("likely");
    expect(judge("2027-01-27", TESLA).expected).toBe(at("2027-01-27T21:11Z"));
    expect(judge("2027-01-21", TESLA).state).toBe("due");
    expect(judge("2027-02-03", TESLA).state).toBe("due");
    expect(judge("2026-12-15", TESLA).state).toBe("clear");
  });

  it("is done once the results are out", () => {
    expect(judge("2026-10-21", TESLA).state).toBe("tonight");
    expect(judge("2026-10-22", TESLA).state).toBe("clear");
  });

  it("doesn't call a night clear when nothing could be read, or results never came", () => {
    expect(judge("2026-12-15", null).state).toBe("unknown");
    expect(judge("2026-12-15", []).state).toBe("unknown");
    expect(judge("2027-02-20", TESLA)).toEqual({ state: "due", expected: null });
  });

  it("makes likely results risky, and only warns about the rest", () => {
    const calm: GapRisk = { sizePct: 1.5, calmerPct: 20, risky: false, results: null };
    const night = (state: "tonight" | "likely" | "due" | "unknown" | "clear") => withResults(calm, "TSLA", { state, expected: at("2027-01-27T21:11Z") }, 6.2);
    expect(night("tonight")).toMatchObject({ sizePct: 6.2, risky: true, results: { note: expect.stringContaining("6.2%") } });
    expect(night("likely")).toMatchObject({ risky: true, results: { note: expect.stringContaining("isn't confirmed") } });
    expect(night("due")).toMatchObject({ sizePct: 1.5, risky: false, results: { note: expect.stringContaining("January 27") } });
    expect(night("unknown")).toMatchObject({ risky: false, results: { note: expect.stringContaining("Couldn't check") } });
    expect(night("clear")).toBe(calm);
    expect(resultsAreRisky({ state: "due" })).toBe(false);
  });

  it("measures the gap after recent results", () => {
    const bar = (day: string, open: number, close: number) => ({ sessionStartTs: at(`${day}T14:30:00Z`), open, close, dividend: 0 });
    const bars = [bar("2026-01-27", 100, 100), bar("2026-01-28", 101, 100), bar("2026-01-29", 92, 95)];
    expect(gapAfterResults(bars, TESLA)).toBeCloseTo(8, 6);
    expect(gapAfterResults(bars, [])).toBeNull();
  });
});

describe("reading the sources", () => {
  it("keeps results filings and leaves out Tesla's delivery counts and morning filings", () => {
    const rows: [string, string, string][] = [
      ["8-K", "2.02,9.01", "2026-01-28T21:11:00.000Z"],
      ["8-K", "2.02,9.01", "2024-01-02T21:29:00.000Z"],
      ["8-K", "2.02", "2026-01-29T14:00:00.000Z"],
      ["8-K", "5.02", "2026-03-03T21:11:00.000Z"],
      ["10-Q", "", "2026-04-23T21:11:00.000Z"],
    ];
    expect(resultsFilings({ form: rows.map((r) => r[0]), items: rows.map((r) => r[1]), acceptanceDateTime: rows.map((r) => r[2]) })).toEqual([at("2026-01-28T21:11:00Z")]);
  });

  it("reads NVIDIA's Pacific times, winter and summer, and refuses a calendar it can't understand", () => {
    const event = (Title: string, StartDate: string) => ({ Title, StartDate });
    expect(
      announcedResults({ GetEventListResult: [event("NVIDIA 4th Quarter FY27 Financial Results", "02/24/2027 14:00:00"), event("NVIDIA 1st Quarter FY28 Financial Results", "05/26/2027 14:00:00"), event("A conference", "01/06/2027 08:30:00")] })
    ).toEqual([at("2027-02-24T22:00:00Z"), at("2027-05-26T21:00:00Z")]);
    expect(() => announcedResults({})).toThrow();
    expect(() => announcedResults({ GetEventListResult: [event("A conference", "01/06/2027 08:30:00")] })).toThrow();
    expect(() => announcedResults({ GetEventListResult: [event("NVIDIA 4th Quarter Financial Results", "24 February")] })).toThrow();
  });
});
