#!/usr/bin/env node
/*
 * CLI around engine.js for the background runner.
 *
 *   node engine/run.js needs   <state.json>            -> which symbols need prices / technicals
 *   node engine/run.js market  <dir> [out.json]        -> build market map from raw tool payload files in <dir>
 *   node engine/run.js run     <input.json> [out.json] -> evaluate strategies, print result
 *   node engine/run.js backtest <bt.json> [out.json]     -> replay strategies over history
 *        bt.json: { ohlcDir, strategies, start, end, fx, fees, ml (path to predictor output, optional) }
 *
 * state.json : { strategies:[...], books:[paperBook, liveBook] }
 * <dir> files: prices-us.json, prices-idx.json, prices-cx.json, tech-<cls>-<SYM>.json, ml.json (optional)
 *              (each = the raw JSON a Pluang price/technicals tool returned)
 * input.json : { now, mode, fx, fees, strategies, book, market }
 */
const fs = require('fs');
const path = require('path');
const E = require('./engine.js');

const [, , cmd, a, b] = process.argv;
const read = (f) => unwrap(JSON.parse(fs.readFileSync(f, 'utf8')));
const out = (obj, f) => { const s = JSON.stringify(obj, null, 2); if (f) fs.writeFileSync(f, s); process.stdout.write(s + '\n'); };

// Accept a bare payload, {success,data}, or an MCP envelope {content:[{type:'text',text:'...'}]}.
function unwrap(o) {
  if (o && Array.isArray(o.content)) {
    const t = o.content.find((c) => c && c.type === 'text');
    if (t) return unwrap(JSON.parse(t.text));
  }
  if (o && o.result && !o.data) return unwrap(o.result);
  return o;
}

function needs(file) {
  const st = read(file);
  return E.requiredData(st.strategies || [], st.books || []);
}

function market(dir) {
  const m = {};
  const missing = [];
  for (const cls of ['us', 'idx', 'cx']) {
    const f = path.join(dir, `prices-${cls}.json`);
    if (!fs.existsSync(f)) continue;
    const p = read(f);
    Object.assign(m, E.pricesFromPayload(cls, p));
    for (const s of (p.unrecognisedSymbols || []).concat(p.failedSymbols || [])) missing.push(`${cls}:${s.symbol || s}`);
  }
  for (const f of fs.readdirSync(dir)) {
    const mm = /^tech-(us|idx|cx)-(.+)\.json$/.exec(f);
    if (!mm) continue;
    const key = `${mm[1]}:${mm[2]}`;
    const t = E.flattenTech(read(path.join(dir, f)));
    m[key] = Object.assign(m[key] || {}, { tech: t });
  }
  const mlf = path.join(dir, 'ml.json');
  if (fs.existsSync(mlf)) E.mergeSignals(m, read(mlf));
  if (missing.length) m._missing = missing;
  return m;
}

function run(file) {
  const input = read(file);
  return E.run(input);
}

function loadSeries(dir) {
  const series = {};
  for (const f of fs.readdirSync(dir)) {
    const m = /^ohlc-(us|idx|cx)-(.+)\.json$/.exec(f); if (!m) continue;
    const rows = (read(path.join(dir, f)).data || []).filter((r) => r.c > 0);
    const byDate = new Map();
    for (const r of rows) byDate.set(new Date(Date.parse(r.st) + 7 * 3600e3).toISOString().slice(0, 10), r.c);
    const dates = [...byDate.keys()].sort();
    series[`${m[1]}:${m[2]}`] = { dates, close: dates.map((d) => byDate.get(d)) };
  }
  return series;
}

function backtest(file) {
  const bt = read(file);
  const ml = bt.ml && fs.existsSync(bt.ml) ? read(bt.ml).history : null;
  return E.backtest({ ...bt, series: loadSeries(bt.ohlcDir), mlHistory: ml });
}

try {
  if (cmd === 'needs') out(needs(a));
  else if (cmd === 'market') out(market(a), b);
  else if (cmd === 'run') out(run(a), b);
  else if (cmd === 'backtest') { const r = backtest(a); if (b) fs.writeFileSync(b, JSON.stringify(r)); else out(r); }
  else { console.error('usage: run.js needs|market|run|backtest <file|dir> [out]'); process.exit(2); }
} catch (e) {
  console.error('error:', e.message);
  process.exit(1);
}
