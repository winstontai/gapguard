import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchPatiently } from "../src/market/http.js";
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
