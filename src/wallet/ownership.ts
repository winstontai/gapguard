import { randomBytes } from "node:crypto";
import type { PublicKey } from "@solana/web3.js";
import { appUrl } from "../config.js";
import { logger } from "../logger.js";
import { getDb } from "../portfolio/db.js";
import { currentUserId } from "../users/context.js";
import { isSignedBy } from "./signature.js";
import { parseAddress, WalletAddressError } from "./userWallet.js";

/*
 * An address from the browser is only a claim. Signing this message shows that the user holds its key.
 * It isn't a transaction, so it can't be used to move anything.
 */

const VALID_MS = 5 * 60_000;
const WALLET_NAMES = ["Phantom", "Solflare", "Backpack"];

interface Challenge {
  owner: PublicKey;
  message: string;
  expiresTs: number;
}

const challenges = new Map<number, Challenge>();

export interface VerifiedWallet {
  address: string;
  walletName: string;
}

/** The message to sign. Asking again replaces the one before. */
export function startOwnershipProof(address: unknown, now = Date.now()): { message: string } {
  const owner = parseAddress(address);
  const expiresTs = now + VALID_MS;
  const message = [
    "Gap Guard: confirm this wallet is yours",
    "",
    "This is not a transaction. It is free and can't move your money.",
    "",
    `Wallet: ${owner.toBase58()}`,
    `Site: ${appUrl}`,
    `Code: ${randomBytes(16).toString("hex")}`,
    `Valid until: ${new Date(expiresTs).toISOString()}`,
  ].join("\n");
  challenges.set(currentUserId(), { owner, message, expiresTs });
  return { message };
}

/** The wallet the user is being asked to sign for, if any. */
export const walletBeingProved = (): string | undefined => challenges.get(currentUserId())?.owner.toBase58();

/** Saves the wallet as this user's if the signature is right. Each message works once. */
export function finishOwnershipProof(signature: unknown, walletName: unknown, now = Date.now()): VerifiedWallet {
  const userId = currentUserId();
  const challenge = challenges.get(userId);
  challenges.delete(userId);
  if (!challenge || now > challenge.expiresTs) throw new WalletAddressError("That took too long. Try again.");
  const bytes = typeof signature === "string" && signature.length < 200 ? Buffer.from(signature, "base64") : Buffer.alloc(0);
  if (!isSignedBy(challenge.owner, Buffer.from(challenge.message, "utf-8"), bytes)) {
    throw new WalletAddressError("The signature doesn't match this wallet, so it wasn't confirmed.");
  }
  const wallet = { address: challenge.owner.toBase58(), walletName: WALLET_NAMES.find((n) => n === walletName) ?? "Wallet" };
  getDb()
    .prepare(
      `INSERT INTO user_wallets (user_id, address, wallet_name, verified_ts) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET address = excluded.address, wallet_name = excluded.wallet_name, verified_ts = excluded.verified_ts`
    )
    .run(userId, wallet.address, wallet.walletName, now);
  logger.warn({ userId }, "wallet confirmed for hedging");
  return wallet;
}

export function verifiedWallet(): VerifiedWallet | null {
  const row = getDb().prepare(`SELECT address, wallet_name AS walletName FROM user_wallets WHERE user_id = ?`).get(currentUserId());
  return (row as VerifiedWallet | undefined) ?? null;
}

export function forgetVerifiedWallet(): void {
  getDb().prepare(`DELETE FROM user_wallets WHERE user_id = ?`).run(currentUserId());
}
