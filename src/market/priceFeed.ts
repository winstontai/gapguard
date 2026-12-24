import { fetchPatiently } from "./http.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { health } from "../ops/health.js";

/**
 * A token as it is on Solana, in raw amounts. Some xStocks stand for a little more than one share, because
 * dividends are added to them, and Jupiter and wallets show amounts and prices per share.
 */
export interface TokenPrice {
  /** Dollars for one raw token. What Kamino's price and a swap's raw amounts have to be compared with. */
  usd: number;
  /** Shares one raw token stands for. */
  shares: number;
}

export interface LivePrice {
  mint: string;
  /** Per share, which is what holdings, closing prices and recorded hedges are in. */
  usdPrice: number;
  token: TokenPrice;
  priceChange24h: number | null;
  updatedAt: Date;
}

interface PriceV3Entry {
  usdPrice: number;
  priceChange24h?: number | null;
  scaledUiConfig?: { usdPricePrescaled?: number } | null;
}

function tokenPrice(entry: PriceV3Entry): TokenPrice {
  const raw = entry.scaledUiConfig?.usdPricePrescaled;
  const usd = raw !== undefined && Number.isFinite(raw) && raw > 0 ? raw : entry.usdPrice;
  return { usd, shares: usd / entry.usdPrice };
}

type PriceV3Response = Record<string, PriceV3Entry>;

/** Live on-chain USD price for one or more mints, from Jupiter's Price API v3. */
export async function getLivePrices(mints: string[]): Promise<Map<string, LivePrice>> {
  if (mints.length === 0) return new Map();
  try {
    const prices = await fetchLivePrices(mints);
    health.ok("prices");
    return prices;
  } catch (err) {
    health.failed("prices", err);
    throw err;
  }
}

async function fetchLivePrices(mints: string[]): Promise<Map<string, LivePrice>> {
  const url = new URL(config.JUPITER_PRICE_BASE_URL);
  url.searchParams.set("ids", mints.join(","));

  const headers: Record<string, string> = {};
  if (config.JUPITER_API_KEY) headers["x-api-key"] = config.JUPITER_API_KEY;

  const res = await fetchPatiently(url, { headers });
  if (!res.ok) {
    throw new Error(`Jupiter price API returned ${res.status}: ${await res.text()}`);
  }
  const body = (await res.json()) as PriceV3Response;

  const out = new Map<string, LivePrice>();
  for (const mint of mints) {
    const entry = body[mint];
    if (!entry || !Number.isFinite(entry.usdPrice) || entry.usdPrice <= 0) {
      logger.warn({ mint }, "no price returned for mint (no liquidity, or not yet indexed)");
      continue;
    }
    out.set(mint, {
      mint,
      usdPrice: entry.usdPrice,
      token: tokenPrice(entry),
      priceChange24h: entry.priceChange24h ?? null,
      updatedAt: new Date(),
    });
  }
  return out;
}

export async function getLivePrice(mint: string): Promise<LivePrice | undefined> {
  const map = await getLivePrices([mint]);
  return map.get(mint);
}

const TRACKED_PRICES_TTL_MS = 10_000;

/**
 * Price of one of `trackedMints`, fetched together in a single request and reused for a few seconds.
 * An imported portfolio can hold every supported ticker, and one request each would run into Jupiter's
 * free-tier rate limit. For display and alerts only: hedges price themselves with `getLivePrice`.
 */
export function createTrackedPriceFeed(
  trackedMints: () => string[],
  fetchPrices: (mints: string[]) => Promise<Map<string, LivePrice>> = getLivePrices,
  now: () => number = Date.now
): (mint: string) => Promise<LivePrice | undefined> {
  let cached: { at: number; prices: Promise<Map<string, LivePrice>> } | null = null;
  return async (mint) => {
    if (!cached || now() - cached.at >= TRACKED_PRICES_TTL_MS) {
      const entry = { at: now(), prices: fetchPrices(trackedMints()) };
      cached = entry;
      // A failure is shared by the calls already waiting on it, but not remembered.
      entry.prices.catch(() => {
        if (cached === entry) cached = null;
      });
    }
    return (await cached.prices).get(mint);
  };
}
