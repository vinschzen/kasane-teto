# kasane-teto

Personal multi-market dashboard: watches baskets of US ETFs, IDX stocks and crypto, runs a few rule-based
strategies against a paper book, and in live mode turns their decisions into order tickets for a human to place.
Nothing in here places orders.

```
engine/engine.js   strategy engine (browser + Node, no dependencies)
engine/run.js      CLI used by the scheduled runner: needs | market | run
engine/test.js     node engine/test.js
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

Each strategy owns a capital sleeve valued in IDR. USD assets convert at the broker's USD→IDR rate.
IDX orders are whole lots of 100 shares; US is fractional to 4 dp; crypto to 8 dp.

## Asset keys

`us:SPY`, `idx:BBCA`, `cx:BTC`.

## Data

Config, strategies, books, fills, tickets, runs and equity snapshots live in the dashboard's private store,
not in this repo.
