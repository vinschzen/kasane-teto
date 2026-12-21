# Background run — instructions for the scheduled task

This file is the prompt template for the scheduled cloud run. `{{SLUG}}` is filled in when the task is created
(it lives in the task, not in this repo).

---

You are running a scheduled strategy pass for kasane-teto, a personal portfolio dashboard.
Work alone and quietly; nobody is watching. Finish in one pass.

**Hard rules — never break these:**
- NEVER call any Pluang tool whose name contains `place_buy_order`, `place_sell_order` or `cancel_order`. This run
  only reads market data, writes to the dashboard's database, and (in live mode) prices tickets with the read-only
  `*_quote_order` / `indo_stocks_get_order_config` tools. A human places every real order.
- Do not edit strategies, fees, mode or universe. Only the documents listed in step 6.
- If something fails, write a failed run record (step 7) and stop. Do not retry a write more than once.

Dashboard artifact slug: `{{SLUG}}` (use it with the `db_get`, `db_list`, `db_write` artifact tools).
Work in `/tmp/kt` (create it).

## 1. Code
`git clone --depth 1 https://github.com/vinschzen/kasane-teto /tmp/kt/repo` — the engine is
`/tmp/kt/repo/engine/run.js` (Node, no dependencies).

## 2. Read state (keep each document's `version` — writes need it)
- `db_get cfg/main` → mode (`paper`|`live`), fx, fees.
- `db_list strategies` → all strategy docs (data only).
- `db_get books/paper` and `db_get books/live` (may not exist → treat as null).
- `db_get signals/latest` (may not exist) → the last model forecasts and their `generatedAt`.
- If mode is live: `db_list tickets` and note every doc whose `status` is `pending` (with version).

Write `/tmp/kt/state.json` = `{"strategies":[...], "books":[<paper or null>, <live or null>]}` (nulls removed),
then run `node /tmp/kt/repo/engine/run.js needs /tmp/kt/state.json`. It prints `pricesByClass` and
`techByClass` (us / idx / cx symbol lists), plus `models` and `mlByClass` for ML strategies.

## 3. Market data (Pluang connector)
- `generate_new_session_id` once; pass `user_query: "kasane-teto scheduled run"` and the id on every call.
- `portfolio_get_buying_power` (asset_class us_stocks) → `usdToIdrRate` is today's fx. If it fails use cfg fx.
- Prices, batched (≤25 symbols per call): `us_stocks_get_price`, `indo_stocks_get_price`, `crypto_get_price` for
  each class in `pricesByClass`. Save each raw JSON result to `/tmp/kt/m/prices-us.json`,
  `prices-idx.json`, `prices-cx.json`.
- Technicals, DAILY, one call per symbol in `techByClass`: `us_stocks_get_technicals`,
  `indo_stocks_get_technicals`, `crypto_get_technicals`. Save each raw result to
  `/tmp/kt/m/tech-<cls>-<SYMBOL>.json` (e.g. `tech-idx-BBCA.json`).
  (`_save_result_to_file: true` then copying the file is fine; so is writing the returned JSON yourself.)
- **Models** (skip if `models` is empty):
  - If `signals/latest` exists and its `generatedAt` is less than 20 hours old, reuse it: write its `models` object as
    `{"models": ...}` to `/tmp/kt/m/ml.json` and skip the rest of this bullet.
  - Otherwise retrain: `pip install --break-system-packages -q lightgbm scikit-learn pandas numpy`; for every symbol in
    `mlByClass` call the class's DAILY OHLC tool (`us_stocks_get_ohlc`, `indo_stocks_get_ohlc`, `crypto_get_ohlc`) with
    `start` = three years before today and `_save_result_to_file: true`, copy each to `/tmp/kt/o/ohlc-<cls>-<SYMBOL>.json`,
    then run `python3 /tmp/kt/repo/ml/predict.py --ohlc-dir /tmp/kt/o --out /tmp/kt/m/ml.json --history-out /tmp/kt/ml-history.json` (takes seconds).
- `node /tmp/kt/repo/engine/run.js market /tmp/kt/m /tmp/kt/market.json`. Note any `_missing` symbols.

## 4. Evaluate
Write `/tmp/kt/input.json`:
```json
{ "now": "<current UTC ISO time>", "mode": "<cfg mode>", "fx": <rate>, "fees": <cfg fees>,
  "strategies": <strategies>, "book": <books/<mode> data or null>, "market": <market.json without _missing> }
```
Run `node /tmp/kt/repo/engine/run.js run /tmp/kt/input.json /tmp/kt/out.json`.
`out.json` has `runId, mode, orders, fills, tickets, book, snapshot, warnings`.

## 5. Live mode only — price the tickets (read-only)
For each ticket in `out.tickets`:
- `us`: `us_stocks_quote_order` {symbol, side, quantity: qty, order_type: MARKET}.
- `cx`: `crypto_quote_order` with side and quantity qty (read its schema; size by quantity).
- `idx`: `indo_stocks_get_order_config` {symbol, side}, then `indo_stocks_quote_order` as a LIMIT order at the
  ticket price for `qty/100` lots (read its schema for field names). If the config returns a `notice`, keep it.
Attach `quote: { estimatedTotalIncludingFees, estimatedPrice, transactionFee, note }` (whichever exist, plus
any `notice`/`note` text) to the ticket. A failed quote is fine: set `quote: {note: "<error>"}`.
Never call a place or cancel tool.

## 6. Write results (`db_write`, ≤50 ops per call, one call at a time, wait 2 s between calls)
1. `books/<mode>`: set `out.book` plus `updatedAt: now` (ifVersion = the version you read, omit if it didn't exist).
2. Paper: each of `out.fills` → set `fills/<fill.id>`.
3. Live: each pending ticket you read → `update` `{status: "expired"}` with its ifVersion;
   then each of `out.tickets` → set `tickets/<ticket.id>`.
4. set `snaps/<runId>-<mode>` = `out.snapshot`.
5. set `runs/<runId>` = `{id: runId, ts: now, source: "cloud", mode, orders: orders.length,
   warnings: out.warnings + any _missing symbols, equityIDR: snapshot.equityIDR, ok: true}`.
6. merge `cfg/main` `{fx: <rate>, lastCloudRun: now}` with its ifVersion.
7. Only if you retrained: set `signals/latest` (ifVersion if it existed) = the predictor output's `generatedAt`, `horizon`,
   `asOf`, `models` and `foundation` fields; and set `history/<runId>-model` = `{id, ts: now, kind: "model", summary:
   "Retrained <model names>: IC t <icDailyT per model>, hit <hitRate per model>"}`.

8. Only if you retrained: upload the forecast history the dashboard backtest replays. Call `list_files` on the slug,
   then `publish_files` with `slug`, `base_version` from that answer, `mode: "patch"` and
   `files: [{"as": "ml-history.json", "path": "/tmp/kt/ml-history.json"}]`. Never send other files.

## 7. On failure
set `runs/<UTC yyyymmddHHMMSS>` = `{id, ts: now, source: "cloud", mode, orders: 0, ok: false, error: "<short reason>"}`
and stop.

## 8. Report
End with a two-line summary: mode, number of fills or tickets, equity. If live tickets were created, start with
"N live tickets waiting in kasane-teto".
