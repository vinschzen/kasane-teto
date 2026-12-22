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
 *   node engine/run.js review  <dir> [out]             -> theme review: rotation quadrants, keep/add/drop per name. <dir>: ohlc-*.json,
 *                                                         themes.json, scan.json?, owners.json?, prev-review.json?, found.json?, opts.json?
 *   node engine/run.js owners  <dir> [out]             -> owners signal from form4-<SYM>.json (runner/owners.js), idxsnap-<SYM>.json
 *                                                         (holder snapshots, oldest first) and funds.json ({key:{buys,adds,reduces,sells,quarter}})
 *   node engine/run.js mergethemes <cfg.json> [out]    -> the user's themes plus catalog themes they haven't removed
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
  const rvf = path.join(dir, 'review.json'); // sector strategies read rotation scores from the latest theme review
  if (fs.existsSync(rvf)) E.mergeRotation(m, read(rvf));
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
  const prev = opt('prev-scan.json');
  // foreign flow (IDX): flow.json = { ledger: {key:[{d, net, src}]}, ksei: {key:{asOf, fpct, dpp, dIDR}} } from `run.js flow`
  const fl = opt('flow.json'), flow = fl ? E.flowRecords(fl.ledger, fl.ksei) : null;
  return E.mergeScans(prev, E.scanThemes({ themes: Array.isArray(themes) ? themes : themes.themes, series: loadSeries(dir), news, social, nlp: opt('nlp.json'), prev, flow }));
}

try {
  if (cmd === 'needs') out(needs(a));
  else if (cmd === 'corp') { const prev = fs.existsSync(path.join(a, 'corp-prev.json')) ? read(path.join(a, 'corp-prev.json')) : { byKey: {} }; const now = new Date().toISOString(), byKey = { ...(prev.byKey || {}) };
    for (const f of fs.readdirSync(a)) { const m = /^fund-(us|idx)-(.+)\.json$/.exec(f); if (!m) continue; const p = read(path.join(a, f)); const c = m[1] === 'idx' ? E.corpFromIdx(p) : E.corpFromUs(p, now); const cut = new Date(Date.now() - 3 * 365 * 864e5).toISOString().slice(0, 10); c.events = c.events.filter((e) => e.upcoming || (e.ex || e.date || e.cum || '') >= cut || (e.type === 'split' && (e.date || '') >= '2015-01-01')); c.at = now; byKey[`${m[1]}:${m[2]}`] = c; }
    out({ at: now, byKey }, b); }
  else if (cmd === 'reconcile') { const o = (f) => (fs.existsSync(path.join(a, f)) ? read(path.join(a, f)) : null); out(E.reconcile(o('book-live.json'), o('holdings.json'), o('tx.json'), o('tickets.json') || [], new Date().toISOString()), b); }
  else if (cmd === 'alerts') { const o = (f) => (fs.existsSync(path.join(a, f)) ? read(path.join(a, f)) : null); const mk = o('market.json') || {}; delete mk._missing;
    const books = [o('book-paper.json'), o('book-live.json')].filter(Boolean), held = new Set(); books.forEach((bk) => Object.values(bk.positions || {}).forEach((p) => p.qty > 0 && held.add(p.key)));
    out(E.evalAlerts(o('alerts.json') || [], { market: mk, books: { paper: o('book-paper.json'), live: o('book-live.json') }, strategies: o('strategies.json') || [], scan: o('scan.json'), tickets: o('tickets.json') || [], halted: o('halted.json') || (() => { const names = Object.fromEntries((o('strategies.json') || []).map((x) => [x.id, x.name])), h = []; books.forEach((bk) => Object.entries(bk.meta || {}).forEach(([id, m]) => m && m.halted && names[id] && h.push(names[id]))); return [...new Set(h)]; })(), recon: o('recon.json'), corp: (o('corp.json') || {}).byKey, heldKeys: [...held], now: new Date().toISOString() }), b); }
  else if (cmd === 'scanlog') out(E.scanLog(read(a)), b);
  else if (cmd === 'slim') { const sc = read(a); for (const t of Object.values(sc.themes)) for (const r of t.rows) { r.heads = (r.heads || []).slice(0, 1).map((h) => ({ ...h, t: h.t.slice(0, 100) })); r.webSources = r.webSources ? r.webSources.slice(0, 1) : null; } fs.writeFileSync(b || a, JSON.stringify(sc)); console.log('slimmed', JSON.stringify(sc).length, 'bytes'); }
  else if (cmd === 'themes') out(E.mergeThemes(null, []), a || b);
  else if (cmd === 'plan') {
    // <dir>: themes-all.json, strategies.json?, books.json? ([paper, live]), prev-review.json?, prev-scan.json?, opts.json? ({maxKeys})
    const o = (f) => (fs.existsSync(path.join(a, f)) ? read(path.join(a, f)) : null), all = o('themes-all.json');
    const strats = (o('strategies.json') || []).filter((s) => s.enabled), held = (o('books.json') || []).flatMap((bk) => E.heldKeys(bk));
    const ps = o('prev-scan.json'), scanAt = {}; if (ps && ps.themes) for (const [id, t] of Object.entries(ps.themes)) scanAt[id] = t.at || ps.generatedAt;
    const p = E.scanPlan(all, { ...(o('opts.json') || {}), themeIds: strats.filter((s) => s.type === 'theme').map((s) => s.params.theme), held, review: o('prev-review.json'), scanAt });
    const rot = [...new Set([...strats.filter((s) => s.type === 'sector').flatMap((s) => s.params.symbols || []), ...all.map((t) => t.bench).filter(Boolean)])];
    fs.writeFileSync(path.join(a, 'themes.json'), JSON.stringify(all.filter((t) => p.themes.includes(t.id))));
    fs.writeFileSync(path.join(a, 'rotkeys.json'), JSON.stringify(rot));
    const keys = [...new Set([...p.keys, ...p.marketKeys, ...rot])], newsKeys = [...new Set(all.filter((t) => p.themes.includes(t.id)).flatMap((t) => t.keys))];
    out({ themes: p.themes, keys, newsKeys, rotKeys: rot }, b);
  }
  else if (cmd === 'idxsnaps') {
    // <dir>: fund-idx-<SYM>.json (raw fundamentals) and ownsnap.json ({key: [snapshots]}). Writes idxsnap-<SYM>.json per key
    // with history and prints the updated {key: snapshots} for the ownsnap/<key> documents that changed.
    const prev = fs.existsSync(path.join(a, 'ownsnap.json')) ? read(path.join(a, 'ownsnap.json')) : {}, now = new Date().toISOString().slice(0, 10), changed = {};
    for (const f of fs.readdirSync(a)) {
      const m = /^fund-idx-(.+)\.json$/.exec(f); if (!m) continue;
      const key = 'idx:' + m[1], h = E.holdersFromIdx(read(path.join(a, f))).slice(0, 12), before = prev[key] || [], after = E.pushHolderSnap(before, h, now);
      if (after.length !== before.length) changed[key] = after;
      fs.writeFileSync(path.join(a, `idxsnap-${m[1]}.json`), JSON.stringify(after));
    }
    for (const [key, sn] of Object.entries(prev)) { const sym = E.parseKey(key).sym, fp = path.join(a, `idxsnap-${sym}.json`); if (!fs.existsSync(fp)) fs.writeFileSync(fp, JSON.stringify(sn)); }
    out(changed, b);
  }
  else if (cmd === 'mergethemes') { const c = read(a); out(E.mergeThemes(c.themes, c.themesRemoved), b); }
  else if (cmd === 'review') {
    const o = (f) => (fs.existsSync(path.join(a, f)) ? read(path.join(a, f)) : null);
    const prev = o('prev-review.json'), rotKeys = o('rotkeys.json') || [];
    const r = E.mergeReviews(prev, E.reviewThemes({ themes: o('themes.json') || E.mergeThemes(null, []), series: loadSeries(a), scan: o('scan.json'), owners: o('owners.json'), prev, found: (o('found.json') || {}).byTheme || o('found.json'), opts: o('opts.json'), rotKeys, now: new Date().toISOString() }));
    fs.writeFileSync(b || 'review.json', JSON.stringify(r));
    console.log(JSON.stringify({ themes: r.order.length, skipped: Object.values(r.themes).filter((t) => t.skipped).map((t) => t.id), top: r.order.slice(0, 5).map((id) => `${id} ${r.themes[id].quad}`), suggestions: r.suggestions.length, moves: r.moves.length }));
  }
  else if (cmd === 'owners') {
    const us = {}, idx = {}, now = new Date().toISOString();
    for (const f of fs.readdirSync(a)) {
      let m = /^form4-(.+)\.json$/.exec(f); if (m) { us['us:' + m[1]] = E.ownerScoreUS(read(path.join(a, f)), now); continue; }
      m = /^idxsnap-(.+)\.json$/.exec(f); if (m) { const sn = read(path.join(a, f)) || []; if (sn.length >= 2) idx['idx:' + m[1]] = E.ownerScoreIDX(sn[0], sn[sn.length - 1]); }
    }
    const funds = fs.existsSync(path.join(a, 'funds.json')) ? read(path.join(a, 'funds.json')) : {};
    const cur = E.ownersSummary({ us, idx, funds }, now), prev = fs.existsSync(path.join(a, 'prev-owners.json')) ? read(path.join(a, 'prev-owners.json')) : null;
    // carry forward names not refreshed this run for up to 30 days
    if (prev && prev.byKey) for (const [k, v] of Object.entries(prev.byKey)) if (!cur.byKey[k] && Date.now() - Date.parse(v.at || prev.at) < 30 * 864e5) cur.byKey[k] = { ...v, at: v.at || prev.at };
    for (const v of Object.values(cur.byKey)) if (!v.at) v.at = now;
    out(cur, b);
  }
  else if (cmd === 'flow') {
    // flow <dir> [out]: merge flow-prev.json (db doc flow/latest) with ksei-*.txt (newest two months), ipot-*.json and
    // flow-news.json ([{key, d, net}], from news top lists) into flow.json; keeps 30 sessions per name.
    const o = (f) => (fs.existsSync(path.join(a, f)) ? read(path.join(a, f)) : null), prev = o('flow-prev.json') || {};
    const ks = fs.readdirSync(a).filter((f) => /^ksei-\d{8}\.txt$/.test(f)).sort().reverse().slice(0, 2).map((f) => E.kseiParse(fs.readFileSync(path.join(a, f), 'utf8')));
    const ksei = ks.length === 2 ? E.flowFromKsei(ks[0], ks[1]) : prev.ksei || {};
    const rows = [];
    for (const f of fs.readdirSync(a)) { const m = /^ipot-(.+)-(\d{4}-\d{2}-\d{2})\.html$/.exec(f); if (!m) continue; const r = E.ipotForeign(fs.readFileSync(path.join(a, f), 'utf8')); if (r) rows.push({ key: 'idx:' + m[1], d: m[2], net: r.net, src: 'ipot' }); }
    for (const r of o('flow-news.json') || []) rows.push({ ...r, src: 'news' });
    const ledger = E.mergeFlowDaily(prev.ledger || {}, rows, 30);
    const res = { at: new Date().toISOString(), ledger, ksei, kseiAsOf: ks.length ? ks[0].asOf : prev.kseiAsOf || null, sources: { ipot: rows.filter((r) => r.src === 'ipot').length, news: rows.filter((r) => r.src === 'news').length, ksei: ks.length === 2 } };
    out(res, b); }
  else if (cmd === 'scan') { const r = scan(a); fs.writeFileSync(b || 'scan.json', JSON.stringify(r)); console.log(JSON.stringify({ generatedAt: r.generatedAt, hot: r.hot.slice(0, 10), coverage: Object.fromEntries(Object.entries(r.themes).map(([k, t]) => [k, t.coverage])) }, null, 1)); }
  else if (cmd === 'market') out(market(a), b);
  else if (cmd === 'run') out(run(a), b);
  else if (cmd === 'backtest') { const r = backtest(a); if (b) fs.writeFileSync(b, JSON.stringify(r)); else out(r); }
  else { console.error('usage: run.js needs|market|run|backtest|flow|scan|scanlog|slim|themes|corp|reconcile|alerts <file|dir> [out]'); process.exit(2); }
} catch (e) {
  console.error('error:', e.message);
  process.exit(1);
}
