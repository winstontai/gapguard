import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(process.env, {
    RUN_MODE: "mainnet-dry-run",
    SOLANA_RPC_URL: "http://127.0.0.1:1",
    SOLANA_WS_URL: "ws://127.0.0.1:1",
    MAX_USD_PER_HEDGE: "100",
    MAX_DAILY_USD: "500",
    MIN_SECONDS_BETWEEN_HEDGES: "0",
    DATABASE_PATH: ":memory:",
    LOG_LEVEL: "silent",
  });
});

import { classifyPositions, type BrokerPosition } from "../src/brokerage/classify.js";
import { createMoomooClient, type AuthStore } from "../src/brokerage/moomoo.js";
import { createSnapTradeClient, signRequest, type SnapTradeClient } from "../src/brokerage/snaptrade.js";
import { listAlerts } from "../src/alerts.js";
import { listBrokerAccounts, removeAccounts, removeDoubtfulAccount } from "../src/brokerage/store.js";
import { syncMoomoo, syncSnapTrade } from "../src/brokerage/sync.js";
import { addHolding, clearHoldings, getDb, listHoldings, removeHolding } from "../src/portfolio/db.js";
import { createTrackedPriceFeed, type LivePrice } from "../src/market/priceFeed.js";
import { resolveXStockFor } from "../src/xstocks/underlying.js";

function pos(symbol: string, units: string | null, kind = "stock", currency: string | null = "USD"): BrokerPosition {
  return { instrument: { kind, symbol, description: null, currency }, units };
}

describe("SnapTrade request signing", () => {
  it("matches the signature from SnapTrade's own Python example", () => {
    const body = { reconnect: "r1", connectionType: "read" };
    expect(signRequest("/snapTrade/login", "clientId=CID&timestamp=1715123456", body, "test-key")).toBe("0JZB5PDHuKmOxaMlDOxiRNsGa+Vj+SVY2ceAOeHverE=");
  });
});

describe("SnapTrade client", () => {
  const make = (reply: unknown, status = 200) => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify(reply), { status }));
    const client = createSnapTradeClient({ clientId: "CID", consumerKey: "SECRET", baseUrl: "https://api.snaptrade.com", fetchFn });
    return { client, fetchFn: fetchFn as unknown as ReturnType<typeof vi.fn> };
  };

  it("signs exactly the URL it sends, and never sends the key", async () => {
    const { client, fetchFn } = make({ results: [], data_freshness: { as_of: "2026-12-24T14:30:00Z" } });
    await client.listPositions("acc-1");
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    const { pathname, search } = new URL(url);
    expect(pathname).toBe("/accounts/acc-1/positions/all");
    expect((init.headers as Record<string, string>).Signature).toBe(signRequest(pathname, search.slice(1), null, "SECRET"));
    expect(JSON.stringify([url, init])).not.toContain("SECRET");
  });

  it("always asks for a read-only connection", async () => {
    const { client, fetchFn } = make({ redirectURI: "https://app.snaptrade.com/x" });
    await client.createConnectLink();
    expect(JSON.parse((fetchFn.mock.calls[0] as [string, RequestInit])[1].body as string)).toEqual({ connectionType: "read" });
    await client.createConnectLink({ broker: "INTERACTIVE-BROKERS-FLEX" });
    expect(JSON.parse((fetchFn.mock.calls[1] as [string, RequestInit])[1].body as string)).toEqual({
      connectionType: "read",
      broker: "INTERACTIVE-BROKERS-FLEX",
    });
  });

  it("refuses a connection link that isn't SnapTrade's", async () => {
    for (const redirectURI of ["https://snaptrade.com.evil.example/x", "http://app.snaptrade.com/x", "javascript:alert(1)"]) {
      await expect(make({ redirectURI }).client.createConnectLink()).rejects.toThrow("unexpected connection link");
    }
  });

  it("explains a rejected key", async () => {
    await expect(make({ detail: "bad" }, 401).client.listAccounts()).rejects.toThrow("refused the API key");
  });
});

describe("classifying positions", () => {
  it("covers long US shares of supported tickers and adds up split lots", () => {
    const out = classifyPositions([pos("AAPL", "10.5"), pos("AAPL", "2"), pos("SPY", "3", "etf")], resolveXStockFor);
    expect(out.covered.map((c) => [c.ticker, c.shares])).toEqual([["AAPL", 12.5], ["SPY", 3]]);
    expect(out.uncovered).toEqual([]);
  });

  it("lists everything else with a reason", () => {
    const out = classifyPositions(
      [
        pos("VTI", "4", "etf"),
        pos("AAPL.NE", "50", "stock", "CAD"),
        pos("AAPL", "1", "stock", "CAD"),
        pos("AAPL  270115C00200000", "1", "option"),
        pos("TSLA", "-5"),
        pos("NVDA", null),
      ],
      resolveXStockFor
    );
    expect(out.covered).toEqual([]);
    expect(out.uncovered.map((u) => u.reason)).toEqual([
      "No matching xStock",
      "No matching xStock",
      "Priced in CAD, not US dollars",
      "Not a stock or ETF (option)",
      "The broker didn't report a share count",
      "Short position",
    ]);
  });

  it("leaves out cash, money market funds and closed positions", () => {
    const out = classifyPositions(
      [pos("USD", "100", "cash"), { ...pos("SPAXX", "100", "mutualfund"), cash_equivalent: true }, pos("AAPL", "0")],
      resolveXStockFor
    );
    expect(out).toEqual({ covered: [], uncovered: [] });
  });
});

describe("syncing accounts", () => {
  let accounts: Array<{ id: string; positions: BrokerPosition[] | Error; synced?: boolean; kind?: string; paper?: boolean }>;
  let disabled = false;
  let brokerTime: string | null;

  const client: SnapTradeClient = {
    listConnections: async () => [{ id: "c1", disabled, brokerage: { display_name: "Fidelity" } }],
    listAccounts: async () =>
      accounts.map((a) => ({
        kind: a.kind ?? "investment",
        id: a.id,
        connection_id: "c1",
        masked_account_number: `****${a.id}`,
        is_paper: a.paper ?? false,
        sync_status: { positions: a.synced === false ? null : "2026-12-24T14:30:00Z" },
      })),
    listPositions: async (id) => {
      const found = accounts.find((a) => a.id === id)!.positions;
      if (found instanceof Error) throw found;
      return { positions: found, asOf: brokerTime };
    },
    createConnectLink: async () => "",
  };
  const held = () => listHoldings().map((h) => [h.ticker, h.shares, h.account]);

  beforeEach(() => {
    getDb().exec("DELETE FROM holdings; DELETE FROM brokerage_accounts; DELETE FROM alerts;");
    disabled = false;
    brokerTime = "2026-12-24T14:30:00Z";
    accounts = [{ id: "1", positions: [pos("AAPL", "10"), pos("VTI", "4", "etf")] }];
  });

  it("loads holdings beside hand-entered ones, and follows later changes without duplicating", async () => {
    addHolding("KO", "KOX", 7);
    await syncSnapTrade(client);
    const firstId = listHoldings().find((h) => h.ticker === "AAPL")!.id;
    expect(held()).toEqual([["KO", 7, null], ["AAPL", 10, "Fidelity ****1"]]);
    expect(listBrokerAccounts()[0]!.uncovered.map((u) => u.symbol)).toEqual(["VTI"]);

    accounts[0]!.positions = [pos("AAPL", "6"), pos("TSLA", "1")];
    await syncSnapTrade(client);
    expect(held()).toEqual([["KO", 7, null], ["AAPL", 6, "Fidelity ****1"], ["TSLA", 1, "Fidelity ****1"]]);
    expect(listHoldings().find((h) => h.ticker === "AAPL")!.id).toBe(firstId);
    expect(listBrokerAccounts()[0]!.uncovered).toEqual([]);

  });

  it("keeps holdings when an account suddenly reports none, until a newer report confirms it", async () => {
    await syncSnapTrade(client);
    const before = held();
    accounts[0]!.positions = [];
    // The same report again, then one too close to it, prove nothing.
    for (const time of ["2026-12-24T14:30:00Z", "2026-12-24T14:30:00Z", "2026-12-24T14:59:00Z"]) {
      brokerTime = time;
      expect(await syncSnapTrade(client)).toEqual({ accounts: 1, failed: 1 });
      expect(held()).toEqual(before);
    }
    expect(listBrokerAccounts()).toMatchObject([{ status: "error", missing: false, removable: true, uncovered: [{ symbol: "VTI" }] }]);
    expect(listAlerts()).toEqual([]);

    brokerTime = "2026-12-24T15:00:00Z";
    expect(await syncSnapTrade(client)).toEqual({ accounts: 1, failed: 0 });
    await syncSnapTrade(client);
    expect(held()).toEqual([]);
    expect(listBrokerAccounts()).toMatchObject([{ status: "ok", removable: false, uncovered: [] }]);
    expect(listAlerts().map((a) => a.text)).toEqual([expect.stringContaining("Fidelity ****1 holds nothing. Before that it held 10 AAPL.")]);
  });

  it("starts over when holdings come back after a report of none", async () => {
    await syncSnapTrade(client);
    const stocks = accounts[0]!.positions;
    for (const [positions, time] of [[[], "2026-12-24T15:00:00Z"], [stocks, "2026-12-24T16:00:00Z"], [[], "2026-12-24T17:00:00Z"]] as const) {
      accounts[0]!.positions = [...(positions as BrokerPosition[])];
      brokerTime = time;
      await syncSnapTrade(client);
    }
    expect(held()).toHaveLength(1);
    expect(listBrokerAccounts()).toMatchObject([{ status: "error", removable: true }]);
  });

  it("never takes a report of none without a broker time as confirmed, but lets the user remove the account", async () => {
    await syncSnapTrade(client);
    accounts[0]!.positions = [];
    brokerTime = null;
    await syncSnapTrade(client);
    await syncSnapTrade(client);
    expect(held()).toHaveLength(1);
    expect(removeDoubtfulAccount("1")).toBe(true);
    await syncSnapTrade(client);
    expect(held()).toEqual([]);
    expect(listBrokerAccounts()).toMatchObject([{ status: "ok", removable: false }]);
  });

  it("warns once that shares may count twice when an account comes back under a new id", async () => {
    await syncSnapTrade(client);
    accounts = [{ id: "9", positions: [pos("AAPL", "10")] }];
    await syncSnapTrade(client);
    await syncSnapTrade(client);
    expect(held()).toHaveLength(2);
    expect(listBrokerAccounts().find((a) => a.missing)!.message).toContain("count twice");
    expect(listAlerts().map((a) => a.text)).toEqual([expect.stringMatching(/^Shares may be counted twice\nMissing from the broker's list: Fidelity \*\*\*\*1\./)]);
    expect(removeDoubtfulAccount("1")).toBe(true);
    expect(held()).toEqual([["AAPL", 10, "Fidelity ****9"]]);
  });

  it("also warns when the new id only turns up later, but not about an account that was there all along", async () => {
    // Syncs are minutes apart in the app, and this depends on which account came first.
    let clock = 1_000;
    const time = vi.spyOn(Date, "now").mockImplementation(() => (clock += 1_000));
    onTestFinished(() => time.mockRestore());
    accounts.push({ id: "2", positions: [pos("AAPL", "3")] });
    await syncSnapTrade(client);
    accounts.shift();
    await syncSnapTrade(client);
    expect(listAlerts().map((a) => a.text.split("\n")[0])).toEqual(["Your holdings may be out of date"]);
    accounts.push({ id: "9", positions: [pos("AAPL", "10")] });
    await syncSnapTrade(client);
    expect(listAlerts().map((a) => a.text.split("\n")[0])).toEqual(["Shares may be counted twice", "Your holdings may be out of date"]);
  });

  describe("when the same account is connected again under a new connection", () => {
    const reconnected = (positions: BrokerPosition[] | Error, synced = true): SnapTradeClient => ({
      ...client,
      listConnections: async () => [{ id: "c2", disabled: false, brokerage: { display_name: "Fidelity" } }],
      listAccounts: async () => [{ kind: "investment", id: "new", connection_id: "c2", masked_account_number: "****1", is_paper: false, sync_status: { positions: synced ? "2026-12-24T14:30:00Z" : null } }],
      listPositions: async () => {
        if (positions instanceof Error) throw positions;
        return { positions, asOf: brokerTime };
      },
    });

    it("replaces the old one without an alert", async () => {
      await syncSnapTrade(client);
      await syncSnapTrade(reconnected([pos("AAPL", "12")]));
      expect(held()).toEqual([["AAPL", 12, "Fidelity ****1"]]);
      expect(listBrokerAccounts().map((a) => a.id)).toEqual(["new"]);
      expect(listAlerts()).toEqual([]);
    });

    it.each([
      ["is still loading", reconnected([], false)],
      ["can't be read", reconnected(new Error("busy"))],
    ])("keeps the old holdings while the new one %s, then replaces them", async (_, notLoaded) => {
      await syncSnapTrade(client);
      await syncSnapTrade(notLoaded);
      await syncSnapTrade(notLoaded);
      expect(held()).toEqual([["AAPL", 10, "Fidelity ****1"]]);
      expect(listBrokerAccounts().find((a) => a.id === "1")).toMatchObject({ status: "error", missing: true, message: expect.stringContaining("hasn't loaded yet") });
      await syncSnapTrade(reconnected([pos("AAPL", "12")]));
      expect(held()).toEqual([["AAPL", 12, "Fidelity ****1"]]);
      expect(listBrokerAccounts().map((a) => a.id)).toEqual(["new"]);
      expect(listAlerts()).toEqual([]);
    });

    it("says so when the new one turns out to hold nothing", async () => {
      await syncSnapTrade(client);
      await syncSnapTrade(reconnected([]));
      expect(held()).toEqual([]);
      expect(listAlerts().map((a) => a.text)).toEqual([expect.stringContaining("It held 10 AAPL.")]);
    });
  });

  it("keeps the last known holdings when an account can't be read", async () => {
    accounts.push({ id: "2", positions: [pos("TSLA", "3")] });
    await syncSnapTrade(client);
    accounts[0]!.positions = new Error("busy");
    accounts[1]!.positions = [pos("TSLA", "4")];
    expect(await syncSnapTrade(client)).toEqual({ accounts: 2, failed: 1 });
    expect(held()).toEqual([["AAPL", 10, "Fidelity ****1"], ["TSLA", 4, "Fidelity ****2"]]);
    expect(listBrokerAccounts().map((a) => a.status)).toEqual(["error", "ok"]);
  });

  it("changes nothing when the account list can't be read", async () => {
    await syncSnapTrade(client);
    await expect(syncSnapTrade({ ...client, listAccounts: async () => Promise.reject(new Error("down")) })).rejects.toThrow("down");
    expect(held()).toEqual([["AAPL", 10, "Fidelity ****1"]]);
  });

  it("doesn't take an account that is still loading for an empty one", async () => {
    accounts[0]!.synced = false;
    accounts[0]!.positions = [];
    await syncSnapTrade(client);
    expect(listBrokerAccounts()[0]!.status).toBe("pending");
  });

  it("flags an expired sign-in but keeps its holdings", async () => {
    disabled = true;
    await syncSnapTrade(client);
    expect(listBrokerAccounts()[0]!.status).toBe("reconnect");
    expect(held()).toHaveLength(1);
  });

  it("keeps holdings and warns once when the broker's list comes back empty or without an account", async () => {
    accounts.push({ id: "2", positions: [pos("TSLA", "3")] });
    await syncSnapTrade(client);
    const before = held();
    const empty = { ...client, listConnections: async () => [], listAccounts: async () => [] };
    expect(await syncSnapTrade(empty)).toEqual({ accounts: 2, failed: 2 });
    await syncSnapTrade(empty);
    expect(held()).toEqual(before);
    expect(listBrokerAccounts()).toMatchObject([{ status: "error", missing: true, asOf: "2026-12-24T14:30:00Z" }, { status: "error", missing: true }]);
    expect(listAlerts().map((a) => a.text)).toEqual([expect.stringContaining("Missing from the broker's list: Fidelity ****1, Fidelity ****2.")]);

    const second = accounts.pop()!;
    expect(await syncSnapTrade(client)).toEqual({ accounts: 2, failed: 1 });
    expect(listBrokerAccounts().map((a) => [a.status, a.missing])).toEqual([["ok", false], ["error", true]]);
    accounts.push(second);
    await syncSnapTrade(client);
    expect(listBrokerAccounts().map((a) => [a.status, a.missing, a.message])).toEqual([["ok", false, null], ["ok", false, null]]);
    expect(held()).toEqual(before);
  });

  it("drops an account whose connection was deleted while others are still listed", async () => {
    await syncSnapTrade(client);
    await syncSnapTrade({ ...client, listConnections: async () => [{ id: "c2", disabled: false }], listAccounts: async () => [] });
    expect(held()).toEqual([]);
    expect(listBrokerAccounts()).toEqual([]);
    expect(listAlerts().map((a) => a.text)).toEqual([expect.stringContaining("Fidelity ****1 is no longer connected as an investment account. It held 10 AAPL.")]);
  });

  it("lets the user remove a missing account, but not one that is still listed", async () => {
    await syncSnapTrade(client);
    expect(removeDoubtfulAccount("1")).toBe(false);
    expect(held()).toHaveLength(1);
    accounts = [];
    await syncSnapTrade(client);
    expect(removeDoubtfulAccount("1")).toBe(true);
    expect(held()).toEqual([]);
    expect(await syncSnapTrade(client)).toEqual({ accounts: 0, failed: 0 });
  });

  it("ignores bank and paper accounts, also when one was read as an investment account before", async () => {
    await syncSnapTrade(client);
    accounts = [
      { id: "1", positions: [pos("AAPL", "1")], kind: "deposit" },
      { id: "4", positions: [pos("AAPL", "1")], paper: true },
    ];
    await syncSnapTrade(client);
    expect(held()).toEqual([]);
    expect(listBrokerAccounts()).toEqual([]);
  });

  it("only lets hand-entered holdings be removed by hand", async () => {
    const manual = addHolding("KO", "KOX", 7);
    await syncSnapTrade(client);
    expect(removeHolding(listHoldings().find((h) => h.account)!.id)).toBe(false);
    expect(removeHolding(manual)).toBe(true);
    addHolding("KO", "KOX", 7);
    expect(clearHoldings()).toBe(1);
    expect(held()).toHaveLength(1);
  });
});

describe("moomoo connection", () => {
  const redirectUri = "http://localhost:8788/api/brokerage/moomoo/callback";
  let auth: ReturnType<AuthStore["load"]>;
  let scope: string;
  let clock: number;
  let refreshStatus: number;
  let validTokens: Set<string>;
  let positions: unknown;
  let challenge: string | null;
  const requests: string[] = [];

  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  // Behaves as moomoo documents: PKCE checked, 2-hour access tokens, and a refresh token that isn't rotated.
  const fetchFn = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    requests.push(`${init.method ?? "GET"} ${url.pathname}`);
    if (url.pathname === "/oauth2/register") return reply(200, { client_id: "client-1" });
    if (url.pathname === "/oauth2/token") {
      const form = new URLSearchParams(init.body as string);
      const token = `access-${requests.length}`;
      if (form.get("grant_type") === "refresh_token") {
        if (refreshStatus !== 200) return reply(refreshStatus, { error: "invalid_grant" });
        validTokens = new Set([token]);
        return reply(200, { access_token: token, expires_in: 7200, scope });
      }
      const sent = createHash("sha256").update(form.get("code_verifier")!).digest("base64url");
      if (form.get("code") !== "good" || sent !== challenge || form.get("redirect_uri") !== redirectUri) return reply(400, {});
      validTokens = new Set([token]);
      return reply(200, { access_token: token, refresh_token: "refresh-1", expires_in: 7200, scope });
    }
    const bearer = (init.headers as Record<string, string>).Authorization?.replace("Bearer ", "") ?? "";
    if (!validTokens.has(bearer)) return reply(401, { s: "error", errcode: -12102 });
    if (url.pathname.endsWith("/authorized_trd_accs")) {
      return reply(200, {
        s: "ok",
        d: {
          accounts: [
            { account_id_str: "281756479194114175", security_firm: "FUTUMY", enable_market: [2, 11], acc_type: "margin", account_card_number: "1001317823161276" },
            { account_id_str: "9", security_firm: "FUTUMY", enable_market: [5], acc_type: "margin", account_card_number: "1" },
          ],
        },
      });
    }
    return reply(200, positions);
  }) as unknown as typeof fetch;

  const make = () =>
    createMoomooClient({
      baseUrl: "https://webapi.moomoo.com",
      redirectUri,
      fetchFn,
      now: () => clock,
      store: { load: () => auth, save: (a) => void (auth = a), clear: () => void (auth = null) },
    });

  async function signIn(client = make(), code: string | null = "good") {
    const url = new URL(await client.startSignIn());
    challenge = url.searchParams.get("code_challenge");
    await client.finishSignIn({ code, state: url.searchParams.get("state") });
    return client;
  }

  beforeEach(() => {
    getDb().exec("DELETE FROM holdings; DELETE FROM brokerage_accounts; DELETE FROM alerts;");
    auth = null;
    scope = "trade:read accid:1";
    clock = 0;
    refreshStatus = 200;
    validTokens = new Set();
    requests.length = 0;
    positions = {
      s: "ok",
      d: [
        { position_side: "LONG", code: "US.AAPL", stock_name: "Apple", qty: "12.5", currency: "USD", security_type: "STOCK" },
        { position_side: "SHORT", code: "US.TSLA", stock_name: "Tesla", qty: "3", currency: "USD", security_type: "STOCK" },
        { position_side: "LONG", code: "MY.1155", stock_name: "Maybank", qty: "1000", currency: "MYR", security_type: "STOCK" },
        { position_side: "LONG", code: "US.AAPL270115C200000", stock_name: "AAPL call", qty: "1", currency: "USD", security_type: "OPTION" },
      ],
    };
  });

  it("signs in and loads a Malaysian account's US shares, listing the rest", async () => {
    const client = await signIn();
    expect(await syncMoomoo(client)).toEqual({ accounts: 1, failed: 0 });
    expect(listHoldings().map((h) => [h.ticker, h.shares, h.account])).toEqual([["AAPL", 12.5, "Moomoo Malaysia ****1276"]]);
    expect(listBrokerAccounts()[0]!.uncovered.map((u) => [u.symbol, u.reason])).toEqual([
      ["MY.1155", "No matching xStock"],
      ["AAPL270115C200000", "Not a stock or ETF (option)"],
      ["TSLA", "Short position"],
    ]);
  });

  it("refuses and doesn't store a sign-in that could place orders, or can't read", async () => {
    scope = "trade:read trade:write";
    await expect(signIn()).rejects.toThrow("place orders");
    scope = "quote:read";
    await expect(signIn()).rejects.toThrow("trade:read");
    expect(auth).toBeNull();
  });

  it("only accepts the callback of its own latest sign-in, once, within ten minutes", async () => {
    const client = make();
    await expect(client.finishSignIn({ code: "good", state: null })).rejects.toThrow("wasn't started");
    const url = new URL(await client.startSignIn());
    challenge = url.searchParams.get("code_challenge");
    const state = url.searchParams.get("state");
    await expect(client.finishSignIn({ code: "good", state: "forged" })).rejects.toThrow("wasn't started");
    clock = 11 * 60_000;
    await expect(client.finishSignIn({ code: "good", state })).rejects.toThrow("old");
    clock = 0;
    await client.finishSignIn({ code: "good", state });
    await expect(client.finishSignIn({ code: "good", state })).rejects.toThrow("wasn't started");
  });

  it("keeps a working connection when a new sign-in is cancelled", async () => {
    const client = await signIn();
    await expect(signIn(client, null)).rejects.toThrow("cancelled");
    expect(client.isConnected()).toBe(true);
  });

  it("renews access after a restart and when moomoo drops a token early", async () => {
    await signIn();
    const restarted = make();
    await syncMoomoo(restarted);
    validTokens = new Set();
    expect(await syncMoomoo(restarted)).toEqual({ accounts: 1, failed: 0 });
  });

  it("keeps holdings when the sign-in expires, and asks to reconnect", async () => {
    const client = await signIn();
    await syncMoomoo(client);
    clock = 3 * 3600_000;
    refreshStatus = 400;
    await expect(syncMoomoo(client)).rejects.toThrow("expired");
    expect(listBrokerAccounts()[0]!.status).toBe("reconnect");
    expect(listHoldings()).toHaveLength(1);
  });

  it("keeps holdings when moomoo has a passing problem or an unreadable reply", async () => {
    const client = await signIn();
    await syncMoomoo(client);
    positions = { s: "ok", d: { surprise: true } };
    expect(await syncMoomoo(client)).toEqual({ accounts: 1, failed: 1 });
    positions = { s: "error", errcode: -12301 };
    await syncMoomoo(client);
    expect(listBrokerAccounts()[0]!.status).toBe("error");
    expect(listHoldings()).toHaveLength(1);
  });

  it("keeps holdings when moomoo lists no accounts, and drops them on a real disconnect", async () => {
    const client = await signIn();
    await syncMoomoo(client);
    expect(await syncMoomoo({ ...client, listAccounts: async () => [] })).toEqual({ accounts: 1, failed: 1 });
    expect(listHoldings()).toHaveLength(1);
    expect(listBrokerAccounts()).toMatchObject([{ status: "error", missing: true }]);
    removeAccounts("moomoo");
    expect(listHoldings()).toEqual([]);
    expect(listBrokerAccounts()).toEqual([]);
  });

  it("leaves accounts from the other connection alone", async () => {
    await syncMoomoo(await signIn());
    await syncSnapTrade({ listConnections: async () => [], listAccounts: async () => [], listPositions: vi.fn(), createConnectLink: vi.fn() });
    expect(listHoldings()).toHaveLength(1);
  });

  it("only ever reads", async () => {
    await syncMoomoo(await signIn());
    expect(requests.filter((r) => !r.startsWith("GET ")).sort()).toEqual(["POST /oauth2/register", "POST /oauth2/token"]);
  });
});

describe("prices for a large portfolio", () => {
  const price = (mint: string): LivePrice => ({ mint, usdPrice: 1, token: { usd: 1, shares: 1 }, priceChange24h: null, updatedAt: new Date() });

  it("asks once for all tickers, again once the prices are old, and doesn't remember a failure", async () => {
    let now = 0;
    const fetchPrices = vi.fn(async (mints: string[]) => new Map(mints.map((m) => [m, price(m)])));
    const get = createTrackedPriceFeed(() => ["a", "b"], fetchPrices, () => now);

    fetchPrices.mockRejectedValueOnce(new Error("429"));
    await expect(get("a")).rejects.toThrow("429");
    expect((await Promise.all([get("a"), get("b")])).map((p) => p?.mint)).toEqual(["a", "b"]);
    await get("a");
    expect(fetchPrices).toHaveBeenCalledTimes(2);
    now = 10_000;
    await get("a");
    expect(fetchPrices).toHaveBeenCalledTimes(3);
  });
});
