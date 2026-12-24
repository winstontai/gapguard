import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { config } from "../config.js";

interface Key {
  id: string;
  bytes: Buffer;
}

const makeKey = (base64: string): Key => {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length !== 32) throw new Error("the encryption key must be 32 bytes in base64");
  return { id: createHash("sha256").update(bytes).digest("hex").slice(0, 8), bytes };
};

/**
 * A one-person copy keeps its key in a file beside the database, so that a copied or backed-up database
 * alone gives nothing away. Whoever can read the whole folder can read both.
 */
function localKey(): string {
  if (config.DATABASE_PATH === ":memory:") return randomBytes(32).toString("base64");
  const path = join(dirname(config.DATABASE_PATH), "secret.key");
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString("base64"), { mode: 0o600, flag: "wx" });
  return readFileSync(path, "utf-8").trim();
}

let keys: Key[] | null = null;

/** The key new values are sealed with, then an older one that can still open what it sealed. */
function getKeys(): Key[] {
  keys ??= [config.ENCRYPTION_KEY || localKey(), config.ENCRYPTION_KEY_OLD].filter(Boolean).map(makeKey);
  return keys;
}

/**
 * Encrypts a secret for storage (AES-256-GCM). `context` says whose it is and what for, and has to be
 * the same to open it, so a sealed value copied into another user's row is useless there.
 */
export function seal(plain: string, context: string): string {
  const key = getKeys()[0]!;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key.bytes, iv).setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(plain, "utf-8"), cipher.final()]);
  return ["v1", key.id, ...[iv, cipher.getAuthTag(), body].map((part) => part.toString("base64url"))].join(".");
}

/** Throws if the key is missing, the context is different, or the value was changed. */
export function unseal(sealed: string, context: string): string {
  const [version, keyId, iv, tag, body] = sealed.split(".");
  if (version !== "v1" || !iv || !tag || body === undefined) throw new Error("not a sealed value");
  const key = getKeys().find((k) => k.id === keyId);
  if (!key) throw new Error("this value was sealed with a different ENCRYPTION_KEY");
  const decipher = createDecipheriv("aes-256-gcm", key.bytes, Buffer.from(iv, "base64url"), { authTagLength: 16 })
    .setAAD(Buffer.from(context))
    .setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf-8");
}
