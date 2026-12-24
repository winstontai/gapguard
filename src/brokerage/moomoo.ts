import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { z } from "zod";
import { logger } from "../logger.js";
import { deleteSecret, getSecret, setSecret } from "../users/secrets.js";
import type { BrokerPosition } from "./classify.js";

/**
 * Read-only moomoo connection through moomoo's own web API, which covers every moomoo entity (Malaysia,
 * Singapore, US, ...) without its desktop gateway. Each user signs in on moomoo's page and chooses what
 * to allow; a grant that could place orders is refused, and there is no trading call here.
 * Docs: https://open.moomoo.com/api/overview/getting-started
 */

const REQUEST_TIMEOUT_MS = 30_000;
const SIGN_IN_TTL_MS = 10 * 60_000;
const TOKEN_MARGIN_MS = 60_000;

/** `signin` = only signing in again fixes it. Anything else may work on the next try. */
export class MoomooError extends Error {
  constructor(message: string, readonly kind: "signin" | "other" = "other") {
    super(message);
    this.name = "MoomooError";
  }
}

const authSchema = z.object({
  clientId: z.string(),
  redirectUri: z.string(),
  refreshToken: z.string().optional(),
});
type Auth = z.infer<typeof authSchema>;

export interface AuthStore {
  load(): Auth | null;
  save(auth: Auth): void;
  clear(): void;
}

/** Keeps a user's sign-in in the database, encrypted. */
export function secretAuthStore(userId: number): AuthStore {
  return {
    load() {
      try {
        const saved = getSecret(userId, "moomoo");
        return saved === null ? null : authSchema.parse(JSON.parse(saved));
      } catch (err) {
        // Sealed with a key that is gone. Signing in again replaces it.
        logger.warn({ err, userId }, "the saved moomoo sign-in can't be read");
        return null;
      }
    },
    save: (auth) => setSecret(userId, "moomoo", JSON.stringify(auth)),
    clear: () => deleteSecret(userId, "moomoo"),
  };
}

/** Versions before accounts kept the owner's sign-in in a plain file. Moves it into the database. */
export function importAuthFile(path: string, userId: number): boolean {
  if (!existsSync(path)) return false;
  let saved: unknown;
  try {
    saved = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return false;
  }
  const auth = authSchema.safeParse(saved);
  if (auth.success && getSecret(userId, "moomoo") === null) secretAuthStore(userId).save(auth.data);
  rmSync(path);
  return true;
}

const accountSchema = z.object({
  account_id_str: z.string(),
  security_firm: z.string().nullish(),
  acc_type: z.string().nullish(),
  enable_market: z.array(z.number()).nullish(),
  account_card_number: z.string().nullish(),
});

const positionSchema = z.object({
  position_side: z.string().nullish(),
  code: z.string().nullish(),
  stock_name: z.string().nullish(),
  security_type: z.string().nullish(),
  qty: z.union([z.string(), z.number()]).nullish(),
  currency: z.string().nullish(),
});

const FIRMS: Record<string, string> = {
  FUTUSECURITIES: "Futu Hong Kong",
  FUTUSG: "Moomoo Singapore",
  FUTUINC: "Moomoo US",
  FUTUCA: "Moomoo Canada",
  FUTUMY: "Moomoo Malaysia",
  FUTUAU: "Moomoo Australia",
  FUTUJP: "Moomoo Japan",
};

// Accounts that only do futures (5), crypto (7), forex (9) or event contracts (17) hold no shares.
const NON_SECURITIES_MARKETS = new Set([5, 7, 9, 17]);

export interface MoomooAccount {
  id: string;
  label: string;
  /** Japan's margin accounts must be asked for one asset category at a time. */
  assetCategory: "FOREIGN" | null;
}

export interface MoomooClient {
  isConnected(): boolean;
  /** Where to send the owner to sign in. */
  startSignIn(): Promise<string>;
  finishSignIn(params: { code: string | null; state: string | null }): Promise<void>;
  disconnect(): void;
  listAccounts(): Promise<MoomooAccount[]>;
  listPositions(account: MoomooAccount): Promise<BrokerPosition[]>;
}

export function toBrokerPosition(p: z.infer<typeof positionSchema>): BrokerPosition {
  const code = (p.code ?? "").toUpperCase();
  const qty = p.qty === null || p.qty === undefined || p.qty === "" ? null : Number(p.qty);
  return {
    instrument: {
      // Exchange-traded funds are STOCK here; FUND means a mutual fund.
      kind: !p.security_type || p.security_type === "STOCK" ? "stock" : p.security_type.toLowerCase(),
      // Only US listings lose their prefix, so HK.00700 or a Malaysian listing can't pass as a US ticker.
      symbol: code.startsWith("US.") ? code.slice(3) : code,
      description: p.stock_name ?? null,
      currency: p.currency ?? null,
    },
    units: qty !== null && p.position_side === "SHORT" ? -Math.abs(qty) : qty,
  };
}

export function createMoomooClient(options: {
  baseUrl: string;
  redirectUri: string;
  store: AuthStore;
  fetchFn?: typeof fetch;
  now?: () => number;
}): MoomooClient {
  const { baseUrl, redirectUri, store } = options;
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;

  let pending: { state: string; verifier: string; clientId: string; expires: number } | null = null;
  let access: { token: string; expires: number } | null = null;
  let refreshing: Promise<string> | null = null;
  // moomoo may have dropped this app registration along with the sign-in, so the next one starts afresh.
  let registrationSuspect = false;

  async function send(path: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
    let res: Response;
    try {
      res = await fetchFn(`${baseUrl}${path}`, { ...init, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch {
      throw new MoomooError("Couldn't reach moomoo.");
    }
    const body: unknown = await res.json().catch(() => null);
    return { status: res.status, body: body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {} };
  }

  async function register(): Promise<string> {
    const { status, body } = await send("/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        client_name: "Gap Guard",
      }),
    });
    if (typeof body.client_id !== "string" || !body.client_id) throw new MoomooError(`moomoo wouldn't start a sign-in (${status}).`);
    return body.client_id;
  }

  async function requestToken(params: Record<string, string>) {
    const { status, body } = await send("/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    });
    if (status === 200 && typeof body.access_token === "string" && body.access_token) {
      return {
        accessToken: body.access_token,
        refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null,
        expires: now() + (Number(body.expires_in) || 7200) * 1000,
        scopes: typeof body.scope === "string" ? body.scope.split(/\s+/).filter(Boolean) : [],
      };
    }
    throw status === 400 || status === 401
      ? new MoomooError("The moomoo sign-in expired. Connect moomoo again.", "signin")
      : new MoomooError(`moomoo's sign-in service failed (${status}).`);
  }

  function freshToken(): Promise<string> {
    if (access && access.expires - TOKEN_MARGIN_MS > now()) return Promise.resolve(access.token);
    refreshing ??= (async () => {
      try {
        const auth = store.load();
        if (!auth?.refreshToken) throw new MoomooError("Moomoo isn't connected.", "signin");
        const token = await requestToken({ grant_type: "refresh_token", refresh_token: auth.refreshToken, client_id: auth.clientId });
        // A sign-in or disconnect may have finished meanwhile; its result wins.
        if (store.load()?.refreshToken !== auth.refreshToken) throw new MoomooError("The moomoo connection just changed. Try again.");
        if (token.refreshToken) store.save({ ...auth, refreshToken: token.refreshToken });
        access = { token: token.accessToken, expires: token.expires };
        return token.accessToken;
      } catch (err) {
        if (err instanceof MoomooError && err.kind === "signin") registrationSuspect = true;
        throw err;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  async function get(path: string, retry = true): Promise<unknown> {
    const token = await freshToken();
    const { status, body } = await send(path, { headers: { Authorization: `Bearer ${token}` } });
    if (status === 200 && body.s === "ok") return body.d;

    const code = Number(body.errcode);
    if (status === 401 || code === -12006 || code === -12102) {
      if (access?.token === token) access = null;
      if (retry) return get(path, false);
      throw new MoomooError("moomoo refused the sign-in. Connect moomoo again.", "signin");
    }
    if (status === 439 || code === -12009) throw new MoomooError("moomoo didn't allow reading this account. Connect moomoo again and allow it.", "signin");
    if (status === 429 || code === -12011) throw new MoomooError("moomoo's rate limit was reached. Try again in a minute.");
    throw new MoomooError(`moomoo couldn't answer (${Number.isFinite(code) ? code : status}).`);
  }

  function parse<T>(schema: z.ZodType<T>, value: unknown): T {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new MoomooError("moomoo sent a reply Gap Guard doesn't understand.");
    return parsed.data;
  }

  return {
    isConnected: () => Boolean(store.load()?.refreshToken),

    async startSignIn() {
      const auth = store.load();
      const clientId = auth?.redirectUri === redirectUri && !registrationSuspect ? auth.clientId : await register();
      const verifier = randomBytes(48).toString("base64url");
      const state = randomBytes(24).toString("base64url");
      pending = { state, verifier, clientId, expires: now() + SIGN_IN_TTL_MS };
      const query = new URLSearchParams({
        client_id: clientId,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        redirect_uri: redirectUri,
        response_type: "code",
        state,
      });
      return `${baseUrl}/oauth2/authorize/confirm?${query}`;
    },

    async finishSignIn({ code, state }) {
      const started = pending;
      // The state is what proves this callback answers a sign-in begun from the dashboard.
      if (!started || !state || state !== started.state || started.expires < now()) {
        throw new MoomooError("This sign-in link is old or wasn't started from Gap Guard. Connect moomoo again from the dashboard.");
      }
      pending = null;
      if (!code) throw new MoomooError("The moomoo sign-in was cancelled.");
      const token = await requestToken({
        grant_type: "authorization_code",
        code,
        client_id: started.clientId,
        redirect_uri: redirectUri,
        code_verifier: started.verifier,
      });
      if (token.scopes.includes("trade:write")) {
        throw new MoomooError("That sign-in would also let Gap Guard place orders, so it wasn't saved. Connect again and allow only reading (trade:read).");
      }
      if (!token.scopes.includes("trade:read")) {
        throw new MoomooError("Gap Guard needs permission to read your positions (trade:read). Connect again and allow it.");
      }
      if (!token.refreshToken) throw new MoomooError("moomoo didn't complete the sign-in. Try again.");
      registrationSuspect = false;
      store.save({ clientId: started.clientId, redirectUri, refreshToken: token.refreshToken });
      access = { token: token.accessToken, expires: token.expires };
    },

    disconnect() {
      pending = null;
      access = null;
      store.clear();
    },

    async listAccounts() {
      const { accounts } = parse(z.object({ accounts: z.array(accountSchema) }), await get("/api/v1.0/accounts/authorized_trd_accs"));
      return accounts
        .filter((a) => !a.enable_market?.length || a.enable_market.some((m) => !NON_SECURITIES_MARKETS.has(m)))
        .map((a) => ({
          id: a.account_id_str,
          label: [FIRMS[a.security_firm ?? ""] ?? "Moomoo", a.account_card_number ? `****${a.account_card_number.slice(-4)}` : ""]
            .filter(Boolean)
            .join(" "),
          assetCategory: a.security_firm === "FUTUJP" && a.acc_type !== "cash" ? ("FOREIGN" as const) : null,
        }));
    },

    async listPositions(account) {
      const query = account.assetCategory ? `?asset_category=${account.assetCategory}` : "";
      const data = await get(`/api/v1.0/accounts/${encodeURIComponent(account.id)}/positions${query}`);
      return parse(z.array(positionSchema), data ?? []).map(toBrokerPosition);
    },
  };
}
