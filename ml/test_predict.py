# python3 ml/test_predict.py — runs the predictor on synthetic data with a planted momentum effect.
import json, os, subprocess, sys, tempfile
import numpy as np
d = tempfile.mkdtemp(); rng = np.random.default_rng(1)
dates = np.datetime64("2021-01-04") + np.arange(1200)
for cls, sym in [("us", "AAA"), ("idx", "BBB"), ("cx", "CCC"), ("us", "DDD"), ("idx", "EEE"), ("cx", "FFF")]:
    r = np.zeros(1200); e = rng.normal(0, 0.01, 1200)
    for t in range(1, 1200): r[t] = 0.45 * r[t - 1] + e[t]          # planted autocorrelation
    c = 100 * np.exp(np.cumsum(r))
    rows = [{"o": float(x), "h": float(x) * 1.01, "l": float(x) * 0.99, "c": float(x), "st": f"{dt}T00:00:00Z"} for dt, x in zip(dates, c)]
    json.dump({"success": True, "data": rows}, open(os.path.join(d, f"ohlc-{cls}-{sym}.json"), "w"))
out = os.path.join(d, "ml.json")
subprocess.run([sys.executable, os.path.join(os.path.dirname(__file__), "predict.py"), "--ohlc-dir", d, "--out", out, "--test-months", "6"], check=True, capture_output=True)
res = json.load(open(out))
for m in ("ridge", "gbm"):
    card = res["models"][m]["card"]
    assert set(res["models"][m]["preds"]) == {"us:AAA", "idx:BBB", "cx:CCC", "us:DDD", "idx:EEE", "cx:FFF"}
    assert card["icDailyMean"] is not None and card["hitRate"] > 0.5, (m, card)   # planted signal is found
print("ok — predictor finds planted signal:", {m: res["models"][m]["card"]["hitRate"] for m in res["models"]})
