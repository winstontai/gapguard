/** Shared by the scripts that run on a local copy of mainnet. */
import { config } from "../src/config.js";
import { assertLocalCopy } from "../src/wallet/localCopy.js";

// These scripts sign and send transactions, so they must never point at a real cluster.
if (!["127.0.0.1", "localhost"].includes(new URL(config.SOLANA_RPC_URL).hostname)) {
  throw new Error(`this only runs against a local fork, but SOLANA_RPC_URL is ${config.SOLANA_RPC_URL}`);
}

await assertLocalCopy();

// A fork freezes each account when it's first touched. Market makers that re-quote every slot refuse to
// trade against that, so quotes here stick to ordinary liquidity pools. A route through several pools also
// fails now and then, because each was frozen at a different moment. Only these scripts do this.
/** With `direct` off, swaps go through a token in between, as they often do for real. */
export const swaps = { direct: true };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (input instanceof URL && input.pathname.endsWith("/quote")) {
    if (swaps.direct) input.searchParams.set("onlyDirectRoutes", "true");
    // Left to itself, this one has no single pool that beats going through another token.
    input.searchParams.set("dexes", input.searchParams.has("onlyDirectRoutes") ? "Raydium CLMM,Whirlpool,Meteora DLMM" : "Whirlpool");
  }
  // Jupiter's free tier allows about one request a second, and these tests may run side by side.
  for (let attempt = 0; ; attempt++) {
    const res = await realFetch(input, init);
    if (res.status !== 429 || attempt === 4) return res;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
};

export async function giveTokens(owner: string, mint: string, amount: number, tokenProgram?: string): Promise<void> {
  const res = await realFetch(config.SOLANA_RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "surfnet_setTokenAccount", params: [owner, mint, { amount }, ...(tokenProgram ? [tokenProgram] : [])] }),
  });
  const body = (await res.json()) as { error?: unknown };
  if (body.error) throw new Error(`surfnet_setTokenAccount failed: ${JSON.stringify(body.error)}`);
}

const started = Date.now();
export function check(ok: boolean, what: string): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}  (${((Date.now() - started) / 1000).toFixed(0)}s)`);
  if (!ok) process.exit(1);
}
