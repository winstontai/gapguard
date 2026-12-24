import { createPublicKey, verify } from "node:crypto";
import type { PublicKey } from "@solana/web3.js";

/** Turns a raw ed25519 public key into the format Node reads. */
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function isSignedBy(owner: PublicKey, message: Uint8Array, signature: Uint8Array): boolean {
  if (signature.length !== 64) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, owner.toBuffer()]), format: "der", type: "spki" });
    return verify(null, message, key, signature);
  } catch {
    return false;
  }
}
