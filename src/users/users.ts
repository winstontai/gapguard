import { createHash, randomBytes } from "node:crypto";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { getDb } from "../portfolio/db.js";
import { OWNER_ID, runAsUser } from "./context.js";
import { checkPassword, hashPassword } from "./password.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const SESSION_MAX_MS = 30 * DAY_MS;
const SESSION_IDLE_MS = 7 * DAY_MS;
const SEEN_EVERY_MS = 60_000;
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 200;

/** Something about an account can't be done, with a message meant for the person asking. */
export class AccountError extends Error {}

export interface User {
  id: number;
  email: string | null;
  telegramChatId: string | null;
  createdTs: number;
  disabledTs: number | null;
}

const COLUMNS = `id, email, telegram_chat_id AS telegramChatId, created_ts AS createdTs, disabled_ts AS disabledTs`;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/* ---------- people ---------- */

export function getUser(id: number): User | undefined {
  return getDb().prepare(`SELECT ${COLUMNS} FROM users WHERE id = ?`).get(id) as User | undefined;
}

export function findUserByEmail(email: string): User | undefined {
  return getDb().prepare(`SELECT ${COLUMNS} FROM users WHERE email = ?`).get(email.trim()) as User | undefined;
}

/** Only accounts that are still allowed in. */
export function findUserByTelegram(chatId: string): User | undefined {
  return getDb().prepare(`SELECT ${COLUMNS} FROM users WHERE telegram_chat_id = ? AND disabled_ts IS NULL`).get(chatId) as User | undefined;
}

export function listUsers(): User[] {
  return getDb().prepare(`SELECT ${COLUMNS} FROM users ORDER BY id`).all() as User[];
}

export function checkedEmail(value: unknown): string {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AccountError("Enter a valid email address.");
  return email;
}

function checkedPassword(value: unknown): string {
  if (typeof value !== "string" || value.length < MIN_PASSWORD) throw new AccountError(`Use a password of at least ${MIN_PASSWORD} characters. A few random words work well.`);
  if (value.length > MAX_PASSWORD) throw new AccountError(`Use a password of at most ${MAX_PASSWORD} characters.`);
  if (new Set(value.toLowerCase()).size < 5) throw new AccountError("That password is too easy to guess.");
  return value;
}

/** Creates an account. An invite is used up only if everything else is in order. */
export async function signUp(input: { email: unknown; password: unknown; invite: unknown }): Promise<number> {
  if (!config.HOSTED || config.SIGNUP === "closed") throw new AccountError("New accounts aren't open.");
  const invite = typeof input.invite === "string" ? input.invite : "";
  const refused = "This invite link is wrong, was already used, or has expired. Ask for a new one.";
  // Asked first, so that only someone with an invite learns whether an email already has an account.
  if (config.SIGNUP === "invite" && !codeIsGood("invite", invite)) throw new AccountError(refused);
  const email = checkedEmail(input.email);
  const passwordHash = await hashPassword(checkedPassword(input.password));

  return getDb().transaction(() => {
    if (findUserByEmail(email)) throw new AccountError("That email already has an account. Sign in instead.");
    if (config.SIGNUP === "invite" && !redeemCode("invite", invite)) throw new AccountError(refused);
    return Number(getDb().prepare(`INSERT INTO users (email, password_hash, created_ts) VALUES (?, ?, ?)`).run(email, passwordHash, Date.now()).lastInsertRowid);
  })();
}

/** The account these belong to, or null. Never says which half was wrong. */
export async function checkLogin(email: unknown, password: unknown): Promise<User | null> {
  const user = typeof email === "string" ? findUserByEmail(email) : undefined;
  return (await passwordMatches(user?.id, password)) && user && user.disabledTs === null ? user : null;
}

export function hasPassword(userId: number): boolean {
  return getDb().prepare(`SELECT 1 FROM users WHERE id = ? AND password_hash IS NOT NULL`).get(userId) !== undefined;
}

export async function passwordMatches(userId: number | undefined, password: unknown): Promise<boolean> {
  if (typeof password !== "string" || password.length > MAX_PASSWORD) return false;
  const stored = userId === undefined ? null : (getDb().prepare(`SELECT password_hash FROM users WHERE id = ?`).pluck().get(userId) as string | null | undefined);
  return checkPassword(password, stored ?? null);
}

/** Signs out every session except `keep` and unlinks Telegram, since a changed password usually means someone else got in. */
export async function setPassword(userId: number, password: unknown, keep?: string): Promise<void> {
  const passwordHash = await hashPassword(checkedPassword(password));
  getDb().transaction(() => {
    getDb().prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).run(passwordHash, userId);
    getDb().prepare(`DELETE FROM sessions WHERE user_id = ? AND token_hash != ?`).run(userId, keep ? hash(keep) : "");
    dropCodes("reset", userId);
    dropCodes("telegram", userId);
    unlinkTelegram(userId);
  })();
}

/** Sets a new password through a one-time link. Two-factor stays on. */
export async function resetPassword(code: unknown, password: unknown): Promise<void> {
  const refused = "This link is wrong, was already used, or has expired. Ask for a new one.";
  if (typeof code !== "string" || !codeIsGood("reset", code)) throw new AccountError(refused);
  checkedPassword(password);
  const userId = redeemCode("reset", code)?.userId;
  if (!userId) throw new AccountError(refused);
  await setPassword(userId, password);
}

export function setEmail(userId: number, email: string): void {
  const taken = findUserByEmail(email);
  if (taken && taken.id !== userId) throw new AccountError("That email belongs to another account.");
  getDb().prepare(`UPDATE users SET email = ? WHERE id = ?`).run(email, userId);
}

/** A disabled account can't sign in, and nothing runs for it. Its data stays. */
export function setDisabled(userId: number, disabled: boolean): void {
  getDb().transaction(() => {
    getDb().prepare(`UPDATE users SET disabled_ts = ? WHERE id = ?`).run(disabled ? Date.now() : null, userId);
    if (disabled) getDb().prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
  })();
}

/** Removes the account and everything stored for it. */
export function deleteUser(userId: number): void {
  if (userId === OWNER_ID) throw new AccountError("The owner's account can't be deleted.");
  getDb().prepare(`DELETE FROM users WHERE id = ?`).run(userId);
}

/* ---------- sessions ---------- */

export interface Session {
  userId: number;
  token: string;
  /** When the password was last typed in this session. */
  confirmedTs: number;
}

export function startSession(userId: number, now = Date.now()): string {
  const token = randomBytes(32).toString("base64url");
  getDb().prepare(`DELETE FROM sessions WHERE created_ts < ? OR seen_ts < ?`).run(now - SESSION_MAX_MS, now - SESSION_IDLE_MS);
  getDb().prepare(`INSERT INTO sessions (token_hash, user_id, created_ts, seen_ts, confirmed_ts) VALUES (?, ?, ?, ?, ?)`).run(hash(token), userId, now, now, now);
  return token;
}

export function readSession(token: string | undefined, now = Date.now()): Session | null {
  if (!token) return null;
  const row = getDb()
    .prepare(
      `SELECT s.user_id AS userId, s.seen_ts AS seenTs, s.confirmed_ts AS confirmedTs FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.created_ts >= ? AND s.seen_ts >= ? AND u.disabled_ts IS NULL`
    )
    .get(hash(token), now - SESSION_MAX_MS, now - SESSION_IDLE_MS) as { userId: number; seenTs: number; confirmedTs: number } | undefined;
  if (!row) return null;
  if (now - row.seenTs >= SEEN_EVERY_MS) getDb().prepare(`UPDATE sessions SET seen_ts = ? WHERE token_hash = ?`).run(now, hash(token));
  return { userId: row.userId, token, confirmedTs: row.confirmedTs };
}

export function confirmSession(token: string, now = Date.now()): void {
  getDb().prepare(`UPDATE sessions SET confirmed_ts = ? WHERE token_hash = ?`).run(now, hash(token));
}

export function endSession(token: string): void {
  getDb().prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(hash(token));
}

/* ---------- one-time codes ---------- */

type CodeKind = "invite" | "reset" | "recovery" | "telegram";

export function issueCode(kind: CodeKind, userId: number | null, ttlMs: number | null, now = Date.now()): string {
  const code = randomBytes(kind === "recovery" ? 10 : 24).toString(kind === "recovery" ? "hex" : "base64url");
  getDb().prepare(`DELETE FROM one_time_codes WHERE expires_ts < ?`).run(now);
  getDb().prepare(`INSERT INTO one_time_codes (code_hash, kind, user_id, expires_ts) VALUES (?, ?, ?, ?)`).run(hash(code), kind, userId, ttlMs === null ? null : now + ttlMs);
  return code;
}

function codeIsGood(kind: CodeKind, code: string, now = Date.now()): boolean {
  return getDb().prepare(`SELECT 1 FROM one_time_codes WHERE code_hash = ? AND kind = ? AND (expires_ts IS NULL OR expires_ts >= ?)`).get(hash(code), kind, now) !== undefined;
}

/** Uses a code up. Null if it's wrong, spent or expired, or belongs to someone other than `userId`. */
export function redeemCode(kind: CodeKind, code: string, userId?: number, now = Date.now()): { userId: number | null } | null {
  const row = getDb()
    .prepare(
      `DELETE FROM one_time_codes WHERE code_hash = @hash AND kind = @kind AND (expires_ts IS NULL OR expires_ts >= @now)
       AND (@userId IS NULL OR user_id = @userId) RETURNING user_id AS userId`
    )
    .get({ hash: hash(code), kind, now, userId: userId ?? null }) as { userId: number | null } | undefined;
  return row ?? null;
}

export function dropCodes(kind: CodeKind, userId: number): void {
  getDb().prepare(`DELETE FROM one_time_codes WHERE kind = ? AND user_id = ?`).run(kind, userId);
}

/* ---------- Telegram ---------- */

/** Points a Telegram chat at the account the code was made for. A chat serves one account. */
export function linkTelegram(chatId: string, code: string): User | null {
  return getDb().transaction(() => {
    const userId = redeemCode("telegram", code)?.userId;
    if (!userId) return null;
    getDb().prepare(`UPDATE users SET telegram_chat_id = NULL WHERE telegram_chat_id = ?`).run(chatId);
    getDb().prepare(`UPDATE users SET telegram_chat_id = ? WHERE id = ?`).run(chatId, userId);
    return getUser(userId) ?? null;
  })();
}

export function unlinkTelegram(userId: number): void {
  getDb().prepare(`UPDATE users SET telegram_chat_id = NULL WHERE id = ?`).run(userId);
}

/* ---------- background work ---------- */

const AT_ONCE = 8;

/** Runs `fn` as every active user, a few at a time. One user's failure never stops the others. */
export async function forEachUser(what: string, fn: (userId: number) => Promise<unknown>): Promise<void> {
  const ids = getDb().prepare(`SELECT id FROM users WHERE disabled_ts IS NULL ORDER BY id`).pluck().all() as number[];
  const next = async (): Promise<void> => {
    for (let id = ids.shift(); id !== undefined; id = ids.shift()) {
      const userId = id;
      try {
        await runAsUser(userId, () => fn(userId));
      } catch (err) {
        logger.error({ err, userId }, `${what} failed`);
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, next));
}
