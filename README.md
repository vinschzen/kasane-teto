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
| `model` | holds the top-K symbols by an ML model's risk-adjusted 5-day forecast (edge filter on the raw forecast); keeps a holding while it stays inside `keepTop` |

Allocation presets (60/40, All Weather, Permanent Portfolio, Golden Butterfly, Three-fund, Rupiah-tilted global) are
`rebalance` strategies with 5% bands, built from ETFs the broker carries.

Benchmarks are `rebalance` strategies flagged `benchmark: true` with a huge drift threshold, so they buy once and hold.

## Models

`ml/predict.py` trains on ~3 years of daily candles from the broker feed. Features: 1/5/20/60/120-day returns,
20-day volatility and its 5/60 ratio, RSI(14), z-score vs 20-day mean, distance from 50/200-day averages,
20-day high-low range, asset class. Target: next-5-day log return scaled by volatility. Models:

- `ridge` — linear baseline.
- `gbm` — LightGBM gradient-boosted trees (Gu, Kelly & Xiu, *Review of Financial Studies* 2020, found trees and
  neural nets the strongest ML return predictors, driven by momentum, liquidity and volatility signals).

Each run of the trainer re-scores the models walk-forward over the last 12 months (monthly refit, embargoed) and
reports out-of-sample hit rate and rank IC with its t-stat (full trading days only). It also writes the day-by-day
out-of-sample forecasts (`--history-out`), which the dashboard backtest replays so ML strategies are never tested on
forecasts that saw the future. Model strategies rank by the risk-adjusted forecast (z), not the raw expected return,
so volatile assets don't win just by moving more.

`ml/foundation.py` runs five pre-trained time-series models zero-shot on the same data: **Kronos-small** (candlestick
foundation model, arXiv 2508.02739), **Chronos-2** and **Chronos-3 mini** (Amazon), **TimesFM 2.5** (Google) and
**Moirai 2.0** (Salesforce). Nothing is trained here; each forecast sees only prices up to its own date. They forecast on
the last full trading day of each week (CPU cost), and the trained models are re-scored on those same dates
(`cardWeekly`), so every model is compared on non-overlapping forecasts. Forecasts are incremental (db doc
`ml/foundation`) and merge into the replay history (held up to 10 days).

Two traps worth knowing: Chronos-3's pipeline turns on cross-learning by default, which lets a batch attend across its
members; with one symbol at several dates in a batch, later windows leak the earlier ones' future (it showed a rank IC
of 0.46, t = 9.5, before the fix). The adapter turns it off and never mixes dates in a batch. And with several models
tried, the page asks for t ≥ the Bonferroni bar, not 2.

## Luck check (overfitting)

`overfitReport()` takes a backtest run and computes the **probability of backtest overfitting** by combinatorially
symmetric cross-validation (Bailey, Borwein, López de Prado & Zhu, 2017; 12 blocks, 924 splits) and each strategy's
**deflated Sharpe ratio** (Bailey & López de Prado, 2014), counting strategies, saved edits, deletions and models as
trials. Shown in Strategies › Luck check and as a chip in the strategy table.

## HRP

`hrp()` is López de Prado's hierarchical risk parity (correlation distance, single or average linkage, quasi-diagonal
order, recursive bisection) with inverse-variance and equal weights for comparison; `hrpBacktest()` re-estimates
monthly on a trailing window. Discover › HRP draws the tree, weights, group totals and the clustered correlation matrix
for sector ETFs, baskets, themes or a basket's names.

## Backtests

`engine.backtest()` replays strategies one day at a time through the same `run()` the live runner uses: daily
closes, local SMA/EMA/RSI, fees from settings, IDX lots, constant USD/IDR. Results split into the earlier part and the
last 63 days so tuning on the past can be checked against a recent hold-out. CLI: `node engine/run.js backtest bt.json`.

Each strategy owns a capital sleeve valued in IDR. USD assets convert at the broker's USD→IDR rate.
IDX orders are whole lots of 100 shares; US is fractional to 4 dp; crypto to 8 dp.

## Asset keys

`us:SPY`, `idx:BBCA`, `cx:BTC`.

## Data

Config, strategies, books, fills, tickets, runs and equity snapshots live in the dashboard's private store,
not in this repo.

## Discover: themes and heat
`engine.js` holds four starter themes (`THEMES`: big tech/AI & chips, oil/gas & energy, up-and-coming growth, IDX beyond
blue chips), editable from the page. A scan (`scanThemes`, or `node engine/run.js scan <dir>`) ranks each theme's names
by **heat**: a within-theme z-score blending price momentum, distance from the 52-week high and activity (volume for
IDX/crypto, range for US) at 60%, Pluang news sentiment and buzz at 30%, the cloud run's web/social read at 10%, and
for IDX names **net foreign buying** at 15% (weights renormalise over the groups a name has data for). Foreign flow comes
from KSEI's monthly holdings by investor type (`kseiParse`, `flowFromKsei`, full coverage) plus daily foreign nets from
Indo Premier's public broker summary when reachable or the published top net-buy/net-sell lists (`runner/flow.js`,
`node engine/run.js flow`). Every scan row carries its full working (`x`: each signal's raw value and z-score, each
group's score, share and contribution), which Discover › Heat shows when a name is opened.
The morning cloud run scores Indonesian articles and searches the web for the top names (`runner/RUNNER.md`, step 3b).
`theme` strategies rotate into each theme's top names weekly; their backtests use the price part only, because news
scores have no history yet. `heatCheck` and `forwardCheck` test whether heat picked winners.

## Safety and realism
- **Fills** (`execPrice`): IDX orders cross one tick (fraksi harga) and respect the daily ARA/ARB limits by date
  (`idxLimits`); US and crypto pay half the spread plus slippage. Backtests fill at the next session's open and skip
  sessions locked at a limit.
- **Corporate actions** (`corpFromIdx`, `corpFromUs`, `applyCorp`): IDX dividends from Pluang's records are paid on the
  pay date to shares held at the cum date, net of tax; splits adjust positions; US dividends accrue at the trailing yield.
- **Guardrails** (`DEFAULT_RISK`): position cap, crypto cap, daily-loss stop on new buys, drawdown pause that needs a human
  resume, and a live kill switch.
- **Live book check** (`reconcile`) and **alerts** (`evalAlerts`), run by the page and by every cloud run.
