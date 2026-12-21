// node engine/test.js — sanity checks for the engine (no network).
const assert = require('assert');
const E = require('./engine.js');

const fx = 18498;
const market = {
  'us:SPY': { price: 727.79, tech: { SMA_50: 742.9, SMA_200: 735.6, RSI_12: 44.6 } },
  'us:QQQ': { price: 677.6, tech: { SMA_50: 600, SMA_200: 550, RSI_12: 55 } },
  'idx:BBCA': { price: 5950, tech: { SMA_50: 5559, SMA_200: 6056, RSI_12: 25 } },
  'idx:BBRI': { price: 3010, tech: { RSI_12: 48 } },
  'idx:TLKM': { price: 2180 },
  'cx:BTC': { price: 843682753, tech: { RSI_12: 47 } },
  'cx:ETH': { price: 27759399 },
};
const strategies = Object.entries(E.TEMPLATES).map(([type, t], i) => ({
  id: 's' + i, name: type, type, enabled: true, capital: t.capital, params: JSON.parse(JSON.stringify(t.params)),
}));
strategies[1].params.symbols = ['us:QQQ', 'us:SPY'];
strategies[2].params.symbols = ['idx:BBCA', 'idx:BBRI'];

// 1. paper run on a Monday (WIB) fills rebalance + trend(QQQ only) + meanrev(BBCA) + dca
const now = '2026-12-21T09:13:00Z';
const r = E.run({ now, mode: 'paper', fx, strategies, book: null, market });
const by = (s) => r.orders.filter((o) => o.strat === s);
assert(by('s0').length >= 6, 'rebalance buys each target');
assert.deepStrictEqual(by('s1').map((o) => o.key), ['us:QQQ'], 'trend only enters QQQ (SPY below SMA50)');
assert.deepStrictEqual(by('s2').map((o) => o.key), ['idx:BBCA'], 'meanrev buys BBCA at RSI 25');
assert.strictEqual(by('s3').length, 2, 'dca fires both legs');
for (const o of r.orders.filter((o) => o.cls === 'idx')) assert.strictEqual(o.qty % 100, 0, 'IDX in whole lots');
assert.strictEqual(r.fills.length, r.orders.length);
for (const [id, s] of Object.entries(r.book.sleeves)) assert(s.cash >= -1, `sleeve ${id} not overdrawn`);
const eq = r.snapshot.equityIDR, cap = strategies.reduce((a, s) => a + s.capital, 0);
assert(eq < cap && eq > cap * 0.99, 'equity = capital minus fees');

// 2. second run same day: dca must not repeat, rebalance within drift -> no orders
const r2 = E.run({ now: '2026-12-21T22:13:00Z', mode: 'paper', fx, strategies, book: r.book, market });
assert.strictEqual(r2.orders.filter((o) => o.strat === 's3').length, 0, 'dca once per week');
assert.strictEqual(r2.orders.filter((o) => o.strat === 's0').length, 0, 'no rebalance inside drift');

// 3. meanrev stop-loss
const m3 = JSON.parse(JSON.stringify(market)); m3['idx:BBCA'].price = 5300; m3['idx:BBCA'].tech.RSI_12 = 40;
const r3 = E.run({ now: '2026-12-22T09:13:00Z', mode: 'paper', fx, strategies, book: r.book, market: m3 });
assert(r3.orders.some((o) => o.strat === 's2' && o.side === 'SELL' && /stop-loss/.test(o.reason)), 'stop-loss fires');

// 4. live mode returns tickets, book unchanged except funding/meta
const rl = E.run({ now, mode: 'live', fx, strategies, book: null, market });
assert.strictEqual(rl.fills.length, 0);
assert.strictEqual(rl.tickets.length, r.orders.length, 'same decisions as paper');
assert.strictEqual(Object.keys(rl.book.positions).length, 0, 'live book untouched until confirmed');
// confirming a ticket moves it into the live book
const t = rl.tickets[0];
const af = E.applyFill(rl.book, { ...t, price: t.price }, fx);
assert(Object.keys(af.book.positions).length === 1);

// 5. capital change re-funds sleeve
const s5 = JSON.parse(JSON.stringify(strategies)); s5[0].capital += 10e6;
const r5 = E.run({ now: '2026-12-22T09:13:00Z', mode: 'paper', fx, strategies: s5, book: r.book, market });
assert(r5.orders.some((o) => o.strat === 's0' && o.side === 'BUY'), 'new capital gets deployed');

// 6. needs + normalisers
const need = E.requiredData(strategies, [r.book]);
assert(need.tech.includes('idx:BBCA') && need.pricesByClass.us.includes('SPY'));
const flat = E.flattenTech({ data: { indicators: { movingAverages: { simpleIndicators: [{ key: 'SMA_50', value: 1 }] }, oscillators: { indicators: [{ key: 'RSI_12', value: 2 }] } }, summary: { signal: 'BEARISH' } } });
assert.deepStrictEqual([flat.SMA_50, flat.RSI_12, flat._signal], [1, 2, 'BEARISH']);
const pp = E.pricesFromPayload('idx', { data: [{ symbol: 'BBCA', lastPrice: 5950 }] });
assert.strictEqual(pp['idx:BBCA'].price, 5950);

console.log(`ok — ${r.orders.length} paper orders, equity Rp${Math.round(eq).toLocaleString('en-US')}; warnings: ${r.warnings.length}`);

// 7. model strategy: holds top-K by forecast, exits when a name drops out
{
  const mk = JSON.parse(JSON.stringify(market));
  E.mergeSignals(mk, { models: { gbm: { preds: { 'us:SPY': { pred: 0.012 }, 'us:QQQ': { pred: 0.02 }, 'idx:BBCA': { pred: 0.001 }, 'cx:BTC': { pred: 0.008 } } } } });
  const ms = [{ id: 'm1', name: 'gbm top2', type: 'model', enabled: true, capital: 10e6, params: { model: 'gbm', topK: 2, minEdgePct: 0.3, symbols: ['us:SPY', 'us:QQQ', 'idx:BBCA', 'cx:BTC'] } }];
  const need = E.requiredData(ms, []);
  assert.deepStrictEqual(need.models, ['gbm']); assert.strictEqual(need.ml.length, 4);
  const a = E.run({ now, mode: 'paper', fx, strategies: ms, book: null, market: mk });
  assert.deepStrictEqual(a.orders.map((o) => o.key).sort(), ['us:QQQ', 'us:SPY'], 'top-2 above edge');
  mk['us:SPY'].ml.gbm.pred = -0.01; mk['cx:BTC'].ml.gbm.pred = 0.015;
  const b = E.run({ now, mode: 'paper', fx, strategies: ms, book: a.book, market: mk });
  assert.deepStrictEqual(b.orders.map((o) => `${o.side} ${o.key}`), ['SELL us:SPY', 'BUY cx:BTC'], 'rotates SPY -> BTC');
  assert.strictEqual(b.snapshot.byStrat.m1.funded, 10e6, 'snapshot carries funded capital');
}
console.log('ok — model strategy');

// 8. heat + theme rotation: rising names rank above falling ones; re-ranks once per ISO week
{
  const mkSer = (drift, n = 300, v = true) => { const dates = [], close = [], high = [], low = [], vol = []; let p = 100;
    for (let i = 0; i < n; i++) { p *= 1 + drift + 0.004 * Math.sin(i * 1.7); dates.push(new Date(Date.UTC(2026, 0, 1) + i * 864e5).toISOString().slice(0, 10)); close.push(p); high.push(p * 1.01); low.push(p * 0.99); vol.push(1e6 * (i > n - 6 && drift > 0 ? 3 : 1)); }
    return { dates, close, high, low, vol: v ? vol : undefined }; };
  const series = { 'us:UP1': mkSer(0.004), 'us:UP2': mkSer(0.003), 'us:FLAT': mkSer(0), 'us:DN1': mkSer(-0.002), 'us:DN2': mkSer(-0.003) };
  assert.strictEqual(E.heatFeatures({ close: [1, 2, 3] }), null, 'short series has no features');
  const theme = { id: 't1', name: 'test', keys: Object.keys(series) };
  const now = '2026-10-27T05:00:00Z';
  const news = { 'us:UP1': [{ title: 'x', timeStamp: '3 hours ago', sentiment: 'Bullish' }, { title: 'y', timeStamp: '1 day ago', sentiment: 'Bullish' }], 'us:DN1': [{ title: 'z', timeStamp: '2 days ago', sentiment: 'Bearish' }] };
  const scan = E.scanThemes({ themes: [theme], series, news, now, nlp: { web: { 'us:FLAT': { sent: 0.8, buzz: 'viral', note: 'test' } } } });
  const rows = scan.themes.t1.rows;
  assert.strictEqual(rows[0].key, 'us:UP1', 'strongest riser ranks first');
  assert.ok(rows.findIndex((r) => r.key === 'us:DN2') > rows.findIndex((r) => r.key === 'us:UP2'), 'fallers rank below risers');
  assert.ok(rows.find((r) => r.key === 'us:FLAT').web > 1, 'web buzz counted');
  assert.strictEqual(scan.themes.t1.coverage.news, 2);
  const scan2 = E.scanThemes({ themes: [theme], series, news, now, prev: scan });
  assert.strictEqual(scan2.themes.t1.rows[0].delta != null, true, 'delta vs previous scan');
  const ts = [{ id: 'th', name: 'rot', type: 'theme', enabled: true, capital: 9e6, params: { theme: 't1', topK: 2, keepTop: 3, minHeat: 0, every: 'weekly', symbols: theme.keys } }];
  assert.deepStrictEqual(E.requiredData(ts, []).heat, ['t1']);
  const mk = {}; for (const [k, s] of Object.entries(series)) mk[k] = { price: s.close.at(-1) };
  E.mergeHeat(mk, scan);
  const a = E.run({ now, mode: 'paper', fx: 16000, strategies: ts, book: null, market: mk });
  assert.deepStrictEqual(a.orders.filter((o) => o.side === 'BUY').map((o) => o.key).sort(), [rows[0].key, rows[1].key].sort(), 'buys the top 2');
  const b = E.run({ now: '2026-10-28T05:00:00Z', mode: 'paper', fx: 16000, strategies: ts, book: a.book, market: mk });
  assert.strictEqual(b.orders.length, 0, 'no re-rank mid-week');
  const bt = E.backtest({ series, strategies: ts, start: '2026-07-01', end: '2026-10-27', fx: 16000 });
  assert.ok(bt.results.th.all.ret > 0, 'rotation into risers makes money on synthetic trends');
}
console.log('ok — heat scan + theme rotation');
