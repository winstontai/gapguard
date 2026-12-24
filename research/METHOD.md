# How the hedging rules are tested

Written and committed before any rule below was run, so the test can't be bent to fit the result. Anything
changed later is listed under "Changes after the plan" at the end, with the reason.

## Goal

A holder can't trade between the close and the next open. The hedge should make the **worst openings smaller, for
a known cost**. It isn't meant to earn money, and a rule is never judged by whether it did.

- **Closed session:** one market close to the next open, including nights, weekends and holidays.
- **Loss measured:** the holding's return from the official close to the official open, dividends added back, plus
  the hedge's result after costs, in % of the holding.
- **Main measure:** the average of the worst 5% of closed sessions (expected shortfall, "ES5").
- **Cost:** how much average return the hedge gives up, including fees.

## Hedge

Short the token, close it when the market reopens.

- Opened at the last token trade before the close, closed at the last token trade before the open.
- A price older than 2 hours counts as "couldn't hedge", and the session stays unhedged in the result.
- Sensitivity: opened 30 minutes after the close, and closed 15 minutes after the open. Also closed two hours after
  the open, for users who must confirm the close in their own wallet and may be away.

## Costs

- **Swaps, both ways:** Jupiter quotes for a $5,000 hedge, bought and sold back, taken 24 Dec 2026 after the close:
  SPY 5.6, QQQ 27.8, TSLA 4.3, NVDA 13.6 basis points. The base case **doubles** these, because spreads are wider when
  prices move. The stress case uses five times.
- **Borrowing:** 7.3% a year on the hedge for the hours it is open. That is near the highest daily rate Kamino has
  charged for SPYx or QQQx since July 2025.
- **Collateral:** about 4 to 6 times the hedge in USDC. It earns Kamino's supply rate while locked, so no cost is
  charged, but the user has to have it. Reported, not hidden.

## Data and split

| Part | Data | Used for |
| --- | --- | --- |
| Selection | SPY, QQQ, NVDA, TSLA daily bars, 2010 to June 2025. No token existed, so tracking is assumed perfect. | Choosing among rules decided before the close |
| Development | Token prices, July 2025 to March 2026 | Choosing the reaction threshold; checking how well tokens track |
| Holdout | Token prices, April to 24 December 2026 | One look, for the reaction rules |
| Judgement for before-close rules | Token prices, all of July 2025 to 24 December 2026 | Never used to choose them |

Already seen before this plan: the old 2% rule on 24 September to 24 December 2026, where 18 of 34 hedges made money.
That overlaps the holdout, so the holdout isn't perfectly clean for that one rule.

## Rules compared

1. **Never** hedge.
2. **Always** hedge, every closed session.
3. **Weekends and holidays** only.
4. **Risky nights:** hedge when the forecast size of the next gap is in the top 50%, 33%, 20% or 10% of the past year.
   Forecast: a decaying average of past squared gaps (half-life 5, 10, 20 or 40 sessions), alone or mixed equally with past
   squared close-to-close returns, scaled up for weekends by the past ratio.
5. **Sized to risk:** hedge more on riskier nights, so that the forecast size left over stays at a target (the 25th, 50th
   or 75th percentile of the past year's forecasts).
6. **Earnings nights** (NVDA and TSLA), from SEC filing times. Reported separately, because a rule needs the date in advance.
7. **After a drop:** hedge once the token is down 2% (the current rule), or 0.5, 1, 1.5 or 2 times the forecast size.

Every forecast uses only sessions that had ended before the close it is made at.

## Judging

- **Reduction:** how much of the never-hedge ES5 the rule removes, averaged over the four tickers.
- **Timing skill:** the rule against always hedging a fixed smaller share, chosen so that the average amount hedged is the
  same. A rule has skill only if it removes more ES5 than that. Hedging any 30% of nights removes something, so
  without this comparison every rule looks useful.
- **Choice in the selection data:** the rule with the most timing skill among those that remove at least 30% of ES5.
- **Uncertainty:** 2,000 resamples of whole weeks, all tickers together. 95% intervals.
- **Ships as the default** if, on data not used to choose it and after base costs, the interval for its reduction is
  above zero and the interval for its timing skill is above zero.
- **If timing skill isn't shown,** the simplest rule whose reduction is above zero is offered as plain insurance, at its
  stated cost. **If no rule reduces ES5,** Gapguard should alert and not hedge.

## Portfolio

- Holdings that can't be shorted (such as AAPL) hedged with QQQ, sized by the past year's relation of their gaps.
  Worth offering if it removes at least 15% of ES5 with an interval above zero.
- Limits apply to the total across holdings, and the hedge never exceeds what is held.

## Known weaknesses, before looking

- Eighteen months of token prices hold few extreme openings: 5% of about 370 closed sessions is about 18 per ticker.
- Token prices come from Bybit and Kraken, while hedges trade on Solana. The prices are close, not identical.
- Costs come from quotes on one day, not from hedges that were really made.
- Four well-known, successful stocks. Results for others may differ.
- A holder can also cut overnight risk by holding less. The always-hedge comparison stands in for that.

## Changes after the plan

- Before any result: added the case where the hedge is closed two hours late, because a user who signs in their own
  wallet has to confirm the close.
- After the results: the yes-or-no form of the forecast was judged as well, prices from the Solana pools were added as a
  second source, and a run with the app's price check was added. [README.md](README.md) says why.
- The dividend a borrower owes was missing from the first run on token prices. Adding it changed no result by more than one point.
- After all of that: company results nights were added to the rule and tested separately (`results.ts`). Two Tesla delivery reports from
  2024 that had been counted as results were removed at the same time. They only touch the "earnings nights" row in step 1.
