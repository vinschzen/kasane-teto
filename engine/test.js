// node engine/test.js — sanity checks for the engine (no network).
const assert = require('assert');
const E = require('./engine.js');
const fs = require('fs'), path = require('path');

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
const rl = E.run({ now, mode: 'live', fx, strategies: strategies.map((x) => ({ ...x, live: true })), book: null, market });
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

// 9. realistic fills: IDX ticks and limits (BBRI band from Pluang on 21 Dec 2026: 2830–3800 off a 3040 close)
{
  assert.deepStrictEqual([E.idxTick(150), E.idxTick(300), E.idxTick(1500), E.idxTick(2990), E.idxTick(6850)], [1, 2, 5, 10, 25]);
  const L = E.idxLimits(3040, '2026-12-21'); assert.deepStrictEqual([L.lo, L.hi], [2830, 3800], 'matches Pluang order config');
  assert.strictEqual(E.idxLimits(3040, '2026-06-01').lo, 2590, '15% floor before 19 Oct 2026');
  assert.strictEqual(E.idxLimits(3040, '2027-01-04').lo, 2280, 'symmetric from 2027');
  assert.strictEqual(E.execPrice('BUY', 'idx:BBRI', { price: 2990, prevClose: 3040 }, null, '2026-12-21').price, 3000, 'buy one tick up');
  assert.strictEqual(E.execPrice('SELL', 'idx:BBRI', { price: 2990, prevClose: 3040 }, null, '2026-12-21').price, 2980, 'sell one tick down');
  assert.strictEqual(E.execPrice('SELL', 'idx:BBRI', { price: 2830, prevClose: 3040 }, null, '2026-12-21').price, null, 'no sells at ARB');
  assert.strictEqual(E.execPrice('BUY', 'idx:BBRI', { price: 3800, prevClose: 3040 }, null, '2026-12-21').price, null, 'no buys at ARA');
  assert.ok(Math.abs(E.execPrice('BUY', 'us:SPY', { price: 700 }).price / 700 - 1 - 0.0005) < 1e-9, 'US: half spread + slippage');
  assert.strictEqual(E.execPrice('BUY', 'us:SPY', { price: 700 }, { model: 'mid' }).price, 700);
}
console.log('ok — realistic fills');

// 10. corporate actions from Pluang's BBRI data; dividends paid on the pay date to holders at the cum date
{
  const c = E.corpFromIdx(JSON.parse(require('fs').readFileSync(__dirname + '/fixtures/fund-idx-BBRI.json', 'utf8')));
  const up = c.events.find((e) => e.type === 'div' && e.upcoming);
  assert.deepStrictEqual([up.amt, up.cum, up.ex, up.pay], [140, '2026-12-30', '2027-01-04', '2027-01-15']);
  assert.ok(c.events.some((e) => e.type === 'split' && e.ratio === 5 && e.date === '2017-11-15'), '1:5 split parsed');
  const corp = { 'idx:BBRI': c };
  const strat = [{ id: 'b', name: 'bbri', type: 'rebalance', enabled: true, capital: 10e6, params: { targets: { 'idx:BBRI': 1 }, driftPct: 1000, minTradeIDR: 0 } }];
  const mk = { 'idx:BBRI': { price: 3000, prevClose: 3000 } };
  let r = E.run({ now: '2026-12-29T09:00:00Z', mode: 'paper', fx, strategies: strat, book: null, market: mk, corp });
  const qty = r.book.positions['b|idx:BBRI'].qty;
  r = E.run({ now: '2027-01-05T09:00:00Z', mode: 'paper', fx, strategies: strat, book: r.book, market: mk, corp });
  assert.strictEqual(r.income.length, 0, 'nothing paid at ex date');
  const cash0 = r.book.sleeves.b.cash;
  r = E.run({ now: '2027-01-16T09:00:00Z', mode: 'paper', fx, strategies: strat, book: r.book, market: mk, corp });
  assert.strictEqual(r.income.length, 1, 'paid on pay date');
  assert.ok(Math.abs(r.book.sleeves.b.cash - cash0 - qty * 140 * 0.9) < 1, 'net of 10% tax');
  assert.strictEqual(r.fills[0].side, 'DIV');
  const us = E.corpFromUs({ data: { keyStats: [{ key: 'DIVIDEND_YIELD', value: '2.85%' }], fundamentals: { earningsPerShare: { earnings: { actualEps: [1, 2, 3, null], axisSubValues: ['a', 'b', 'c', '29 Jan,\nAfter-Hours'] } } } } }, '2026-12-21T00:00:00Z');
  assert.strictEqual(us.yield, 0.0285); assert.strictEqual(us.events[0].date, '2027-01-29');
}
console.log('ok — corporate actions');

// 11. guardrails: position cap, crypto cap, drawdown pause, live kill switch
{
  const t = [{ id: 'tr', name: 'trend', type: 'trend', enabled: true, capital: 10e6, params: { symbols: ['us:QQQ'], fast: 'SMA_50', slow: 'SMA_200' } }];
  let r = E.run({ now, mode: 'paper', fx, strategies: t, book: null, market, risk: { maxPosPct: 40 } });
  assert.ok(Math.abs(r.orders[0].valueIDR - 4e6) < 0.6 * 677.6 * fx, 'buy trimmed to 40% of sleeve');
  const mk2 = JSON.parse(JSON.stringify(market)); mk2['us:QQQ'].price = 677.6 * 0.5;
  r = E.run({ now: '2026-12-22T09:13:00Z', mode: 'paper', fx, strategies: t, book: r.book, market: mk2, risk: { maxPosPct: 100, ddPausePct: 15 } });
  assert.deepStrictEqual(r.halted, ['trend'], 'halts past the drawdown limit');
  r = E.run({ now: '2026-12-23T09:13:00Z', mode: 'paper', fx, strategies: t, book: r.book, market: mk2, risk: { ddPausePct: 15 } });
  assert.strictEqual(r.orders.length, 0); assert.ok(r.warnings.some((w) => /paused by guardrail/.test(w)));
  const k = E.run({ now, mode: 'live', fx, strategies, book: null, market, risk: { killLive: true } });
  assert.strictEqual(k.tickets.length, 0); assert.ok(k.killed);
  const cx = E.run({ now, mode: 'paper', fx, strategies: [{ id: 'c', name: 'c', type: 'trend', enabled: true, capital: 10e6, params: { symbols: ['cx:BTC'], fast: 'SMA_50', slow: 'SMA_200' } }, { id: 'u', name: 'u', type: 'rebalance', enabled: true, capital: 30e6, params: { targets: { 'us:SPY': 1 }, driftPct: 1000, minTradeIDR: 0 } }],
    market: { ...market, 'cx:BTC': { price: 843682753, tech: { SMA_50: 8e8, SMA_200: 7e8 } } }, risk: { classCapPct: { cx: 10 } }, book: null });
  const btc = cx.orders.find((o) => o.key === 'cx:BTC'); assert.ok(btc && btc.valueIDR <= 4e6 + 1, 'crypto trimmed to 10% of a 40M book');
}
console.log('ok — guardrails');

// 12. live book check and alerts
{
  const lb = { sleeves: { a: { cash: 0, funded: 1 } }, positions: { 'a|us:SPY': { key: 'us:SPY', cls: 'us', sym: 'SPY', strat: 'a', qty: 0.5 }, 'a|idx:BBCA': { key: 'idx:BBCA', cls: 'idx', sym: 'BBCA', strat: 'a', qty: 300 } }, meta: {} };
  const hold = { data: { assetCategories: [{ title: 'US Stocks', holdings: [{ symbol: 'SPY', quantity: '0.5' }, { symbol: 'NVDA', quantity: 1 }] }, { title: 'Indonesian Stocks', holdings: [{ symbol: 'BBCA', quantity: '2 Lot' }] }] } };
  const rc = E.reconcile(lb, hold, { data: [] }, [], now);
  const st = Object.fromEntries(rc.rows.map((r) => [r.key, r.status]));
  assert.deepStrictEqual(st, { 'us:SPY': 'ok', 'idx:BBCA': 'quantity differs', 'us:NVDA': 'not in book' });
  assert.strictEqual(rc.issues, 2);
  const al = [{ id: 'a1', kind: 'price_below', key: 'idx:BBCA', value: 6000 }, { id: 'a2', kind: 'rsi_below', key: 'idx:BBCA', value: 30 }, { id: 'a3', kind: 'book_mismatch' }, { id: 'a4', kind: 'price_above', key: 'us:SPY', value: 800 }];
  const ev = E.evalAlerts(al, { market, recon: rc, now });
  assert.deepStrictEqual(ev.fired.map((f) => f.id), ['a1', 'a2', 'a3']);
  const again = E.evalAlerts(al.map((a) => ({ ...a, state: ev.state[a.id] })), { market, recon: rc, now: '2026-12-22T09:00:00Z' });
  assert.strictEqual(again.fired.length, 0, 'no repeat while the condition stays true');
}
console.log('ok — live book check + alerts');

// 13. analytics: performance, exposure, goals, tax, treemap, social
{
  const fills = [
    { id: 'f1', ts: '2027-01-05T02:00:00Z', strat: 'a', key: 'idx:BBCA', cls: 'idx', side: 'BUY', qty: 100, price: 6000, grossIDR: 600000, feeIDR: 900 },
    { id: 'f2', ts: '2027-02-05T02:00:00Z', strat: 'a', key: 'idx:BBCA', cls: 'idx', side: 'SELL', qty: 100, price: 6600, grossIDR: 660000, feeIDR: 1650 },
    { id: 'f3', ts: '2027-02-06T02:00:00Z', strat: 'a', key: 'us:SPY', cls: 'us', side: 'BUY', qty: 1, price: 700, grossIDR: 700 * fx, feeIDR: 100 },
    { id: 'f4', ts: '2027-03-06T02:00:00Z', strat: 'a', key: 'us:SPY', cls: 'us', side: 'SELL', qty: 0.5, price: 800, grossIDR: 400 * fx, feeIDR: 50 },
    { id: 'f5', ts: '2027-04-06T02:00:00Z', strat: 'a', key: 'idx:BBRI', cls: 'idx', side: 'DIV', qty: 100, price: 140, grossIDR: 14000, feeIDR: 1400, valueIDR: 12600 },
  ];
  const pf = E.perfBreakdown(fills, { positions: { 'a|us:SPY': { key: 'us:SPY', cls: 'us', strat: 'a', qty: 0.5, avg: 700 } } }, { 'us:SPY': { price: 750 } }, fx);
  assert.ok(Math.abs(pf.perFill.f2.realized - (660000 - 1650 - 600900)) < 1e-6, 'avg-cost realized incl. fees');
  assert.strictEqual(pf.byStrat.a.dividends, 12600); assert.strictEqual(pf.byStrat.a.closes, 2);
  const tx = E.taxSummary(fills, null, {}, fx, 2027);
  assert.strictEqual(tx.idxSaleTax, 660); assert.strictEqual(tx.divTax.idx, 1400); assert.ok(tx.usRealized > 0);
  const ex = E.exposure({ sleeves: { a: { cash: 1e6 } }, positions: { 'a|us:SPY': { key: 'us:SPY', cls: 'us', strat: 'a', qty: 1, avg: 700 }, 'b|us:SPY': { key: 'us:SPY', cls: 'us', strat: 'b', qty: 1, avg: 700 } } }, { 'us:SPY': { price: 700 } }, fx);
  assert.strictEqual(ex.overlap.length, 1); assert.ok(ex.byCcy.find((r) => r.k === 'USD').w > 0.9);
  const g1 = E.goalSim({ start: 1e7, monthly: 1e6, years: 5, annRet: 0.08, annVol: 0.15, target: 9e7 }), g2 = E.goalSim({ start: 1e7, monthly: 1e6, years: 5, annRet: 0.08, annVol: 0.15, target: 9e7 });
  assert.strictEqual(g1.median, g2.median, 'seeded'); assert.ok(g1.bands[5].p10 < g1.bands[5].p50 && g1.bands[5].p50 < g1.bands[5].p90);
  const need = E.monthlyNeeded({ start: 0, target: 1.2e8, years: 10, annRet: 0, annVol: 0 }); assert.ok(Math.abs(need - 1e6) < 1, 'no growth: target / months');
  const rects = E.treemap([{ id: 'a', w: 3 }, { id: 'b', w: 2 }, { id: 'c', w: 1 }], 600, 300);
  assert.ok(Math.abs(rects.reduce((a, r) => a + r.w * r.h, 0) - 180000) < 1, 'treemap fills the box');
  const now = Date.parse('2027-01-10T00:00:00Z');
  const posts = [E.normPost('x', { text: 'BBCA to the moon', createdAt: 'Sat Jan 09 2027 20:00:00 GMT+0000', likeCount: 10, replyCount: 2, url: 'u1', author: { userName: 'a' } }),
    E.normPost('reddit', { title: 'BBCA dividend?', body: 'thoughts', createdAt: '2027-01-08T00:00:00Z', upVotes: 5, numberOfComments: 3 })];
  const ss = E.socialStats(posts, now); assert.strictEqual(ss.n24, 1); assert.strictEqual(ss.n7, 2); assert.strictEqual(ss.top[0].eng, 12);
  assert.ok(/saham BBCA/.test(E.socialQueries('idx:BBCA').x));
  const fi = E.fundFromIdx({ data: { fundamentals: { ratios: [{ key: 'valuation', fields: [{ key: 'pe', value: '8.05x' }] }, { key: 'profitability', fields: [{ key: 'roe', value: '17.48%' }] }, { key: 'dividend', fields: [{ key: 'ttm', value: '11.38%' }] }] }, companyProfile: { sector: 'Finance', name: 'BRI' } } });
  assert.deepStrictEqual([fi.pe, +fi.roe.toFixed(4), +fi.divYield.toFixed(4), fi.sector], [8.05, 0.1748, 0.1138, 'Finance']);
}
console.log('ok — analytics');

// 14. sector catalog, theme review, sector strategy, owners
{
  const ts = E.mergeThemes([{ id: 'bigtech', name: 'Mine', keys: ['us:AAPL', 'us:MSFT'] }], ['def-primes']);
  assert.ok(ts.length >= 37 && !ts.some((t) => t.id === 'def-primes') && ts.find((t) => t.id === 'bigtech').name === 'Mine', 'saved themes win, removed stay gone');
  assert.ok(ts.every((t) => t.sector), 'every theme has a sector');
  const mkSer = (n, drift, seed) => { let x = 100, s = seed; const c = [], d = []; for (let i = 0; i < n; i++) { s = (s * 9301 + 49297) % 233280; x *= 1 + drift + (s / 233280 - 0.5) * 0.02; c.push(x); d.push(new Date(Date.UTC(2026, 0, 1) + i * 864e5).toISOString().slice(0, 10)); } return { dates: d, close: c }; };
  const series = { 'us:SPY': mkSer(300, 0.0003, 1) }; const keys = []; for (let i = 0; i < 8; i++) { const k = 'us:T' + i; keys.push(k); series[k] = mkSer(300, i < 4 ? 0.003 : -0.002, i + 2); }
  series['us:NEW'] = mkSer(300, 0.004, 99);
  const th = [{ id: 'tst', name: 'Test', sector: 'X', keys, pool: ['us:NEW'] }];
  const r1 = E.reviewThemes({ themes: th, series, now: '2026-10-28T00:00:00Z' }), t1 = r1.themes.tst;
  assert.strictEqual(t1.quad, 'Leading'); assert.ok(t1.b50 > 0.3);
  assert.ok(!r1.suggestions.some((x) => x.action === 'drop'), 'no drop on the first weak review');
  const r2 = E.reviewThemes({ themes: th, series, prev: r1, now: '2026-10-29T00:00:00Z' });
  assert.ok(r2.suggestions.some((x) => x.action === 'drop'), 'drops after a second weak review');
  assert.ok(r1.suggestions.some((x) => x.action === 'add' && x.key === 'us:NEW') || r2.suggestions.some((x) => x.action === 'add' && x.key === 'us:NEW'), 'strong reserve name gets added');
  const applied = E.applySuggestions(th, [{ theme: 'tst', key: 'us:NEW', action: 'add' }, { theme: 'tst', key: 'us:T7', action: 'drop' }]);
  assert.ok(applied[0].keys.includes('us:NEW') && !applied[0].keys.includes('us:T7') && applied[0].pool.includes('us:T7'));
  // sector strategy backtest: rotation scores flow in and it trades
  const strat = { id: 'sec', name: 'Sector', type: 'sector', capital: 10e6, enabled: true, params: { symbols: keys, marketKey: 'us:SPY', top: 2 } };
  const bt = E.backtest({ strategies: [strat], series, fx: 16000, start: '2026-04-01', end: '2026-10-27', fees: E.DEFAULT_FEES });
  assert.ok(bt.results.sec.trades > 0, 'sector strategy trades'); assert.ok(bt.results.sec.all.ret > 0, 'rotates into the rising names');
  // owners: Form 4
  const f4 = E.parseForm4(fs.readFileSync(path.join(__dirname, 'fixtures/form4-sample.xml'), 'utf8'));
  assert.strictEqual(f4.ticker, 'EXDF'); assert.strictEqual(f4.role, 'CEO'); assert.strictEqual(f4.tx.length, 4);
  assert.deepStrictEqual(f4.tx.map((t) => [t.code, t.plan]), [['P', false], ['S', false], ['S', true], ['F', false]]);
  const os = E.ownerScoreUS([f4], '2026-11-25T00:00:00Z');
  assert.ok(os.score > 1 && os.buys === 1 && os.sells === 1 && os.planSells === 1, 'buy counts, plan sale and tax withholding ignored');
  assert.strictEqual(E.ownerScoreUS([f4], '2027-06-01T00:00:00Z').score, 0, 'old trades age out');
  // owners: IDX shareholder changes
  const a = { at: '2026-09-01', holders: [{ n: 'PT INDUK', p: 53.0 }, { n: 'Treasury Shares', p: 0.5 }, { n: 'BUDI (Director)', p: 0.01 }, { n: 'Shareholders < 5% - Scripless', p: 46.49 }] };
  const b = { at: '2026-12-01', holders: [{ n: 'PT INDUK', p: 54.0 }, { n: 'Treasury Shares', p: 0.8 }, { n: 'BUDI (Director)', p: 0.05 }, { n: 'Shareholders < 5% - Scripless', p: 45.15 }] };
  const oi = E.ownerScoreIDX(a, b);
  assert.ok(oi.score > 3 && oi.changes.length === 3 && oi.changes.some((c) => c.kind === 'buyback'), 'controller, buyback and director buying all count');
  assert.strictEqual(E.pushHolderSnap([a], a.holders, '2026-10-01').length, 1, 'unchanged snapshot not stored');
  const fi = E.fundFromIdx(require('./fixtures/fund-idx-BBRI.json')); assert.ok(fi.holders.length > 3 && fi.holders[0].p > 50);
}
console.log('ok — sectors, review, owners');

// ---------- overfitting, HRP, foreign flow, heat working ----------
{
  let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const g = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());
  assert.ok(Math.abs(E.normInv(0.975) - 1.95996) < 1e-3 && Math.abs(E.normCdf(1.96) - 0.975) < 1e-3);
  const noise = Array.from({ length: 600 }, () => Array.from({ length: 20 }, () => 0.01 * g()));
  const pn = E.pboCscv(noise, 12); assert.strictEqual(pn.splits, 924); assert.ok(pn.pbo > 0.25 && pn.pbo < 0.75, 'noise: picking the best is a coin flip');
  const edge = noise.map((r) => r.map((v, j) => (j === 3 ? v + 0.002 : v)));
  assert.ok(E.pboCscv(edge, 12).pbo < 0.05, 'a real edge survives cross-validation');
  const st = E.retStats(noise.map((r) => r[0])), many = E.deflatedSharpe(st, 200, 0.002), few = E.deflatedSharpe(st, 2, 0.002);
  assert.ok(many.sr0 > few.sr0 && many.dsr <= few.dsr, 'more trials raise the bar');
  assert.ok(E.tBar(7) > E.tBar(1) && Math.abs(E.tBar(1) - 1.96) < 0.01);
  // report from a backtest-shaped object
  const dates = Array.from({ length: 300 }, (_, i) => new Date(Date.UTC(2026, 0, 1) + i * 864e5).toISOString().slice(0, 10));
  const mk = (drift) => { let v = 100; return dates.map(() => (v *= 1 + drift + 0.01 * g())); };
  const rep = E.overfitReport({ dates, results: { a: { index: mk(0) }, b: { index: mk(0) }, c: { index: mk(0.003) } } }, null, { trials: 12 });
  assert.ok(rep.cscv && rep.strat.c.dsr > rep.strat.a.dsr && rep.trials === 12, 'report ranks the real edge');
  // HRP: two blocks of correlated assets; weights sum to 1; the riskier block gets less
  const R = Array.from({ length: 400 }, () => { const a = g(), b = g(); return [a + 0.3 * g(), a + 0.3 * g(), a + 0.3 * g(), 2 * (b + 0.3 * g()), 2 * (b + 0.3 * g())].map((x) => x * 0.01); });
  const h = E.hrp(R); assert.ok(Math.abs(h.w.reduce((s, x) => s + x, 0) - 1) < 1e-9);
  assert.ok(h.w[3] + h.w[4] < h.w[0] + h.w[1] + h.w[2], 'riskier cluster gets less'); assert.ok(h.vol.hrp < h.vol.ew);
  assert.deepStrictEqual(new Set(h.order.slice(0, 2)).size, 2); assert.ok(Math.abs(h.rc.hrp.reduce((s, x) => s + x, 0) - 1) < 1e-6);
  const ser = {}; ['A', 'B', 'C', 'D'].forEach((k, j) => { let v = 100; ser['us:' + k] = { dates: dates.concat(dates.map((d) => d.replace('2026', '2027'))), close: [] }; for (let i = 0; i < 600; i++) ser['us:' + k].close.push(v *= 1 + 0.0003 + 0.01 * (j + 1) * g()); });
  const hb = E.hrpBacktest(ser, Object.keys(ser), { lookback: 120, every: 21 }); assert.ok(hb && hb.curve.hrp.length > 100 && hb.stats.hrp.vol < hb.stats.ew.vol);
  // KSEI foreign ownership
  const k1 = E.kseiParse(fs.readFileSync(path.join(__dirname, 'fixtures/ksei-20261130.txt'), 'utf8')), k0 = E.kseiParse(fs.readFileSync(path.join(__dirname, 'fixtures/ksei-20261030.txt'), 'utf8'));
  const fk = E.flowFromKsei(k1, k0); assert.strictEqual(k1.asOf, '2026-11-30'); assert.ok(fk['idx:BBCA'].dpp > 0 && fk['idx:TLKM'].dpp < 0 && fk['idx:BBCA'].fpct > 60);
  assert.deepStrictEqual(E.ipotForeign('<td>T. Val : 1.7 T</td><td>F. NVal : -2.3 T</td>'), { buy: 1.7e12, net: -2.3e12, sell: 4e12 });
  let led = E.mergeFlowDaily({}, [{ key: 'idx:BBCA', d: '2026-12-18', net: 5e10, src: 'news' }, { key: 'idx:BBCA', d: '2026-12-19', net: -1e10, src: 'news' }]);
  led = E.mergeFlowDaily(led, [{ key: 'idx:BBCA', d: '2026-12-18', net: 6e10, src: 'ipot' }, { key: 'idx:BBCA', d: '2026-12-19', net: 9e10, src: 'news' }]);
  assert.deepStrictEqual(led['idx:BBCA'].map((x) => x.net), [6e10, 9e10], 'complete source replaces news; same rank updates');
  // heat with a flow group, and its working
  const S = {}, keys = ['idx:A1', 'idx:A2', 'idx:A3', 'idx:A4'];
  keys.forEach((k, j) => { let v = 1000; S[k] = { dates: dates.slice(0, 200), close: [], vol: [] }; for (let i = 0; i < 200; i++) { S[k].close.push(v *= 1 + 0.001 * (j - 1.5) + 0.01 * g()); S[k].vol.push(1e6); } });
  const flow = E.flowRecords({ 'idx:A1': [{ d: 'x', net: 5e9 }, { d: 'y', net: 5e9 }, { d: 'z', net: 5e9 }], 'idx:A2': [{ d: 'x', net: -5e9 }, { d: 'y', net: 0 }, { d: 'z', net: -5e9 }], 'idx:A3': [{ d: 'x', net: 0 }, { d: 'y', net: 1e8 }, { d: 'z', net: 0 }] }, { 'idx:A4': { dpp: 0.5, dIDR: 3e10 } });
  const scan = E.scanThemes({ themes: [{ id: 't', name: 'T', keys }], series: S, flow, now: '2026-12-21T00:00:00Z' });
  const row = scan.themes.t.rows.find((r) => r.key === 'idx:A1'), wk = E.unpackWorking(row.x);
  assert.ok(row.flow > 0 && wk.groups.flow.score > 0 && wk.groups.flow.parts[0].z != null, 'net buying lifts flow');
  const sum = Object.values(wk.groups).reduce((s, G) => s + G.contrib, 0); assert.ok(Math.abs(sum - row.heat) < 0.01, 'contributions add up to heat');
  assert.strictEqual(scan.themes.t.coverage.flow, 4);
}
console.log('ok — overfitting, HRP, foreign flow, heat working');

// ---------- live flag and group drawdown alert ----------
{
  const strategies2 = [{ id: 'a', name: 'A', type: 'rebalance', enabled: true, capital: 10e6, group: 'Mine', params: { targets: { 'us:SPY': 1 }, driftPct: 5 } },
    { id: 'b', name: 'B', type: 'rebalance', enabled: true, capital: 10e6, live: true, group: 'Mine', params: { targets: { 'us:QQQ': 1 }, driftPct: 5 } }];
  const mk = { 'us:SPY': { price: 700 }, 'us:QQQ': { price: 600 } };
  const live = E.run({ now, mode: 'live', fx, strategies: strategies2, book: null, market: mk });
  assert.ok(live.tickets.length > 0 && live.tickets.every((t) => t.strat === 'b'), 'only the live-marked strategy makes tickets');
  const none = E.run({ now, mode: 'live', fx, strategies: strategies2.map((x) => ({ ...x, live: false })), book: null, market: mk });
  assert.strictEqual(none.tickets.length, 0); assert.ok(none.warnings.some((w) => /marked live/.test(w)));
  const paper = E.run({ now, mode: 'paper', fx, strategies: strategies2, book: null, market: mk });
  assert.ok(paper.fills.some((f) => f.strat === 'a') && paper.fills.some((f) => f.strat === 'b'), 'paper runs everything');
  // group drawdown from stored peaks
  const bk = { meta: { a: { eq: 8.5e6, peak: 10e6 }, b: { eq: 8.4e6, peak: 10e6 } } };
  const al = [{ id: 'g', kind: 'group_dd', group: 'Mine', value: 15, book: 'paper' }];
  const r1 = E.evalAlerts(al, { books: { paper: bk }, strategies: strategies2, now });
  assert.strictEqual(r1.fired.length, 1); assert.ok(/15.5% below/.test(r1.fired[0].msg));
  assert.strictEqual(E.evalAlerts([{ ...al[0], state: r1.state.g }], { books: { paper: bk }, strategies: strategies2, now }).fired.length, 0, 'fires once per breach');
  assert.ok(paper.book.meta.a.eq > 0, 'run stores current sleeve equity');
}
console.log('ok — live flag, group drawdown alert');
