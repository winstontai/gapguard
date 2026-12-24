/** A key in a file must never be able to reach real money. */
import { afterEach, describe, expect, it, vi } from "vitest";

async function load(env: Record<string, string>) {
  vi.resetModules();
  const all = { MAX_USD_PER_HEDGE: "100", MAX_DAILY_USD: "500", MIN_SECONDS_BETWEEN_HEDGES: "0", SOLANA_RPC_URL: "http://127.0.0.1:1", SOLANA_WS_URL: "ws://127.0.0.1:1", RUN_MODE: "mainnet-live", TEST_WALLET: "true", WALLET_PRIVATE_KEY: "key", ...env };
  for (const [k, v] of Object.entries(all)) vi.stubEnv(k, v);
  return (await import("../src/config.js")).config;
}

afterEach(() => vi.unstubAllEnvs());

describe("the test wallet", () => {
  it("works on a local copy of Solana", async () => {
    expect((await load({})).TEST_WALLET).toBe(true);
  });
  it.each(["https://api.mainnet-beta.solana.com", "https://127.0.0.1.example.com"])("is refused on %s", async (url) => {
    await expect(load({ SOLANA_RPC_URL: url })).rejects.toThrow(/only works with a local copy/);
  });
  it("needs a key, and a key alone doesn't turn it on", async () => {
    await expect(load({ WALLET_PRIVATE_KEY: "", WALLET_KEYPAIR_PATH: "" })).rejects.toThrow(/needs WALLET_PRIVATE_KEY/);
    expect((await load({ TEST_WALLET: "false" })).TEST_WALLET).toBe(false);
    const { loadKeypair } = await import("../src/wallet/keypair.js");
    expect(() => loadKeypair()).toThrow(/No wallet configured/);
  });
});
