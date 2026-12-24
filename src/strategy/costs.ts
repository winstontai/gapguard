/** What a hedge costs, shared by the app and by the research in research/. */

/**
 * Selling and buying back $5,000 of each token, in hundredths of a percent, from Jupiter quotes on 24 December 2026
 * after the close. These are also the only tokens Kamino lends, so the only ones that can be hedged.
 */
export const QUOTED_BPS: Record<string, number> = { SPY: 5.6, QQQ: 27.8, NVDA: 13.6, TSLA: 4.3 };

/** Spreads widen when prices move, so quotes from a quiet moment are doubled. */
export const COST_MULTIPLE = 2;

/** Kamino's borrowing rate has stayed below this for SPYx and QQQx since July 2025. */
const BORROW_PER_HOUR = 0.073 / (365 * 24);

export const swapCost = (ticker: string, multiple = COST_MULTIPLE) => (QUOTED_BPS[ticker]! * multiple) / 10_000;
export const borrowCost = (hours: number) => BORROW_PER_HOUR * hours;

/** Expected cost of a hedge held for `hours`, in dollars. */
export const hedgeCostUsd = (ticker: string, usdAmount: number, hours: number) => usdAmount * (swapCost(ticker) + borrowCost(hours));
