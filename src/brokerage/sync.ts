import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { notifyUser } from "../alerts.js";
import { appUrl, config } from "../config.js";
import { logger } from "../logger.js";
import { currentUserId, OWNER_ID } from "../users/context.js";
import { deleteSecret, getSecret, setSecret } from "../users/secrets.js";
import { escapeMd } from "../telegram/format.js";
import { forEachUser } from "../users/users.js";
import { health } from "../ops/health.js";
import { resolveXStockFor } from "../xstocks/underlying.js";
import { classifyPositions } from "./classify.js";
import { createMoomooClient, importAuthFile, MoomooError, secretAuthStore, type MoomooClient } from "./moomoo.js";
import {
  createSnapTradeClient,
  deleteSnapTradeUser,
  registerSnapTradeUser,
  SnapTradeError,
  type SnapTradeClient,
  type SnapTradeUser,
} from "./snaptrade.js";
import { markSignInExpired, removeAccounts, saveAccounts, type AccountUpdate, type BrokerSource, type SaveResult } from "./store.js";

export interface SyncResult {
  accounts: number;
  failed: number;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

const list = (items: string[]) => escapeMd(items.join(", "));

/** What to tell the user after a save, one message for each kind of change. */
function describeChanges(r: SaveResult): string[] {
  const out: string[] = [];
  const twice = new Set(r.newlyTwice);
  const missing = r.newlyMissing.filter((label) => !twice.has(label));
  if (missing.length > 0) {
    out.push(
      `*Your holdings may be out of date*\nMissing from the broker's list: ${list(missing)}. Gap Guard keeps the last known holdings. ` +
        `If you disconnected this yourself, remove it on the dashboard.`
    );
  }
  if (twice.size > 0) {
    out.push(
      `*Shares may be counted twice*\nMissing from the broker's list: ${list([...twice])}. Another account holds the same stocks. ` +
        `If they are the same account, the shares count twice until you remove the missing one on the dashboard.`
    );
  }
  for (const a of r.disconnected) out.push(`*Some shares are no longer watched*\n${escapeMd(a.label)} is no longer connected as an investment account. It held ${list(a.shares)}.`);
  for (const a of r.emptied) out.push(`*Some shares are no longer watched*\nThe broker reported twice that ${escapeMd(a.label)} holds nothing. Before that it held ${list(a.shares)}.`);
  return out;
}

/** Saves what was read, and tells the user, once, about each account whose holdings are in doubt or gone. */
async function apply(source: BrokerSource, updates: AccountUpdate[], isGone?: Parameters<typeof saveAccounts>[2]): Promise<SyncResult> {
  const saved = saveAccounts(source, updates, isGone);
  const changes = describeChanges(saved);
  if (changes.length > 0) logger.warn({ source, changes: changes.length, userId: currentUserId() }, "accounts missing, emptied or disconnected at the broker");
  for (const text of changes) await notifyUser(text).catch((err) => logger.warn({ err }, "couldn't tell the user about a broker account"));

  const { missing, unconfirmedZero } = saved;
  return { accounts: updates.length + missing, failed: updates.filter((u) => u.status === "error").length + missing + unconfirmedZero };
}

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

  // SnapTrade leaves out accounts it can't reach, so one missing account proves nothing. It's gone if its whole
  // connection was deleted while others are still listed, or if it's listed as something that isn't watched.
  const listed = new Set(allAccounts.map((a) => a.id));
  return apply("snaptrade", updates, (a) => listed.has(a.id) || (connections.length > 0 && !byId.has(a.connectionId)));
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
    return await apply("moomoo", updates);
  } catch (err) {
    if (err instanceof MoomooError && err.kind === "signin") markSignInExpired("moomoo", err.message);
    throw err;
  }
}

export const MOOMOO_CALLBACK_PATH = "/api/brokerage/moomoo/callback";

/** One user's connections. Nothing here is shared between users. */
interface Connections {
  moomoo: MoomooClient;
  running: Promise<SyncResult> | null;
  lastError: string | null;
}

const byUser = new Map<number, Connections>();

function connections(): Connections {
  const userId = currentUserId();
  let mine = byUser.get(userId);
  if (!mine) {
    const moomoo = createMoomooClient({
      baseUrl: config.MOOMOO_BASE_URL,
      // "localhost", as in moomoo's own examples.
      redirectUri: `${config.HOSTED ? appUrl : `http://localhost:${config.WEB_PORT}`}${MOOMOO_CALLBACK_PATH}`,
      store: secretAuthStore(userId),
    });
    byUser.set(userId, (mine = { moomoo, running: null, lastError: null }));
  }
  return mine;
}

const snapTradeKey = {
  clientId: config.SNAPTRADE_CLIENT_ID,
  consumerKey: config.SNAPTRADE_CONSUMER_KEY,
  baseUrl: config.SNAPTRADE_BASE_URL,
};
const commercial = config.SNAPTRADE_PLAN === "commercial";

/** A Personal key opens its owner's own brokerage accounts, so nobody else may ever use it. */
function snapTradeAvailable(): boolean {
  return Boolean(snapTradeKey.clientId && snapTradeKey.consumerKey) && (commercial || currentUserId() === OWNER_ID);
}

function savedSnapTradeUser(userId: number): SnapTradeUser | null {
  const saved = getSecret(userId, "snaptrade");
  return saved === null ? null : (JSON.parse(saved) as SnapTradeUser);
}

/** Null when this user hasn't connected anything through SnapTrade yet. */
function getSnapTrade(): SnapTradeClient | null {
  if (!snapTradeAvailable()) return null;
  if (!commercial) return createSnapTradeClient(snapTradeKey);
  const user = savedSnapTradeUser(currentUserId());
  return user && createSnapTradeClient({ ...snapTradeKey, user });
}

/** Syncs every connection the user has, or joins the sync in progress. One failing doesn't stop the other. */
export function syncNow(): Promise<SyncResult> {
  const mine = connections();
  mine.running ??= (async () => {
    try {
      const jobs: Promise<SyncResult>[] = [];
      const snapTrade = getSnapTrade();
      if (snapTrade) jobs.push(syncSnapTrade(snapTrade));
      if (mine.moomoo.isConnected()) jobs.push(syncMoomoo(mine.moomoo));
      const results = await Promise.allSettled(jobs);

      const errors = results.flatMap((r) => (r.status === "rejected" ? [message(r.reason)] : []));
      mine.lastError = errors.length ? errors.join(" ") : null;
      // One person's expired sign-in isn't a breakdown of the whole app, so only the owner's counts as one.
      if (currentUserId() === OWNER_ID) {
        if (mine.lastError) health.failed("broker", mine.lastError);
        else if (jobs.length) health.ok("broker");
      }
      if (errors.length) logger.warn({ errors, userId: currentUserId() }, "brokerage sync failed; keeping the last known holdings");
      if (jobs.length > 0 && errors.length === jobs.length) throw (results[0] as PromiseRejectedResult).reason;
      return results.reduce(
        (sum, r) => (r.status === "fulfilled" ? { accounts: sum.accounts + r.value.accounts, failed: sum.failed + r.value.failed } : sum),
        { accounts: 0, failed: 0 }
      );
    } finally {
      mine.running = null;
    }
  })();
  return mine.running;
}

/** Which connections are set up, and why the last sync failed, if it did. */
export function brokerageStatus(): { enabled: boolean; moomooConnected: boolean; error: string | null } {
  const mine = connections();
  return { enabled: snapTradeAvailable(), moomooConnected: mine.moomoo.isConnected(), error: mine.lastError };
}

export async function createConnectLink(options: { reconnect?: string; broker?: string }): Promise<string> {
  if (!snapTradeAvailable()) {
    throw new SnapTradeError(
      config.HOSTED ? "This broker can't be connected here yet." : "This broker needs a SnapTrade key: add SNAPTRADE_CLIENT_ID and SNAPTRADE_CONSUMER_KEY to .env.",
      null
    );
  }
  const userId = currentUserId();
  if (commercial && !savedSnapTradeUser(userId)) {
    // A random name, so SnapTrade learns nothing about who this is.
    const user = await registerSnapTradeUser(snapTradeKey, `gapguard-${randomUUID()}`);
    // Two clicks at once register twice. The first one saved is kept, and the spare has no connections.
    if (!savedSnapTradeUser(userId)) setSecret(userId, "snaptrade", JSON.stringify(user));
  }
  return getSnapTrade()!.createConnectLink(options);
}

export const startMoomooSignIn = (): Promise<string> => connections().moomoo.startSignIn();

export async function finishMoomooSignIn(params: { code: string | null; state: string | null }): Promise<void> {
  const mine = connections();
  await mine.moomoo.finishSignIn(params);
  // A sync that started before this sign-in doesn't include it.
  await mine.running?.catch(() => {});
  await syncNow().catch(() => {});
}

export function disconnectMoomoo(): void {
  connections().moomoo.disconnect();
  removeAccounts("moomoo");
}

/** Before an account is deleted: ends its broker connections, at SnapTrade too. Throws if that couldn't be done. */
export async function forgetConnections(): Promise<void> {
  const userId = currentUserId();
  const user = commercial ? savedSnapTradeUser(userId) : null;
  if (user) await deleteSnapTradeUser(snapTradeKey, user.userId);
  deleteSecret(userId, "snaptrade");
  connections().moomoo.disconnect();
  byUser.delete(userId);
}

export function startBrokerageSync(): () => void {
  importAuthFile(join(dirname(config.DATABASE_PATH), "moomoo-auth.json"), OWNER_ID);
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void forEachUser("brokerage sync", () => syncNow().catch(() => {})) // already logged
      .catch((err) => logger.error({ err }, "brokerage sync failed"))
      .finally(() => {
        running = false;
      });
  };
  run();
  const timer = setInterval(run, config.BROKERAGE_SYNC_MINUTES * 60_000);
  return () => clearInterval(timer);
}
