import { describe, expect, it } from "vitest";
import type { Json } from "./app.js";
import { app, MINUTE, MORNING, weekend } from "./weekend.js";

const hosted = () => ({ HOSTED: "true", SIGNUP: "invite", TRUSTED_PROXIES: "0", ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") });
const PASSWORD = "a long test password";

const post = (path: string, body: unknown, cookie = "") =>
  app.raw(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Gap-Guard": "1", Cookie: cookie }, body: JSON.stringify(body) });
const alertsOf = async (cookie: string) => ((await (await app.raw("/api/alerts", { headers: { Cookie: cookie } })).json()) as Json[]).map((a) => a.text as string);

async function signIn(email: string): Promise<string> {
  const res = await post("/api/auth/login", { email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

async function join(email: string): Promise<string> {
  const invite = /#invite=(\S+)/.exec(await app.admin("invite"))![1];
  expect((await post("/api/auth/signup", { email, password: PASSWORD, invite })).status).toBe(200);
  return signIn(email);
}

describe("a hosted copy", () => {
  it("tells everyone whose stocks weren't watched while its host had it frozen, without two quiet minutes", async () => {
    await weekend(hosted);
    await app.start(MORNING);
    const reset = /#reset=(\S+)/.exec(await app.admin("owner", "owner@example.com"))![1];
    expect((await post("/api/auth/reset", { code: reset, password: PASSWORD })).status).toBe(200);
    const owner = await signIn("owner@example.com");
    const holder = await join("holder@example.com");
    const newcomer = await join("newcomer@example.com");
    expect((await post("/api/holdings", { ticker: "QQQ", shares: 10 }, holder)).status).toBe(200);

    // Ten times frozen for over a minute, with only a moment in between.
    for (let i = 1, now = MORNING + MINUTE / 2; i <= 10; i++) {
      await app.setClock((now += 75_000));
      await new Promise((done) => setTimeout(done, 400));
    }
    const paused = /Gap Guard was paused/;
    await app.until("the owner to hear about it", async () => (await alertsOf(owner)).some((text) => paused.test(text)));
    await app.until("the user with stocks to hear about it", async () => (await alertsOf(holder)).some((text) => paused.test(text)));
    await app.settle();
    for (const cookie of [owner, holder]) expect((await alertsOf(cookie)).filter((text) => paused.test(text))).toHaveLength(1);
    expect((await alertsOf(newcomer)).filter((text) => paused.test(text))).toEqual([]);
    expect(app.logs.match(/nothing ran for a while/g)!.length).toBeGreaterThanOrEqual(10);
    expect(app.logs).not.toContain("needs attention");
  });
});
