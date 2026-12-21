# kasane-teto

Personal multi-market dashboard: watches baskets of US ETFs, IDX stocks and crypto, runs a few rule-based
strategies against a paper book, and in live mode turns their decisions into order tickets for a human to place.
Nothing in here places orders.

```
engine/engine.js   strategy engine (browser + Node, no dependencies)
engine/run.js      CLI used by the scheduled runner: needs | market | run
engine/test.js     node engine/test.js
ml/predict.py      model trainer: features from daily OHLC, walk-forward test, latest forecasts
ml/test_predict.py synthetic check that the trainer finds a planted signal
web/index.html     dashboard page (served with engine.js beside it)
runner/RUNNER.md   instructions the scheduled cloud run follows
```

## Strategies

| type | what it does |
|---|---|
| `rebalance` | target weights per asset; trades back when one drifts past `driftPct` or idle cash exceeds it |
| `trend` | holds a symbol while price > fast MA > slow MA (Pluang's precomputed SMA/EMA), exits otherwise |
| `meanrev` | buys slices when RSI ≤ `buyBelow`; exits on RSI ≥ `sellAbove`, stop-loss or take-profit |
| `dca` | buys fixed IDR amounts once per day / week / month |
| `model` | holds the top-K symbols by an ML model's 5-day return forecast, if above a minimum edge |

Benchmarks are `rebalance` strategies flagged `benchmark: true` with a huge drift threshold, so they buy once and hold.

## Models

`ml/predict.py` trains on ~3 years of daily candles from the broker feed. Features: 1/5/20/60/120-day returns,
20-day volatility and its 5/60 ratio, RSI(14), z-score vs 20-day mean, distance from 50/200-day averages,
20-day high-low range, asset class. Target: next-5-day log return scaled by volatility. Models:

- `ridge` — linear baseline.
- `gbm` — LightGBM gradient-boosted trees (Gu, Kelly & Xiu, *Review of Financial Studies* 2020, found trees and
  neural nets the strongest ML return predictors, driven by momentum, liquidity and volatility signals).

Each run of the trainer re-scores the models walk-forward over the last 12 months (monthly refit, embargoed) and
reports out-of-sample hit rate, rank IC with its t-stat, and an indicative fee-free top-K paper return.

Time-series foundation models (Chronos-2, TimesFM 2.5, Moirai 2.0, Kronos) are listed but not run: their weights
are on huggingface.co, which the runner's network does not reach. Recent evaluations on financial returns
(e.g. arXiv 2511.18578, 2606.27100, 2611.12141) find little reliable zero-shot skill, so they would enter as paper
strategies on the same leaderboard, not as trusted signals.

Each strategy owns a capital sleeve valued in IDR. USD assets convert at the broker's USD→IDR rate.
IDX orders are whole lots of 100 shares; US is fractional to 4 dp; crypto to 8 dp.

## Asset keys

`us:SPY`, `idx:BBCA`, `cx:BTC`.

## Data

Config, strategies, books, fills, tickets, runs and equity snapshots live in the dashboard's private store,
not in this repo.
