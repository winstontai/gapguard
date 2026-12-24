import { getDb } from "../portfolio/db.js";
import { seal, unseal } from "./crypto.js";

const contextOf = (userId: number, name: string) => `user:${userId}:${name}`;

/** Stores something that would let a thief in: a broker sign-in, a two-factor key. Encrypted, one per user and name. */
export function setSecret(userId: number, name: string, value: string): void {
  getDb()
    .prepare(
      `INSERT INTO secrets (user_id, name, value, updated_ts) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, name) DO UPDATE SET value = excluded.value, updated_ts = excluded.updated_ts`
    )
    .run(userId, name, seal(value, contextOf(userId, name)), Date.now());
}

export function hasSecret(userId: number, name: string): boolean {
  return getDb().prepare(`SELECT 1 FROM secrets WHERE user_id = ? AND name = ?`).get(userId, name) !== undefined;
}

export function getSecret(userId: number, name: string): string | null {
  const value = getDb().prepare(`SELECT value FROM secrets WHERE user_id = ? AND name = ?`).pluck().get(userId, name) as string | undefined;
  return value === undefined ? null : unseal(value, contextOf(userId, name));
}

export function deleteSecret(userId: number, name: string): void {
  getDb().prepare(`DELETE FROM secrets WHERE user_id = ? AND name = ?`).run(userId, name);
}

/** Throws if stored secrets need another key than the one configured, before anything is saved with the wrong one. */
export function assertSecretsReadable(): void {
  // One for each key in use: a sealed value starts with "v1.", its key's id and a dot.
  const rows = getDb().prepare(`SELECT user_id AS userId, name FROM secrets GROUP BY substr(value, 1, 12)`).all() as { userId: number; name: string }[];
  for (const { userId, name } of rows) getSecret(userId, name);
}

/** Seals every secret again with the current key, after ENCRYPTION_KEY was changed. */
export function resealSecrets(): number {
  const db = getDb();
  return db.transaction(() => {
    const rows = db.prepare(`SELECT user_id AS userId, name FROM secrets`).all() as { userId: number; name: string }[];
    for (const { userId, name } of rows) setSecret(userId, name, getSecret(userId, name)!);
    return rows.length;
  })();
}
