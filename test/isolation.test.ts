import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { port } = await vi.hoisted(async () => {
  // A port nothing else on this computer is using, such as another run of these tests.
  const probe = (await import("node:net")).createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as import("node:net").AddressInfo;
  await new Promise((done) => probe.close(done));
  Object.assign(process.env, {
    RUN_MODE: "mainnet-dry-run",
    HOSTED: "true",
    PUBLIC_URL: `http://localhost:${port}`,
    WEB_PORT: String(port),
    TRUSTED_PROXIES: "1",
    SIGNUP: "invite",
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    SOLANA_RPC_URL: "http://127.0.0.1:1",
    SOLANA_WS_URL: "ws://127.0.0.1:1",
    TELEGRAM_BOT_TOKEN: "",
    TELEGRAM_OWNER_CHAT_ID: "",
    WALLET_PRIVATE_KEY: "",
    WALLET_KEYPAIR_PATH: "",
    SNAPTRADE_CLIENT_ID: "owner-key",
    SNAPTRADE_CONSUMER_KEY: "owner-secret",
    SNAPTRADE_PLAN: "personal",
    MAX_USD_PER_HEDGE: "1000",
    MAX_DAILY_USD: "5000",
    MIN_SECONDS_BETWEEN_HEDGES: "0",
    DATABASE_PATH: ":memory:",
    LOG_LEVEL: "silent",
  });
  return { port };
});

import { notifyUser } from "../src/alerts.js";
import { listBrokerAccounts, removeAccounts, removeDoubtfulAccount, saveAccounts } from "../src/brokerage/store.js";
import { createGapMonitor } from "../src/market/monitor.js";
import { addHolding, clearHoldings, finishHedge, getDb, getRollingHedgeUsd, insertHedge, insertHedgeStep, listHedgeSteps, listHoldings, listPendingHedges, removeHolding, settleHedgeStep } from "../src/portfolio/db.js";
import { protectionPerUser } from "../src/protection/engine.js";
import { getProposal, insertProposal, moveProposal } from "../src/protection/proposals.js";
import { SettingsStore } from "../src/settings.js";
import { currentUserId, OWNER_ID, runAsUser } from "../src/users/context.js";
import { codeAt } from "../src/users/totp.js";
import { forEachUser, issueCode, setDisabled, setEmail } from "../src/users/users.js";
import { startWebServer } from "../src/web/server.js";

const ORIGIN = `http://localhost:${port}`;
const HOUR = 3_600_000;
const realFetch = globalThis.fetch;

interface Reply {
  status: number;
  body: any;
  headers: Headers;
}

/** A browser: keeps its cookie, and comes from its own address. */
let addresses = 0;
function browser() {
  const address = `203.0.113.${++addresses}`;
  const cookies = new Map<string, string>();
  const send = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> => {
    const res = await realFetch(ORIGIN + path, {
      method,
      redirect: "manual",
      headers: { "X-Forwarded-For": address, ...(cookies.size ? { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") } : {}), ...(method === "POST" ? { "Content-Type": "application/json", "X-Gap-Guard": "1" } : {}), ...headers },
      body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
    });
    for (const set of res.headers.getSetCookie()) cookies.set(set.slice(0, set.indexOf("=")), set.slice(set.indexOf("=") + 1).split(";")[0]!);
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text };
  };
  return {
    get: (path: string) => send("GET", path),
    post: (path: string, body?: unknown, headers?: Record<string, string>) => send("POST", path, body, headers),
    /** The session cookie. */
    get cookie() {
      return cookies.get("gapguard") ?? "";
    },
    set cookie(value: string) {
      cookies.set("gapguard", value);
    },
  };
}

const OWNER = { email: "owner@example.com", password: "owner test password" };
const ANA = { email: "ana@example.com", password: "ana's test password" };
const BEN = { email: "ben@example.com", password: "ben's test password" };
const owner = browser(), ana = browser(), ben = browser();
let anaId: number, benId: number;
let stop: () => void;

const store = new SettingsStore();
const proposal = (ticker: string) => ({
  side: "open" as const, costUsd: 1, sessionEnd: Date.now() + 24 * HOUR, ticker, xstockTicker: `${ticker}X`, usdAmount: 100, shares: 1, livePrice: 97, refClose: 100, gapPct: -3, reason: "fell", blockedReason: null,
});
const hedge = (usdAmount: number, status: "dry-run" | "pending" = "dry-run") => ({
  ts: Date.now(), xstockTicker: "TSLAX", mint: "m", side: "open" as const, usdAmount, priceUsd: 100, gapPctAtHedge: -3, txSignature: null, status, triggeredBy: "manual:web", notes: null,
});
const invite = () => issueCode("invite", null, HOUR);

beforeAll(async () => {
  // Only this server may be reached. Prices and brokers are somebody else's.
  vi.stubGlobal("fetch", async () => {
    throw new Error("offline");
  });
  const protection = protectionPerUser(store, { available: true, gap: async () => { throw new Error("offline"); } });
  await new Promise<void>((ready) => (stop = startWebServer(store, protection, ready)));

  setEmail(OWNER_ID, OWNER.email);
  expect((await owner.post("/api/auth/reset", { code: issueCode("reset", OWNER_ID, HOUR), password: OWNER.password })).status).toBe(200);
  expect((await owner.post("/api/auth/login", OWNER)).status).toBe(200);
  expect((await ana.post("/api/auth/signup", { ...ANA, invite: invite() })).status).toBe(200);
  expect((await ben.post("/api/auth/signup", { ...BEN, invite: invite() })).status).toBe(200);
  [anaId, benId] = [ANA, BEN].map((u) => getDb().prepare("SELECT id FROM users WHERE email = ?").pluck().get(u.email) as number) as [number, number];
});
afterAll(() => {
  stop();
  vi.unstubAllGlobals();
});

describe("without signing in", () => {
  it("nothing answers but the introduction, the sign-in page and the health check", async () => {
    const visitor = browser();
    for (const path of ["/api/state", "/api/report", "/api/trades", "/api/session", "/api/alerts", "/api/nothing"]) expect((await visitor.get(path)).status, path).toBe(401);
    for (const path of ["hedge", "unwind", "holdings", "holdings/remove", "brokerage/connect", "brokerage/moomoo/disconnect", "brokerage/sync", "wallet/balance", "permission", "proposals/approve", "proposals/decline", "limits", "pause", "auth/logout", "auth/confirm", "account/password", "account/two-factor/start", "account/two-factor/stop", "account/telegram", "account/telegram/test", "account/delete"]) {
      expect((await visitor.post(`/api/${path}`)).status, path).toBe(401);
    }
    for (const path of ["/app.js", "/account.js", "/wallet.js", "/api/brokerage/moomoo/callback?code=x&state=y"]) {
      const reply = await visitor.get(path);
      expect([reply.status, reply.headers.get("location")], path).toEqual([302, "/login"]);
    }
    expect((await visitor.get("/")).headers.get("location")).toBe("/welcome");
    for (const path of ["/welcome", "/login"]) expect((await visitor.get(path)).status, path).toBe(200);
    expect((await visitor.get("/livez")).body).toEqual({ ok: true });
    expect(Object.keys((await visitor.get("/healthz")).body)).toEqual(["ok", "parts"]);
  });

  it("a made-up or altered session is refused", async () => {
    const visitor = browser();
    for (const cookie of ["1", `${ana.cookie}x`, ""]) {
      visitor.cookie = cookie;
      expect((await visitor.get("/api/state")).status).toBe(401);
    }
  });
});

describe("two people on one copy", () => {
  it("each see their own stocks, and can't remove each other's", async () => {
    const { body } = await ana.post("/api/holdings", { ticker: "TSLA", shares: 10 });
    await ben.post("/api/holdings", { ticker: "AAPL", shares: 5 });
    expect((await ana.get("/api/state")).body.holdings.map((h: any) => [h.ticker, h.shares])).toEqual([["TSLA", 10]]);
    expect((await ben.get("/api/state")).body.holdings.map((h: any) => [h.ticker, h.shares])).toEqual([["AAPL", 5]]);
    expect((await owner.get("/api/state")).body.holdings).toEqual([]);
    expect((await ben.post("/api/holdings/remove", { id: body.id })).body).toEqual({ removed: false });
    expect((await owner.post("/api/holdings/remove", { id: body.id })).body).toEqual({ removed: false });
    expect(runAsUser(anaId, listHoldings)).toHaveLength(1);
    expect((await ana.get("/api/report")).body.map((r: any) => r.xstockTicker)).toEqual(["TSLAX"]);
    expect((await ben.get("/api/report")).body.map((r: any) => r.xstockTicker)).toEqual(["APPLX"]);
  });

  it("have their own limits, permission and stop switch", async () => {
    await ana.post("/api/limits", { maxUsdPerHedge: 50, gapAlertThresholdPct: 7 });
    await ana.post("/api/pause", { paused: true });
    await ana.post("/api/permission", { mode: "auto", hedgePct: 30 });
    expect((await ana.get("/api/state")).body).toMatchObject({ limits: { maxUsdPerHedge: 50, gapAlertThresholdPct: 7, paused: true }, permission: { mode: "auto", hedgePct: 30 } });
    for (const other of [ben, owner]) {
      expect((await other.get("/api/state")).body).toMatchObject({ limits: { maxUsdPerHedge: 1000, gapAlertThresholdPct: 2, paused: false }, permission: { mode: "approve" } });
    }
    await ana.post("/api/pause", { paused: false });
  });

  it("can't see, approve or decline each other's suggested hedges", async () => {
    const id = runAsUser(anaId, () => insertProposal(proposal("TSLA"), Date.now()));
    expect((await ana.get("/api/state")).body.proposals).toHaveLength(1);
    expect((await ben.get("/api/state")).body.proposals).toEqual([]);
    expect((await ben.post("/api/proposals/approve", { id })).status).toBe(400);
    expect((await ben.post("/api/proposals/decline", { id })).status).toBe(400);
    runAsUser(benId, () => {
      expect(getProposal(id)).toBeUndefined();
      expect(moveProposal(id, "pending", "executing", Date.now())).toBe(false);
    });
    // Turning protection off withdraws only your own.
    await ben.post("/api/permission", { mode: "off" });
    expect(runAsUser(anaId, () => getProposal(id)?.status)).toBe("pending");
    expect((await ana.post("/api/proposals/decline", { id })).body).toEqual({ declined: true });
  });

  it("have their own hedges, history and daily total", async () => {
    const id = runAsUser(anaId, () => insertHedge(hedge(400)));
    const mine = (await ana.get("/api/state")).body;
    expect([mine.limits.hedged24h, mine.hedges.length, mine.shorts.positions.length]).toEqual([400, 1, 1]);
    const theirs = (await ben.get("/api/state")).body;
    expect([theirs.limits.hedged24h, theirs.hedges, theirs.shorts.positions]).toEqual([0, [], []]);
    expect((await ana.get("/api/trades")).body.trades).toHaveLength(1);
    expect((await ben.get("/api/trades")).body.trades).toEqual([]);
    runAsUser(benId, () => {
      expect(getRollingHedgeUsd(HOUR)).toBe(0);
      finishHedge(id, { status: "failed", usdAmount: 0, priceUsd: 0, txSignature: null, notes: "" });
    });
    expect(runAsUser(anaId, () => getRollingHedgeUsd(HOUR))).toBe(400);
  });

  it("can't touch the steps of each other's hedges", () => {
    const hedgeId = runAsUser(anaId, () => insertHedge(hedge(1, "pending")));
    const step = { reason: "x" } as never;
    const stepId = runAsUser(anaId, () => insertHedgeStep(hedgeId, "borrow", step));
    runAsUser(benId, () => {
      expect(() => insertHedgeStep(hedgeId, "sell", step)).toThrow();
      settleHedgeStep(stepId, "confirmed");
      expect(listHedgeSteps(hedgeId)).toEqual([]);
      expect(listPendingHedges()).toEqual([]);
    });
    expect(runAsUser(anaId, () => listHedgeSteps(hedgeId))).toMatchObject([{ status: "started" }]);
    getDb().prepare("DELETE FROM hedge_ledger WHERE id = ?").run(hedgeId);
  });

  it("can both connect one joint account, and one disconnecting leaves the other's", async () => {
    const joint = (shares: number) => [
      { id: "joint", connectionId: "moomoo", label: "Moomoo ****1", status: "ok" as const, message: null, positions: { covered: [{ ticker: "QQQ", xstockTicker: "QQQX", shares }], uncovered: [], asOf: null } },
    ];
    runAsUser(anaId, () => saveAccounts("moomoo", joint(3)));
    runAsUser(benId, () => saveAccounts("moomoo", joint(4)));
    await ana.post("/api/brokerage/moomoo/disconnect");
    expect(runAsUser(anaId, listBrokerAccounts)).toEqual([]);
    expect(runAsUser(benId, listBrokerAccounts)).toHaveLength(1);
    expect(runAsUser(benId, listHoldings).map((h) => [h.ticker, h.shares])).toContainEqual(["QQQ", 4]);
    expect(runAsUser(anaId, listHoldings).map((h) => h.ticker)).not.toContain("QQQ");
    runAsUser(benId, () => saveAccounts("moomoo", []));
    expect(runAsUser(anaId, () => removeDoubtfulAccount("joint"))).toBe(false);
    expect(runAsUser(benId, listBrokerAccounts)).toMatchObject([{ missing: true }]);
    runAsUser(benId, () => removeAccounts("moomoo"));
  });

  it("only the owner can use the owner's personal broker key", async () => {
    expect((await owner.get("/api/state")).body.brokerage.enabled).toBe(true);
    expect((await ana.get("/api/state")).body.brokerage.enabled).toBe(false);
    const refused = await ana.post("/api/brokerage/connect", { broker: "FIDELITY" });
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain("can't be connected here yet");
  });

  it("read only their own alerts", async () => {
    await runAsUser(anaId, () => notifyUser("*Only for Ana*\n/hedge TSLA 5"));
    expect((await ana.get("/api/alerts")).body.map((a: any) => a.text)).toEqual(["Only for Ana"]);
    expect((await ben.get("/api/alerts")).body).toEqual([]);
  });

  it("can't add holdings without end", async () => {
    for (const shares of [1e308, 1e10, 0, -1]) expect((await owner.post("/api/holdings", { ticker: "TSLA", shares })).status).toBe(400);
    runAsUser(OWNER_ID, () => {
      for (let i = 0; i < 200; i++) addHolding("TSLA", "TSLAX", 1);
    });
    const refused = await owner.post("/api/holdings", { ticker: "TSLA", shares: 1 });
    expect([refused.status, refused.body.error]).toEqual([400, "You can add up to 200 holdings by hand. Remove one first."]);
    runAsUser(OWNER_ID, clearHoldings);
  });

  it("get their own identity from the session, whatever the request claims", async () => {
    await ben.post("/api/holdings", { ticker: "NVDA", shares: 1, userId: anaId, user_id: anaId });
    expect(runAsUser(anaId, listHoldings).map((h) => h.ticker)).toEqual(["TSLA"]);
    expect((await ben.get(`/api/state?userId=${anaId}`)).body.account.email).toBe(BEN.email);
  });

  it("stay apart while many requests run at once", async () => {
    const replies = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? ana : ben).get("/api/state")));
    replies.forEach((r, i) => {
      expect(r.body.account.email).toBe(i % 2 ? ANA.email : BEN.email);
      expect(r.body.holdings.some((h: any) => h.ticker === "TSLA")).toBe(i % 2 === 1);
    });
  });
});

describe("background work", () => {
  it("fails instead of touching anyone's data when no user is set", () => {
    expect(() => currentUserId()).toThrow("no user");
    expect(() => listHoldings()).toThrow("no user");
    expect(() => removeHolding(1)).toThrow("no user");
    expect(() => store.get()).toThrow("no user");
  });

  it("alerts each person about their own stocks at their own threshold, reading each price once", async () => {
    const sent: [number, string][] = [];
    const gap = vi.fn(async (x: string) => ({ xstockTicker: x, underlyingTicker: x.slice(0, -1), livePrice: 95, token: { usd: 95, shares: 1 }, referenceClose: 100, referenceCloseDate: "2026-12-24", gapPct: -5, marketOpen: false }));
    await runAsUser(benId, async () => void (await ben.post("/api/holdings", { ticker: "TSLA", shares: 2 })));
    const isOpen = false;
    const reopening = new Date(Date.now() + HOUR);
    const tick = createGapMonitor(store, {
      market: () => ({ isOpen, nextTransition: reopening, msUntilNextTransition: HOUR }),
      gap,
      report: async () => { throw new Error("not yet"); },
      notify: async (text) => sent.push([currentUserId(), text.split("\n")[0]!]) > 0,
    });
    await tick();
    await tick();
    // Ana's threshold is 7%, so a 5% fall is only for Ben.
    expect(sent.sort()).toEqual([[benId, "*Gap alert: APPLX*"], [benId, "*Gap alert: NVDAX*"], [benId, "*Gap alert: TSLAX*"]]);
    expect(gap.mock.calls.filter(([x]) => x === "TSLAX")).toHaveLength(2);
  });

  it("carries on when one person's check fails, and skips disabled accounts", async () => {
    setDisabled(benId, true);
    const ran: number[] = [];
    await forEachUser("test", async (userId) => {
      ran.push(userId);
      expect(currentUserId()).toBe(userId);
      if (userId === OWNER_ID) throw new Error("broken");
    });
    expect(ran).toEqual([OWNER_ID, anaId]);
    expect((await ben.get("/api/state")).status).toBe(401);
    expect((await ben.post("/api/auth/login", BEN)).status).toBe(401);
    setDisabled(benId, false);
    expect((await ben.post("/api/auth/login", BEN)).status).toBe(200);
  });
});

describe("what the server refuses", () => {
  it("requests from other sites, to other hosts, or without the header", async () => {
    expect((await ana.post("/api/pause", { paused: true }, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await ana.post("/api/pause", { paused: true }, { "X-Gap-Guard": "" })).status).toBe(403);
    expect((await ana.post("/api/pause", { paused: true }, { Origin: ORIGIN })).status).toBe(200);
    await ana.post("/api/pause", { paused: false });
  });

  it("raising limits or going automatic without a recent password", async () => {
    const old = () => getDb().prepare("UPDATE sessions SET confirmed_ts = 0").run();
    old();
    expect((await ana.post("/api/limits", { maxUsdPerHedge: 20 })).status).toBe(200);
    for (const [path, body] of [
      ["/api/limits", { maxUsdPerHedge: 900 }],
      ["/api/limits", { maxDailyUsd: 9000 }],
      ["/api/limits", { maxOpenUsd: 900_000 }],
      ["/api/permission", { hedgePct: 90 }],
      ["/api/permission", { nights: "every" }],
      ["/api/account/password", { password: "another password entirely" }],
      ["/api/account/two-factor/start", {}],
      ["/api/account/two-factor/stop", {}],
      ["/api/account/telegram", {}],
      ["/api/account/delete", {}],
    ] as const) {
      expect(await ana.post(path, body), path).toMatchObject({ status: 403, body: { confirm: true, needsCode: false } });
    }
    expect((await ben.post("/api/permission", { mode: "auto" })).body.confirm).toBe(true);
    // Stopping is instant, starting again isn't.
    expect((await ana.post("/api/pause", { paused: true })).status).toBe(200);
    expect((await ana.post("/api/pause", { paused: false })).body.confirm).toBe(true);
    expect((await ana.post("/api/auth/confirm", { password: BEN.password })).status).toBe(403);
    expect((await ana.post("/api/auth/confirm", { password: ANA.password })).status).toBe(200);
    expect((await ana.post("/api/limits", { maxUsdPerHedge: 900 })).status).toBe(200);
    expect((await ana.post("/api/pause", { paused: false })).status).toBe(200);
    // Confirmed in one session only.
    expect((await ben.post("/api/permission", { mode: "auto" })).status).toBe(403);
  });

  it("does not tell strangers what went wrong inside", async () => {
    const spy = vi.spyOn(store, "get").mockImplementation(() => { throw new Error("secret path /data/x"); });
    const reply = await ana.get("/api/state");
    spy.mockRestore();
    expect(reply.status).toBe(500);
    expect(JSON.stringify(reply.body)).not.toContain("secret path");
  });

  it("sets headers that keep the page to itself", async () => {
    const { headers } = await ana.get("/");
    expect(headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(headers.get("content-security-policy")).not.toMatch(/script-src[^;]*unsafe/);
    expect(headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("accounts over the web", () => {
  it("need an unused invite, and never overwrite an existing account", async () => {
    const code = invite();
    const fresh = browser();
    expect((await fresh.post("/api/auth/signup", { email: "c@example.com", password: "a fine password", invite: "nope" })).status).toBe(400);
    // Without an invite, nobody learns whether an email is registered.
    expect((await fresh.post("/api/auth/signup", { ...ANA, invite: "nope" })).body.error).toContain("invite");
    expect((await fresh.post("/api/auth/signup", { ...ANA, password: "a different password", invite: code })).body.error).toContain("already has an account");
    expect((await fresh.post("/api/auth/signup", { email: "c@example.com", password: "short", invite: code })).status).toBe(400);
    expect((await fresh.post("/api/auth/signup", { email: "c@example.com", password: "a fine password", invite: code })).status).toBe(200);
    expect((await browser().post("/api/auth/signup", { email: "d@example.com", password: "a fine password", invite: code })).status).toBe(400);
    expect((await fresh.post("/api/account/delete")).status).toBe(200);
    expect((await fresh.get("/api/state")).status).toBe(401);
    expect((await ana.get("/api/state")).status).toBe(200);
  });

  it("signing out ends the session on the server too", async () => {
    const visitor = browser();
    await visitor.post("/api/auth/login", ANA);
    const kept = visitor.cookie;
    await visitor.post("/api/auth/logout");
    visitor.cookie = kept;
    expect((await visitor.get("/api/state")).status).toBe(401);
  });

  it("a wrong password and an unknown email get the same answer, and guessing is cut off", async () => {
    const guesser = browser();
    const unknown = await guesser.post("/api/auth/login", { email: "nobody@example.com", password: "whatever it is" });
    const wrong = await guesser.post("/api/auth/login", { ...ANA, password: "whatever it is" });
    expect([wrong.status, wrong.body]).toEqual([unknown.status, unknown.body]);
    for (let i = 0; i < 7; i++) await guesser.post("/api/auth/login", { ...ANA, password: "whatever it is" });
    expect((await guesser.post("/api/auth/login", ANA)).status).toBe(429);
    // Ana, at another address, still gets in.
    expect((await browser().post("/api/auth/login", ANA)).status).toBe(200);
  });

  it("one visitor can't fill the password queue", async () => {
    const flood = browser();
    const replies = await Promise.all(Array.from({ length: 8 }, (_, i) => flood.post("/api/auth/login", { email: `flood${i}@example.com`, password: "whatever it is" })));
    expect(replies.filter((r) => r.status === 429)).toHaveLength(5);
    expect((await browser().post("/api/auth/login", ANA)).status).toBe(200);
  });

  it("two-factor: needed to sign in, each code works once, and so does each recovery code", async () => {
    const { key } = (await ben.post("/api/account/two-factor/start")).body.confirm
      ? (await ben.post("/api/auth/confirm", { password: BEN.password }), (await ben.post("/api/account/two-factor/start")).body)
      : { key: "" };
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const bits = [...(key as string)].map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0")).join("");
    const raw = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
    const code = codeAt(raw, Math.floor(Date.now() / 30_000));
    const { recoveryCodes } = (await ben.post("/api/account/two-factor/finish", { code })).body;
    expect(recoveryCodes).toHaveLength(8);

    const visitor = browser();
    expect(await visitor.post("/api/auth/login", BEN)).toMatchObject({ status: 401, body: { needsCode: true } });
    expect((await visitor.post("/api/auth/login", { ...BEN, code })).status).toBe(401); // already used
    expect((await visitor.get("/api/state")).status).toBe(401);
    expect((await visitor.post("/api/auth/login", { ...BEN, code: recoveryCodes[0] })).status).toBe(200);
    expect((await browser().post("/api/auth/login", { ...BEN, code: recoveryCodes[0] })).status).toBe(401);
    // Someone else's recovery code is no use.
    expect((await browser().post("/api/auth/login", { ...ANA, code: recoveryCodes[1] })).status).toBe(200);
    expect(getDb().prepare("SELECT COUNT(*) FROM one_time_codes WHERE kind = 'recovery' AND user_id = ?").pluck().get(benId)).toBe(7);
  });

  it("strangers guessing at an email can't keep its owner out", async () => {
    const visitor = browser();
    expect((await visitor.post("/api/auth/login", ANA)).status).toBe(200);
    await visitor.post("/api/auth/logout");
    const tooLong = "x".repeat(300); // refused without the slow check, which keeps this test quick
    // 50 an hour, from many places, uses the email's limit up.
    for (let batch = 0; batch < 9; batch++) {
      const stranger = browser();
      for (let i = 0; i < 6; i++) await stranger.post("/api/auth/login", { email: ANA.email, password: tooLong });
    }
    expect((await browser().post("/api/auth/login", ANA)).status).toBe(429);
    expect((await visitor.post("/api/auth/login", ANA)).status).toBe(200);
    // Having signed in to one account is no help with another.
    const other = browser();
    await other.post("/api/auth/login", OWNER);
    expect((await other.post("/api/auth/login", ANA)).status).toBe(429);
  });

  it("deleting an account removes everything of theirs and nothing of anyone else's", async () => {
    expect((await owner.post("/api/auth/confirm", { password: OWNER.password })).status).toBe(200);
    expect((await owner.post("/api/account/delete")).status).toBe(400);
    const tables = ["sessions", "secrets", "alerts", "settings_overrides", "holdings", "brokerage_accounts", "hedge_ledger", "hedge_proposals", "one_time_codes", "sent_notices", "user_wallets", "limited_wallets"];
    const rows = (id: number) => tables.map((t) => getDb().prepare(`SELECT COUNT(*) FROM ${t} WHERE user_id = ?`).pluck().get(id) as number);
    const before = rows(anaId);
    // The only record of a wallet that may hold money stays.
    getDb().prepare(`INSERT INTO limited_wallets (user_id, address, config_address, owner_address, signer_address, hedge_usd, limits, status, created_ts) VALUES (?, 'bens', 'c', 'o', 's', 50, '{}', 'cancelled', 1)`).run(benId);
    expect(await ben.post("/api/account/delete")).toMatchObject({ status: 400, body: { error: expect.stringContaining("separate wallet") } });
    getDb().exec("DELETE FROM limited_wallets");
    expect((await ben.post("/api/account/delete")).status).toBe(200);
    expect(rows(benId).every((n) => n === 0)).toBe(true);
    expect(rows(anaId)).toEqual(before);
    // Every table that names a user is in that list.
    const personal = (getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[]).filter((t) =>
      (getDb().pragma(`table_info(${t})`) as { name: string }[]).some((c) => c.name === "user_id")
    );
    expect(personal.sort()).toEqual([...tables].sort());
  });
});
