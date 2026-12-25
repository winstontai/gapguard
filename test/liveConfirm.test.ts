/** Real hedges that no wallet asks about need the password, and what an account must settle before it is deleted. No network. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { port, loan } = await vi.hoisted(async () => {
  const probe = (await import("node:net")).createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as import("node:net").AddressInfo;
  await new Promise((done) => probe.close(done));
  Object.assign(process.env, {
    RUN_MODE: "mainnet-live",
    REQUIRE_SIGN_IN: "true",
    HOSTED: "false",
    WEB_PORT: String(port),
    TEST_WALLET: "false",
    WALLET_PRIVATE_KEY: "",
    WALLET_KEYPAIR_PATH: "",
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    SOLANA_RPC_URL: "http://127.0.0.1:1",
    SOLANA_WS_URL: "ws://127.0.0.1:1",
    TELEGRAM_BOT_TOKEN: "",
    TELEGRAM_OWNER_CHAT_ID: "",
    SNAPTRADE_CLIENT_ID: "",
    SNAPTRADE_CONSUMER_KEY: "",
    DATABASE_PATH: ":memory:",
    LOG_LEVEL: "silent",
  });
  return { port, loan: { debtUsd: 0, collateralUsd: 0 } };
});

vi.mock("../src/hedge/executor.js", async (original) => ({ ...(await original<object>()), recordHedge: vi.fn(async () => ({ done: true })) }));
vi.mock("../src/hedge/kamino.js", async (original) => ({ ...(await original<object>()), getKaminoAccount: async () => ({ ...loan, debts: new Map() }) }));

import { recordHedge } from "../src/hedge/executor.js";
import { assertSafeToForget, hedgeWalletMode } from "../src/hedge/wallets.js";
import { getDb, insertHedge, insertHedgeStep, settleHedgeStep } from "../src/portfolio/db.js";
import type { Protection } from "../src/protection/engine.js";
import { insertProposal } from "../src/protection/proposals.js";
import { SettingsStore } from "../src/settings.js";
import { OWNER_ID, runAsUser } from "../src/users/context.js";
import { setEmail, setPassword } from "../src/users/users.js";
import { startWebServer } from "../src/web/server.js";

const PASSWORD = "owner test password", EMAIL = "owner@example.com";
const approve = vi.fn(async () => ({ done: true }));
let stop: () => void;
let cookie = "";

const post = async (path: string, body: unknown = {}) => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Gap-Guard": "1", Cookie: cookie }, body: JSON.stringify(body) });
  const set = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  if (set) cookie = set;
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const wallet = (address: string, status: string) =>
  getDb().prepare(`INSERT INTO limited_wallets (user_id, address, config_address, owner_address, signer_address, hedge_usd, limits, status, created_ts) VALUES (1, ?, 'c', 'o', 's', 50, '{}', ?, 1)`).run(address, status);
const ownWallet = () => getDb().prepare(`INSERT INTO user_wallets (user_id, address, wallet_name, verified_ts) VALUES (1, 'mine', 'Phantom', 1)`).run();
const suggestion = (side: "open" | "unwind") =>
  runAsUser(OWNER_ID, () => insertProposal({ side, sessionEnd: 1, ticker: "QQQ", xstockTicker: "QQQX", usdAmount: 50, shares: 1, livePrice: 97, refClose: 100, gapPct: -3, costUsd: 0, reason: "fell", blockedReason: null }, 1));
const passwordTyped = (minutesAgo: number) => getDb().prepare("UPDATE sessions SET confirmed_ts = ?").run(Date.now() - minutesAgo * 60_000);
const ASKS = { status: 403, body: { confirm: true } };

beforeAll(async () => {
  await new Promise<void>((ready) => (stop = startWebServer(new SettingsStore(), () => ({ approve }) as unknown as Protection, ready)));
  setEmail(OWNER_ID, EMAIL);
  await setPassword(OWNER_ID, PASSWORD);
  expect((await post("/api/auth/login", { email: EMAIL, password: PASSWORD })).status).toBe(200);
});
afterAll(() => stop());
beforeEach(() => {
  getDb().exec("DELETE FROM user_wallets; DELETE FROM limited_wallets; DELETE FROM hedge_proposals");
  Object.assign(loan, { debtUsd: 0, collateralUsd: 0 });
  vi.mocked(recordHedge).mockClear();
  approve.mockClear();
  passwordTyped(16);
});

describe("when Afterbell signs by itself", () => {
  beforeEach(() => void wallet("separate", "active"));

  it("opening a hedge needs the password again", async () => {
    expect(await post("/api/hedge", { ticker: "QQQ", amount: 50 })).toMatchObject(ASKS);
    expect(await post("/api/proposals/approve", { id: suggestion("open") })).toMatchObject(ASKS);
    expect(await post("/api/proposals/approve", { id: 999 })).toMatchObject(ASKS);
    expect(recordHedge).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();

    expect((await post("/api/auth/confirm", { password: PASSWORD })).status).toBe(200);
    expect((await post("/api/hedge", { ticker: "QQQ", amount: 50 })).status).toBe(200);
    expect((await post("/api/proposals/approve", { id: suggestion("open") })).status).toBe(200);
    expect(approve).toHaveBeenCalledOnce();
  });

  it("closing never does", async () => {
    expect((await post("/api/unwind", { ticker: "QQQ", amount: "all" })).status).toBe(200);
    expect((await post("/api/proposals/approve", { id: suggestion("unwind") })).status).toBe(200);
    expect(recordHedge).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledOnce();
  });
});

it("doesn't ask twice when the user's own wallet asks about each hedge", async () => {
  ownWallet();
  expect(runAsUser(OWNER_ID, hedgeWalletMode)).toBe("approve");
  expect((await post("/api/hedge", { ticker: "QQQ", amount: 50 })).status).toBe(200);
  expect((await post("/api/proposals/approve", { id: suggestion("open") })).status).toBe(200);
});

describe("before an account is deleted", () => {
  const check = () => runAsUser(OWNER_ID, assertSafeToForget);

  it.each(["active", "creating", "cancelled"])("a separate wallet that is %s stops it", async (status) => {
    wallet("separate", status);
    await expect(check()).rejects.toThrow("separate wallet");
  });

  it("an open hedge has to be closed", async () => {
    ownWallet();
    await expect(check()).resolves.toBeUndefined();
    // A loan or deposit the user has at the same lender themselves is theirs to keep.
    Object.assign(loan, { debtUsd: 20, collateralUsd: 60 });
    await expect(check()).resolves.toBeUndefined();
    const id = runAsUser(OWNER_ID, () => insertHedge({ ts: 1, xstockTicker: "QQQX", mint: "m", side: "open", usdAmount: 20, priceUsd: 100, gapPctAtHedge: 0, triggeredBy: "test", txSignature: "s", status: "confirmed", notes: null, walletAddress: "mine" }));
    runAsUser(OWNER_ID, () => settleHedgeStep(insertHedgeStep(id, "borrow", { owner: "mine", qtyBase: "20000000" }), "confirmed"));
    await expect(check()).rejects.toThrow("close your open hedges");
    getDb().exec("DELETE FROM hedge_steps; DELETE FROM hedge_ledger");
  });
});
