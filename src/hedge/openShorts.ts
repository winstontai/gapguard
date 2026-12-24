import { hedgePnlAt } from "../market/reconcileMath.js";
import { listHalfFinishedHedges, listHedgedTickers, listHedgeFillsBetween } from "../portfolio/db.js";
import { PublicKey } from "@solana/web3.js";
import { getRawTokenBalance } from "../wallet/balances.js";
import { resolveTicker } from "../xstocks/resolver.js";
import { RiskLimitError } from "./riskLimits.js";
import { readHedgeAccounts } from "./wallets.js";

/** Buying back leaves a sliver of xStock behind, which isn't a half-finished hedge. */
const DUST_USD = 1;

/** Dollar value of every simulated short still open. Each is valued at its last trade, or at `now` for the ticker given. */
export function simulatedOpenUsd(now?: { ticker: string; price: number }): number {
  let total = 0;
  for (const ticker of listHedgedTickers()) {
    const fills = listHedgeFillsBetween(ticker, 0, Date.now() + 1);
    const price = now?.ticker === ticker ? now.price : (fills.at(-1)?.priceUsd ?? 0);
    total += Math.max(0, -hedgePnlAt(fills, price).netShares) * price;
  }
  return total;
}

/**
 * Refuses a new live hedge while an earlier one is stuck halfway: the xStock is borrowed, but still in
 * the wallet instead of sold or repaid. That loan costs interest and hedges nothing, so it comes first.
 */
export async function assertNothingHalfFinished(): Promise<void> {
  for (const { xstockTicker, priceUsd } of listHalfFinishedHedges()) {
    const xstock = resolveTicker(xstockTicker);
    if (!xstock) continue;
    let stuck = false;
    for (const { address, account } of await readHedgeAccounts([xstock.mint])) {
      if ((account.debts.get(xstock.mint) ?? 0) * priceUsd < DUST_USD) continue;
      const held = Number(await getRawTokenBalance(new PublicKey(address), xstock.mint)) / 10 ** xstock.decimals;
      if (held * priceUsd >= DUST_USD) stuck = true;
    }
    if (!stuck) continue;
    throw new RiskLimitError(
      `an earlier ${xstockTicker} hedge stopped halfway, so borrowed ${xstockTicker} is still in the wallet. Close that hedge first, which repays the loan`
    );
  }
}
