import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getDb } from "../portfolio/db.js";
import { deleteSecret, getSecret, hasSecret, setSecret } from "./secrets.js";
import { dropCodes, issueCode, redeemCode } from "./users.js";

/** Two-factor codes from an authenticator app: RFC 6238 with the defaults every app uses (SHA-1, 6 digits, 30 seconds). */

const STEP_MS = 30_000;
const RECOVERY_CODES = 8;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32(bytes: Buffer): string {
  let bits = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  return (bits.match(/.{1,5}/g) ?? []).map((chunk) => ALPHABET[parseInt(chunk.padEnd(5, "0"), 2)]).join("");
}

export function codeAt(key: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = mac[19]! & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** The time step this code belongs to, allowing one step of clock drift either way, or null if it's wrong. */
function matchingStep(key: Buffer, code: string, now: number): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const current = Math.floor(now / STEP_MS);
  return [current, current - 1, current + 1].find((step) => timingSafeEqual(Buffer.from(codeAt(key, step)), Buffer.from(code))) ?? null;
}

export const hasTwoFactor = (userId: number): boolean => hasSecret(userId, "totp");

/** First half of turning it on: a key for the user's app. Nothing changes until a code from it is entered. */
export function startTwoFactor(userId: number, email: string): { key: string; uri: string } {
  const bytes = randomBytes(20);
  setSecret(userId, "totp-new", bytes.toString("base64"));
  const key = base32(bytes);
  return { key, uri: `otpauth://totp/${encodeURIComponent(`Gap Guard:${email}`)}?secret=${key}&issuer=Gap%20Guard` };
}

/** Second half. Returns recovery codes to write down, or null if the code is wrong. */
export function finishTwoFactor(userId: number, code: string, now = Date.now()): string[] | null {
  const pending = getSecret(userId, "totp-new");
  const step = pending === null ? null : matchingStep(Buffer.from(pending, "base64"), code, now);
  if (pending === null || step === null) return null;
  return getDb().transaction(() => {
    setSecret(userId, "totp", pending);
    deleteSecret(userId, "totp-new");
    getDb().prepare(`UPDATE users SET totp_last_step = ? WHERE id = ?`).run(step, userId);
    dropCodes("recovery", userId);
    return Array.from({ length: RECOVERY_CODES }, () => issueCode("recovery", userId, null));
  })();
}

export function stopTwoFactor(userId: number): void {
  for (const name of ["totp", "totp-new"]) deleteSecret(userId, name);
  dropCodes("recovery", userId);
}

/** Accepts a code from the app, once, or an unused recovery code. */
export function checkTwoFactor(userId: number, code: string, now = Date.now()): boolean {
  const key = getSecret(userId, "totp");
  if (key === null) return true;
  const step = matchingStep(Buffer.from(key, "base64"), code.replace(/\s/g, ""), now);
  if (step === null) return redeemCode("recovery", code.trim(), userId) !== null;
  const { changes } = getDb().prepare(`UPDATE users SET totp_last_step = ? WHERE id = ? AND COALESCE(totp_last_step, 0) < ?`).run(step, userId, step);
  return changes === 1;
}
