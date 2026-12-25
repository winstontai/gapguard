import { afterAll, describe, expect, it, vi } from "vitest";

const keys = vi.hoisted(() => {
  const made = { a: Buffer.alloc(32, 1).toString("base64"), b: Buffer.alloc(32, 2).toString("base64") };
  Object.assign(process.env, {
    RUN_MODE: "mainnet-dry-run",
    HOSTED: "true",
    PUBLIC_URL: "https://gapguard.example.com",
    ENCRYPTION_KEY: made.a,
    ENCRYPTION_KEY_OLD: "",
    SOLANA_RPC_URL: "http://127.0.0.1:1",
    SOLANA_WS_URL: "ws://127.0.0.1:1",
    WALLET_PRIVATE_KEY: "",
    WALLET_KEYPAIR_PATH: "",
    TELEGRAM_BOT_TOKEN: "",
    SNAPTRADE_CLIENT_ID: "CID",
    SNAPTRADE_CONSUMER_KEY: "SECRET",
    SNAPTRADE_PLAN: "commercial",
    MAX_USD_PER_HEDGE: "100",
    MAX_DAILY_USD: "500",
    MIN_SECONDS_BETWEEN_HEDGES: "0",
    DATABASE_PATH: ":memory:",
    LOG_LEVEL: "silent",
  });
  return made;
});

import { listAlerts, notifyUser, plainText } from "../src/alerts.js";
import { createConnectLink, forgetConnections } from "../src/brokerage/sync.js";
import { signRequest } from "../src/brokerage/snaptrade.js";
import { AwakeClock, PauseNotices } from "../src/ops/awake.js";
import { watchedSince } from "../src/ops/watched.js";
import { addHolding, getDb, insertHedge } from "../src/portfolio/db.js";
import { loosens, settingsSchema } from "../src/settings.js";
import { OWNER_ID, runAsUser } from "../src/users/context.js";
import { seal, unseal } from "../src/users/crypto.js";
import { checkPassword, hashPassword } from "../src/users/password.js";
import { assertSecretsReadable, deleteSecret, getSecret, setSecret } from "../src/users/secrets.js";
import { base32, checkTwoFactor, codeAt, finishTwoFactor, hasTwoFactor, startTwoFactor } from "../src/users/totp.js";
import { confirmSession, findUserByTelegram, issueCode, linkTelegram, readSession, redeemCode, resetPassword, setPassword, signUp, startSession, unlinkTelegram, checkLogin } from "../src/users/users.js";
import { clientAddress, visitorOf } from "../src/web/auth.js";
import { checkRequest } from "../src/web/guard.js";
import { RateLimit } from "../src/web/rateLimit.js";

const DAY = 86_400_000;
let made = 0;
const newUser = () => signUp({ email: `u${++made}@example.com`, password: "a long test password", invite: issueCode("invite", null, DAY) });
afterAll(() => getDb().close());

describe("since when a user's stocks are watched", () => {
  const joined = Date.UTC(2026, 0, 5);
  const user = async () => {
    const id = await newUser();
    getDb().prepare(`UPDATE users SET created_ts = ? WHERE id = ?`).run(joined, id);
    return {
      id,
      trade: (side: "open" | "unwind", ts: number, usdAmount = 100) =>
        runAsUser(id, () => insertHedge({ ts, xstockTicker: "TSLAX", mint: "m", side, usdAmount, priceUsd: 100, gapPctAtHedge: null, txSignature: null, status: "dry-run", triggeredBy: null, notes: null })),
      stock: (ts: number) => runAsUser(id, () => getDb().prepare(`UPDATE holdings SET added_ts = ? WHERE id = ?`).run(ts, addHolding("TSLA", "TSLAX", 1))),
      since: () => runAsUser(id, watchedSince),
    };
  };

  it("counts from the hedge that is still open, or the first stock if that was earlier", async () => {
    const { trade, stock, since } = await user();
    expect(since()).toBe(Infinity);
    trade("open", joined + DAY);
    expect(since()).toBe(joined + DAY);
    trade("unwind", joined + 2 * DAY);
    expect(since()).toBe(Infinity);
    trade("open", joined + 5 * DAY);
    trade("open", joined + 6 * DAY);
    trade("unwind", joined + 7 * DAY, 50);
    expect(since()).toBe(joined + 5 * DAY);
    stock(joined + 6 * DAY);
    expect(since()).toBe(joined + 5 * DAY);
    stock(joined + 4 * DAY);
    expect(since()).toBe(joined + 4 * DAY);
  });

  it("never goes back before they joined, except for the owner", async () => {
    const { stock, trade, since } = await user();
    stock(joined - DAY);
    trade("open", joined - DAY);
    expect(since()).toBe(joined);
    expect(runAsUser(OWNER_ID, watchedSince)).toBe(0);
  });

  it("keeps a new user with an open hedge from hearing about a pause before that", async () => {
    const { id, trade, since } = await user();
    let now = joined - DAY;
    const clock = new AwakeClock(() => now);
    const notices = new PauseNotices(clock, true);
    const sent: string[] = [];
    const tell = () => notices.tell(id, since(), async (text) => sent.push(text) > 0);
    now += 60 * 60_000;
    clock.now();
    trade("open", joined + 60_000);
    await tell();
    expect(sent).toEqual([]);
    for (; now < joined + 120_000; now += 30_000) clock.now();
    now += 60 * 60_000;
    await tell();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/This was from/);
  });
});

describe("stored secrets", () => {
  it("open only for the same user and purpose, and only unchanged", () => {
    const sealed = seal("token", "user:2:moomoo");
    expect(sealed).not.toContain("token");
    expect(unseal(sealed, "user:2:moomoo")).toBe("token");
    expect(seal("token", "user:2:moomoo")).not.toBe(sealed);
    expect(() => unseal(sealed, "user:3:moomoo")).toThrow();
    expect(() => unseal(sealed, "user:2:totp")).toThrow();
    const parts = sealed.split(".");
    for (const i of [2, 3, 4]) {
      const changed = [...parts];
      changed[i] = (changed[i]![0] === "A" ? "B" : "A") + changed[i]!.slice(1);
      expect(() => unseal(changed.join("."), "user:2:moomoo")).toThrow();
    }
    // A shortened tag would be easier to guess.
    expect(() => unseal([...parts.slice(0, 3), parts[3]!.slice(0, 6), parts[4]].join("."), "user:2:moomoo")).toThrow();
  });

  it("are useless when copied into another user's row", async () => {
    const [a, b] = [await newUser(), await newUser()];
    setSecret(a, "moomoo", "a's token");
    getDb().prepare("INSERT INTO secrets SELECT ?, name, value, updated_ts FROM secrets WHERE user_id = ? AND name = 'moomoo'").run(b, a);
    expect(() => getSecret(b, "moomoo")).toThrow();
    expect(getSecret(a, "moomoo")).toBe("a's token");
    for (const id of [a, b]) deleteSecret(id, "moomoo");
  });

  it("stop the app at startup if any of them needs a key it doesn't have", async () => {
    const [a, b] = [await newUser(), await newUser()];
    setSecret(a, "x", "1");
    setSecret(b, "x", "2");
    assertSecretsReadable();
    getDb().prepare("UPDATE secrets SET value = 'v1.00000000.' || substr(value, 13) WHERE user_id = ?").run(b);
    expect(assertSecretsReadable).toThrow("different ENCRYPTION_KEY");
    for (const id of [a, b]) deleteSecret(id, "x");
  });

  it("survive a change of key, and need the old one until sealed again", async () => {
    const user = await newUser();
    setSecret(user, "x", "kept");
    const row = getDb().prepare("SELECT value FROM secrets WHERE user_id = ?").pluck().get(user) as string;
    const context = `user:${user}:x`;
    const withKeys = async (current: string, old: string) => {
      vi.resetModules();
      vi.stubEnv("ENCRYPTION_KEY", current);
      vi.stubEnv("ENCRYPTION_KEY_OLD", old);
      return import("../src/users/crypto.js");
    };
    const wrong = await withKeys(keys.b, "");
    expect(() => wrong.unseal(row, context)).toThrow("different ENCRYPTION_KEY");
    const both = await withKeys(keys.b, keys.a);
    const resealed = both.seal(both.unseal(row, context), context);
    const after = await withKeys(keys.b, "");
    expect(after.unseal(resealed, context)).toBe("kept");
    vi.unstubAllEnvs();
  });
});

describe("passwords", () => {
  it("are stored salted and slow, and compared exactly", async () => {
    const [one, two] = await Promise.all([hashPassword("correct horse battery"), hashPassword("correct horse battery")]);
    expect(one).not.toBe(two);
    expect(await checkPassword("correct horse battery", one)).toBe(true);
    expect(await checkPassword("correct horse batterz", one)).toBe(false);
    for (const stored of [null, "", "plain", "scrypt-15-8-3$$"]) expect(await checkPassword("", stored)).toBe(false);
  });

  it("the owner can't sign in before setting one", async () => {
    getDb().prepare("UPDATE users SET email = 'owner@example.com' WHERE id = 1").run();
    for (const password of ["", "null", null, undefined]) expect(await checkLogin("owner@example.com", password)).toBeNull();
  });

  it("changing one signs out other sessions, and spends any reset link", async () => {
    const user = await newUser();
    const [here, there] = [startSession(user), startSession(user)];
    const link = issueCode("reset", user, DAY);
    linkTelegram("77", issueCode("telegram", user, DAY));
    const spare = issueCode("telegram", user, DAY);
    await setPassword(user, "an entirely new password", here);
    expect(readSession(here)?.userId).toBe(user);
    expect(readSession(there)).toBeNull();
    // Someone who got in may have linked their own chat.
    expect(findUserByTelegram("77")).toBeUndefined();
    expect(linkTelegram("77", spare)).toBeNull();
    await expect(resetPassword(link, "yet another password")).rejects.toThrow("already used");
  });
});

describe("sessions", () => {
  it("end after a week unused, or 30 days in all, and are stored hashed", async () => {
    const user = await newUser();
    const start = Date.now();
    const token = startSession(user, start);
    expect(getDb().prepare("SELECT token_hash FROM sessions WHERE user_id = ?").pluck().get(user)).not.toContain(token);
    for (let day = 6; day < 30; day += 6) expect(readSession(token, start + day * DAY)?.userId).toBe(user);
    expect(readSession(token, start + 31 * DAY)).toBeNull();
    const idle = startSession(user, start);
    expect(readSession(idle, start + 8 * DAY)).toBeNull();
    confirmSession(idle, start + 5);
    expect(readSession(idle, start + 10)?.confirmedTs).toBe(start + 5);
  });
});

describe("what counts as loosening", () => {
  const base = { maxUsdPerHedge: 100, maxDailyUsd: 500, minSecondsBetweenHedges: 30, gapAlertThresholdPct: 2, paused: false, protectionMode: "approve" as const, hedgeNights: "risky" as const, hedgePct: 50 };
  it.each([
    [{}, { maxUsdPerHedge: 101 }, true],
    [{}, { maxDailyUsd: 501 }, true],
    [{}, { maxOpenUsd: 501 }, true],
    [{ maxOpenUsd: 300 }, { maxDailyUsd: 400, maxOpenUsd: 300 }, false],
    [{}, { hedgePct: 51 }, true],
    [{}, { minSecondsBetweenHedges: 29 }, true],
    [{}, { protectionMode: "auto" as const }, true],
    [{ protectionMode: "auto" as const }, { hedgeNights: "every" as const }, true],
    [{}, { hedgeNights: "every" as const }, false],
    [{}, { gapAlertThresholdPct: 1 }, false],
    [{ protectionMode: "auto" as const }, { protectionMode: "off" as const }, false],
    [{ paused: true }, { paused: false }, true],
    [{}, { paused: true }, false],
    [{}, { paused: false }, false],
    [{}, { maxUsdPerHedge: 10, maxDailyUsd: 10, hedgePct: 1 }, false],
  ])("%o then %o: %s", (now, change, expected) => {
    expect(loosens({ ...base, ...now }, change)).toBe(expected);
  });

  it("covers every setting: decide in loosens() what a new one means, then add it here", () => {
    expect(Object.keys(settingsSchema.shape).sort()).toEqual(["gapAlertThresholdPct", "hedgeNights", "hedgePct", "maxDailyUsd", "maxOpenUsd", "maxUsdPerHedge", "minSecondsBetweenHedges", "paused", "protectionMode"]);
  });
});

describe("one-time codes", () => {
  it("work once, for one purpose, for one person, until they expire", async () => {
    const [a, b] = [await newUser(), await newUser()];
    const now = Date.now();
    const code = issueCode("recovery", a, null);
    expect(redeemCode("reset", code)).toBeNull();
    expect(redeemCode("recovery", code, b)).toBeNull();
    expect(redeemCode("recovery", code, a)).toEqual({ userId: a });
    expect(redeemCode("recovery", code, a)).toBeNull();
    const late = issueCode("telegram", a, 1000, now);
    expect(redeemCode("telegram", late, undefined, now + 1001)).toBeNull();
  });
});

describe("two-factor sign-in", () => {
  it("matches the published test values", () => {
    const key = Buffer.from("12345678901234567890");
    // RFC 6238, appendix B, last six digits.
    for (const [seconds, code] of [[59, "287082"], [1111111109, "081804"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]] as const) {
      expect(codeAt(key, Math.floor(seconds / 30))).toBe(code);
    }
    expect(base32(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
  });

  it("allows a little clock drift, but never the same or an earlier code again", async () => {
    const user = await newUser();
    startTwoFactor(user, "x@example.com");
    const key = Buffer.from(getSecret(user, "totp-new")!, "base64");
    const now = 1_800_000_000_000, step = now / 30_000;
    expect(hasTwoFactor(user)).toBe(false);
    expect(checkTwoFactor(user, "", now)).toBe(true); // not on yet
    expect(finishTwoFactor(user, codeAt(key, step + 5), now)).toBeNull();
    expect(finishTwoFactor(user, codeAt(key, step), now)).toHaveLength(8);
    expect(checkTwoFactor(user, codeAt(key, step), now)).toBe(false);
    expect(checkTwoFactor(user, codeAt(key, step - 1), now)).toBe(false);
    expect(checkTwoFactor(user, codeAt(key, step + 1), now)).toBe(true);
    expect(checkTwoFactor(user, codeAt(key, step + 1), now)).toBe(false);
    expect(checkTwoFactor(user, codeAt(key, step + 9), now)).toBe(false);
    expect(checkTwoFactor(user, "", now)).toBe(false);
  });
});

describe("Telegram", () => {
  it("one chat serves one account, and a code links only its own", async () => {
    const [a, b] = [await newUser(), await newUser()];
    expect(linkTelegram("55", "wrong")).toBeNull();
    linkTelegram("55", issueCode("telegram", a, DAY));
    expect(findUserByTelegram("55")?.id).toBe(a);
    linkTelegram("55", issueCode("telegram", b, DAY));
    expect(findUserByTelegram("55")?.id).toBe(b);
    unlinkTelegram(b);
    expect(findUserByTelegram("55")).toBeUndefined();
  });
});

describe("Telegram commands on a hosted copy", () => {
  it("link with a code, stop and tighten, but never loosen", async () => {
    vi.resetModules();
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "1:token");
    const [botModule, commands, settings, engine, context, users, db] = await Promise.all([
      import("../src/telegram/bot.js"), import("../src/telegram/commands.js"), import("../src/settings.js"), import("../src/protection/engine.js"),
      import("../src/users/context.js"), import("../src/users/users.js"), import("../src/portfolio/db.js"),
    ]);
    const store = new settings.SettingsStore();
    commands.registerCommands(store, engine.protectionPerUser(store));
    const bot = botModule.getBot();
    bot.botInfo = { id: 1, is_bot: true, first_name: "g", username: "g_bot" } as never;
    const replies: string[] = [];
    bot.api.config.use(async (_prev, _method, payload) => (replies.push((payload as { text: string }).text), { ok: true, result: {} }) as never);
    let n = 0;
    const say = async (text: string, type = "private") => {
      const before = replies.length;
      await bot.handleUpdate({ update_id: ++n, message: { message_id: n, date: Math.floor(Date.now() / 1000), chat: { id: 5, type, first_name: "x" }, from: { id: 5, is_bot: false, first_name: "x" }, text, entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }] } } as never);
      await new Promise((done) => setTimeout(done, 10));
      return replies.slice(before).join();
    };
    const mine = () => context.runAsUser(1, () => store.get());

    expect(await say("/pause")).toBe(""); // not linked
    const code = users.issueCode("telegram", 1, DAY);
    expect(await say(`/start ${code}`, "group")).toBe("");
    expect(await say(`/start ${code}`)).toContain("Linked");
    expect(await say("/pause")).toContain("Paused");
    for (const command of ["/resume", "/protect auto", "/limits maxPerHedge 101", "/limits maxDaily 501", "/limits maxOpen 501"]) expect(await say(command), command).toContain("on the dashboard");
    expect(mine()).toMatchObject({ paused: true, protectionMode: "approve", maxUsdPerHedge: 100, maxDailyUsd: 500 });
    expect(await say("/limits maxPerHedge 50")).toContain("set to $50");
    expect(await say("/protect off")).toContain("Off");
    expect(await say("/limits gapThreshold 1")).toContain("set to 1%"); // only alerts while it isn't automatic
    db.getDb().close();
    vi.unstubAllEnvs();
  });
});

describe("alerts", () => {
  it("lose Telegram's markup but none of the message", () => {
    expect(plainText("*Gap alert: BRK\\_B*\nfell 3%\n/hedge X 5 to hedge it.")).toBe("Gap alert: BRK_B\nfell 3%");
  });

  it("tried again after Telegram was down show once on the dashboard", async () => {
    vi.resetModules();
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "1:token");
    let down = true;
    vi.stubGlobal("fetch", async () => (down ? Promise.reject(new Error("down")) : Response.json({ ok: true, result: {} })));
    const [alerts, bot, context, db, users] = await Promise.all([import("../src/alerts.js"), import("../src/telegram/bot.js"), import("../src/users/context.js"), import("../src/portfolio/db.js"), import("../src/users/users.js")]);
    vi.spyOn(bot.getBot().api, "sendMessage").mockImplementation((async () => { if (down) throw new Error("down"); return {}; }) as never);
    users.linkTelegram("9", users.issueCode("telegram", 1, DAY));
    await context.runAsUser(1, async () => {
      expect(await alerts.notifyUser("*TSLA* down 3%", "gap:TSLA")).toBe(false);
      expect(await alerts.notifyUser("*QQQ* down 3%", "gap:QQQ")).toBe(false);
      expect(await alerts.notifyUser("*TSLA* down 4%", "gap:TSLA")).toBe(false);
      down = false;
      expect(await alerts.notifyUser("*TSLA* down 5%", "gap:TSLA")).toBe(true);
      expect(alerts.listAlerts().map((a) => a.text)).toEqual(["QQQ down 3%", "TSLA down 5%"]);
      expect(await alerts.notifyUser("*TSLA* down 6%", "gap:TSLA")).toBe(true);
      expect(alerts.listAlerts()).toHaveLength(3);
    });
    db.getDb().close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("aren't tried again once the user has blocked the bot, and keep their time while they wait", async () => {
    vi.resetModules();
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "1:token");
    const [alerts, bot, context, db, users, { GrammyError }] = await Promise.all([import("../src/alerts.js"), import("../src/telegram/bot.js"), import("../src/users/context.js"), import("../src/portfolio/db.js"), import("../src/users/users.js"), import("grammy")]);
    let answer: Error = new Error("down");
    vi.spyOn(bot.getBot().api, "sendMessage").mockImplementation((async () => Promise.reject(answer)) as never);
    users.linkTelegram("10", users.issueCode("telegram", 1, DAY));
    await context.runAsUser(1, async () => {
      expect(await alerts.notifyUser("still open", "refused:X")).toBe(false);
      const shown = () => alerts.listAlerts().find((a) => a.text.startsWith("still open"))!;
      db.getDb().prepare("UPDATE alerts SET ts = 5 WHERE id = ?").run(shown().id);
      expect(await alerts.notifyUser("still open", "refused:X")).toBe(false);
      expect(shown().ts).toBe(5);
      expect(await alerts.notifyUser("still open, and more", "refused:X")).toBe(false);
      expect(shown().ts).toBeGreaterThan(5);
      // Given up on, so the same text later is news again.
      const earlier = shown();
      alerts.forgetAlert("refused:X");
      expect(await alerts.notifyUser("still open, and more", "refused:X")).toBe(false);
      expect(alerts.listAlerts().filter((a) => a.text === earlier.text)).toHaveLength(2);
      answer = new GrammyError("x", { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }, "sendMessage", {});
      expect(await alerts.notifyUser("still open", "refused:X")).toBe(true);
      expect(await bot.sendTelegram(1, "test")).toBe(false);
      await expect(bot.testTelegram(1)).rejects.toThrow(/didn't accept/);
      expect(bot.telegramTestsPassed(1)).toBe(0);
      vi.spyOn(bot.getBot().api, "sendMessage").mockImplementation((async () => ({})) as never);
      await bot.testTelegram(1);
      expect(bot.telegramTestsPassed(1)).toBe(1);
    });
    db.getDb().close();
    vi.unstubAllEnvs();
  });

  it("keep the latest 200", async () => {
    const user = await newUser();
    await runAsUser(user, async () => {
      for (let i = 0; i < 205; i++) await notifyUser(`n${i}`);
      expect(listAlerts(500)).toHaveLength(200);
      expect(listAlerts(1)[0]!.text).toBe("n204");
    });
  });
});

describe("SnapTrade with a Commercial key", () => {
  it("registers each person separately, signs with their own secret, and removes them with the account", async () => {
    const calls: { method: string; url: URL; body: any; signature: string }[] = [];
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      const url = new URL(input);
      const body = init.body ? JSON.parse(init.body as string) : null;
      calls.push({ method: init.method!, url, body, signature: (init.headers as Record<string, string>).Signature! });
      if (url.pathname === "/snapTrade/registerUser") return Response.json({ userId: body.userId, userSecret: `secret-of-${body.userId}` });
      if (url.pathname === "/snapTrade/login") return Response.json({ redirectURI: "https://app.snaptrade.com/x" });
      return Response.json({ status: "deleted" });
    });
    const [a, b] = [await newUser(), await newUser()];
    for (const user of [a, a, b]) await runAsUser(user, () => createConnectLink({}));
    const names = calls.filter((c) => c.url.pathname === "/snapTrade/registerUser").map((c) => c.body.userId as string);
    expect(new Set(names).size).toBe(2);
    expect(names.every((n) => /^gapguard-[0-9a-f-]{36}$/.test(n))).toBe(true);
    const logins = calls.filter((c) => c.url.pathname === "/snapTrade/login");
    expect(logins.map((c) => c.url.searchParams.get("userId"))).toEqual([names[0], names[0], names[1]]);
    for (const c of logins) {
      expect(c.url.searchParams.get("userSecret")).toBe(`secret-of-${c.url.searchParams.get("userId")}`);
      expect(c.signature).toBe(signRequest(c.url.pathname, c.url.search.slice(1), c.body, "SECRET"));
    }
    await runAsUser(a, forgetConnections);
    expect(calls.at(-1)).toMatchObject({ method: "DELETE" });
    expect(calls.at(-1)!.url.searchParams.get("userId")).toBe(names[0]);
    expect(getSecret(a, "snaptrade")).toBeNull();
    expect(getSecret(b, "snaptrade")).not.toBeNull();
    vi.unstubAllGlobals();
  });
});

describe("the hosted server's edges", () => {
  it("accepts only its public address, from anywhere", () => {
    const ok = { method: "POST", host: "gapguard.example.com", origin: "https://gapguard.example.com", guardHeader: "1", remoteAddress: "10.0.0.9", port: 8788, publicOrigin: "https://gapguard.example.com" };
    expect(checkRequest(ok)).toEqual({ ok: true });
    for (const change of [{ host: "127.0.0.1:8788" }, { host: "evil.example" }, { origin: "http://gapguard.example.com" }, { origin: "null" }, { guardHeader: undefined }]) {
      expect(checkRequest({ ...ok, ...change }).ok).toBe(false);
    }
  });

  it("takes the visitor's address from the trusted proxy, not from what the visitor claims", () => {
    const req = (forwarded?: string) => ({ headers: forwarded ? { "x-forwarded-for": forwarded } : {}, socket: { remoteAddress: "10.0.0.1" } }) as never;
    expect(clientAddress(req("6.6.6.6, 203.0.113.5"), 1)).toBe("203.0.113.5");
    expect(clientAddress(req("6.6.6.6, 203.0.113.5, 10.0.0.2"), 2)).toBe("203.0.113.5");
    expect(clientAddress(req("6.6.6.6"), 0)).toBe("10.0.0.1");
    expect(clientAddress(req(), 1)).toBe("10.0.0.1");
  });

  it("counts a whole IPv6 network as one visitor", () => {
    const one = visitorOf("2001:db8:1:2::1");
    for (const same of ["2001:db8:1:2:ffff::9", "2001:0DB8:0001:0002:0:0:0:3", "2001:db8:1:2:3:4:5:6"]) expect(visitorOf(same)).toBe(one);
    for (const other of ["2001:db8:1:3::1", "2001:db8::1", "::1", "2001:db8:1::2"]) expect(visitorOf(other)).not.toBe(one);
    expect(visitorOf("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(visitorOf("fe80::1%en0")).toBe(visitorOf("fe80::2"));
    for (const plain of ["203.0.113.5", "unknown", "made up"]) expect(visitorOf(plain)).toBe(plain);
  });

  it("counts tries per window", () => {
    let now = 0;
    const limit = new RateLimit(2, 1000, () => now);
    expect([limit.allow("a"), limit.allow("a"), limit.allow("a"), limit.allow("b")]).toEqual([true, true, false, true]);
    now = 1001;
    expect(limit.allow("a")).toBe(true);
  });

  it.each([
    [{ RUN_MODE: "mainnet-live", WALLET_PRIVATE_KEY: "x" }, "simulated"],
    [{ WALLET_PRIVATE_KEY: "x" }, "wallet key"],
    [{ ENCRYPTION_KEY: "" }, "ENCRYPTION_KEY"],
    [{ ENCRYPTION_KEY: "short" }, "32 bytes"],
    [{ PUBLIC_URL: "http://gapguard.example.com" }, "https"],
  ])("won't start with %o", async (env, message) => {
    vi.resetModules();
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    await expect(import("../src/config.js")).rejects.toThrow(message);
    vi.unstubAllEnvs();
  });
});
