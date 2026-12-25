import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchPatiently } from "../src/market/http.js";
import { AwakeClock, PauseNotices } from "../src/ops/awake.js";
import { Health } from "../src/ops/health.js";

const MINUTE = 60_000;

describe("Health", () => {
  let now: number;
  let health: Health;
  let sent: string[];
  let delivers: boolean;
  const tell = () =>
    health.tellOwner(async (text) => {
      if (delivers) sent.push(text);
      return delivers;
    });

  beforeEach(() => {
    now = 0;
    health = new Health(() => now);
    sent = [];
    delivers = true;
  });

  it("stays quiet through a short outage", async () => {
    health.failed("prices", new Error("503"));
    now = 9 * MINUTE;
    await tell();
    health.ok("prices");
    now = 60 * MINUTE;
    await tell();
    expect(sent).toEqual([]);
    expect(health.view()).toEqual({ ok: true, parts: { prices: "ok" } });
  });

  it("tells the owner once about a lasting one, and once when it is over", async () => {
    health.failed("prices", new Error("bad_status"));
    now = 10 * MINUTE;
    health.failed("prices", new Error("bad_status"));
    await tell();
    await tell();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Live prices");
    expect(sent[0]).toContain("bad\\_status");
    expect(health.view()).toEqual({ ok: false, parts: { prices: "broken" } });
    health.ok("prices");
    await tell();
    await tell();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("working again");
  });

  it("tries again if the message wasn't delivered", async () => {
    health.failed("broker", new Error("x"));
    now = 11 * MINUTE;
    delivers = false;
    await tell();
    delivers = true;
    await tell();
    expect(sent).toHaveLength(1);
  });

  it("notices a check that silently stopped", async () => {
    health.ok("checks");
    health.ok("broker"); // runs hourly, so silence means nothing
    now = 11 * MINUTE;
    await tell();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("stopped running");
    expect(health.view().parts).toEqual({ checks: "broken", broker: "ok" });
    expect(health.stalled()).toBe(true);
  });
});

describe("a computer that sleeps", () => {
  let wall: number;
  let clock: AwakeClock;
  let notices: PauseNotices;
  let health: Health;
  let sent: string[];
  let delivers: boolean;
  const notify = async (text: string) => {
    if (delivers) sent.push(text);
    return delivers;
  };
  /** Awake for this long, with the regular checks running or stuck. */
  const awakeFor = async (ms: number, checksRun = true) => {
    for (let passed = 0; passed < ms; passed += 10_000) {
      wall += 10_000;
      clock.now();
      if (checksRun) health.ok("checks");
      await health.tellOwner(notify);
      await notices.tell(1, 0, notify);
    }
  };
  /** The first thing that runs after waking is the health check, before any other check has had its turn. */
  const sleepFor = async (ms: number) => {
    wall += ms;
    await health.tellOwner(notify);
    await notices.tell(1, 0, notify);
  };

  beforeEach(async () => {
    wall = Date.UTC(2026, 11, 25, 2, 49);
    clock = new AwakeClock(() => wall);
    notices = new PauseNotices(clock, false);
    health = new Health(() => clock.now());
    sent = [];
    delivers = true;
    await awakeFor(MINUTE);
  });

  it("doesn't call a check stopped after a sleep, and says once that nothing was watched", async () => {
    await sleepFor(84 * MINUTE);
    expect(health.stalled()).toBe(false);
    expect(health.view().ok).toBe(true);
    expect(sent).toEqual([]);
    await awakeFor(30 * MINUTE);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/Nothing was watched while the computer slept/);
  });

  it("tells about a sleep with short wake-ups once, when it is really over", async () => {
    for (let i = 0; i < 6; i++) {
      await sleepFor(17 * MINUTE);
      await awakeFor(20_000);
    }
    expect(sent).toEqual([]);
    await awakeFor(5 * MINUTE);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/apart from a few short moments/);
  });

  it("still warns about a check that stopped, also when the computer sleeps in between", async () => {
    await awakeFor(6 * MINUTE, false);
    await sleepFor(60 * MINUTE);
    expect(sent).toEqual([]);
    await awakeFor(6 * MINUTE, false);
    expect(health.stalled()).toBe(true);
    expect(sent.filter((text) => /stopped running/.test(text))).toHaveLength(1);
  });

  it("says nothing about a nap or a clock that was set back", async () => {
    await sleepFor(5 * MINUTE);
    await awakeFor(5 * MINUTE);
    await sleepFor(-60 * MINUTE);
    await awakeFor(5 * MINUTE);
    expect(sent).toEqual([]);
  });

  it("tries again if the message wasn't delivered, and puts a second sleep into the same one", async () => {
    delivers = false;
    await sleepFor(30 * MINUTE);
    await awakeFor(3 * MINUTE);
    await sleepFor(30 * MINUTE);
    await awakeFor(3 * MINUTE);
    delivers = true;
    await awakeFor(3 * MINUTE);
    expect(sent).toHaveLength(1);
  });
});

describe("a hosted copy that gets frozen", () => {
  const SECOND = 1000;
  let wall: number;
  let clock: AwakeClock;
  let health: Health;
  let notices: PauseNotices;
  let sent: { at: number; to: string; text: string }[];
  let delivers: boolean;
  const start = Date.UTC(2026, 11, 25, 2);
  const say = (to: string) => async (text: string) => {
    if (delivers) sent.push({ at: Math.round((wall - start) / MINUTE), to, text });
    return delivers;
  };
  const look = async () => {
    await health.tellOwner(say("health"));
    await notices.tell(1, 0, say("owner"));
  };
  /** Frozen, then free, over and over, with the regular checks stuck or running. */
  const freeze = async (frozenMs: number, freeMs: number, forMs: number, checksRun = false) => {
    for (const end = wall + forMs; wall < end; ) {
      wall += frozenMs;
      await look();
      for (let free = 0; free < freeMs; free += 5 * SECOND) {
        wall += 5 * SECOND;
        if (checksRun) health.ok("checks");
        await look();
      }
    }
  };
  const to = (who: string) => sent.filter((m) => m.to === who);

  beforeEach(() => {
    wall = start;
    clock = new AwakeClock(() => wall);
    health = new Health(() => clock.elapsed(), () => clock.now());
    notices = new PauseNotices(clock, true);
    sent = [];
    delivers = true;
    health.ok("checks");
  });

  it("doesn't put off the warning about a stuck check", async () => {
    await freeze(70 * SECOND, 10 * SECOND, 30 * MINUTE);
    expect(to("health")).toHaveLength(1);
    expect(to("health")[0]!.text).toMatch(/stopped running/);
    expect(to("health")[0]!.at).toBeLessThanOrEqual(17);
    expect(to("owner")[0]!.at).toBeLessThanOrEqual(13);
  });

  it("tells the owner without a free moment between freezes, and again every hour, not every time", async () => {
    await freeze(70 * SECOND, 0, 24 * 60 * MINUTE);
    expect(to("owner")[0]!.at).toBeLessThanOrEqual(12);
    expect(to("owner")[0]!.text).toMatch(/Afterbell was paused.*\n.*9 times/);
    expect(to("owner")[0]!.text).not.toMatch(/computer slept/);
    expect(to("owner").length).toBeGreaterThanOrEqual(23);
    expect(to("owner").length).toBeLessThanOrEqual(24);
  });

  it("tells about one long freeze at once, without calling the checks stopped", async () => {
    wall += 84 * MINUTE;
    await look();
    expect(health.stalled()).toBe(false);
    expect(health.view().ok).toBe(true);
    await freeze(0, 20 * MINUTE, 20 * MINUTE, true);
    expect(sent.map((m) => m.to)).toEqual(["owner"]);
  });

  it("says nothing about a short freeze now and then", async () => {
    await freeze(2 * MINUTE, 90 * MINUTE, 24 * 60 * MINUTE, true);
    expect(sent).toEqual([]);
  });

  it("tries again if the message wasn't delivered", async () => {
    delivers = false;
    wall += 20 * MINUTE;
    await look();
    delivers = true;
    await look();
    await look();
    expect(to("owner")).toHaveLength(1);
  });

  it("tells each user on their own, and nobody about time before they had stocks", async () => {
    const tellAll = async () => {
      await notices.tell(2, start - MINUTE, say("early"));
      await notices.tell(3, wall - MINUTE, say("during"));
      await notices.tell(4, wall + MINUTE, say("late"));
      await notices.tell(5, Infinity, say("no stocks"));
    };
    wall += 30 * MINUTE;
    await tellAll();
    await tellAll();
    expect(sent.map((m) => m.to)).toEqual(["early", "during"]);
    // Only the owner can do something about the server.
    expect(sent[0]!.text).not.toMatch(/server/);
    await look();
    expect(to("owner")[0]!.text).toMatch(/server/);
  });
});

describe("fetchPatiently", () => {
  const answers = (...statuses: number[]) => vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: statuses.shift() ?? 200 })));
  const waits: number[] = [];
  const sleep = async (ms: number) => waits.push(ms);
  beforeEach(() => void (waits.length = 0));

  it("waits out a rate limit", async () => {
    answers(429, 429, 200);
    expect((await fetchPatiently("http://x", {}, sleep)).status).toBe(200);
    expect(waits).toEqual([1000, 2500]);
  });

  it("gives up on an outage after one more try, and doesn't repeat a refusal", async () => {
    answers(503, 503, 200);
    expect((await fetchPatiently("http://x", {}, sleep)).status).toBe(503);
    answers(400, 200);
    expect((await fetchPatiently("http://x", {}, sleep)).status).toBe(400);
    expect(waits).toEqual([1000]);
  });
});
