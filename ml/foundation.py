#!/usr/bin/env python3
"""
kasane-teto foundation models: zero-shot forecasts scored on the same test as ridge / gbm.

    python3 ml/foundation.py --ohlc-dir DIR --ml ml.json --out ml.json \
        [--prev fm-prev.json] [--state-out fm-state.json] [--history ml-history.json --history-out ml-history.json] \
        [--models chronos2,chronos3,timesfm25,moirai2,kronos] [--kronos-dir DIR] [--every 5] [--test-months 12]

Run after ml/predict.py. Foundation models are never trained here: each forecast only sees the prices
up to its own date (context window), so every forecast is out of sample by construction. Because they are
slow on a CPU they forecast every `every`-th full trading day (weekly by default) instead of daily.

  chronos2   Amazon Chronos-2 (120M)          pip chronos-forecasting>=3
  chronos3   Amazon Chronos-3 mini (46M)      pip chronos-forecasting>=3
  timesfm25  Google TimesFM 2.5 (200M)        pip timesfm (--no-deps) einshape
  moirai2    Salesforce Moirai 2.0 small      pip uni2ts (--no-deps) lightning gluonts jaxtyping hydra-core
  kronos     Kronos-small (24.7M), trained on candlesticks from 45 exchanges; code from GitHub shiyu-coder/Kronos

Incremental: --prev holds earlier forecasts (from db doc ml/foundation); only missing dates are computed.
Output: adds models[<id>] cards + live forecasts to ml.json, merges the forecast history for the dashboard replay,
and writes the state (all foundation forecasts) to --state-out. Nothing here trades.
"""
import argparse, json, math, os, sys, time
from datetime import datetime, timezone

import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from predict import load, features, spearman  # noqa: E402

H_DEFAULT = 5
SPECS = {
    "chronos2": {"name": "Chronos-2", "org": "Amazon", "year": 2025, "ref": "arXiv:2510.15821", "hf": "amazon/chronos-2", "ctx": 512, "released": "2025-10"},
    "chronos3": {"name": "Chronos-3 mini", "org": "Amazon", "year": 2026, "ref": "chronos-forecasting 3.0 (Nov 2026)", "hf": "amazon/chronos-3-mini", "ctx": 512, "released": "2026-11", "cutoff": "2025-01-15"},
    "timesfm25": {"name": "TimesFM 2.5", "org": "Google", "year": 2025, "ref": "Das et al., ICML 2024 (2.5 checkpoint)", "hf": "google/timesfm-2.5-200m-pytorch", "ctx": 512, "released": "2025-09"},
    "moirai2": {"name": "Moirai 2.0", "org": "Salesforce", "year": 2025, "ref": "arXiv:2511.11698", "hf": "Salesforce/moirai-2.0-R-small", "ctx": 512, "released": "2025-08"},
    "kronos": {"name": "Kronos", "org": "Tsinghua University", "year": 2025, "ref": "AAAI 2026, arXiv:2508.02739", "hf": "NeoQuasar/Kronos-small", "ctx": 256, "released": "2025-08"},
}


# ---------------------------------------------------------------- model adapters
# Each returns fn(batch) -> np.array of forecast closes `h` bars ahead (median / mean of samples).
# batch item: {"close": np.array, "o","h","l": np.array, "dates": DatetimeIndex, "cx": bool}
def adapter(mid, h, kronos_dir):
    import torch
    torch.set_num_threads(max(1, os.cpu_count() or 1))
    if mid in ("chronos2", "chronos3"):
        from chronos import BaseChronosPipeline
        p = BaseChronosPipeline.from_pretrained(SPECS[mid]["hf"], device_map="cpu")

        def run(batch):
            x = [torch.tensor(b["close"], dtype=torch.float32) for b in batch]
            # cross_learning lets the model attend across the batch. Chronos-3 turns it on by default, and with
            # one symbol at several dates in a batch the later windows hold the earlier ones' future: a leak.
            q, _ = p.predict_quantiles(x, prediction_length=h, quantile_levels=[0.5], cross_learning=False)
            return np.array([float(t[0, h - 1, 0]) for t in q])
        return run, 64
    if mid == "timesfm25":
        import timesfm
        torch.set_float32_matmul_precision("high")
        m = timesfm.TimesFM_2p5_200M_torch.from_pretrained(SPECS[mid]["hf"])
        m.compile(timesfm.ForecastConfig(max_context=SPECS[mid]["ctx"], max_horizon=16, normalize_inputs=True,
                                         use_continuous_quantile_head=True, fix_quantile_crossing=True))

        def run(batch):
            pf, _ = m.forecast(horizon=h, inputs=[b["close"].astype(float) for b in batch])
            return np.asarray(pf)[:, h - 1]
        return run, 64
    if mid == "moirai2":
        from uni2ts.model.moirai2 import Moirai2Forecast, Moirai2Module
        mod = Moirai2Module.from_pretrained(SPECS[mid]["hf"])
        f = Moirai2Forecast(module=mod, prediction_length=h, context_length=SPECS[mid]["ctx"], target_dim=1,
                            feat_dynamic_real_dim=0, past_feat_dynamic_real_dim=0)

        def run(batch):
            out = f.predict(past_target=[b["close"].astype(float) for b in batch])   # (B, quantiles, h)
            return np.asarray(out)[:, out.shape[1] // 2, h - 1]
        return run, 64
    if mid == "kronos":
        if not kronos_dir:
            raise RuntimeError("--kronos-dir not given (git clone https://github.com/shiyu-coder/Kronos)")
        sys.path.insert(0, kronos_dir)
        from model import Kronos, KronosTokenizer, KronosPredictor
        pr = KronosPredictor(Kronos.from_pretrained("NeoQuasar/Kronos-small"),
                             KronosTokenizer.from_pretrained("NeoQuasar/Kronos-Tokenizer-base"), device="cpu", max_context=512)

        def run(batch):
            torch.manual_seed(7)
            dfs, xs, ys = [], [], []
            for b in batch:
                dfs.append(pd.DataFrame({"open": b["o"], "high": b["h"], "low": b["l"], "close": b["close"]}))
                xs.append(pd.Series(b["dates"]).reset_index(drop=True))
                nxt = pd.date_range(b["dates"][-1] + pd.Timedelta(days=1), periods=h, freq="D" if b["cx"] else "B")
                ys.append(pd.Series(nxt))
            out = pr.predict_batch(dfs, xs, ys, pred_len=h, T=1.0, top_p=0.9, sample_count=2, verbose=False)
            return np.array([float(o["close"].iloc[h - 1]) for o in out])
        return run, 32
    raise ValueError(mid)


# ---------------------------------------------------------------- schedule
def schedule(data, every, months):
    """The last full trading day (>= 60% of symbols trading) of each completed week in the last `months` months.
    Weekly anchors keep the schedule stable from run to run, so new dates only ever append."""
    last = data["date"].max()
    start = (last - pd.DateOffset(months=months)).normalize()
    n = data["key"].nunique()
    cnt = data[data["date"] >= start].groupby("date")["key"].nunique()
    full = pd.Series(sorted(cnt[cnt >= max(3, 0.6 * n)].index))
    wk = full.dt.to_period("W-SUN")
    picks = full.groupby(wk).max()
    cur = last.to_period("W-SUN")
    return sorted(d for p, d in picks.items() if p < cur)


def contexts(raw, keys_dates, ctx):
    """raw: {key: df(date,o,h,l,c,cls)}; keys_dates: [(key, date)] -> list of batch items with exactly ctx bars."""
    items = []
    for k, d in keys_dates:
        df = raw[k]
        j = int(np.searchsorted(df["date"].values, np.datetime64(d), side="right"))
        if j < ctx or df["date"].iloc[j - 1] != d:
            continue
        s = df.iloc[j - ctx:j]
        items.append({"key": k, "date": d, "close": s["c"].values.astype(float), "o": s["o"].values.astype(float),
                      "h": s["h"].values.astype(float), "l": s["l"].values.astype(float),
                      "dates": pd.DatetimeIndex(s["date"].values), "cx": s["cls"].iloc[0] == "cx"})
    return items


def card_from(z, data, h, every, label):
    """z: DataFrame(date, key, z). Scores against realised forward returns from `data`."""
    ev = z.merge(data[["date", "key", "fwd", "scale"]], on=["date", "key"], how="left").dropna(subset=["fwd", "z"])
    if len(ev) < 30:
        return None
    ev["pred"] = ev["z"] * ev["scale"]
    full = max(3, int(0.6 * ev["key"].nunique()))
    dic = ev.groupby("date").filter(lambda g: len(g) >= full).groupby("date").apply(
        lambda g: spearman(g["pred"].values, g["fwd"].values), include_groups=False).dropna()
    # forecasts overlap by h-every bars; with every >= h they don't, so the t-value needs no overlap correction
    return {"testFrom": str(ev["date"].min().date()), "testTo": str(ev["date"].max().date()), "obs": int(len(ev)),
            "hitRate": round(float((np.sign(ev["pred"]) == np.sign(ev["fwd"])).mean()), 4),
            "baseUpRate": round(float((ev["fwd"] > 0).mean()), 4),
            "icPooled": round(float(spearman(ev["pred"].values, ev["fwd"].values)), 4),
            "icDailyMean": round(float(dic.mean()), 4) if len(dic) else None,
            "icDailyT": round(float(dic.mean() / dic.std() * math.sqrt(len(dic))), 2) if len(dic) > 5 and dic.std() > 0 else None,
            "dates": int(len(dic)), "every": every, "note": label}


# State is stored compactly per model: {"dates": [...], "keys": [...], "z": [[z per key] per date]} (null = none).
def pack(rows):
    dates = sorted({r[0] for r in rows}); keys = sorted({r[1] for r in rows})
    di = {d: i for i, d in enumerate(dates)}; ki = {k: j for j, k in enumerate(keys)}
    z = [[None] * len(keys) for _ in dates]
    for d, k, v in rows:
        z[di[d]][ki[k]] = v
    return {"dates": dates, "keys": keys, "z": z}


def rows_of(m):
    if not m:
        return {}
    if "rows" in m:                       # older format
        return {(r[0], r[1]): r[2] for r in m["rows"]}
    out = {}
    for i, d in enumerate(m.get("dates", [])):
        for j, k in enumerate(m.get("keys", [])):
            v = m["z"][i][j]
            if v is not None:
                out[(d, k)] = v
    return out


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ohlc-dir", required=True)
    ap.add_argument("--ml", required=True, help="ml.json from predict.py")
    ap.add_argument("--out", required=True)
    ap.add_argument("--prev", help="previous foundation state (forecasts) to extend")
    ap.add_argument("--state-out")
    ap.add_argument("--history", help="ml-history.json from predict.py (to merge into)")
    ap.add_argument("--history-out")
    ap.add_argument("--models", default="chronos2,chronos3,timesfm25,moirai2,kronos")
    ap.add_argument("--kronos-dir")
    ap.add_argument("--every", type=int, default=5)
    ap.add_argument("--test-months", type=int, default=12)
    ap.add_argument("--max-new-dates", type=int, default=60, help="cap on backfilled dates per model per run")
    a = ap.parse_args()
    t0 = time.time()
    ml = json.load(open(a.ml))
    h = int(ml.get("horizon") or H_DEFAULT)
    frames = load(a.ohlc_dir)
    raw = {f["key"].iloc[0]: f.reset_index(drop=True) for f in frames}
    data = pd.concat([features(df, h) for df in frames], ignore_index=True).replace([np.inf, -np.inf], np.nan)
    data = data.dropna(subset=["scale"])
    sched = schedule(data, a.every, a.test_months)
    latest = data.sort_values("date").groupby("key").tail(1)
    prev = json.load(open(a.prev)) if a.prev and os.path.exists(a.prev) else {}
    state = {"every": a.every, "horizon": h, "models": {}}
    wk = {}
    ml.setdefault("models", {})
    status = {}
    for mid in [m for m in a.models.split(",") if m]:
        spec = SPECS[mid]
        old = (prev.get("models") or {}).get(mid) or {}
        have = rows_of(old)                                               # (date, key) -> z
        todo = [(k, pd.Timestamp(d)) for d in sched for k in raw if (str(pd.Timestamp(d).date()), k) not in have]
        todo_dates = sorted({d for _, d in todo})[-a.max_new_dates:]
        todo = [(k, d) for k, d in todo if d in set(todo_dates)]
        t1 = time.time()
        try:
            run, bs = adapter(mid, h, a.kronos_dir)
        except Exception as e:  # missing package / weights: keep old rows, report status
            status[mid] = f"not run: {type(e).__name__}: {str(e)[:160]}"
            print(f"{mid}: {status[mid]}", file=sys.stderr)
            if old:
                state["models"][mid] = old
            continue
        scale = data.set_index(["date", "key"])["scale"]

        def forecast(pairs):
            items = contexts(raw, pairs, spec["ctx"])
            # batches never mix dates: nothing in a batch may come from after another item's forecast date
            chunks, cur = [], []
            for it in sorted(items, key=lambda x: (x["date"], x["key"])):
                if cur and (len(cur) >= bs or cur[-1]["date"] != it["date"]):
                    chunks.append(cur); cur = []
                cur.append(it)
            if cur:
                chunks.append(cur)
            out = []
            for chunk in chunks:
                yhat = run(chunk)
                for it, y in zip(chunk, yhat):
                    if not (y > 0 and np.isfinite(y)):
                        continue
                    pred = math.log(y / it["close"][-1])
                    sc = scale.get((it["date"], it["key"]))
                    if sc and np.isfinite(sc) and sc > 0:
                        out.append((str(it["date"].date()), it["key"], round(pred / sc, 5), round(pred, 6)))
            return out
        new = forecast(todo)
        for d, k, z, _ in new:
            have[(d, k)] = z
        live = forecast([(r.key, r.date) for r in latest.itertuples()])
        rows = sorted([[d, k, z] for (d, k), z in have.items() if d >= str(sched[0].date())])
        state["models"][mid] = {**pack(rows), "updated": datetime.now(timezone.utc).isoformat(timespec="seconds")}
        zdf = pd.DataFrame(rows, columns=["date", "key", "z"])
        zdf["date"] = pd.to_datetime(zdf["date"])
        wk[mid] = zdf
        card = card_from(zdf, data, h, a.every, "Zero-shot: the model never trains on this data; each forecast sees only prices up to its own date. "
                         "Scored on the last full trading day of each week.")
        if card:
            tw = str(sched[0].date())
            if spec.get("cutoff"):
                card["pretrainNote"] = (f"Training data ends {spec['cutoff']}, before the test window." if spec["cutoff"] < tw
                                        else f"Training data runs to {spec['cutoff']}, into the test window: scores may be flattered.")
            else:
                card["pretrainNote"] = (f"Released {spec['released']}, after part of the test window: its pre-training data may overlap the test period."
                                        if spec["released"] > tw[:7] else f"Released {spec['released']}, before the test window.")
        ml["models"][mid] = {"desc": f"{spec['org']} {spec['name']} · zero-shot · {spec['hf']}", "family": "foundation",
                             "ref": spec["ref"], "trainedRows": 0, "trainedTo": spec["released"], "card": card,
                             "preds": {k: {"pred": p, "z": z} for _, k, z, p in live}, "seconds": round(time.time() - t1, 1),
                             "newForecasts": len(new)}
        status[mid] = "ok"
        print(f"{mid}: {len(new)} new forecasts, {len(live)} live, {time.time() - t1:.0f}s; card {json.dumps(card and {x: card[x] for x in ('icDailyMean', 'icDailyT', 'hitRate', 'dates')})}", file=sys.stderr)
    # the trained models scored on the same weekly dates, for a like-for-like comparison
    hist = json.load(open(a.history)) if a.history and os.path.exists(a.history) else ml.get("history")
    if hist:
        sdates = {str(d.date()) for d in sched}
        for name, byKey in hist.get("models", {}).items():
            if name in SPECS or name not in ml["models"]:
                continue
            rows = [(pd.Timestamp(d), k, v) for k, arr in byKey.items() for d, v in zip(hist["dates"], arr) if v is not None and d in sdates]
            if rows:
                c = card_from(pd.DataFrame(rows, columns=["date", "key", "z"]), data, h, a.every, "same dates as the foundation models")
                if c:
                    ml["models"][name]["cardWeekly"] = c
        # merge foundation forecasts into the replay history (sparse: weekly values, the replay holds each for up to 10 days)
        dates = sorted(set(hist["dates"]) | {d for m in state["models"].values() for (d, _k) in rows_of(m)})
        pos = {d: i for i, d in enumerate(dates)}
        models = {}
        for name, byKey in hist.get("models", {}).items():
            if name in SPECS:
                continue
            models[name] = {k: [None] * len(dates) for k in byKey}
            for k, arr in byKey.items():
                for d, v in zip(hist["dates"], arr):
                    models[name][k][pos[d]] = v
        for mid, m in state["models"].items():
            mm = models.setdefault(mid, {})
            for (d, k), z in rows_of(m).items():
                mm.setdefault(k, [None] * len(dates))[pos[d]] = z
        hist = {**hist, "dates": dates, "models": models, "maxAgeDays": 10}
        if a.history_out:
            json.dump({**hist, "generatedAt": ml.get("generatedAt")}, open(a.history_out, "w"), separators=(",", ":"))
        if "history" in ml:
            ml["history"] = hist
    ml["foundation"] = [{"id": mid, **{k: v for k, v in SPECS[mid].items() if k not in ("ctx", "cutoff")}, "status": status.get(mid, "not requested")}
                        for mid in SPECS]
    ml["foundationEvery"] = a.every
    ml["seconds"] = round((ml.get("seconds") or 0) + time.time() - t0, 1)
    json.dump(ml, open(a.out, "w"), indent=1)
    if a.state_out:
        json.dump(state, open(a.state_out, "w"), separators=(",", ":"))
    print(json.dumps({"status": status, "seconds": round(time.time() - t0, 1)}))


if __name__ == "__main__":
    main()
