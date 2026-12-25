/** The test key must not sign for a real network behind a local address. */
import { createServer, type Server } from "node:http";
import { afterEach, expect, it, vi } from "vitest";

let server: Server;
afterEach(() => { server.close(); vi.unstubAllEnvs(); });

async function against(version: Record<string, unknown>, url?: string) {
  server = createServer((_, res) => res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: version })));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = { SOLANA_RPC_URL: url ?? `http://127.0.0.1:${(server.address() as { port: number }).port}`, SOLANA_WS_URL: "ws://127.0.0.1:1", MAX_USD_PER_HEDGE: "1", MAX_DAILY_USD: "1", MIN_SECONDS_BETWEEN_HEDGES: "0" };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  vi.resetModules();
  return (await import("../src/wallet/localCopy.js")).assertLocalCopy();
}

it("accepts a surfpool copy", async () => {
  await expect(against({ "surfnet-version": "1.5.0", "solana-core": "4.1.2" })).resolves.toBeUndefined();
});
it("refuses a tunnel to a real network", async () => {
  await expect(against({ "solana-core": "4.1.2" })).rejects.toThrow(/isn't a surfpool copy/);
});
it.each(["https://rpc.example.com", "https://localhost.example.com", "https://127.0.0.1.example.com", "https://127.0.0.1@rpc.example.com"])("refuses %s, which only claims to be a surfpool copy", async (url) => {
  const claims = vi.fn(async () => Response.json({ jsonrpc: "2.0", id: 1, result: { "surfnet-version": "1.5.0" } }));
  vi.stubGlobal("fetch", claims);
  await expect(against({}, url)).rejects.toThrow(/isn't a surfpool copy/);
  await expect((await import("../src/wallet/localCopy.js")).isLocalCopy()).resolves.toBe(false);
  vi.unstubAllGlobals();
});
