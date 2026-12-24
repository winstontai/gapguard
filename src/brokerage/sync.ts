import { dirname, join } from "node:path";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { health } from "../ops/health.js";
import { resolveXStockFor } from "../xstocks/underlying.js";
import { classifyPositions } from "./classify.js";
import { createMoomooClient, fileAuthStore, MoomooError, type MoomooClient } from "./moomoo.js";
import { createSnapTradeClient, type SnapTradeClient } from "./snaptrade.js";
import { markSignInExpired, saveAccounts, type AccountUpdate } from "./store.js";

export const snapTradeEnabled = Boolean(config.SNAPTRADE_CLIENT_ID && config.SNAPTRADE_CONSUMER_KEY);

export interface SyncResult {
  accounts: number;
  failed: number;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const summarize = (updates: AccountUpdate[]): SyncResult => ({
  accounts: updates.length,
  failed: updates.filter((u) => u.status === "error").length,
});

/** Reads every account connected through SnapTrade. Throws, changing nothing, if they can't be listed. */
export async function syncSnapTrade(client: SnapTradeClient): Promise<SyncResult> {
  const [connections, allAccounts] = await Promise.all([client.listConnections(), client.listAccounts()]);
  const byId = new Map(connections.map((c) => [c.id, c]));
  const accounts = allAccounts.filter((a) => a.kind === "investment" && !a.is_paper);

  const updates = await Promise.all(
    accounts.map(async (account): Promise<AccountUpdate> => {
      const connection = byId.get(account.connection_id);
      const broker = connection?.brokerage?.display_name || connection?.brokerage?.name || account.display_name || "Brokerage";
      const base = {
        id: account.id,
        connectionId: account.connection_id,
        label: [broker, account.masked_account_number].filter(Boolean).join(" "),
      };
      try {
        const { positions, asOf } = await client.listPositions(account.id);
        // An account that has never synced reads as empty, which must not look like "owns nothing".
        if (positions.length === 0 && !account.sync_status?.positions) {
          return {
            ...base,
            status: "pending",
            message: "Still loading. Interactive Brokers can take 1 to 3 days the first time.",
            positions: null,
          };
        }
        const classified = { ...classifyPositions(positions, resolveXStockFor), asOf };
        return connection?.disabled
          ? { ...base, status: "reconnect", message: "The broker sign-in expired, so these holdings may be out of date.", positions: classified }
          : { ...base, status: "ok", message: null, positions: classified };
      } catch (err) {
        return { ...base, status: "error", message: message(err), positions: null };
      }
    })
  );

  saveAccounts("snaptrade", updates);
  return summarize(updates);
}

/** Reads every moomoo account the owner allowed. Same rule: if they can't be listed, nothing changes. */
export async function syncMoomoo(client: MoomooClient): Promise<SyncResult> {
  try {
    const accounts = await client.listAccounts();
    const updates = await Promise.all(
      accounts.map(async (account): Promise<AccountUpdate> => {
        const base = { id: account.id, connectionId: "moomoo", label: account.label };
        try {
          const positions = await client.listPositions(account);
          return {
            ...base,
            status: "ok",
            message: null,
            positions: { ...classifyPositions(positions, resolveXStockFor), asOf: new Date().toISOString() },
          };
        } catch (err) {
          const signIn = err instanceof MoomooError && err.kind === "signin";
          return { ...base, status: signIn ? "reconnect" : "error", message: message(err), positions: null };
        }
      })
    );
    // Disconnected while reading: don't bring the accounts back.
    if (!client.isConnected()) return { accounts: 0, failed: 0 };
    saveAccounts("moomoo", updates);
    return summarize(updates);
  } catch (err) {
    if (err instanceof MoomooError && err.kind === "signin") markSignInExpired("moomoo", err.message);
    throw err;
  }
}

let snapTradeClient: SnapTradeClient | null = null;

function getSnapTrade(): SnapTradeClient {
  if (!snapTradeEnabled) throw new Error("This broker needs a SnapTrade key: add SNAPTRADE_CLIENT_ID and SNAPTRADE_CONSUMER_KEY to .env.");
  snapTradeClient ??= createSnapTradeClient({
    clientId: config.SNAPTRADE_CLIENT_ID,
    consumerKey: config.SNAPTRADE_CONSUMER_KEY,
    baseUrl: config.SNAPTRADE_BASE_URL,
  });
  return snapTradeClient;
}

export const MOOMOO_CALLBACK_PATH = "/api/brokerage/moomoo/callback";

const moomoo = createMoomooClient({
  baseUrl: config.MOOMOO_BASE_URL,
  // "localhost", as in moomoo's own examples.
  redirectUri: `http://localhost:${config.WEB_PORT}${MOOMOO_CALLBACK_PATH}`,
  store: fileAuthStore(join(dirname(config.DATABASE_PATH), "moomoo-auth.json")),
});

let running: Promise<SyncResult> | null = null;
let lastError: string | null = null;

/** Syncs every connection now, or joins the sync in progress. One failing doesn't stop the other. */
export function syncNow(): Promise<SyncResult> {
  running ??= (async () => {
    try {
      const jobs: Promise<SyncResult>[] = [];
      if (snapTradeEnabled) jobs.push(syncSnapTrade(getSnapTrade()));
      if (moomoo.isConnected()) jobs.push(syncMoomoo(moomoo));
      const results = await Promise.allSettled(jobs);

      const errors = results.flatMap((r) => (r.status === "rejected" ? [message(r.reason)] : []));
      lastError = errors.length ? errors.join(" ") : null;
      if (errors.length) health.failed("broker", lastError);
      else if (jobs.length) health.ok("broker");
      if (errors.length) logger.warn({ errors }, "brokerage sync failed; keeping the last known holdings");
      if (jobs.length > 0 && errors.length === jobs.length) throw (results[0] as PromiseRejectedResult).reason;
      return results.reduce(
        (sum, r) => (r.status === "fulfilled" ? { accounts: sum.accounts + r.value.accounts, failed: sum.failed + r.value.failed } : sum),
        { accounts: 0, failed: 0 }
      );
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Which connections are set up, and why the last sync failed, if it did. */
export function brokerageStatus(): { enabled: boolean; moomooConnected: boolean; error: string | null } {
  return { enabled: snapTradeEnabled, moomooConnected: moomoo.isConnected(), error: lastError };
}

export async function createConnectLink(options: { reconnect?: string; broker?: string }): Promise<string> {
  return getSnapTrade().createConnectLink(options);
}

export const startMoomooSignIn = (): Promise<string> => moomoo.startSignIn();

export async function finishMoomooSignIn(params: { code: string | null; state: string | null }): Promise<void> {
  await moomoo.finishSignIn(params);
  // A sync that started before this sign-in doesn't include it.
  await running?.catch(() => {});
  await syncNow().catch(() => {});
}

export function disconnectMoomoo(): void {
  moomoo.disconnect();
  saveAccounts("moomoo", []);
}

export function startBrokerageSync(): () => void {
  const run = () => void syncNow().catch(() => {}); // already logged
  run();
  const timer = setInterval(run, config.BROKERAGE_SYNC_MINUTES * 60_000);
  return () => clearInterval(timer);
}
