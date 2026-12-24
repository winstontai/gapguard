import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { describe, expect, it } from "vitest";
import { telegramEnv, type Json } from "./app.js";
import { app, SATURDAY, weekend, world } from "./weekend.js";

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
    const home = await app.raw("/", { redirect: "manual" });
    expect(home.headers.get("location")).toBe("/login");
    for (const path of ["/api/state", "/api/trades", "/api/alerts"]) expect((await app.raw(path)).status, path).toBe(401);
    for (const path of ["/api/hedge", "/api/pause", "/api/limits", "/api/permission"]) expect((await post(path, {})).status, path).toBe(401);
    expect(await (await app.raw("/api/auth/options")).json()).toEqual({ signup: "closed", onePerson: true, live: false });
    expect((await post("/api/auth/signup", { email: "b@example.com", password: "another long password" })).status).toBe(400);
    await expect(app.admin("invite")).rejects.toThrow("one person");

    const cookie = await signIn();
    const state = await (await app.raw("/api/state", { headers: { Cookie: cookie } })).json() as Json;
    expect(state.account).toMatchObject({ email: EMAIL, owner: true, hosted: false });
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

    // Blocked later: the next message that fails shows it.
    world.blocked = true;
    await ask("/api/account/telegram/test");
    expect(await works()).toBe(false);
    expect((await open()).error).toMatch(/connect Telegram/);
  });
});
