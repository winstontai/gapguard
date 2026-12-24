import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

// OWASP's scrypt setting that needs 32 MB per password, so a small server can check a few at once.
const COST = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const MAX_AT_ONCE = 2;
const MAX_WAITING = 50;

/** Too many passwords are being checked already. */
export class BusyError extends Error {}

let running = 0;
const waiting: Array<() => void> = [];

/** Passwords are slow to check on purpose. Unlimited checks at once would let anyone use up the server. */
async function derive(password: string, salt: Buffer): Promise<Buffer> {
  if (running >= MAX_AT_ONCE) {
    if (waiting.length >= MAX_WAITING) throw new BusyError("Too many people are signing in right now. Try again in a moment.");
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else running++;
  try {
    return await new Promise((resolve, reject) =>
      scrypt(password.normalize("NFKC"), salt, 32, COST, (err, key) => (err ? reject(err) : resolve(key)))
    );
  } finally {
    // Hands its place straight to the next one waiting, if any.
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt-15-8-3$${salt.toString("base64url")}$${(await derive(password, salt)).toString("base64url")}`;
}

/** With no stored hash this does the same work and says no, so its timing doesn't reveal which emails exist. */
export async function checkPassword(password: string, stored: string | null): Promise<boolean> {
  const [scheme, salt, hash] = (stored ?? "").split("$");
  if (scheme !== "scrypt-15-8-3" || !salt || !hash) {
    await derive(password, Buffer.alloc(16));
    return false;
  }
  return timingSafeEqual(await derive(password, Buffer.from(salt, "base64url")), Buffer.from(hash, "base64url"));
}
