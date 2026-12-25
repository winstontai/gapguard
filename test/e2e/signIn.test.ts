import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import { telegramEnv, type Json } from "./app.js";
import { app, EVENING, MORNING, SATURDAY, weekend, world } from "./weekend.js";

const live = () => ({ RUN_MODE: "mainnet-live", WALLET_PRIVATE_KEY: bs58.encode(Keypair.generate().secretKey) });
const EMAIL = "owner@example.com", PASSWORD = "owner test password";

const post = (path: string, body: unknown, cookie = "") =>
  app.raw(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Gap-Guard": "1", Cookie: cookie }, body: JSON.stringify(body) });

/** As the owner does it: the admin command's link, a password, then signing in. Returns the cookie. */
async function signIn(): Promise<string> {
  const code = /#reset=(\S+)/.exec(await app.admin("owner", EMAIL))![1];
  expect((await post("/api/auth/reset", { code, password: PASSWORD })).status).toBe(200);
  const res = await post("/api/auth/login", { email: EMAIL, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

describe("signing in on a one-person copy", () => {
  it("is needed before live mode will start", async () => {
    await weekend(live);
    await expect(app.start(SATURDAY)).rejects.toThrow("REQUIRE_SIGN_IN=true");
  });

  it("keeps everything behind the owner's password, and lets nobody else sign up", async () => {
    await weekend(() => ({ REQUIRE_SIGN_IN: "true", SIGNUP: "open" }));
    await app.start(SATURDAY);
    expect(app.logs).toContain("nobody can sign in yet");
    const goes = async (path: string, cookie = "") => (await app.raw(path, { redirect: "manual", headers: { Cookie: cookie } })).headers.get("location");
    expect(await goes("/")).toBe("/welcome");
    expect(await goes("/start")).toBe("/login");
    for (const path of ["/welcome", "/welcome.js", "/style.css", "/fonts/archivo.woff2", "/api/gaps"]) expect((await app.raw(path)).status, path).toBe(200);
    expect(await goes("/app.js")).toBe("/login");
    for (const path of ["/api/state", "/api/trades", "/api/alerts"]) expect((await app.raw(path)).status, path).toBe(401);
    for (const path of ["/api/hedge", "/api/pause", "/api/limits", "/api/permission"]) expect((await post(path, {})).status, path).toBe(401);
    expect(await (await app.raw("/api/auth/options")).json()).toEqual({ signup: "closed", onePerson: true, live: false });
    expect((await post("/api/auth/signup", { email: "b@example.com", password: "another long password" })).status).toBe(400);
    await expect(app.admin("invite")).rejects.toThrow("one person");

    const cookie = await signIn();
    const state = await (await app.raw("/api/state", { headers: { Cookie: cookie } })).json() as Json;
    expect(state.account).toMatchObject({ email: EMAIL, owner: true, hosted: false });
    expect(await goes("/", cookie)).toBeNull();
    // Someone who has signed in here before goes straight to signing in again, not to the introduction.
    expect((await post("/api/auth/logout", {}, cookie)).status).toBe(200);
    expect(await goes("/", cookie)).toBe("/login");
    // This computer only, still.
    expect((await app.raw("/api/state", { headers: { Cookie: cookie, Origin: "https://evil.example" } })).status).toBe(403);
  });

  it("leaves Telegram able to stop and tighten in live mode, but not to open hedges or loosen", async () => {
    await weekend((w) => ({ ...live(), ...telegramEnv(w), REQUIRE_SIGN_IN: "true" }));
    await app.start(SATURDAY);
    // The sign-in page says hedges are practice unless this is true.
    expect(await (await app.raw("/api/auth/options")).json()).toMatchObject({ live: true });
    const cookie = await signIn();
    const expected: [string, RegExp][] = [
      ["/hedge QQQ 50", /only be opened on the dashboard/],
      ["/approve 1", /only be opened on the dashboard/],
      ["/pause", /Paused/],
      ["/resume", /Not changed/],
      ["/limits maxPerHedge 50", /set to \$50/],
      ["/limits maxPerHedge 60", /Not changed/],
      ["/protect auto", /Not changed/],
      ["/decline 1", /no such hedge/],
      ["/unwind", /Usage: \/unwind/],
    ];
    for (const [command, reply] of expected) {
      const before = world.messages.length;
      world.say(command);
      await app.until(command, () => world.messages.slice(before).some((m) => reply.test(m.text)));
    }
    const state = await (await app.raw("/api/state", { headers: { Cookie: cookie } })).json() as Json;
    expect(state).toMatchObject({ live: true, limits: { paused: true, maxUsdPerHedge: 50 } });
    expect(world.messages.some((m) => /Executing/.test(m.text))).toBe(false);
  });

  it("opens no real hedge until Telegram has received a test message, but always lets one be closed", async () => {
    await weekend((w) => ({ ...live(), ...telegramEnv(w), REQUIRE_SIGN_IN: "true" }));
    await app.start(SATURDAY);
    const cookie = await signIn();
    const ask = async (path: string, body: unknown = {}) => {
      const res = await post(path, body, cookie);
      return { status: res.status, error: ((await res.json()) as Json).error as string | undefined };
    };
    const open = () => ask("/api/hedge", { ticker: "QQQ", amount: 50 });
    const works = async () => ((await (await app.raw("/api/state", { headers: { Cookie: cookie } })).json()) as Json).account.telegramWorks;

    expect((await open()).error).toMatch(/connect Telegram/);
    expect((await ask("/api/unwind", { ticker: "QQQ", amount: "all" })).error).not.toMatch(/Telegram/);
    expect((await ask("/api/pause", { paused: true })).status).toBe(200);
    expect((await ask("/api/pause", { paused: false })).status).toBe(200);

    world.blocked = true;
    expect(await ask("/api/account/telegram/test")).toMatchObject({ status: 400 });
    expect(await works()).toBe(false);
    world.blocked = false;
    expect((await ask("/api/account/telegram/test")).status).toBe(200);
    expect(world.messages.at(-1)!.text).toMatch(/This is a test/);
    expect(await works()).toBe(true);
    // Past Telegram, it stops because no wallet is connected.
    expect((await open()).error).toMatch(/connect your wallet/);

    // Another bot has to show that it reaches the user too. A new token for the same bot doesn't.
    for (const [token, still] of [["999999:another-bot", false], ["123456:renewed-token", true]] as const) {
      await app.kill();
      world.telegramToken = token;
      app.change({ TELEGRAM_BOT_TOKEN: token });
      await app.start(SATURDAY);
      expect(await works(), token).toBe(still);
    }

    // Blocked later: the next message that fails shows it.
    world.blocked = true;
    await ask("/api/account/telegram/test");
    expect(await works()).toBe(false);
    expect((await open()).error).toMatch(/connect Telegram/);
  });

  it("never acts on its own with real money, even if it was allowed to in practice", async () => {
    await weekend(() => ({}));
    await app.start(MORNING);
    expect((await app.post("/api/permission", { mode: "auto", nights: "every" })).status).toBe(200);
    await app.kill();

    app.change({ ...live(), REQUIRE_SIGN_IN: "true" });
    await app.start(EVENING);
    const cookie = await signIn();
    const read = async () => (await (await app.raw("/api/state", { headers: { Cookie: cookie } })).json()) as Json;
    await app.until("the holdings", async () => (await read()).holdings.length > 0);
    await app.settle();
    expect(await read()).toMatchObject({ live: true, proposals: [], hedges: [], permission: { available: false, canActAlone: false, unavailableReason: expect.stringMatching(/only works in simulation/) } });

    await post("/api/permission", { mode: "approve" }, cookie);
    expect((await post("/api/permission", { mode: "auto" }, cookie)).status).toBe(400);
    expect((await read()).permission.mode).toBe("approve");
    expect((await post("/api/wallet/limited/plan", { hedgeUsd: 50 }, cookie)).status).toBe(400);
  });
});
