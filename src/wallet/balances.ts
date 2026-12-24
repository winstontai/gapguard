import { type Connection, PublicKey } from "@solana/web3.js";
import { getConnection } from "./connection.js";

/**
 * Raw base-unit balance across all of the owner's token accounts for a mint.
 * Raw, not UI amount: xStocks apply a dividend multiplier to their UI amount,
 * while Kamino and Jupiter both work in base units.
 */
export async function getRawTokenBalance(owner: PublicKey, mint: string, connection: Connection = getConnection()): Promise<bigint> {
  const { value } = await connection.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(mint) });
  return value.reduce((sum, { account }) => sum + BigInt(account.data.parsed.info.tokenAmount.amount as string), 0n);
}

export async function getSolBalance(owner: PublicKey, connection: Connection = getConnection()): Promise<number> {
  return (await connection.getBalance(owner)) / 1e9;
}
