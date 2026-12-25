# Does hedging the gap work, and when?

Afterbell hedges a stock through the hours its broker is closed by shorting the matching token on Solana. This tests
which rule to use. [METHOD.md](METHOD.md) was written and committed before any rule was run.

## Answer

- **Hedging works as insurance.** Hedging every closed session removed 57% of the average loss in the worst 5% of
  sessions (95% interval 46% to 66%).
- **It is expensive.** Doing that every night costs far more than most people should pay: see the table below. No rule
  here is a way to make money.
- **Hedging only risky nights** removed 22% (interval 9% to 34%) while hedging one night in five. That is what
  Afterbell does.
- **Adding company results nights helped,** in a test made after those results were known: 27% (interval 14% to 39%). Afterbell
  does that too now. See [Results nights](#results-nights-a-later-test).
- **It isn't proven that the forecast picks nights better than chance.** It beat hedging the same amount spread over every
  night by 4.5 points, but the interval runs from -7 to +14. In 2010 to 2025 the edge was 8.6 points.
- **Waiting for a 2% drop, Afterbell's first rule, isn't reliable.** It made the worst sessions 21% worse from July
  2025 to March 2026, then 18% better from April to December 2026. It was removed.
- **Hedging other stocks with QQQ failed.** It made their worst sessions about 10% worse. It isn't offered.

So the recommendation is: **use Afterbell for warnings and for a hedge on nights that matter to you. For lasting protection,
holding less of the stock does the same job without the trading costs.**

## What it costs

Expected cost per $1,000 hedged, from the base case below, before anything the hedge itself gains or loses:

| | One night | One weekend | A year of risky nights | A year of every night |
| --- | --- | --- | --- | --- |
| TSLA | $1.01 | $1.41 | $71 | $276 |
| SPY | $1.27 | $1.67 | $72 | $342 |
| NVDA | $2.87 | $3.27 | $168 | $745 |
| QQQ | $5.71 | $6.11 | $307 | $1,460 |

A year of risky nights includes the results nights described below. On top of these costs, these stocks rose overnight on average in both periods, and a hedge gives that up.

## Before-close rules, on token prices since July 2025

Four tickers, 1,418 closed sessions, none used to choose a rule. "Removed" is the share of the average loss in the worst 5%
of sessions. "Timing" compares each rule with hedging the same average amount every night. "Given up" is average return per
session, in hundredths of a percent.

| Rule | Nights hedged | Removed | 95% interval | Timing | 95% interval | Given up |
| --- | --- | --- | --- | --- | --- | --- |
| Always | 98% | 57% | 46 to 66 | 0 | | 37 |
| Sized to risk (the plan's choice) | 22% on average | 25% | 15 to 35 | +7.6 | -1 to 16 | 10 |
| **Riskiest fifth (used)** | 21% | 22% | 9 to 34 | +4.5 | -7 to 14 | 12 |
| Weekends and holidays | 21% | 7% | 1 to 14 | -11 | -18 to -4 | 15 |
| Earnings nights | 1% | 5% | 1 to 10 | +4.3 | 0 to 9 | -1 |

- **By stock,** the rule used removed 45% for NVDA, 17% for QQQ, 14% for SPY and 12% for TSLA. NVDA carries the average.
- **Nights it picks are bigger:** the usual gap was 0.6% against 0.4% for SPY, 0.9% against 0.6% for QQQ, 2.4% against 1.1% for
  NVDA and 1.5% against 1.1% for TSLA. It still misses most of the worst nights for some stocks: it caught 58% of
  NVDA's, 41% of QQQ's, 35% of SPY's and 11% of TSLA's.
- **Weekends alone miss most of it.** Their usual gap was 28% to 48% bigger than a single night's, but four in five closed
  sessions are single nights.

How it holds up when something changes, for the rule used:

| | Removed | 95% interval |
| --- | --- | --- |
| Costs five times the quotes instead of double | 18% | 3 to 31 |
| Closed two hours late | 17% | 6 to 28 |
| Prices from the Solana pools, June to December 2026 | 34% | 14 to 49 |

## Waiting for a drop

| Hedge once the token is down | July 2025 to March 2026 | April to December 2026 |
| --- | --- | --- |
| 2% (the first rule) | -21% (-37 to -6), 9 of 47 made money | +18% (8 to 23), 28 of 59 made money |
| 1 times the forecast | -9% (-38 to 10) | +12% (-5 to 24) |
| 2 times the forecast | -29% (-47 to -14) | 0% (-11 to 7) |

A negative number means the worst sessions got worse. The plan was to choose a threshold on the first period, and none
qualified. The good second period doesn't change that: a rule whose sign flips between two halves can't be relied on.
By the time a drop triggers it, part of the loss is already taken, and a bounce then adds a second one.

## Results nights, a later test

**This is not part of the plan.** It was made on 25 December 2026, after everything above was known, on the same token prices. So
it is weaker evidence, although the older data says the same.

Company results are the biggest overnight risk a single stock has. The usual gap after them was 6.1% for NVDA and 6.2% for TSLA
from 2015 to June 2025, against 1.1% and 1.3% on other nights. The forecast only sees past prices, so it had called 10 of those
84 nights risky. SPY and QQQ have no results of their own.

The rule used, with results nights added, compared on the same nights:

| | Removed before | Removed with results nights | Change | 95% interval |
| --- | --- | --- | --- | --- |
| Token prices, all four | 22.0% | 27.3% | +5.3 | 0.7 to 10.1 |
| Token prices, NVDA and TSLA | 28.5% | 39.0% | +10.5 | 1.5 to 19.5 |
| 2010 to June 2025, all four | 27.2% | 29.7% | +2.5 | 1.4 to 3.7 |
| Solana pools, June to December 2026 | 34.1% | 39.2% | +5.2 | 0.0 to 12.4 |

This uses only what the app would have known that day. With it, 22.8% of nights are hedged instead of 21.3%. Its timing on token
prices is 8.3 points better than chance, but the interval still includes zero (-3 to 18), so timing stays unproven. The gain
rests on 12 results nights.

**Half a holding.** Everything on this page is for hedging the whole holding, while the app hedges half unless told otherwise.
Half costs half as much and keeps about 70% of the effect: 15.5% removed (6% to 24%) on risky nights and 19% (10% to 27%) with results
nights added. The second half helps less, because by then the worst nights left are mostly ones that weren't hedged. The dollar limits can make a hedge smaller still.

**Where the dates come from,** both free and without an account:

- **NVDA:** NVIDIA's own investor calendar. It held all 36 results dates since 2018 on the day they were filed with the SEC. The test
  assumes each was listed 28 days ahead, because old versions of the calendar aren't kept.
- **TSLA:** no source we trust. Tesla announces its dates on pages that refuse programs, as does Nasdaq's calendar. So the app
  takes the same weekday a year earlier, from SEC filings, and treats the nights within a day or so of it as risky. That caught all 6 results
  since July 2025 but only 24 of 42 from 2015 to June 2025, and it marks about 8 nights a year for nothing.
- Around that date, when results are due but the night isn't known, the app says so instead of calling the night usual. Filings
  alone gave that warning, or a stronger one, for 82 of 84 results nights from 2015 to June 2025. When a source can't be read, it says that too.

## Where this departs from the plan

The plan said that without proven timing, the simplest working rule should be offered at its stated cost. That is "always".
Two things were added after seeing the results, and both are choices rather than findings:

1. The app defaults to **risky nights**, and offers every night as a setting. Every night would cost some users more in a year
   than they have hedged.
2. It uses the forecast as a yes or no (riskiest fifth) instead of a sliding size, because it has to be a question a
   person can answer. This version was picked from the older data's results and then judged once.

The check that leaves a hedge to a person when the token is over 2% away from the stock came from one trade on 10 August 2026,
when the largest SPYx pool printed 11% too low exactly at the close. Without the check, that trade alone makes "always"
fail on pool prices.

## Weaknesses

- **Few bad nights.** Eighteen months hold about 18 "worst 5%" sessions per stock. That is why the intervals are wide.
- **Four well-known stocks, mostly in a rising market.** All did well in 2010 to 2025, and they were picked because Kamino
  lends them, not at random.
- **Costs are quotes, not fills,** from one afternoon, for $5,000. Larger hedges cost more: a $25,000 round trip was quoted
  at 18 to 63 hundredths of a percent.
- **Prices for SPYx and QQQx come from Kraken,** where few trade. Hedges trade on Solana, whose own prices only go back six
  months.
- **Collateral isn't in the cost.** A real hedge would lock up about 4 to 6 times its size in USDC.
- **Borrowing may not be available** when everyone wants it. Kamino's limits weren't modelled.
- **Tesla's results date is a guess** from last year's, so a change of habit can still make a results night look only "due".
- **The forecast is a range, not a limit.** On ordinary nights 69% to 81% of gaps were inside it, and up to 3% were over three times as
  large. After results only 13% were inside it, so the app shows the usual gap after results on those nights instead.
- **Tax** on hedges and any effect of the user trading during the day are left out.

## Run it again

```bash
cp .env.example .env     # only if you have no .env yet
npm run research:fetch   # about 30 minutes the first time, no account needed
npm run research         # about 90 seconds, writes research/results/
```

New prices are added on a second fetch, so numbers move slightly; those above use prices up to 24 December 2026.
`research/results/` holds the full output behind this page. The forecast and the costs are the app's own code
(`src/strategy/`), so what was tested is what runs.
