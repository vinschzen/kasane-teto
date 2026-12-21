#!/usr/bin/env python3
"""
kasane-teto model trainer / predictor.

    python3 ml/predict.py --ohlc-dir DIR --out ml.json [--horizon 5] [--test-months 12]

DIR holds raw Pluang OHLC payloads named ohlc-<cls>-<SYMBOL>.json (cls = us | idx | cx), daily candles.

What it does
  1. Builds per-bar features from price history only (momentum, volatility, trend distance, RSI, range).
  2. Target = forward `horizon`-bar log return, scaled by recent volatility so assets pool together.
  3. Walk-forward test: refit monthly on all data before each month (with an embargo), predict that month.
     Reports out-of-sample hit rate, rank IC and a simple top-K long-only paper result vs equal weight.
  4. Refits on everything and predicts the latest bar of every symbol.

Models
  ridge  linear baseline (scikit-learn Ridge on standardised features)
  gbm    gradient-boosted trees (LightGBM; falls back to scikit-learn HistGradientBoosting)
  Foundation models (Chronos-2, TimesFM 2.5, Moirai 2.0, Kronos) are listed with their status; their
  weights live on huggingface.co, which this environment cannot reach unless the owner allows it.

Nothing here trades. Output is predictions + model cards for the dashboard.
"""
import argparse, glob, json, math, os, re, sys, time, urllib.request
from datetime import datetime, timezone

import numpy as np
import pandas as pd

FEATURES = ["r1", "r5", "r20", "r60", "r120", "vol20", "vol_ratio", "rsi14", "z20",
            "d_sma50", "d_sma200", "range20", "is_us", "is_idx", "is_cx"]

FOUNDATION = [
    {"id": "chronos2", "name": "Chronos-2", "org": "Amazon", "year": 2025, "ref": "arXiv:2510.15821",
     "pip": "chronos-forecasting", "hf": "amazon/chronos-2"},
    {"id": "timesfm25", "name": "TimesFM 2.5", "org": "Google", "year": 2025, "ref": "Das et al., ICML 2024 (2.5 checkpoint)",
     "pip": "timesfm", "hf": "google/timesfm-2.5-200m-pytorch"},
    {"id": "moirai2", "name": "Moirai 2.0", "org": "Salesforce", "year": 2025, "ref": "arXiv:2511.11698",
     "pip": "uni2ts", "hf": "Salesforce/moirai-2.0-R-small"},
    {"id": "kronos", "name": "Kronos", "org": "Tsinghua University", "year": 2025, "ref": "AAAI 2026, arXiv:2508.02739",
     "pip": "(GitHub: shiyu-coder/Kronos)", "hf": "NeoQuasar/Kronos-small"},
]


# ---------------------------------------------------------------- data
def unwrap(o):
    if isinstance(o, dict) and isinstance(o.get("content"), list):
        t = next((c for c in o["content"] if c.get("type") == "text"), None)
        if t:
            return unwrap(json.loads(t["text"]))
    return o


def load(dirpath):
    frames = []
    for f in sorted(glob.glob(os.path.join(dirpath, "ohlc-*.json"))):
        m = re.match(r"ohlc-(us|idx|cx)-(.+)\.json$", os.path.basename(f))
        if not m:
            continue
        cls, sym = m.groups()
        p = unwrap(json.load(open(f)))
        rows = p.get("data") or []
        if len(rows) < 150:
            print(f"skip {cls}:{sym}: only {len(rows)} candles", file=sys.stderr)
            continue
        df = pd.DataFrame(rows)
        df["date"] = pd.to_datetime(df["st"], utc=True).dt.tz_convert("Asia/Jakarta").dt.normalize().dt.tz_localize(None)
        df = df.sort_values("date").drop_duplicates("date", keep="last")
        df = df[(df["c"] > 0)].reset_index(drop=True)
        df["key"], df["cls"] = f"{cls}:{sym}", cls
        frames.append(df[["date", "key", "cls", "o", "h", "l", "c"]])
    if not frames:
        sys.exit("no OHLC files found")
    return frames


def features(df, h):
    c = df["c"].astype(float)
    lr = np.log(c).diff()
    out = pd.DataFrame({"date": df["date"], "key": df["key"], "cls": df["cls"], "close": c})
    for n in (1, 5, 20, 60, 120):
        out[f"r{n}"] = np.log(c / c.shift(n))
    out["vol20"] = lr.rolling(20).std()
    out["vol_ratio"] = lr.rolling(5).std() / lr.rolling(60).std()
    up, dn = lr.clip(lower=0), -lr.clip(upper=0)
    rs = up.ewm(alpha=1 / 14, adjust=False).mean() / dn.ewm(alpha=1 / 14, adjust=False).mean()
    out["rsi14"] = 100 - 100 / (1 + rs)
    sma20, sd20 = c.rolling(20).mean(), c.rolling(20).std()
    out["z20"] = (c - sma20) / sd20
    out["d_sma50"] = c / c.rolling(50).mean() - 1
    out["d_sma200"] = c / c.rolling(200, min_periods=120).mean() - 1
    out["range20"] = ((df["h"] - df["l"]) / c).rolling(20).mean()
    for k in ("us", "idx", "cx"):
        out[f"is_{k}"] = float(df["cls"].iloc[0] == k)
    out["fwd"] = np.log(c.shift(-h) / c)            # target, unknown for the last h bars
    out["fwd1"] = np.log(c.shift(-1) / c)           # next-bar return for the paper test
    scale = out["vol20"] * math.sqrt(h)
    out["y"] = out["fwd"] / scale
    out["scale"] = scale
    return out


# ---------------------------------------------------------------- models
def make(name):
    if name == "ridge":
        from sklearn.linear_model import Ridge
        from sklearn.pipeline import make_pipeline
        from sklearn.preprocessing import StandardScaler
        return make_pipeline(StandardScaler(), Ridge(alpha=10.0)), "scikit-learn Ridge(alpha=10)"
    if name == "gbm":
        try:
            import lightgbm as lgb
            return lgb.LGBMRegressor(n_estimators=300, learning_rate=0.03, num_leaves=15, min_child_samples=60,
                                     subsample=0.8, subsample_freq=1, colsample_bytree=0.8, reg_lambda=1.0,
                                     random_state=7, verbose=-1), f"LightGBM {lgb.__version__}"
        except ImportError:
            from sklearn.ensemble import HistGradientBoostingRegressor
            return HistGradientBoostingRegressor(max_iter=300, learning_rate=0.03, max_leaf_nodes=15,
                                                 min_samples_leaf=60, l2_regularization=1.0,
                                                 random_state=7), "scikit-learn HistGradientBoosting"
    raise ValueError(name)


def spearman(a, b):
    if len(a) < 3:
        return np.nan
    return pd.Series(a).rank().corr(pd.Series(b).rank())


def walk_forward(data, name, h, months, top_k):
    """Monthly expanding-window refit over the last `months` months. Returns OOS predictions + card."""
    last = data["date"].max()
    starts = pd.date_range(end=last, periods=months + 1, freq="MS")[-months:]
    preds = []
    for i, s in enumerate(starts):
        e = starts[i + 1] if i + 1 < len(starts) else last + pd.Timedelta(days=1)
        embargo = s - pd.Timedelta(days=int(h * 1.6) + 2)  # target windows must close before the test month
        tr = data[(data["date"] < embargo) & data["y"].notna()]
        te = data[(data["date"] >= s) & (data["date"] < e)]
        if len(tr) < 500 or te.empty:
            continue
        m, _ = make(name)
        m.fit(tr[FEATURES].values, tr["y"].clip(-4, 4).values)
        p = te[["date", "key", "fwd", "fwd1", "scale"]].copy()
        p["pred"] = m.predict(te[FEATURES].values) * te["scale"].values
        preds.append(p)
    if not preds:
        return None
    oos = pd.concat(preds)
    ev = oos.dropna(subset=["fwd"])
    hit = float((np.sign(ev["pred"]) == np.sign(ev["fwd"])).mean())
    base_hit = float((ev["fwd"] > 0).mean())
    ic_pooled = float(spearman(ev["pred"].values, ev["fwd"].values))
    daily_ic = ev.groupby("date").apply(lambda g: spearman(g["pred"].values, g["fwd"].values), include_groups=False).dropna()
    # paper test: each day hold equal-weight top-K with positive prediction, earn next-bar return; no costs
    pt = oos.dropna(subset=["fwd1"])
    strat, bench = [], []
    for _, g in pt.groupby("date"):
        sel = g[g["pred"] > 0].nlargest(top_k, "pred")
        strat.append(float(np.expm1(sel["fwd1"]).mean()) if len(sel) else 0.0)
        bench.append(float(np.expm1(g["fwd1"]).mean()))
    strat, bench = np.array(strat), np.array(bench)
    ann = lambda r: float((1 + r).prod() ** (252 / max(len(r), 1)) - 1)
    shp = lambda r: float(r.mean() / r.std() * math.sqrt(252)) if r.std() > 0 else None
    return {
        "testFrom": str(starts[0].date()), "testTo": str(last.date()), "obs": int(len(ev)),
        "hitRate": round(hit, 4), "baseUpRate": round(base_hit, 4),
        "icPooled": round(ic_pooled, 4), "icDailyMean": round(float(daily_ic.mean()), 4) if len(daily_ic) else None,
        "icDailyT": round(float(daily_ic.mean() / daily_ic.std() * math.sqrt(len(daily_ic))), 2) if len(daily_ic) > 5 else None,
        "paperTopK": top_k, "paperAnnReturn": round(ann(strat), 4), "paperSharpe": shp(strat) and round(shp(strat), 2),
        "eqWeightAnnReturn": round(ann(bench), 4), "eqWeightSharpe": shp(bench) and round(shp(bench), 2),
        "paperNote": "Daily re-pick of top-K positive predictions, next-bar returns, no fees or spread. Indicative only.",
    }


def foundation_status():
    try:
        urllib.request.urlopen("https://huggingface.co/api/models/amazon/chronos-2", timeout=6)
        reach = True
    except Exception:
        reach = False
    out = []
    for f in FOUNDATION:
        out.append({**f, "status": "weights reachable — adapter not enabled yet" if reach else "blocked: huggingface.co not reachable from the runner"})
    return out


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ohlc-dir", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--horizon", type=int, default=5)
    ap.add_argument("--test-months", type=int, default=12)
    ap.add_argument("--top-k", type=int, default=3)
    ap.add_argument("--models", default="ridge,gbm")
    a = ap.parse_args()
    t0 = time.time()
    data = pd.concat([features(df, a.horizon) for df in load(a.ohlc_dir)], ignore_index=True)
    data = data.replace([np.inf, -np.inf], np.nan).dropna(subset=[f for f in FEATURES if f != "d_sma200"])
    data["d_sma200"] = data["d_sma200"].fillna(0)
    latest = data.sort_values("date").groupby("key").tail(1)
    result = {"generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"), "horizon": a.horizon,
              "features": FEATURES, "keys": sorted(latest["key"].tolist()),
              "asOf": {r.key: str(r.date.date()) for r in latest.itertuples()}, "models": {},
              "foundation": foundation_status()}
    for name in a.models.split(","):
        card = walk_forward(data, name, a.horizon, a.test_months, a.top_k)
        m, desc = make(name)
        tr = data[data["y"].notna()]
        m.fit(tr[FEATURES].values, tr["y"].clip(-4, 4).values)
        yhat = m.predict(latest[FEATURES].values)
        preds = {}
        for (r, y) in zip(latest.itertuples(), yhat):
            preds[r.key] = {"pred": round(float(y * r.scale), 6), "z": round(float(y), 4)}
        result["models"][name] = {"desc": desc, "trainedRows": int(len(tr)), "trainedTo": str(tr["date"].max().date()),
                                  "card": card, "preds": preds}
    result["seconds"] = round(time.time() - t0, 1)
    json.dump(result, open(a.out, "w"), indent=1)
    print(json.dumps({k: (v if k != "models" else {n: {"card": m["card"], "n": len(m["preds"])} for n, m in v.items()})
                      for k, v in result.items() if k not in ("asOf", "foundation", "keys", "features")}, indent=1))


if __name__ == "__main__":
    main()
