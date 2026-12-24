import { resolveTicker } from "../xstocks/resolver.js";
import { listMappedXStockTickers, resolveUnderlying } from "../xstocks/underlying.js";
import { createTrackedPriceFeed, type TokenPrice } from "./priceFeed.js";
import { getReferenceClose } from "./referenceClose.js";
import { isMarketOpen } from "./clock.js";

export interface GapReading {
  xstockTicker: string;
  underlyingTicker: string;
  livePrice: number;
  /** The same for one raw token, for anything that deals in on-chain amounts. */
  token: TokenPrice;
  referenceClose: number;
  referenceCloseDate: string;
  /** (livePrice - referenceClose) / referenceClose * 100 - positive means the xStock has run up since the real market's last close. */
  gapPct: number;
  marketOpen: boolean;
}

/** For display and alerts only: a price up to a few seconds old. Hedges price themselves. */
export const getTrackedPrice = createTrackedPriceFeed(() =>
  listMappedXStockTickers().flatMap((ticker) => resolveTicker(ticker)?.mint ?? [])
);

export class UnsupportedTickerError extends Error {}

/**
 * The core signal: how far has the 24/7 xStock price drifted from the real
 * market's last settled close, and is the real market even open right now
 * to do anything about it.
 */
export async function getGapReading(xstockTicker: string): Promise<GapReading> {
  const ticker = xstockTicker.toUpperCase();
  const xstock = resolveTicker(ticker);
  if (!xstock) throw new UnsupportedTickerError(`unknown xStock ticker: ${ticker}`);

  const underlyingTicker = resolveUnderlying(ticker);
  if (!underlyingTicker) {
    throw new UnsupportedTickerError(`${ticker} has no verified real-market mapping - see data/underlying-map.json`);
  }

  const [live, ref] = await Promise.all([getTrackedPrice(xstock.mint), getReferenceClose(underlyingTicker)]);
  if (!live) throw new Error(`no live price available for ${ticker} (mint ${xstock.mint})`);

  const gapPct = ((live.usdPrice - ref.closePrice) / ref.closePrice) * 100;

  return {
    xstockTicker: ticker,
    underlyingTicker,
    livePrice: live.usdPrice,
    token: live.token,
    referenceClose: ref.closePrice,
    referenceCloseDate: ref.closeDate,
    gapPct,
    marketOpen: isMarketOpen(),
  };
}
