import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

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

import { classifyPositions } from "../src/brokerage/classify.js";
import { createSnapTradeClient, signRequest, type SnapTradeClient, type SnapTradePosition } from "../src/brokerage/snaptrade.js";
import { listBrokerAccounts } from "../src/brokerage/store.js";
import { syncBrokerage } from "../src/brokerage/sync.js";
import { addHolding, clearHoldings, getDb, listHoldings, removeHolding } from "../src/portfolio/db.js";
import { createTrackedPriceFeed, type LivePrice } from "../src/market/priceFeed.js";
import { resolveXStockFor } from "../src/xstocks/underlying.js";

function pos(symbol: string, units: string | null, kind = "stock", currency: string | null = "USD"): SnapTradePosition {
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
  let accounts: Array<{ id: string; positions: SnapTradePosition[] | Error; synced?: boolean; kind?: string; paper?: boolean }>;
  let disabled = false;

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
      return { positions: found, asOf: "2026-12-24T14:30:00Z" };
    },
    createConnectLink: async () => "",
  };
  const held = () => listHoldings().map((h) => [h.ticker, h.shares, h.account]);

  beforeEach(() => {
    getDb().exec("DELETE FROM holdings; DELETE FROM brokerage_accounts;");
    disabled = false;
    accounts = [{ id: "1", positions: [pos("AAPL", "10"), pos("VTI", "4", "etf")] }];
  });
  afterAll(() => getDb().close());

  it("loads holdings beside hand-entered ones, and follows later changes without duplicating", async () => {
    addHolding("KO", "KOX", 7);
    await syncBrokerage(client);
    const firstId = listHoldings().find((h) => h.ticker === "AAPL")!.id;
    expect(held()).toEqual([["KO", 7, null], ["AAPL", 10, "Fidelity ****1"]]);
    expect(listBrokerAccounts()[0]!.uncovered.map((u) => u.symbol)).toEqual(["VTI"]);

    accounts[0]!.positions = [pos("AAPL", "6"), pos("TSLA", "1")];
    await syncBrokerage(client);
    expect(held()).toEqual([["KO", 7, null], ["AAPL", 6, "Fidelity ****1"], ["TSLA", 1, "Fidelity ****1"]]);
    expect(listHoldings().find((h) => h.ticker === "AAPL")!.id).toBe(firstId);
    expect(listBrokerAccounts()[0]!.uncovered).toEqual([]);

    accounts[0]!.positions = [];
    await syncBrokerage(client);
    expect(held()).toEqual([["KO", 7, null]]);
  });

  it("keeps the last known holdings when an account can't be read", async () => {
    accounts.push({ id: "2", positions: [pos("TSLA", "3")] });
    await syncBrokerage(client);
    accounts[0]!.positions = new Error("busy");
    accounts[1]!.positions = [pos("TSLA", "4")];
    expect(await syncBrokerage(client)).toEqual({ accounts: 2, failed: 1 });
    expect(held()).toEqual([["AAPL", 10, "Fidelity ****1"], ["TSLA", 4, "Fidelity ****2"]]);
    expect(listBrokerAccounts().map((a) => a.status)).toEqual(["error", "ok"]);
  });

  it("changes nothing when the account list can't be read", async () => {
    await syncBrokerage(client);
    await expect(syncBrokerage({ ...client, listAccounts: async () => Promise.reject(new Error("down")) })).rejects.toThrow("down");
    expect(held()).toEqual([["AAPL", 10, "Fidelity ****1"]]);
  });

  it("doesn't take an account that is still loading for an empty one", async () => {
    accounts[0]!.synced = false;
    accounts[0]!.positions = [];
    await syncBrokerage(client);
    expect(listBrokerAccounts()[0]!.status).toBe("pending");
  });

  it("flags an expired sign-in but keeps its holdings", async () => {
    disabled = true;
    await syncBrokerage(client);
    expect(listBrokerAccounts()[0]!.status).toBe("reconnect");
    expect(held()).toHaveLength(1);
  });

  it("drops holdings of a disconnected account, and ignores bank and paper accounts", async () => {
    await syncBrokerage(client);
    accounts = [
      { id: "3", positions: [pos("AAPL", "1")], kind: "deposit" },
      { id: "4", positions: [pos("AAPL", "1")], paper: true },
    ];
    await syncBrokerage(client);
    expect(held()).toEqual([]);
    expect(listBrokerAccounts()).toEqual([]);
  });

  it("only lets hand-entered holdings be removed by hand", async () => {
    const manual = addHolding("KO", "KOX", 7);
    await syncBrokerage(client);
    expect(removeHolding(listHoldings().find((h) => h.account)!.id)).toBe(false);
    expect(removeHolding(manual)).toBe(true);
    addHolding("KO", "KOX", 7);
    expect(clearHoldings()).toBe(1);
    expect(held()).toHaveLength(1);
  });
});

describe("prices for a large portfolio", () => {
  const price = (mint: string): LivePrice => ({ mint, usdPrice: 1, priceChange24h: null, updatedAt: new Date() });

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
