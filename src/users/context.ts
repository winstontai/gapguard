import { AsyncLocalStorage } from "node:async_hooks";
import { config } from "../config.js";

/** The person who installed Afterbell. On a one-person copy, the only user. */
export const OWNER_ID = 1;

const context = new AsyncLocalStorage<number>();

/** Runs `fn`, and everything it awaits, as this user. Everything that reads or writes personal data asks who that is. */
export function runAsUser<T>(userId: number, fn: () => T): T {
  return context.run(userId, fn);
}

/**
 * Whose data this is. A one-person copy only has its owner. With accounts on there is no fallback: code
 * that runs outside `runAsUser` is a bug, and must fail instead of touching somebody's data.
 */
export function currentUserId(): number {
  const userId = context.getStore();
  if (userId !== undefined) return userId;
  if (!config.HOSTED) return OWNER_ID;
  throw new Error("no user: personal data was used outside runAsUser");
}
