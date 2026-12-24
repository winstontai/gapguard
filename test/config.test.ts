import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it("moves an old .env from Jupiter's retired address to the current one", async () => {
  vi.stubEnv("JUPITER_PRICE_BASE_URL", "https://lite-api.jup.ag/price/v3");
  vi.stubEnv("JUPITER_SWAP_BASE_URL", "https://lite-api.jup.ag/swap/v1");
  vi.resetModules();
  const { config } = await import("../src/config.js");
  expect(config.JUPITER_PRICE_BASE_URL).toBe("https://api.jup.ag/price/v3");
  expect(config.JUPITER_SWAP_BASE_URL).toBe("https://api.jup.ag/swap/v1");
});
