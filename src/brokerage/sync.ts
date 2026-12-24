import { config } from "../config.js";
import { logger } from "../logger.js";
import { resolveXStockFor } from "../xstocks/underlying.js";
import { classifyPositions } from "./classify.js";
import { createSnapTradeClient, type SnapTradeClient } from "./snaptrade.js";
import { saveAccounts, type AccountUpdate } from "./store.js";

export const brokerageEnabled = Boolean(config.SNAPTRADE_CLIENT_ID && config.SNAPTRADE_CONSUMER_KEY);

/** Reads every connected account and stores what it holds. Throws, changing nothing, if the accounts can't be listed. */
export async function syncBrokerage(client: SnapTradeClient): Promise<{ accounts: number; failed: number }> {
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
          return { ...base, status: "pending", message: "SnapTrade is still loading this account.", positions: null };
        }
        const classified = { ...classifyPositions(positions, resolveXStockFor), asOf };
        return connection?.disabled
          ? { ...base, status: "reconnect", message: "The broker sign-in expired, so these holdings may be out of date.", positions: classified }
          : { ...base, status: "ok", message: null, positions: classified };
      } catch (err) {
        return { ...base, status: "error", message: err instanceof Error ? err.message : String(err), positions: null };
      }
    })
  );

  saveAccounts(updates);
  return { accounts: updates.length, failed: updates.filter((u) => u.status === "error").length };
}

let cachedClient: SnapTradeClient | null = null;

function getClient(): SnapTradeClient {
  if (!brokerageEnabled) throw new Error("Brokerage accounts aren't set up: add SNAPTRADE_CLIENT_ID and SNAPTRADE_CONSUMER_KEY to .env.");
  cachedClient ??= createSnapTradeClient({
    clientId: config.SNAPTRADE_CLIENT_ID,
    consumerKey: config.SNAPTRADE_CONSUMER_KEY,
    baseUrl: config.SNAPTRADE_BASE_URL,
  });
  return cachedClient;
}

let running: Promise<{ accounts: number; failed: number }> | null = null;
let lastError: string | null = null;

/** Syncs now, or joins the sync already in progress. */
export function syncNow(): Promise<{ accounts: number; failed: number }> {
  running ??= (async () => {
    try {
      const result = await syncBrokerage(getClient());
      lastError = null;
      return result;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Why the last sync failed outright, or null if it didn't. */
export function lastSyncError(): string | null {
  return lastError;
}

export function createConnectLink(reconnectId?: string): Promise<string> {
  return getClient().createConnectLink(reconnectId);
}

export function startBrokerageSync(): () => void {
  if (!brokerageEnabled) return () => {};
  const run = () => {
    syncNow().then(
      (result) => logger.info(result, "brokerage holdings synced"),
      (err) => logger.warn({ err }, "brokerage sync failed; keeping the last known holdings")
    );
  };
  run();
  const timer = setInterval(run, config.BROKERAGE_SYNC_MINUTES * 60_000);
  return () => clearInterval(timer);
}
