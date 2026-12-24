import { createHmac } from "node:crypto";
import { z } from "zod";

/**
 * Read-only SnapTrade client. A Personal API key reaches only its owner's own brokerage accounts. With a
 * Commercial one, every request also names the SnapTrade user it is for, and reaches only theirs. There is no method here that places a trade, and connections are always requested as
 * "read", so the brokerage link itself can't trade either.
 */

const REQUEST_TIMEOUT_MS = 30_000;

/** Sorted keys at every level, no whitespace: the exact bytes SnapTrade signs. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function signRequest(path: string, query: string, body: object | null, consumerKey: string): string {
  return createHmac("sha256", consumerKey).update(canonicalJson({ content: body, path, query })).digest("base64");
}

export class SnapTradeError extends Error {
  constructor(message: string, readonly status: number | null) {
    super(message);
    this.name = "SnapTradeError";
  }
}

const connectionSchema = z.object({
  id: z.string(),
  disabled: z.boolean().nullish(),
  brokerage: z.object({ name: z.string().nullish(), display_name: z.string().nullish() }).nullish(),
});
export type SnapTradeConnection = z.infer<typeof connectionSchema>;

const accountSchema = z.object({
  kind: z.string(),
  id: z.string(),
  connection_id: z.string(),
  display_name: z.string().nullish(),
  masked_account_number: z.string().nullish(),
  is_paper: z.boolean().nullish(),
  sync_status: z.object({ positions: z.string().nullish() }).nullish(),
});
export type SnapTradeAccount = z.infer<typeof accountSchema>;

const positionSchema = z.object({
  instrument: z.object({
    kind: z.string(),
    symbol: z.string().nullish(),
    description: z.string().nullish(),
    currency: z.string().nullish(),
  }),
  units: z.union([z.string(), z.number()]).nullish(),
  cash_equivalent: z.boolean().nullish(),
});
export type SnapTradePosition = z.infer<typeof positionSchema>;

const positionsSchema = z.object({
  results: z.array(positionSchema),
  data_freshness: z.object({ as_of: z.string().nullish() }).nullish(),
});

export interface SnapTradeClient {
  listConnections(): Promise<SnapTradeConnection[]>;
  listAccounts(): Promise<SnapTradeAccount[]>;
  listPositions(accountId: string): Promise<{ positions: SnapTradePosition[]; asOf: string | null }>;
  /** One-time link (valid 5 minutes) where the owner signs in to their broker. `broker` skips the broker picker. */
  createConnectLink(options?: { reconnect?: string; broker?: string }): Promise<string>;
}

/** Who a Commercial key acts for. The secret opens that person's brokerage data. */
export interface SnapTradeUser {
  userId: string;
  userSecret: string;
}

interface SnapTradeKey {
  clientId: string;
  consumerKey: string;
  baseUrl: string;
  fetchFn?: typeof fetch;
}

function describeFailure(status: number): string {
  if (status === 401 || status === 403) return "SnapTrade refused the API key. Check SNAPTRADE_CLIENT_ID and SNAPTRADE_CONSUMER_KEY.";
  if (status === 429) return "SnapTrade's rate limit was reached. Try again in a minute.";
  if (status === 503) return "The broker is busy or unavailable. Try again in a few minutes.";
  return `SnapTrade request failed (${status}).`;
}

type Request = <T>(method: "GET" | "POST" | "DELETE", path: string, schema: z.ZodType<T>, body?: object | null) => Promise<T>;

/** `params` go into the signed query string of every request. */
function requester(options: SnapTradeKey, params: Record<string, string>): Request {
  const fetchFn = options.fetchFn ?? fetch;

  return async function request<T>(method: "GET" | "POST" | "DELETE", path: string, schema: z.ZodType<T>, body: object | null = null): Promise<T> {
    const query = new URLSearchParams({
      clientId: options.clientId,
      timestamp: String(Math.floor(Date.now() / 1000)),
      ...params,
    }).toString();

    let res: Response;
    try {
      res = await fetchFn(`${options.baseUrl}${path}?${query}`, {
        method,
        headers: {
          Signature: signRequest(path, query, body, options.consumerKey),
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      // The original error can carry the request URL, so it isn't passed on.
      throw new SnapTradeError("Couldn't reach SnapTrade.", null);
    }
    if (!res.ok) throw new SnapTradeError(describeFailure(res.status), res.status);

    const parsed = schema.safeParse(await res.json().catch(() => undefined));
    if (!parsed.success) throw new SnapTradeError("SnapTrade sent a reply Gap Guard doesn't understand.", res.status);
    return parsed.data;
  };
}

/** Commercial keys only: makes a SnapTrade user, whose secret is shown this once. */
export function registerSnapTradeUser(key: SnapTradeKey, userId: string): Promise<SnapTradeUser> {
  return requester(key, {})("POST", "/snapTrade/registerUser", z.object({ userId: z.string(), userSecret: z.string().min(1) }), { userId });
}

/** Commercial keys only: removes the user with all of their brokerage connections. One that is already gone is fine. */
export async function deleteSnapTradeUser(key: SnapTradeKey, userId: string): Promise<void> {
  await requester(key, { userId })("DELETE", "/snapTrade/deleteUser", z.unknown()).catch((err: unknown) => {
    if (!(err instanceof SnapTradeError && err.status === 404)) throw err;
  });
}

export function createSnapTradeClient(options: SnapTradeKey & { user?: SnapTradeUser }): SnapTradeClient {
  const request = requester(options, options.user ? { userId: options.user.userId, userSecret: options.user.userSecret } : {});

  return {
    listConnections: () => request("GET", "/authorizations", z.array(connectionSchema)),
    listAccounts: async () => (await request("GET", "/accounts/all", z.object({ results: z.array(accountSchema) }))).results,
    listPositions: async (accountId) => {
      const out = await request("GET", `/accounts/${encodeURIComponent(accountId)}/positions/all`, positionsSchema);
      return { positions: out.results, asOf: out.data_freshness?.as_of ?? null };
    },
    createConnectLink: async ({ reconnect, broker } = {}) => {
      const { redirectURI } = await request("POST", "/snapTrade/login", z.object({ redirectURI: z.string() }), {
        connectionType: "read",
        ...(reconnect ? { reconnect } : {}),
        ...(broker && !reconnect ? { broker } : {}),
      });
      // The dashboard opens this, so it must really be SnapTrade.
      const url = URL.canParse(redirectURI) ? new URL(redirectURI) : null;
      if (url?.protocol !== "https:" || !(url.hostname === "snaptrade.com" || url.hostname.endsWith(".snaptrade.com"))) {
        throw new SnapTradeError("SnapTrade sent an unexpected connection link.", null);
      }
      return redirectURI;
    },
  };
}
