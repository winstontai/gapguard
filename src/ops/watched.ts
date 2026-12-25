import { simulatedOpenSince } from "../hedge/openShorts.js";
import { listHoldings } from "../portfolio/db.js";
import { currentUserId, OWNER_ID } from "../users/context.js";
import { getUser } from "../users/users.js";

/**
 * When there was first something to watch for the current user: a stock or an open hedge, and never before they
 * joined. Infinity if there is nothing. The owner also looks after the app itself, so everything concerns them.
 */
export function watchedSince(): number {
  const userId = currentUserId();
  if (userId === OWNER_ID) return 0;
  const first = Math.min(listHoldings()[0]?.addedTs ?? Infinity, simulatedOpenSince() ?? Infinity);
  return Math.max(first, getUser(userId)?.createdTs ?? Infinity);
}
