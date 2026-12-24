import { config } from "../config.js";

let confirmed = false;

/**
 * Throws unless the RPC is a surfpool copy of Solana. A local address alone doesn't prove that: it could be a
 * tunnel to the real network, and a copy even gives the same answer as mainnet about which network it is.
 */
export async function assertLocalCopy(): Promise<void> {
  if (confirmed) return;
  const res = await fetch(config.SOLANA_RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getVersion" }),
  });
  const { result } = (await res.json()) as { result?: Record<string, unknown> };
  if (typeof result?.["surfnet-version"] !== "string") throw new Error("SOLANA_RPC_URL isn't a surfpool copy of Solana, so the test key signs nothing");
  confirmed = true;
}
