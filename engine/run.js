#!/usr/bin/env node
/*
 * CLI around engine.js for the background runner.
 *
 *   node engine/run.js needs   <state.json>            -> which symbols need prices / technicals
 *   node engine/run.js market  <dir> [out.json]        -> build market map from raw tool payload files in <dir>
 *   node engine/run.js run     <input.json> [out.json] -> evaluate strategies, print result
 *   node engine/run.js backtest <bt.json> [out.json]     -> replay strategies over history
 *   node engine/run.js scan    <dir> [out.json]        -> discovery scan: heat per theme candidate
 *   node engine/run.js scanlog <scan.json> [out]       -> compact daily log line for scanlog/<date>
 *   node engine/run.js slim    <scan.json> [out]       -> smaller scan (1 headline each) if a db write is too large
 *   node engine/run.js themes  [out]                   -> the default discovery themes
 *   node engine/run.js corp    <dir> [out]             -> corporate actions from fund-<us|idx>-<SYM>.json (+ corp-prev.json)
 *   node engine/run.js reconcile <dir> [out]           -> live book check: book-live.json, holdings.json, tx.json, tickets.json
 *   node engine/run.js alerts  <dir> [out]             -> evaluate alerts.json against market.json, scan.json, tickets.json,
 *                                                         halted.json, recon.json, corp.json, book-paper.json, book-live.json
 *        <dir>: ohlc-<cls>-<SYM>.json (daily, ~400 days), news-<cls>-<SYM>.json (raw Pluang news),
 *               themes.json (optional, else engine THEMES), nlp.json (optional: {at, idx:{key:{score,note}},
 *               web:{key:{sent,buzz,note,sources}}}), prev-scan.json (optional, for the change since last scan),
 *               social-<cls>-<SYM>.json (optional: posts from runner/social.js)
 *        bt.json: { ohlcDir, strategies, start, end, fx, fees, ml (path to predictor output, optional) }
 *
 * state.json : { strategies:[...], books:[paperBook, liveBook] }
 * <dir> files: prices-us.json, prices-idx.json, prices-cx.json, tech-<cls>-<SYM>.json, ml.json (optional),
 *              scan.json (optional: the latest discovery scan, gives theme strategies their heat)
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
  const scf = path.join(dir, 'scan.json');
  if (fs.existsSync(scf)) E.mergeHeat(m, read(scf));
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
    for (const r of rows) byDate.set(new Date(Date.parse(r.st) + 7 * 3600e3).toISOString().slice(0, 10), r);
    const dates = [...byDate.keys()].sort(), col = (f) => dates.map((d) => (byDate.get(d)[f] ?? null));
    const ser = { dates, open: col('o'), close: col('c'), high: col('h'), low: col('l') };
    if (rows.some((r) => r.v != null)) ser.vol = col('v');
    series[`${m[1]}:${m[2]}`] = ser;
  }
  return series;
}

function backtest(file) {
  const bt = read(file);
  const ml = bt.ml && fs.existsSync(bt.ml) ? read(bt.ml).history : null;
  return E.backtest({ ...bt, series: loadSeries(bt.ohlcDir), mlHistory: ml });
}

function scan(dir) {
  const opt = (f) => (fs.existsSync(path.join(dir, f)) ? read(path.join(dir, f)) : null);
  const news = {};
  for (const f of fs.readdirSync(dir)) {
    const m = /^news-(us|idx|cx)-(.+)\.json$/.exec(f); if (!m) continue;
    const p = read(path.join(dir, f)); news[`${m[1]}:${m[2]}`] = Array.isArray(p) ? p : p.data || [];
  }
  const social = {};
  for (const f of fs.readdirSync(dir)) { const m = /^social-(us|idx|cx)-(.+)\.json$/.exec(f); if (m) social[`${m[1]}:${m[2]}`] = read(path.join(dir, f)); }
  const themes = opt('themes.json') || E.THEMES;
  return E.scanThemes({ themes: Array.isArray(themes) ? themes : themes.themes, series: loadSeries(dir), news, social, nlp: opt('nlp.json'), prev: opt('prev-scan.json') });
}

try {
  if (cmd === 'needs') out(needs(a));
  else if (cmd === 'corp') { const prev = fs.existsSync(path.join(a, 'corp-prev.json')) ? read(path.join(a, 'corp-prev.json')) : { byKey: {} }; const now = new Date().toISOString(), byKey = { ...(prev.byKey || {}) };
    for (const f of fs.readdirSync(a)) { const m = /^fund-(us|idx)-(.+)\.json$/.exec(f); if (!m) continue; const p = read(path.join(a, f)); const c = m[1] === 'idx' ? E.corpFromIdx(p) : E.corpFromUs(p, now); const cut = new Date(Date.now() - 3 * 365 * 864e5).toISOString().slice(0, 10); c.events = c.events.filter((e) => e.upcoming || (e.ex || e.date || e.cum || '') >= cut || (e.type === 'split' && (e.date || '') >= '2015-01-01')); c.at = now; byKey[`${m[1]}:${m[2]}`] = c; }
    out({ at: now, byKey }, b); }
  else if (cmd === 'reconcile') { const o = (f) => (fs.existsSync(path.join(a, f)) ? read(path.join(a, f)) : null); out(E.reconcile(o('book-live.json'), o('holdings.json'), o('tx.json'), o('tickets.json') || [], new Date().toISOString()), b); }
  else if (cmd === 'alerts') { const o = (f) => (fs.existsSync(path.join(a, f)) ? read(path.join(a, f)) : null); const mk = o('market.json') || {}; delete mk._missing;
    const books = [o('book-paper.json'), o('book-live.json')].filter(Boolean), held = new Set(); books.forEach((bk) => Object.values(bk.positions || {}).forEach((p) => p.qty > 0 && held.add(p.key)));
    out(E.evalAlerts(o('alerts.json') || [], { market: mk, scan: o('scan.json'), tickets: o('tickets.json') || [], halted: o('halted.json') || (() => { const names = Object.fromEntries((o('strategies.json') || []).map((x) => [x.id, x.name])), h = []; books.forEach((bk) => Object.entries(bk.meta || {}).forEach(([id, m]) => m && m.halted && names[id] && h.push(names[id]))); return [...new Set(h)]; })(), recon: o('recon.json'), corp: (o('corp.json') || {}).byKey, heldKeys: [...held], now: new Date().toISOString() }), b); }
  else if (cmd === 'scanlog') out(E.scanLog(read(a)), b);
  else if (cmd === 'slim') { const sc = read(a); for (const t of Object.values(sc.themes)) for (const r of t.rows) { r.heads = (r.heads || []).slice(0, 1).map((h) => ({ ...h, t: h.t.slice(0, 100) })); r.webSources = r.webSources ? r.webSources.slice(0, 1) : null; } fs.writeFileSync(b || a, JSON.stringify(sc)); console.log('slimmed', JSON.stringify(sc).length, 'bytes'); }
  else if (cmd === 'themes') out(E.THEMES, b);
  else if (cmd === 'scan') { const r = scan(a); fs.writeFileSync(b || 'scan.json', JSON.stringify(r)); console.log(JSON.stringify({ generatedAt: r.generatedAt, hot: r.hot.slice(0, 10), coverage: Object.fromEntries(Object.entries(r.themes).map(([k, t]) => [k, t.coverage])) }, null, 1)); }
  else if (cmd === 'market') out(market(a), b);
  else if (cmd === 'run') out(run(a), b);
  else if (cmd === 'backtest') { const r = backtest(a); if (b) fs.writeFileSync(b, JSON.stringify(r)); else out(r); }
  else { console.error('usage: run.js needs|market|run|backtest|scan|scanlog|slim|themes|corp|reconcile|alerts <file|dir> [out]'); process.exit(2); }
} catch (e) {
  console.error('error:', e.message);
  process.exit(1);
}
