import { afterEach, expect, it, vi } from "vitest";
import { getLivePrices } from "../src/market/priceFeed.js";

afterEach(() => vi.unstubAllGlobals());

it("tells the price of a share from the price of a token", async () => {
  const body = {
    split: { usdPrice: 739.25, scaledUiConfig: { multiplier: 1, usdPricePrescaled: 746.47 } },
    plain: { usdPrice: 392 },
    broken: { usdPrice: 10, scaledUiConfig: { usdPricePrescaled: 0 } },
  };
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body)));
  const prices = await getLivePrices(["split", "plain", "broken"]);
  expect(prices.get("split")).toMatchObject({ usdPrice: 739.25, token: { usd: 746.47 } });
  expect(prices.get("split")!.token.shares).toBeCloseTo(1.00977, 4);
  expect(prices.get("plain")!.token).toEqual({ usd: 392, shares: 1 });
  expect(prices.get("broken")!.token).toEqual({ usd: 10, shares: 1 });
});
