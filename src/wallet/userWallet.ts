import { Connection, PublicKey } from "@solana/web3.js";
import { config } from "../config.js";
import { USDC_MINT } from "../hedge/jupiter.js";
import { getRawTokenBalance, getSolBalance } from "./balances.js";

export class WalletAddressError extends Error {}
export class WalletBalanceError extends Error {}

export interface UserWalletBalance {
  sol: number;
  usdc: number;
}

const CACHE_MS = 10_000;
const TIMEOUT_MS = 12_000;
const MAX_CACHED = 100;
const cache = new Map<string, { at: number; balance: Promise<UserWalletBalance> }>();
let connection: Connection | null = null;

export function parseAddress(value: unknown): PublicKey {
  try {
    if (typeof value !== "string" || value.length < 32 || value.length > 44) throw new Error("wrong length");
    return new PublicKey(value);
  } catch {
    throw new WalletAddressError("That isn't a Solana wallet address.");
  }
}

async function read(owner: PublicKey): Promise<UserWalletBalance> {
  // Always mainnet, whatever SOLANA_RPC_URL says: a test network would show a balance that isn't the user's.
  connection ??= new Connection(config.WALLET_BALANCE_RPC_URL, { commitment: "confirmed", disableRetryOnRateLimit: true });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), TIMEOUT_MS);
  });
  try {
    const [sol, usdc] = await Promise.race([
      Promise.all([getSolBalance(owner, connection), getRawTokenBalance(owner, USDC_MINT, connection)]),
      timeout,
    ]);
    return { sol, usdc: Number(usdc) / 1e6 };
  } catch {
    // The original error is dropped on purpose: it can name the wallet's address, and this one gets logged.
    throw new WalletBalanceError("The Solana network didn't answer. Try again in a minute.");
  } finally {
    clearTimeout(timer);
  }
}

/** Balance of a wallet the user connected in the browser. Reads public data only and stores nothing. */
export function readUserWalletBalance(address: unknown, now = Date.now()): Promise<UserWalletBalance> {
  const owner = parseAddress(address);
  const key = owner.toBase58();
  const cached = cache.get(key);
  if (cached && now - cached.at < CACHE_MS) return cached.balance;
  if (cache.size >= MAX_CACHED) cache.clear();
  const balance = read(owner);
  cache.set(key, { at: now, balance });
  balance.catch(() => cache.delete(key));
  return balance;
}
