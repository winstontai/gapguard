import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { currentUserId, OWNER_ID } from "../users/context.js";

let cachedKeypair: Keypair | null = null;

/**
 * The key tests sign with. Users pay for hedges from their own wallets, so this exists only for a local
 * copy of Solana with TEST_WALLET on. Never logs the secret, only the address.
 */
export function loadKeypair(): Keypair {
  // There is one key, and it belongs to whoever installed Gap Guard. It never signs for anyone else.
  if (currentUserId() !== OWNER_ID) throw new Error("No wallet configured for this account");
  if (!config.TEST_WALLET) throw new Error("No wallet configured: keys in .env are only for testing");
  if (cachedKeypair) return cachedKeypair;

  if (config.WALLET_KEYPAIR_PATH) {
    const raw = readFileSync(config.WALLET_KEYPAIR_PATH, "utf-8");
    const secretKey = Uint8Array.from(JSON.parse(raw) as number[]);
    cachedKeypair = Keypair.fromSecretKey(secretKey);
  } else if (config.WALLET_PRIVATE_KEY) {
    cachedKeypair = Keypair.fromSecretKey(bs58.decode(config.WALLET_PRIVATE_KEY));
  } else {
    throw new Error("No wallet configured: set WALLET_PRIVATE_KEY or WALLET_KEYPAIR_PATH");
  }

  logger.info({ pubkey: cachedKeypair.publicKey.toBase58() }, "wallet loaded");
  return cachedKeypair;
}
