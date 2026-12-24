/** One position as a broker reports it, whichever connection it came through. */
export interface BrokerPosition {
  /** `symbol` is the plain US ticker for US listings, and carries a market prefix or suffix for others. */
  instrument: { kind: string; symbol?: string | null; description?: string | null; currency?: string | null };
  units?: string | number | null;
  cash_equivalent?: boolean | null;
}

export interface CoveredPosition {
  ticker: string;
  xstockTicker: string;
  shares: number;
}

export interface UncoveredPosition {
  symbol: string;
  description: string | null;
  /** Null when the broker didn't report a quantity. */
  units: number | null;
  reason: string;
}

const SHARE_KINDS = new Set(["stock", "etf"]);

/**
 * Splits an account's positions into the ones Gap Guard can watch and the ones it can't, with why.
 * Everything that isn't cash lands in one list or the other, so nothing a person owns is dropped
 * without being shown.
 */
export function classifyPositions(
  positions: BrokerPosition[],
  resolveXStock: (ticker: string) => string | undefined
): { covered: CoveredPosition[]; uncovered: UncoveredPosition[] } {
  const totals = new Map<string, { xstockTicker: string; shares: number; description: string | null }>();
  const uncovered: UncoveredPosition[] = [];

  for (const position of positions) {
    const { kind, currency } = position.instrument;
    if (kind === "cash" || position.cash_equivalent) continue; // cash and money market funds

    // `symbol`, not `raw_symbol`: a foreign listing keeps its suffix here (AAPL.NE is a Canadian
    // depositary receipt worth a fraction of an AAPL share), so it can't pass as the US stock.
    const symbol = (position.instrument.symbol ?? "").toUpperCase();
    const description = position.instrument.description ?? null;
    const raw = position.units;
    const units = raw === null || raw === undefined || raw === "" || !Number.isFinite(Number(raw)) ? null : Number(raw);
    const skip = (reason: string) => uncovered.push({ symbol: symbol || "Unknown", description, units, reason });

    if (units === 0) continue;
    if (!SHARE_KINDS.has(kind)) {
      skip(`Not a stock or ETF (${kind === "mutualfund" ? "mutual fund" : kind.replaceAll("_", " ")})`);
      continue;
    }
    const xstockTicker = resolveXStock(symbol);
    if (!xstockTicker) {
      skip("No matching xStock");
      continue;
    }
    if (currency && currency !== "USD") {
      skip(`Priced in ${currency}, not US dollars`);
      continue;
    }
    if (units === null) {
      skip("The broker didn't report a share count");
      continue;
    }
    const total = totals.get(symbol) ?? { xstockTicker, shares: 0, description };
    total.shares += units;
    totals.set(symbol, total);
  }

  const covered: CoveredPosition[] = [];
  for (const [ticker, { xstockTicker, shares, description }] of totals) {
    if (shares > 0) covered.push({ ticker, xstockTicker, shares });
    else if (shares < 0) uncovered.push({ symbol: ticker, description, units: shares, reason: "Short position" });
  }
  return { covered, uncovered };
}
