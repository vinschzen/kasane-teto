/*
 * kasane-teto engine — pure, deterministic strategy evaluation.
 * Same file runs in the browser (window.KTEngine) and in Node (require).
 *
 * Asset keys: "us:SPY" (US stock, USD), "idx:BBCA" (IDX stock, IDR, lots of 100), "cx:BTC" (crypto, IDR).
 * All books are valued in IDR. USD assets convert at input.fx (USD->IDR).
 *
 * Books never place orders. In paper mode orders are filled into the book at the
 * reference price (fees applied). In live mode the same orders come back as tickets
 * for the human to execute in the broker app; the book changes only when a ticket
 * is confirmed with applyFill().
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KTEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CCY = { us: 'USD', idx: 'IDR', cx: 'IDR' };
  const ORDER_TYPE = { us: 'MARKET', idx: 'LIMIT', cx: 'MARKET' };
  const DEFAULT_FEES = { us: 15, idxBuy: 15, idxSell: 25, cx: 20 }; // basis points, paper assumptions
  const TYPES = ['rebalance', 'trend', 'meanrev', 'dca', 'model', 'theme', 'sector'];
  const MODELS = { ridge: 'Ridge regression', gbm: 'Gradient-boosted trees', kronos: 'Kronos (candlestick foundation model)', chronos2: 'Chronos-2 (Amazon)', chronos3: 'Chronos-3 mini (Amazon)', timesfm25: 'TimesFM 2.5 (Google)', moirai2: 'Moirai 2.0 (Salesforce)' };
  const FOUNDATION_IDS = ['kronos', 'chronos2', 'chronos3', 'timesfm25', 'moirai2'];

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const parseKey = (k) => { const i = String(k).indexOf(':'); return { cls: k.slice(0, i), sym: k.slice(i + 1) }; };
  const posId = (sid, key) => sid + '|' + key;
  const pct = (x) => (x * 100).toFixed(1) + '%';

  function feeBps(cls, side, fees) {
    const f = Object.assign({}, DEFAULT_FEES, fees || {});
    if (cls === 'us') return f.us;
    if (cls === 'cx') return f.cx;
    return side === 'BUY' ? f.idxBuy : f.idxSell;
  }
  function fxFactor(cls, fx) { return CCY[cls] === 'USD' ? fx : 1; }
  function roundQty(cls, q) {
    if (!(q > 0)) return 0;
    if (cls === 'idx') return Math.floor(q / 100) * 100;
    if (cls === 'us') return Math.floor(q * 1e4) / 1e4;
    return Math.floor(q * 1e8) / 1e8;
  }

  function emptyBook() { return { sleeves: {}, positions: {}, meta: {} }; }
  function normBook(b) {
    const o = b ? clone(b) : emptyBook();
    o.sleeves = o.sleeves || {}; o.positions = o.positions || {}; o.meta = o.meta || {};
    return o;
  }

  /* ---------- what a run needs ---------- */
  function strategyKeys(s) {
    const p = s.params || {};
    if (s.type === 'rebalance') return Object.keys(p.targets || {});
    if (s.type === 'trend' || s.type === 'meanrev' || s.type === 'model' || s.type === 'theme') return (p.symbols || []).slice();
    if (s.type === 'sector') return [...new Set([...(p.symbols || []), ...(p.regime !== false ? [p.marketKey || 'us:SPY'] : [])])];
    if (s.type === 'dca') return (p.legs || []).map((l) => l.key);
    return [];
  }
  function heldKeys(book) {
    return Object.values((book && book.positions) || {}).filter((p) => p.qty > 0).map((p) => p.key);
  }
  /** Which keys need a price, and which need technicals (DAILY). Pass every book you will value. */
  function requiredData(strategies, books) {
    const prices = new Set(), tech = new Set(), ml = new Set(), models = new Set(), heat = new Set(), rot = new Set();
    for (const s of strategies || []) {
      if (!s.enabled) continue;
      strategyKeys(s).forEach((k) => prices.add(k));
      if (s.type === 'trend' || s.type === 'meanrev') (s.params.symbols || []).forEach((k) => tech.add(k));
      if (s.type === 'model') { (s.params.symbols || []).forEach((k) => ml.add(k)); models.add(s.params.model || 'gbm'); }
      if (s.type === 'theme' && s.params.theme) heat.add(s.params.theme);
      if (s.type === 'sector') { (s.params.symbols || []).forEach((k) => rot.add(k)); if (s.params.regime !== false) tech.add(s.params.marketKey || 'us:SPY'); }
    }
    const corp = new Set([...prices].filter((k) => !k.startsWith('cx:')));
    for (const b of books || []) heldKeys(b).forEach((k) => prices.add(k));
    const group = (set) => { const g = { us: [], idx: [], cx: [] }; set.forEach((k) => { const { cls, sym } = parseKey(k); (g[cls] = g[cls] || []).push(sym); }); return g; };
    return { prices: [...prices].sort(), tech: [...tech].sort(), pricesByClass: group(prices), techByClass: group(tech),
      ml: [...ml].sort(), mlByClass: group(ml), models: [...models].sort(), heat: [...heat].sort(), rot: [...rot].sort(), corp: [...corp].sort(), corpByClass: group(corp) };
  }

  /* ---------- valuation ---------- */
  function priceOf(market, key) { const m = market && market[key]; return m && m.price > 0 ? m.price : null; }
  function positionValueIDR(pos, market, fx) {
    const px = priceOf(market, pos.key) ?? pos.last ?? pos.avg;
    return pos.qty * px * fxFactor(pos.cls, fx);
  }
  function sleeveEquity(book, sid, market, fx) {
    const sl = book.sleeves[sid] || { cash: 0 };
    let eq = sl.cash, inv = 0;
    for (const p of Object.values(book.positions)) if (p.strat === sid && p.qty > 0) inv += positionValueIDR(p, market, fx);
    return { equity: eq + inv, cash: sl.cash, invested: inv };
  }
  function valueBook(book, market, fx) {
    book = normBook(book);
    const by = {}; let equity = 0, cash = 0;
    for (const sid of Object.keys(book.sleeves)) { const e = sleeveEquity(book, sid, market, fx); e.funded = book.sleeves[sid].funded || 0; by[sid] = e; equity += e.equity; cash += e.cash; }
    return { equityIDR: equity, cashIDR: cash, byStrat: by };
  }

  /* ---------- fills ---------- */
  /** Apply one executed order to a book (paper fill, or a confirmed live ticket). Returns {book, fill}. */
  function applyFill(bookIn, o, fx, fees) {
    const book = normBook(bookIn);
    const { cls, sym } = parseKey(o.key);
    const f = fxFactor(cls, fx);
    const bps = feeBps(cls, o.side, fees) / 1e4;
    const gross = o.qty * o.price * f;
    const fee = gross * bps;
    const sl = book.sleeves[o.strat] = book.sleeves[o.strat] || { cash: 0, funded: 0 };
    const id = posId(o.strat, o.key);
    const pos = book.positions[id] = book.positions[id] || { key: o.key, cls, sym, strat: o.strat, qty: 0, avg: 0, ccy: CCY[cls] };
    if (o.side === 'BUY') {
      sl.cash -= gross + fee;
      const nq = pos.qty + o.qty;
      pos.avg = nq > 0 ? (pos.avg * pos.qty + o.price * o.qty) / nq : 0;
      pos.qty = nq;
    } else {
      const q = Math.min(o.qty, pos.qty);
      sl.cash += q * o.price * f * (1 - bps);
      pos.qty = +(pos.qty - q).toFixed(8);
      if (pos.qty <= 0) delete book.positions[id];
    }
    if (book.positions[id]) book.positions[id].last = o.price;
    return { book, fill: { ...o, cls, sym, ccy: CCY[cls], grossIDR: gross, feeIDR: fee } };
  }


  /* ---------- realistic fills: IDX ticks and price limits, spread and slippage ---------- */
  // IDX tick size (fraksi harga) by price.
  function idxTick(p) { return p < 200 ? 1 : p < 500 ? 2 : p < 2000 ? 5 : p < 5000 ? 10 : 25; }
  function toTick(p, dir) { const t = idxTick(p); const q = p / t; return (dir > 0 ? Math.ceil(q - 1e-9) : dir < 0 ? Math.floor(q + 1e-9) : Math.round(q)) * t; }
  // Daily auto-rejection limits (ARA up, ARB down) from the previous close, by the rule in force on `date`.
  // ARB: 15% until 18 Oct 2026; temporary asymmetric 7% from 19 Oct to 31 Dec 2026 (Rp1 at or below Rp14);
  // symmetric with ARA from 1 Jan 2027. ARA: 35% up to Rp200, 25% up to Rp5,000, 20% above; Rp1 at or below Rp10.
  function idxLimits(ref, date) {
    const d = String(date || '').slice(0, 10);
    const ara = ref <= 10 ? null : ref <= 200 ? 0.35 : ref <= 5000 ? 0.25 : 0.2;
    let arb;
    if (d >= '2027-01-01') arb = ara;
    else if (d >= '2026-10-19') arb = ref <= 14 ? null : 0.07;
    else arb = ref <= 10 ? null : 0.15;
    const hi = ara == null ? ref + 1 : toTick(ref * (1 + ara), -1), lo = arb == null ? Math.max(1, ref - 1) : toTick(ref * (1 - arb), 1);
    return { lo, hi, ara, arb };
  }
  const DEFAULT_FILL = { model: 'realistic', spreadBps: { us: 4, cx: 10 }, slipBps: { us: 3, idx: 0, cx: 5 }, idxTicks: 1 };
  // The price an order would really get. `m` is the market entry; m.exec (backtests) is the next session's open.
  function execPrice(side, key, m, fill, date) {
    const { cls } = parseKey(key), F = Object.assign({}, DEFAULT_FILL, fill || {});
    const ex = m && m.exec, base = ex && ex.price > 0 ? ex.price : m && m.price;
    if (!(base > 0)) return { price: null, why: 'no price' };
    if (ex && ex.locked) return { price: null, why: 'locked at its daily limit (no trading range)' };
    if (F.model === 'mid') return { price: base };
    const dir = side === 'BUY' ? 1 : -1;
    if (cls === 'idx') {
      let px = toTick(base, dir) + dir * (F.idxTicks ?? 1) * idxTick(base);
      const slip = ((F.slipBps || {}).idx || 0) / 1e4; if (slip) px = toTick(px * (1 + dir * slip), dir);
      const ref = ex && ex.ref > 0 ? ex.ref : m.prevClose;
      if (ref > 0) {
        const L = idxLimits(ref, ex && ex.date ? ex.date : date);
        if (side === 'BUY' && base >= L.hi) return { price: null, why: `at its upper limit (ARA ${L.hi})` };
        if (side === 'SELL' && base <= L.lo) return { price: null, why: `at its lower limit (ARB ${L.lo})` };
        px = Math.min(L.hi, Math.max(L.lo, px));
      }
      return { price: Math.max(1, px) };
    }
    const bps = (((F.spreadBps || {})[cls] || 0) / 2 + ((F.slipBps || {})[cls] || 0)) / 1e4;
    return { price: base * (1 + dir * bps) };
  }

  /* ---------- corporate actions: dividends, splits, rights, AGMs, earnings ---------- */
  const DEFAULT_DIVTAX = { us: 0.15, idx: 0.10, cx: 0 };
  const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  // "30 Dec '26" -> "2026-12-30"; "29 Jan" (no year) -> next occurrence after `ref`.
  function corpDate(t, ref) {
    const m = /(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?\s*(?:'?(\d{2,4}))?/.exec(String(t || '')); if (!m) return null;
    const mo = MON[m[2].toLowerCase()]; if (!mo) return null;
    let y = m[3] ? +m[3] : null; if (y != null && y < 100) y += 2000;
    const mk = (yy) => `${yy}-${String(mo).padStart(2, '0')}-${String(+m[1]).padStart(2, '0')}`;
    if (y) return mk(y);
    const r = ref ? new Date(ref) : new Date(), cand = mk(r.getUTCFullYear());
    return cand >= r.toISOString().slice(0, 10) ? cand : mk(r.getUTCFullYear() + 1);
  }
  const num = (v) => { const x = parseFloat(String(v ?? '').replace(/[^0-9.,-]/g, '').replace(/,/g, '')); return isFinite(x) ? x : null; };
  // indo_stocks_get_fundamentals payload -> compact event list
  function corpFromIdx(payload) {
    const ca = (payload && payload.data && payload.data.corporateActions) || {};
    const ev = [];
    for (const [when, arr] of [['past', ca.past], ['upcoming', ca.upcoming]]) for (const a of arr || []) {
      const f = Object.fromEntries((a.fields || []).map((x) => [x.key, x.value]));
      const t = String(a.type || '').toUpperCase();
      if (t === 'DIVIDEND') ev.push({ type: 'div', amt: num(a.value), cum: corpDate(f['Cum Date']), ex: corpDate(f['Ex Date']), pay: corpDate(f['Pay Date']), rec: corpDate(f['Rec Date']), upcoming: when === 'upcoming' });
      else if (t === 'STOCK_SPLIT' || t === 'REVERSE_SPLIT') { const [a1, b1] = String(a.value || '').split(':').map(Number); if (a1 > 0 && b1 > 0) ev.push({ type: 'split', ratio: b1 / a1, date: corpDate(f['Split Date'] || f['Ex Date']), label: a.value, upcoming: when === 'upcoming' }); }
      else if (t === 'RIGHTS_ISSUE') ev.push({ type: 'rights', label: a.value, price: num(f['Right Price']), cum: corpDate(f['Cum Date']), ex: corpDate(f['Ex Date']), upcoming: when === 'upcoming' });
      else if (/^RUPS/.test(t)) ev.push({ type: 'agm', date: corpDate(f['Date'] || f['RUPS Date'] || f['Meeting Date'] || Object.values(f)[0]), label: a.title || 'Shareholder meeting', upcoming: when === 'upcoming' });
      else if (t === 'WARRANT') ev.push({ type: 'warrant', label: a.value, ex: corpDate(f['Ex Date']), upcoming: when === 'upcoming' });
    }
    return { cls: 'idx', events: ev.filter((e) => e.ex || e.date || e.cum), yield: null, fund: fundFromIdx(payload) };
  }
  // us_stocks_get_fundamentals payload -> trailing yield and next earnings date
  function corpFromUs(payload, now) {
    const d = (payload && payload.data) || {}, fd = d.fundamentals || {};
    const ks = Object.fromEntries((d.keyStats || []).map((x) => [x.key, x.value]));
    const divR = ((fd.ratios || []).find((r) => r.key === 'dividend') || {}).fields || [];
    const y = num((divR.find((x) => x.key === 'dividendYieldTTM') || {}).value ?? ks.DIVIDEND_YIELD);
    const e = (fd.earningsPerShare || {}).earnings || {}, ev = [];
    (e.axisSubValues || []).forEach((t, i) => { if (e.actualEps && e.actualEps[i] == null && /\d/.test(t)) { const dt = corpDate(t, now); if (dt) ev.push({ type: 'earnings', date: dt, label: String(t).replace(/\n/g, ' '), upcoming: true }); } });
    return { cls: 'us', events: ev, yield: y != null ? y / 100 : null, fund: fundFromUs(payload) };
  }
  // Prices from Pluang candles are split-adjusted for some symbols and raw for others. A split whose date shows
  // no matching price jump is already in the prices: drop it, and scale earlier dividends to the adjusted basis.
  function adjustCorpForSeries(corp, series) {
    const out = {};
    for (const [k, c] of Object.entries(corp || {})) {
      const s = series && series[k], ev = (c.events || []).map((e) => ({ ...e }));
      for (const sp of ev.filter((e) => e.type === 'split' && e.date)) {
        let raw = false;
        if (s) { const i = s.dates.findIndex((d) => d >= sp.date); if (i > 0) { const jump = s.close[i - 1] / ((s.open && s.open[i]) || s.close[i]); raw = Math.abs(Math.log(jump / sp.ratio)) < Math.log(1.35); } }
        sp.inPrices = !raw;
        if (!raw) for (const d of ev) if (d.type === 'div' && d.ex && d.ex < sp.date) d.amt = d.amt / sp.ratio;
      }
      out[k] = { ...c, events: ev.filter((e) => !(e.type === 'split' && e.inPrices)) };
    }
    return out;
  }
  // Credit dividends (on the pay date, for shares held at the cum date) and apply splits to a book, in place.
  // US dividends have no dates in Pluang's data: they accrue daily at the trailing yield and are marked estimated.
  function applyCorp(book, corp, today, fx, divTax, runId, now, label) {
    const income = [], meta = book.meta._corp = book.meta._corp || {};
    const tax = Object.assign({}, DEFAULT_DIVTAX, divTax || {});
    const last = meta.last;
    meta.pending = meta.pending || [];
    if (!last) { meta.last = today; return income; }
    if (today <= last) return income;
    const credit = (strat, key, amt, perShare, qty, reason, est) => {
      const { cls, sym } = parseKey(key), sl = book.sleeves[strat]; if (!sl || !(amt > 0)) return;
      const gross = amt / (1 - tax[cls]), t = gross - amt; sl.cash += amt;
      income.push({ id: `${runId}-div-${income.length + 1}`, runId, ts: now, strat, key, cls, sym, side: 'DIV', qty, price: perShare, ccy: CCY[cls], grossIDR: gross, feeIDR: t, valueIDR: amt, reason, est: !!est, book: label });
    };
    for (const [key, c] of Object.entries(corp || {})) {
      const { cls } = parseKey(key), f = fxFactor(cls, fx);
      const held = Object.values(book.positions).filter((p) => p.key === key && p.qty > 0);
      for (const e of c.events || []) {
        if (e.type === 'div' && e.ex && e.amt > 0 && e.ex > last && e.ex <= today) for (const p of held) {
          const amt = p.qty * e.amt * f * (1 - tax[cls]);
          meta.pending.push({ strat: p.strat, key, amt, perShare: e.amt, qty: p.qty, pay: e.pay || e.ex, ex: e.ex });
        }
        if (e.type === 'split' && e.date && e.date > last && e.date <= today && e.ratio > 0) for (const p of held) { p.qty = roundQty(cls, p.qty * e.ratio); p.avg = p.avg / e.ratio; }
      }
      if (cls === 'us' && c.yield > 0 && held.length) {
        const days = Math.min(10, Math.round((Date.parse(today) - Date.parse(last)) / 864e5));
        for (const p of held) { const v = p.qty * (p.last || p.avg) * f; credit(p.strat, key, v * c.yield * days / 365 * (1 - tax.us), null, p.qty, `est. dividend at ${(c.yield * 100).toFixed(2)}% yield, ${days}d`, true); }
      }
    }
    meta.pending = meta.pending.filter((x) => { if (x.pay <= today) { credit(x.strat, x.key, x.amt, x.perShare, x.qty, `dividend ${x.perShare}/share, ex ${x.ex}`); return false; } return true; });
    meta.last = today;
    return income;
  }


  /* ---------- market calendar (verified Dec 2026: BEI Peng-00169/BEI.POP/09-2026, NYSE, Federal Reserve 12 Nov 2026, BLS) ---------- */
  const MARKET_CAL = {
    idxHolidays: [['2026-12-24', 'Christmas joint leave'], ['2026-12-25', 'Christmas'], ['2026-12-31', 'Exchange holiday'], ['2027-01-01', 'New Year'], ['2027-01-05', 'Isra Mi’raj'],
      ['2027-02-05', 'Chinese New Year joint leave'], ['2027-03-08', 'Nyepi'], ['2027-03-09', 'Eid al-Fitr joint leave'], ['2027-03-10', 'Eid al-Fitr'], ['2027-03-11', 'Eid al-Fitr'],
      ['2027-03-12', 'Eid al-Fitr joint leave'], ['2027-03-15', 'Eid al-Fitr joint leave'], ['2027-03-25', 'Good Friday joint leave'], ['2027-03-26', 'Good Friday'], ['2027-05-06', 'Ascension'],
      ['2027-05-17', 'Eid al-Adha'], ['2027-05-18', 'Eid al-Adha joint leave'], ['2027-05-19', 'Vesak joint leave'], ['2027-05-20', 'Vesak'], ['2027-06-01', 'Pancasila Day'],
      ['2027-08-17', 'Independence Day'], ['2027-12-24', 'Christmas joint leave'], ['2027-12-31', 'Exchange holiday']],
    usHolidays: [['2026-12-25', 'Christmas'], ['2027-01-01', 'New Year'], ['2027-01-18', 'Martin Luther King Jr. Day'], ['2027-02-15', 'Washington’s Birthday'], ['2027-03-26', 'Good Friday'],
      ['2027-05-31', 'Memorial Day'], ['2027-06-18', 'Juneteenth (observed)'], ['2027-07-05', 'Independence Day (observed)'], ['2027-09-06', 'Labor Day'], ['2027-11-25', 'Thanksgiving'], ['2027-12-24', 'Christmas (observed)']],
    usEarlyClose: [['2026-12-24', 'closes 1:00 pm ET'], ['2027-11-26', 'closes 1:00 pm ET']],
    // policy decisions on the second meeting day, 2:00 pm ET; the October 2027 meeting is a strategy review with no decision
    fomc: ['2027-01-27', '2027-03-17', '2027-04-28', '2027-06-09', '2027-07-28', '2027-09-15', '2027-11-17'],
    fomcNote: { '2027-10-27': 'FOMC strategy meeting (no policy decision)' },
    cpi: ['2027-01-13', '2027-02-11', '2027-03-10', '2027-04-13', '2027-05-12', '2027-06-10', '2027-07-14', '2027-08-11', '2027-09-14', '2027-10-14', '2027-11-10', '2027-12-10'],
    jobs: ['2027-01-08', '2027-02-05', '2027-03-05', '2027-04-02', '2027-05-07', '2027-06-04', '2027-07-02', '2027-08-06', '2027-09-03', '2027-10-08', '2027-11-05', '2027-12-03'],
    bi: [], biNote: 'Bank Indonesia publishes its 2027 meeting dates in late December; the cloud run adds them once out.',
  };
  function macroEvents(cal) {
    const c = cal || MARKET_CAL, ev = [];
    for (const [d, n] of c.idxHolidays) ev.push({ date: d, type: 'holiday', mkt: 'idx', label: `IDX closed: ${n}` });
    for (const [d, n] of c.usHolidays) ev.push({ date: d, type: 'holiday', mkt: 'us', label: `US markets closed: ${n}` });
    for (const [d, n] of c.usEarlyClose) ev.push({ date: d, type: 'early', mkt: 'us', label: `US markets ${n}` });
    for (const d of c.fomc) ev.push({ date: d, type: 'macro', mkt: 'us', label: 'Fed rate decision (FOMC)', time: '2:00 pm ET' });
    for (const [d, n] of Object.entries(c.fomcNote || {})) ev.push({ date: d, type: 'macro', mkt: 'us', label: n });
    for (const d of c.cpi) ev.push({ date: d, type: 'macro', mkt: 'us', label: 'US inflation (CPI)', time: '8:30 am ET' });
    for (const d of c.jobs) ev.push({ date: d, type: 'macro', mkt: 'us', label: 'US jobs report', time: '8:30 am ET' });
    for (const x of c.bi || []) ev.push({ date: x.date || x, type: 'macro', mkt: 'idx', label: 'Bank Indonesia rate decision', time: x.time || '' });
    return ev.sort((a, b) => a.date.localeCompare(b.date));
  }
  // US Eastern offset: daylight time from the second Sunday of March to the first Sunday of November
  function usEtOffset(ms) {
    const d = new Date(ms), y = d.getUTCFullYear();
    const nth = (m, n) => { const f = new Date(Date.UTC(y, m, 1)).getUTCDay(); return Date.UTC(y, m, 1 + ((7 - f) % 7) + 7 * (n - 1)); };
    const start = nth(2, 2) + 7 * 3600e3, end = nth(10, 1) + 6 * 3600e3; // 2am local
    return ms >= start && ms < end ? -4 : -5;
  }
  // Session state for IDX (WIB, UTC+7) and US regular hours (09:30–16:00 ET), holiday-aware.
  function sessionStatus(ms, cal) {
    const c = cal || MARKET_CAL, hol = (list, d) => list.some(([x]) => x === d);
    const at = (offH) => { const t = new Date(ms + offH * 3600e3); return { d: t.toISOString().slice(0, 10), wd: t.getUTCDay(), min: t.getUTCHours() * 60 + t.getUTCMinutes() }; };
    const idxSessions = (wd) => (wd === 5 ? [[540, 690], [840, 950]] : [[540, 720], [810, 950]]); // to 15:50 (then pre-closing)
    // IDX
    const w = at(7), idxDay = w.wd >= 1 && w.wd <= 5 && !hol(c.idxHolidays, w.d);
    let idx = { open: false };
    if (idxDay) { const ss = idxSessions(w.wd); for (const [a, b] of ss) if (w.min >= a && w.min < b) idx = { open: true, closesIn: b - w.min, phase: a === 540 ? 'session 1' : 'session 2' }; if (!idx.open && w.min >= 950 && w.min < 960) idx = { open: true, closesIn: 960 - w.min, phase: 'pre-closing' }; if (!idx.open && w.min >= ss[0][1] && w.min < ss[1][0]) idx.phase = 'lunch break'; }
    if (!idx.open) idx.opensIn = nextOpen(ms, 7, (d, wd) => wd >= 1 && wd <= 5 && !hol(c.idxHolidays, d), (wd) => idxSessions(wd).map((s) => s[0]));
    // US
    const off = usEtOffset(ms), u = at(off), usDay = u.wd >= 1 && u.wd <= 5 && !hol(c.usHolidays, u.d), early = c.usEarlyClose.some(([x]) => x === u.d);
    let us = { open: false, early };
    const closeMin = early ? 780 : 960;
    if (usDay && u.min >= 570 && u.min < closeMin) us = { open: true, closesIn: closeMin - u.min, early };
    if (!us.open) us.opensIn = nextOpen(ms, null, (d, wd) => wd >= 1 && wd <= 5 && !hol(c.usHolidays, d), () => [570]);
    return { idx, us };
  }
  // minutes until the next session start; offH null means US Eastern (DST-aware)
  function nextOpen(ms, offH, isDay, startsOf) {
    for (let day = 0; day < 12; day++) {
      const probe = ms + day * 864e5, off = offH == null ? usEtOffset(probe) : offH, t = new Date(probe + off * 3600e3);
      const d = t.toISOString().slice(0, 10), wd = t.getUTCDay(); if (!isDay(d, wd)) continue;
      const nowMin = day === 0 ? t.getUTCHours() * 60 + t.getUTCMinutes() : -1;
      for (const st of startsOf(wd)) if (st > nowMin) { const dayStart = Date.parse(d + 'T00:00:00Z') - off * 3600e3; return Math.round((dayStart + st * 60e3 - ms) / 60e3); }
    }
    return null;
  }

  /* ---------- fundamentals (from the same Pluang fundamentals payloads as corporate actions) ---------- */
  const big = (v) => { const m = /([-\d.,]+)\s*([KMBT])?/i.exec(String(v || '')); if (!m) return null; const x = parseFloat(m[1].replace(/,/g, '')); return isFinite(x) ? x * ({ K: 1e3, M: 1e6, B: 1e9, T: 1e12 }[(m[2] || '').toUpperCase()] || 1) : null; };
  const pctN = (v) => { const x = num(v); return x == null ? null : x / 100; };
  function fundFromIdx(payload) {
    const d = (payload && payload.data) || {}, fd = d.fundamentals || {}, prof = d.companyProfile || {};
    const r = {}; for (const g of fd.ratios || []) for (const f of g.fields || []) r[g.key + '.' + f.key] = f.value;
    const ov = Object.fromEntries(((fd.overview || {}).data || []).map((x) => [x.key, x.value]));
    return { holders: holdersFromIdx(payload).slice(0, 12), name: prof.name || null, sector: prof.sector || null, pe: num(r['valuation.pe']), pb: num(r['valuation.pb']), roe: pctN(r['profitability.roe']), npm: pctN(r['profitability.npm']),
      divYield: pctN(r['dividend.ttm']), eps: num(ov.eps), bvps: num(ov.bvps), netIncome: big(ov.net_income), revenue: big(ov.revenue), ccy: 'IDR' };
  }
  function fundFromUs(payload) {
    const d = (payload && payload.data) || {}, fd = d.fundamentals || {}, ks = Object.fromEntries((d.keyStats || []).map((x) => [x.key, x.value]));
    const r = {}; for (const g of fd.ratios || []) for (const f of g.fields || []) r[g.key + '.' + f.key] = f.value;
    const pt = fd.priceTarget || {}, ar = fd.analystRatings || {};
    return { name: (d.companyProfile && d.companyProfile.name) || null, sector: ks.SECTOR || null, mcapUSD: big(ks.MARKET_CAP), pe: num(r['valuation.pe']), pb: num(r['valuation.pb']), roe: pctN(r['profitability.roe']), npm: pctN(r['profitability.npm']),
      divYield: pctN(r['dividend.dividendYieldTTM'] ?? ks.DIVIDEND_YIELD), target: pt.targetConsensus ?? null, buyPct: ar.buyPercentage != null ? ar.buyPercentage / 100 : null, analysts: ar.totalAnalystRatingCount ?? null, ccy: 'USD' };
  }

  /* ---------- social posts (X, Threads, Reddit via a scraper service) ---------- */
  const firstOf = (o, ks) => { for (const k of ks) { const v = k.split('.').reduce((a, p) => (a == null ? a : a[p]), o); if (v != null && v !== '') return v; } return null; };
  function normPost(src, it) {
    const text = String(firstOf(it, ['text', 'full_text', 'fullText', 'body', 'title', 'caption', 'content', 'post_text']) || '');
    const title = firstOf(it, ['title']); const t = title && text !== title ? title + ' — ' + text : text;
    const tsRaw = firstOf(it, ['createdAt', 'created_at', 'postedAt', 'posted_at', 'timestamp', 'date', 'taken_at', 'created_utc']);
    let ts = typeof tsRaw === 'number' ? (tsRaw < 1e12 ? tsRaw * 1e3 : tsRaw) : Date.parse(tsRaw);
    if (!isFinite(ts)) ts = null;
    const n = (ks) => +firstOf(it, ks) || 0;
    return { src, t: t.replace(/\s+/g, ' ').slice(0, 280), ts: ts ? new Date(ts).toISOString() : null, url: firstOf(it, ['url', 'twitterUrl', 'post_url', 'postUrl', 'permalink', 'link']),
      author: firstOf(it, ['author.userName', 'author.username', 'username', 'user.username', 'author', 'ownerUsername']),
      eng: n(['likeCount', 'favorite_count', 'like_count', 'likes', 'upVotes', 'score', 'ups']) + n(['replyCount', 'reply_count', 'numberOfComments', 'num_comments', 'replies']) + n(['retweetCount', 'retweet_count', 'repost_count', 'reposts', 'quoteCount']) };
  }
  function socialStats(posts, now) {
    const t0 = typeof now === 'number' ? now : Date.parse(now || new Date().toISOString());
    const ok = (posts || []).filter((p) => p.ts && t0 - Date.parse(p.ts) <= 7 * 864e5 && t0 - Date.parse(p.ts) >= -36e5);
    const in24 = ok.filter((p) => t0 - Date.parse(p.ts) <= 864e5), by = {};
    for (const p of ok) by[p.src] = (by[p.src] || 0) + 1;
    const top = ok.slice().sort((a, b) => b.eng - a.eng).slice(0, 3);
    return { n24: in24.length, n7: ok.length, eng24: in24.reduce((a, p) => a + p.eng, 0), bySrc: by, top };
  }
  // search phrasing per source for a key; IDX names lean on Indonesian ("saham")
  function socialQueries(key, name) {
    const { cls, sym } = parseKey(key), nm = name ? String(name).replace(/\b(Tbk|Inc|Corp|Corporation|PT|Ltd|Class [A-Z]|Common Stock)\.?/gi, '').replace(/\s+/g, ' ').trim() : null;
    if (cls === 'idx') return { x: `($${sym} OR "saham ${sym}") -filter:retweets`, reddit: `${sym} saham`, threads: `saham ${sym}` };
    if (cls === 'cx') return { x: `$${sym} -filter:retweets lang:en`, reddit: `${sym} crypto`, threads: `$${sym}` };
    return { x: `($${sym}${nm ? ` OR "${nm}"` : ''}) -filter:retweets lang:en`, reddit: `${sym} stock`, threads: `$${sym}` };
  }

  /* ---------- performance, exposure, correlation, goals, tax ---------- */
  // Replay fills in time order with average cost: realized P&L per sell, fees, dividends, per strategy and per key.
  function perfBreakdown(fills, book, market, fx) {
    const pos = {}, out = { byStrat: {}, byKey: {}, perFill: {} };
    const acc = (m, k) => (m[k] = m[k] || { realized: 0, unrealized: 0, dividends: 0, fees: 0, bought: 0, sold: 0, trades: 0, wins: 0, closes: 0 });
    for (const f of (fills || []).slice().sort((a, b) => String(a.ts).localeCompare(String(b.ts)))) {
      const id = f.strat + '|' + f.key, p = pos[id] = pos[id] || { qty: 0, cost: 0 }, s = acc(out.byStrat, f.strat), k = acc(out.byKey, f.key);
      if (f.side === 'DIV') { s.dividends += f.valueIDR || 0; k.dividends += f.valueIDR || 0; continue; }
      const gross = f.grossIDR || 0, fee = f.feeIDR || 0; s.fees += fee; k.fees += fee; s.trades++; k.trades++;
      if (f.side === 'BUY') { p.qty += f.qty; p.cost += gross + fee; s.bought += gross; k.bought += gross; }
      else if (f.side === 'SELL' && p.qty > 0) {
        const q = Math.min(f.qty, p.qty), basis = p.cost * (q / p.qty), r = gross - fee - basis;
        p.cost -= basis; p.qty -= q; s.realized += r; k.realized += r; s.sold += gross; k.sold += gross; s.closes++; k.closes++; if (r > 0) { s.wins++; k.wins++; }
        out.perFill[f.id] = { realized: r, ret: basis > 0 ? r / basis : null };
      }
    }
    for (const p of Object.values(normBook(book).positions)) if (p.qty > 0) {
      const v = positionValueIDR(p, market, fx), cost = p.qty * p.avg * fxFactor(p.cls, fx), u = v - cost;
      acc(out.byStrat, p.strat).unrealized += u; acc(out.byKey, p.key).unrealized += u;
    }
    for (const m of [out.byStrat, out.byKey]) for (const x of Object.values(m)) x.total = x.realized + x.unrealized + x.dividends;
    return out;
  }
  function exposure(book, market, fx, fund) {
    const b = normBook(book), rows = [], v = valueBook(b, market, fx), eq = v.equityIDR || 0;
    const add = (m, k, x) => { m[k] = (m[k] || 0) + x; };
    const byClass = {}, byCcy = { IDR: v.cashIDR || 0 }, bySector = {}, byKey = {}, holders = {};
    for (const p of Object.values(b.positions)) if (p.qty > 0) {
      const val = positionValueIDR(p, market, fx);
      add(byClass, p.cls, val); add(byKey, p.key, val);
      add(byCcy, p.cls === 'us' ? 'USD' : p.cls === 'cx' ? 'Crypto (USD-linked)' : 'IDR', val);
      add(bySector, (fund && fund[p.key] && fund[p.key].sector) || (p.cls === 'cx' ? 'Crypto' : 'Unknown'), val);
      (holders[p.key] = holders[p.key] || new Set()).add(p.strat);
    }
    add(byClass, 'cash', v.cashIDR || 0);
    const w = Object.values(byKey).map((x) => (eq ? x / eq : 0)), hhi = w.reduce((a, x) => a + x * x, 0);
    const top = Object.entries(byKey).sort((a, c) => c[1] - a[1]).slice(0, 8).map(([k, x]) => ({ key: k, valueIDR: x, w: eq ? x / eq : 0 }));
    const overlap = Object.entries(holders).filter(([, s]) => s.size > 1).map(([k, s]) => ({ key: k, strats: [...s] }));
    const frac = (m) => Object.entries(m).map(([k, x]) => ({ k, valueIDR: x, w: eq ? x / eq : 0 })).sort((a, c) => c.valueIDR - a.valueIDR);
    return { equityIDR: eq, byClass: frac(byClass), byCcy: frac(byCcy), bySector: frac(bySector), top, hhi, effectiveN: hhi > 0 ? 1 / hhi : 0, overlap };
  }
  function correlation(series, keys, days) {
    const n = days || 90, R = {};
    for (const k of keys) { const s = series[k]; if (!s || s.close.length < 20) continue; const m = {}; const st = Math.max(1, s.close.length - n - 1); for (let i = st; i < s.close.length; i++) m[s.dates[i]] = Math.log(s.close[i] / s.close[i - 1]); R[k] = m; }
    const ks = Object.keys(R), M = ks.map(() => ks.map(() => null));
    for (let i = 0; i < ks.length; i++) for (let j = i; j < ks.length; j++) {
      const a = R[ks[i]], b = R[ks[j]], ds = Object.keys(a).filter((d) => d in b); if (ds.length < 15) continue;
      const xa = ds.map((d) => a[d]), xb = ds.map((d) => b[d]), ma = xa.reduce((p, x) => p + x, 0) / ds.length, mb = xb.reduce((p, x) => p + x, 0) / ds.length;
      let sab = 0, saa = 0, sbb = 0; for (let t = 0; t < ds.length; t++) { sab += (xa[t] - ma) * (xb[t] - mb); saa += (xa[t] - ma) ** 2; sbb += (xb[t] - mb) ** 2; }
      M[i][j] = M[j][i] = saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : null;
    }
    return { keys: ks, M };
  }
  // Goal planner: monthly simulation with lognormal returns. Seeded, so the same inputs give the same answer.
  function goalSim(o) {
    const months = Math.round((o.years || 5) * 12), mu = Math.log(1 + (o.annRet ?? 0.08)) / 12, sd = (o.annVol ?? 0.15) / Math.sqrt(12), n = o.paths || 2000;
    let seed = o.seed || 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
    const gauss = () => { let u = 0, v = 0; while (u === 0) u = rnd(); while (v === 0) v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
    const yearly = Array.from({ length: Math.ceil(months / 12) + 1 }, () => []), finals = [];
    for (let p = 0; p < n; p++) {
      let w = o.start || 0; yearly[0].push(w);
      for (let m = 1; m <= months; m++) { w = w * Math.exp(mu - sd * sd / 2 + sd * gauss()) + (o.monthly || 0) * Math.pow(1 + (o.monthlyGrowth || 0), Math.floor((m - 1) / 12)); if (m % 12 === 0 || m === months) yearly[Math.ceil(m / 12)].push(w); }
      finals.push(w);
    }
    const q = (a, x) => { const b = a.slice().sort((u, v) => u - v); return b[Math.min(b.length - 1, Math.floor(x * b.length))]; };
    const contributed = (o.start || 0) + Array.from({ length: months }, (_, m) => (o.monthly || 0) * Math.pow(1 + (o.monthlyGrowth || 0), Math.floor(m / 12))).reduce((a, x) => a + x, 0);
    return { bands: yearly.map((a, y) => ({ year: y, p10: q(a, 0.1), p50: q(a, 0.5), p90: q(a, 0.9) })), pReach: o.target ? finals.filter((x) => x >= o.target).length / n : null, median: q(finals, 0.5), contributed };
  }
  // Monthly amount that gives the median path the target (expected-growth annuity), for a starting point.
  function monthlyNeeded(o) {
    const months = Math.round((o.years || 5) * 12), r = Math.log(1 + (o.annRet ?? 0.08)) / 12 - ((o.annVol ?? 0.15) ** 2) / 24;
    const g = Math.exp(r), fvStart = (o.start || 0) * Math.pow(g, months), annuity = Math.abs(g - 1) < 1e-12 ? months : (Math.pow(g, months) - 1) / (g - 1);
    return Math.max(0, (o.target - fvStart) / annuity);
  }
  // Indonesian tax view for a calendar year. Estimates from fills; not tax advice.
  function taxSummary(fills, book, market, fx, year, divTax) {
    const t = Object.assign({}, DEFAULT_DIVTAX, divTax || {}), y = String(year), perf = perfBreakdown(fills, null, market, fx), out = { year: +year, idxSaleTax: 0, idxSales: 0, cryptoTax: 0, cryptoSales: 0, divGross: { idx: 0, us: 0 }, divTax: { idx: 0, us: 0 }, usRealized: 0, usRealizedList: [], idxRealized: 0, cxRealized: 0 };
    for (const f of fills || []) {
      if (!String(f.ts || '').startsWith(y)) continue;
      if (f.side === 'SELL') {
        const r = (perf.perFill[f.id] || {}).realized || 0;
        if (f.cls === 'idx') { out.idxSales += f.grossIDR || 0; out.idxSaleTax += (f.grossIDR || 0) * 0.001; out.idxRealized += r; }
        else if (f.cls === 'cx') { out.cryptoSales += f.grossIDR || 0; out.cryptoTax += (f.grossIDR || 0) * 0.0021; out.cxRealized += r; }
        else if (f.cls === 'us') { out.usRealized += r; out.usRealizedList.push({ ts: f.ts, key: f.key, qty: f.qty, price: f.price, realizedIDR: r }); }
      }
      if (f.side === 'DIV' && (f.cls === 'idx' || f.cls === 'us')) { out.divGross[f.cls] += f.grossIDR || 0; out.divTax[f.cls] += f.feeIDR || 0; }
    }
    out.assets = Object.values(normBook(book).positions).filter((p) => p.qty > 0).map((p) => ({ key: p.key, qty: p.qty, cost: p.qty * p.avg * fxFactor(p.cls, fx), value: positionValueIDR(p, market, fx) }));
    out.rates = { idxSale: 0.001, crypto: 0.0021, idxDiv: t.idx, usDiv: t.us };
    return out;
  }
  // Squarified treemap: items [{id, w}] -> rects [{id, x, y, w, h}] inside W×H.
  function treemap(items, W, H) {
    const tot = items.reduce((a, x) => a + Math.max(0, x.w), 0); if (!tot) return [];
    const area = items.filter((x) => x.w > 0).map((x) => ({ ...x, a: x.w / tot * W * H })).sort((a, b) => b.a - a.a), out = [];
    let x = 0, y = 0, w = W, h = H, row = [];
    const worst = (r, side) => { const s = r.reduce((a, b) => a + b.a, 0), mx = Math.max(...r.map((q) => q.a)), mn = Math.min(...r.map((q) => q.a)); return Math.max(side * side * mx / (s * s), (s * s) / (side * side * mn)); };
    const lay = (r) => { const s = r.reduce((a, b) => a + b.a, 0); if (w >= h) { const cw = s / h; let cy = y; for (const q of r) { const ch = q.a / cw; out.push({ id: q.id, x, y: cy, w: cw, h: ch }); cy += ch; } x += cw; w -= cw; } else { const ch = s / w; let cx = x; for (const q of r) { const cw = q.a / ch; out.push({ id: q.id, x: cx, y, w: cw, h: ch }); cx += cw; } y += ch; h -= ch; } };
    for (const it of area) { const side = Math.min(w, h); if (!row.length || worst(row.concat([it]), side) <= worst(row, side)) row.push(it); else { lay(row); row = [it]; } }
    if (row.length) lay(row);
    return out;
  }


  /* ---------- sector catalog: verified on Pluang, Dec 2026 ---------- */
  const CATALOG = [{"id":"def-primes","name":"Defense primes & shipbuilding","sector":"Defense & aerospace","bench":"us:ITA","keys":["us:LMT","us:RTX","us:NOC","us:GD","us:LHX","us:HII","us:BA","us:BWXT","us:BAH"],"pool":["us:SHLD","us:VSAT"]},{"id":"def-tech","name":"Drones, space & defense tech","sector":"Defense & aerospace","bench":"us:SHLD","keys":["us:PLTR","us:RKLB","us:LUNR","us:ONDS","us:PL","us:RDW","us:AXON","us:ASTS","us:BBAI","us:VSAT"],"pool":["us:UMAC","us:SPCE","us:ARKX"]},{"id":"aero-civil","name":"Aerospace supply chain & air mobility","sector":"Defense & aerospace","bench":"us:ITA","keys":["us:GE","us:HWM","us:AER","us:ACHR","us:ATI"],"pool":["us:CRS"]},{"id":"ind-grid","name":"Electrification & grid","sector":"Industrials","bench":"us:GRID","keys":["us:ETN","us:GEV","us:VRT","us:PWR","us:HUBB","us:NVT","us:POWL","us:AMSC"],"pool":["us:FLR"]},{"id":"ind-machine","name":"Machinery & heavy equipment","sector":"Industrials","keys":["us:CAT","us:DE","us:CMI","us:PCAR","us:ITW","us:EMR","us:HON","us:DOV","us:AGCO","idx:UNTR"],"pool":["us:MMM"]},{"id":"ind-build","name":"Construction & building systems","sector":"Industrials","keys":["us:FIX","us:ACM","us:CRH","us:TT","us:CARR","us:JCI"],"pool":["us:MTZ"]},{"id":"ind-transport","name":"Transport & logistics","sector":"Industrials","keys":["us:UNP","us:CSX","us:NSC","us:UPS","us:FDX","us:ODFL","us:XPO","us:DAL","us:UAL","idx:ASSA","idx:SMDR","idx:TMAS"],"pool":["us:JBHT","us:CHRW","us:LUV","idx:BIRD","idx:GIAA"]},{"id":"ind-robot","name":"Robotics & automation","sector":"Industrials","bench":"us:BOTZ","keys":["us:ISRG","us:ROK","us:TER","us:SYM","us:CGNX","us:PATH"]},{"id":"ai-power","name":"AI data centers & power","sector":"Industrials","bench":"us:SMH","keys":["us:VRT","us:ETN","us:GEV","us:CEG","us:VST","us:NRG","us:ANET","us:DELL","us:SMCI","us:EQIX","us:DLR","us:CRWV"],"pool":["us:NBIS","us:IREN","us:CORZ","us:APLD"]},{"id":"chem","name":"Chemicals, petrochemicals & industrial gases","sector":"Materials & chemicals","bench":"us:XLB","keys":["us:DOW","us:LYB","us:DD","us:LIN","us:APD","us:SHW","us:PPG","us:ECL","us:IFF","us:AVNT","idx:TPIA","idx:BRPT","idx:AGII"],"pool":["idx:ESSA"]},{"id":"chem-agri","name":"Fertilizers & crop inputs","sector":"Materials & chemicals","bench":"us:XLB","keys":["us:CF","us:NTR","us:CTVA","us:FMC","us:ADM","us:BG"],"pool":["us:ICL"]},{"id":"mat-battery","name":"Lithium, rare earths & battery metals","sector":"Materials & chemicals","bench":"us:LIT","keys":["us:ALB","us:SQM","us:LAC","us:MP","idx:NCKL","idx:MBMA","idx:INCO","idx:ANTM","idx:MDKA"],"pool":["us:USAR","us:UUUU","idx:HRUM","idx:TINS"]},{"id":"mat-copper","name":"Copper, steel & industrial metals","sector":"Materials & chemicals","bench":"us:COPX","keys":["us:FCX","us:SCCO","us:TECK","us:RIO","us:BHP","us:VALE","us:AA","us:NUE","us:STLD","us:CLF"],"pool":["us:CENX","us:HBM","idx:KRAS"]},{"id":"mat-gold","name":"Gold & silver miners","sector":"Materials & chemicals","bench":"us:GDX","keys":["us:NEM","us:AEM","us:B","us:WPM","us:FNV","us:KGC","us:AU","us:PAAS","us:HL","idx:MDKA","idx:ANTM","idx:BRMS","idx:ARCI","idx:PSAB"],"pool":["us:AG","us:CDE","us:GLD","us:SLV","idx:EMAS"]},{"id":"en-nuclear","name":"Nuclear & uranium","sector":"Energy","bench":"us:URA","keys":["us:CCJ","us:CEG","us:VST","us:OKLO","us:SMR","us:LEU","us:BWXT","us:UEC","us:NXE"],"pool":["us:DNN"]},{"id":"en-renew","name":"Solar, wind & storage","sector":"Energy","bench":"us:ICLN","keys":["us:FSLR","us:ENPH","us:SEDG","us:RUN","us:NXT","us:FLNC","us:EOSE","us:BE","us:PLUG","idx:BREN"],"pool":["us:TAN"]},{"id":"en-midstream","name":"Oilfield services, LNG & midstream","sector":"Energy","bench":"us:XLE","keys":["us:SLB","us:HAL","us:BKR","us:WMB","us:KMI","us:OKE","us:LNG","us:TRGP"],"pool":["us:NOV","us:FTI"]},{"id":"idx-coal","name":"IDX coal, oil & gas","sector":"Energy","keys":["idx:PTBA","idx:ITMG","idx:AADI","idx:ADRO","idx:BUMI","idx:INDY","idx:DEWA","idx:BSSR","idx:MEDC","idx:PGAS","idx:ELSA","idx:AKRA","idx:RAJA"],"pool":["idx:GEMS","idx:ENRG","idx:HRUM"]},{"id":"hc-pharma","name":"Pharma & GLP-1","sector":"Health care","bench":"us:XLV","keys":["us:LLY","us:NVO","us:AMGN","us:MRK","us:PFE","us:ABBV","us:GILD","us:BMY","us:AZN"],"pool":["us:JNJ","us:SNY","us:HIMS"]},{"id":"hc-medtech","name":"Medtech & robotic surgery","sector":"Health care","bench":"us:XLV","keys":["us:ISRG","us:SYK","us:BSX","us:MDT","us:ABT","us:DXCM","us:EW"],"pool":["us:ZBH","us:GEHC"]},{"id":"hc-bio","name":"Biotech & gene editing","sector":"Health care","bench":"us:XBI","keys":["us:VRTX","us:REGN","us:ALNY","us:CRSP","us:MRNA","us:BMRN","us:INCY","us:IONS","us:NBIX"]},{"id":"idx-health","name":"IDX health care","sector":"Health care","keys":["idx:KLBF","idx:SIDO","idx:MIKA","idx:HEAL","idx:SILO","idx:SAME","idx:PRDA"],"pool":["idx:TSPC","idx:PYFA"]},{"id":"fin-us","name":"US banks & brokers","sector":"Financials","bench":"us:XLF","keys":["us:JPM","us:BAC","us:WFC","us:C","us:GS","us:MS","us:SCHW","us:IBKR"]},{"id":"fin-pay","name":"Payments & fintech","sector":"Financials","bench":"us:XLF","keys":["us:V","us:MA","us:PYPL","us:XYZ","us:AFRM","us:SOFI","us:NU","us:COIN","us:HOOD"],"pool":["us:TOST","us:UPST"]},{"id":"idx-banks","name":"IDX banks: big four & digital","sector":"Financials","keys":["idx:BBCA","idx:BBRI","idx:BMRI","idx:BBNI","idx:BRIS","idx:BBTN","idx:ARTO","idx:BBYB","idx:BNGA","idx:NISP"],"pool":["idx:BJBR","idx:BTPS"]},{"id":"con-staples","name":"US staples & defensives","sector":"Consumer","bench":"us:XLP","keys":["us:PG","us:KO","us:PEP","us:COST","us:WMT","us:CL","us:MDLZ","us:PM"],"pool":["us:KMB","us:GIS"]},{"id":"con-disc","name":"Brands, restaurants & travel","sector":"Consumer","bench":"us:XLY","keys":["us:NKE","us:LULU","us:SBUX","us:MCD","us:CMG","us:BKNG","us:ABNB","us:MAR","us:RCL"],"pool":["us:DECK","us:ONON"]},{"id":"idx-consumer","name":"IDX consumer & retail","sector":"Consumer","keys":["idx:ICBP","idx:INDF","idx:MYOR","idx:UNVR","idx:AMRT","idx:MIDI","idx:MAPI","idx:MAPA","idx:ACES","idx:ERAA","idx:CPIN","idx:JPFA","idx:HMSP"],"pool":["idx:GGRM","idx:CMRY"]},{"id":"tech-semicap","name":"Chip equipment & foundry","sector":"Technology","bench":"us:SMH","keys":["us:ASML","us:AMAT","us:LRCX","us:KLAC","us:TER","us:ENTG","us:TSM","us:INTC","us:ONTO"],"pool":["us:AMKR"]},{"id":"tech-cyber","name":"Cybersecurity","sector":"Technology","bench":"us:CIBR","keys":["us:CRWD","us:PANW","us:ZS","us:FTNT","us:NET","us:OKTA","us:S","us:CHKP","us:RBRK"]},{"id":"tech-software","name":"AI software & cloud apps","sector":"Technology","bench":"us:XLK","keys":["us:NOW","us:CRM","us:SNOW","us:MDB","us:DDOG","us:ADBE","us:INTU","us:WDAY","us:TEAM","us:HUBS"],"pool":["us:ESTC","us:GTLB"]},{"id":"tech-quantum","name":"Quantum computing","sector":"Technology","bench":"us:XLK","keys":["us:IONQ","us:RGTI","us:QBTS","us:QUBT"],"pool":["us:ARQQ"]},{"id":"crypto-eq","name":"Crypto miners & treasury stocks","sector":"Crypto","bench":"cx:BTC","keys":["us:MSTR","us:COIN","us:MARA","us:RIOT","us:CLSK","us:IREN","us:CIFR","us:HUT","us:GLXY"],"pool":["us:IBIT"]},{"id":"crypto-coins","name":"Crypto majors & large alts","sector":"Crypto","bench":"cx:BTC","keys":["cx:ETH","cx:SOL","cx:XRP","cx:BNB","cx:DOGE","cx:ADA","cx:AVAX","cx:LINK","cx:SUI"],"pool":["cx:DOT"]},{"id":"idx-telco","name":"IDX telco, towers & toll roads","sector":"Indonesia","keys":["idx:TLKM","idx:ISAT","idx:EXCL","idx:TOWR","idx:MTEL","idx:TBIG","idx:JSMR"],"pool":["idx:LINK"]},{"id":"idx-build","name":"IDX construction & cement","sector":"Indonesia","keys":["idx:SMGR","idx:INTP","idx:TOTL","idx:NRCA"],"pool":["idx:WIKA","idx:PTPP","idx:ADHI","idx:WSKT"]},{"id":"idx-property","name":"IDX property","sector":"Indonesia","keys":["idx:BSDE","idx:CTRA","idx:PWON","idx:SMRA","idx:PANI","idx:ASRI","idx:DMAS"],"pool":["idx:KIJA"]},{"id":"idx-conglo","name":"IDX conglomerate groups","sector":"Indonesia","keys":["idx:BRPT","idx:TPIA","idx:BREN","idx:CUAN","idx:PTRO","idx:CDIA","idx:DSSA","idx:INKP","idx:TKIM","idx:BUMI","idx:BRMS","idx:DEWA","idx:INDF","idx:ICBP","idx:PANI","idx:RAJA"],"pool":["idx:ENRG","idx:SMMA","idx:CBDK","idx:RATU"],"groups":{"idx:BRPT":"Prajogo Pangestu","idx:TPIA":"Prajogo Pangestu","idx:BREN":"Prajogo Pangestu","idx:CUAN":"Prajogo Pangestu","idx:PTRO":"Prajogo Pangestu","idx:CDIA":"Prajogo Pangestu","idx:DSSA":"Sinar Mas","idx:INKP":"Sinar Mas","idx:TKIM":"Sinar Mas","idx:SMMA":"Sinar Mas","idx:BUMI":"Bakrie","idx:BRMS":"Bakrie","idx:DEWA":"Bakrie","idx:ENRG":"Bakrie","idx:INDF":"Salim","idx:ICBP":"Salim","idx:PANI":"Agung Sedayu","idx:CBDK":"Agung Sedayu","idx:RAJA":"Happy Hapsoro","idx:RATU":"Happy Hapsoro"}}];
  const SECTOR_OF = { bigtech: 'Technology', energy: 'Energy', growth: 'Growth', idxplus: 'Indonesia' };
  // The user's saved themes win; catalog themes they haven't removed are added, and missing catalog fields fill in.
  function mergeThemes(saved, removed) {
    const gone = new Set(removed || []), base = (saved && saved.length ? saved : THEMES).map((t) => ({ ...t }));
    const have = new Set(base.map((t) => t.id)), cat = Object.fromEntries(CATALOG.map((t) => [t.id, t]));
    for (const t of base) {
      const c = cat[t.id];
      if (!t.sector) t.sector = (c && c.sector) || SECTOR_OF[t.id] || 'My themes';
      if (c && t.bench === undefined && c.bench) t.bench = c.bench;
      if (c && !t.pool && c.pool) t.pool = c.pool.filter((k) => !t.keys.includes(k));
      if (c && !t.groups && c.groups) t.groups = c.groups;
    }
    for (const c of CATALOG) if (!have.has(c.id) && !gone.has(c.id)) base.push({ ...c, keys: c.keys.slice(), pool: (c.pool || []).slice() });
    return base;
  }

  /* ---------- rotation: relative strength against a market, RRG-style ---------- */
  const MARKET_REF = { us: 'us:SPY', cx: 'cx:BTC', idx: ['idx:BBCA', 'idx:BBRI', 'idx:BMRI', 'idx:TLKM', 'idx:ASII', 'idx:BBNI', 'idx:AMRT', 'idx:UNVR'] };
  // Equal-weight index of keys on the union of their trading days (mixed calendars are fine: missing days add nothing).
  function eqIndex(keys, series, n) {
    const maps = keys.map((k) => series[k]).filter((x) => x && x.dates && x.dates.length > 1);
    if (!maps.length) return null;
    const all = [...new Set(maps.flatMap((x) => x.dates))].sort(), dates = n ? all.slice(-n - 1) : all;
    const pos = maps.map((x) => { const m = new Map(); x.dates.forEach((d, i) => m.set(d, i)); return { x, m, last: null }; });
    const v = [100];
    for (let t = 0; t < dates.length; t++) {
      let sum = 0, cnt = 0;
      for (const p of pos) {
        const i = p.m.get(dates[t]); if (i == null) continue;
        const c = p.x.close[i];
        if (p.last != null && c > 0 && p.last > 0) { sum += c / p.last - 1; cnt++; }
        if (c > 0) p.last = c;
      }
      if (t > 0) v.push(v[v.length - 1] * (1 + (cnt ? sum / cnt : 0)));
    }
    return { dates, close: v, members: maps.length };
  }
  const smaAt = (a, i, p) => { if (i + 1 < p) return null; let t = 0; for (let j = i - p + 1; j <= i; j++) { if (a[j] == null) return null; t += a[j]; } return t / p; };
  // ratio = 100 * EMA5(rs) / SMA50(rs); momentum = 100 * ratio / ratio 10 sessions ago (JdK RS-Ratio/Momentum in spirit).
  function rrg(ser, mkt) {
    if (!ser || !mkt) return null;
    const mm = new Map(); mkt.dates.forEach((d, i) => mm.set(d, mkt.close[i]));
    const md = mkt.dates; let j = -1, lastM = null;
    const rs = ser.dates.map((d, i) => { while (j + 1 < md.length && md[j + 1] <= d) { j++; lastM = mkt.close[j]; } return lastM > 0 && ser.close[i] > 0 ? ser.close[i] / lastM : null; });
    const ema = []; let e = null; for (let i = 0; i < rs.length; i++) { if (rs[i] == null) { ema.push(e); continue; } e = e == null ? rs[i] : e + (2 / 6) * (rs[i] - e); ema.push(e); }
    const ratio = rs.map((_, i) => { const b = smaAt(rs, i, 50); return b && ema[i] != null ? 100 * ema[i] / b : null; });
    const mom = ratio.map((r, i) => (r != null && i >= 10 && ratio[i - 10] ? 100 * r / ratio[i - 10] : null));
    return { dates: ser.dates, ratio, mom };
  }
  const quadOf = (r, m) => (r == null || m == null ? null : r >= 100 ? (m >= 100 ? 'Leading' : 'Weakening') : m >= 100 ? 'Improving' : 'Lagging');
  const rotScore = (r, m) => (r == null || m == null ? null : 0.6 * (r - 100) + 0.4 * (m - 100));
  function regionOf(keys) { const c = { us: 0, idx: 0, cx: 0 }; for (const k of keys) c[parseKey(k).cls]++; return Object.entries(c).sort((a, b) => b[1] - a[1])[0][0]; }
  function marketSeries(region, series) { const r = MARKET_REF[region]; return Array.isArray(r) ? eqIndex(r, series, 400) : series[r] || null; }
  // Latest rotation for each key (e.g. sector ETFs) against a market key. Used by the sector strategy outside backtests.
  function rotationScores(keys, series, marketKey) {
    const mkt = series[marketKey], out = {};
    for (const k of keys) { const r = rrg(series[k], mkt); if (!r) continue; const i = r.ratio.length - 1; out[k] = { ratio: r.ratio[i], mom: r.mom[i], quad: quadOf(r.ratio[i], r.mom[i]), score: rotScore(r.ratio[i], r.mom[i]), date: r.dates[i] }; }
    return out;
  }
  function mergeRotation(market, review) {
    const rot = review && review.rot; if (!rot) return market;
    for (const [k, v] of Object.entries(rot)) { const m = market[k] = market[k] || {}; m.rot = v; }
    return market;
  }

  /* ---------- theme review: which themes are rising, which names to keep, add or drop ---------- */
  const REVIEW_DEFAULT = { maxActive: 20, minIdxTurnoverIDR: 2e9, minPriceUS: 2, minPriceIDR: 50, addAt: 0.8, addStrong: 1.3, dropAt: -0.9, watchAt: 0.4, minNames: 5 };
  function zMap(obj) { const ks = Object.keys(obj).filter((k) => obj[k] != null && isFinite(obj[k])), v = ks.map((k) => obj[k]); if (v.length < 2) return Object.fromEntries(ks.map((k) => [k, 0])); const m = v.reduce((a, x) => a + x, 0) / v.length, sd = Math.sqrt(v.reduce((a, x) => a + (x - m) ** 2, 0) / v.length) || 1; return Object.fromEntries(ks.map((k) => [k, Math.max(-3, Math.min(3, (obj[k] - m) / sd))])); }
  const retN = (c, n) => (c && c.length > n && c[c.length - 1 - n] > 0 ? c[c.length - 1] / c[c.length - 1 - n] - 1 : null);
  function nameFeatures(ser) {
    if (!ser || !ser.close || ser.close.length < 30) return null;
    const c = ser.close, i = c.length - 1, px = c[i], s50 = smaAt(c, i, 50), s200 = smaAt(c, i, 200);
    const trend = s50 == null ? 0 : (px > s50 ? 0.5 : -0.5) + (s200 == null ? 0 : (px > s200 ? 0.25 : -0.25) + (s50 > s200 ? 0.25 : -0.25));
    let turn = null; if (ser.vol) { const w = []; for (let j = Math.max(0, i - 19); j <= i; j++) if (ser.vol[j] != null) w.push(ser.vol[j] * c[j]); if (w.length >= 10) turn = w.reduce((a, x) => a + x, 0) / w.length; }
    const hi = Math.max(...c.slice(-252));
    return { px, r1: retN(c, 21), r3: retN(c, 63), r6: retN(c, 126), trend, above50: s50 != null ? px > s50 : null, above200: s200 != null ? px > s200 : null, offHigh: px / hi - 1, turnover: turn, last: ser.dates[i] };
  }
  function liquidOk(k, f, o) {
    const { cls } = parseKey(k);
    if (cls === 'us') return f.px >= o.minPriceUS;
    if (cls === 'idx') return f.px >= o.minPriceIDR && (f.turnover == null || f.turnover >= o.minIdxTurnoverIDR);
    return true;
  }
  /**
   * input: { themes, series:{key:{dates,close,vol?}}, scan?, owners?:{byKey:{key:{score}}}, found?:{themeId:[{key,source,note}]}, prev?, now, opts? }
   * returns { at, themes:{id:{...}}, order:[ids by score], suggestions:[{theme,key,action,why}], moves:[...], rot:{key:{...}} }
   */
  function reviewThemes(input) {
    const o = { ...REVIEW_DEFAULT, ...(input.opts || {}) }, series = input.series || {}, at = input.now || new Date().toISOString();
    const heatOf = {}; if (input.scan && input.scan.themes) for (const t of Object.values(input.scan.themes)) for (const r of t.rows || []) heatOf[r.key] = r.heat;
    const own = (input.owners && input.owners.byKey) || {}, prev = (input.prev && input.prev.themes) || {};
    const mkts = {}, out = {}, rot = {};
    for (const th of input.themes || []) {
      const keys = (th.keys || []).filter((k) => series[k]);
      if (keys.length < 2) { out[th.id] = { id: th.id, name: th.name, sector: th.sector || 'My themes', skipped: `price history for ${keys.length} of ${(th.keys || []).length} names` }; continue; }
      const region = regionOf(th.keys), mkt = mkts[region] = mkts[region] || marketSeries(region, series);
      const ix = eqIndex(keys, series, 260), benchSer = th.bench && series[th.bench];
      const g = rrg(ix, mkt), n = ix.close.length - 1;
      const ratio = g ? g.ratio[n] : null, mom = g ? g.mom[n] : null;
      const tail = []; if (g) for (let i = Math.max(0, n - 35); i <= n; i += 5) if (g.ratio[i] != null && g.mom[i] != null) tail.push([+g.ratio[i].toFixed(2), +g.mom[i].toFixed(2)]);
      // breadth now and two weeks ago
      const br = (lag) => { let a = 0, b = 0, cnt = 0; for (const k of keys) { const c = series[k].close, i = c.length - 1 - lag, s50 = smaAt(c, i, 50), s200 = smaAt(c, i, 200); if (s50 == null) continue; cnt++; if (c[i] > s50) a++; if (s200 != null && c[i] > s200) b++; } return cnt ? { b50: a / cnt, b200: b / cnt } : { b50: null, b200: null }; };
      const b0 = br(0), b10 = br(10);
      const mret = mkt ? { r1: retN(mkt.close, 21), r3: retN(mkt.close, 63) } : {};
      const r1 = retN(ix.close, 21), r3 = retN(ix.close, 63), r6 = retN(ix.close, 126);
      // names: active, reserve pool and discovered candidates
      const cand = [...new Set([...(th.keys || []), ...(th.pool || []), ...((input.found && input.found[th.id]) || []).map((x) => x.key)])];
      const feats = {}; for (const k of cand) { const f = nameFeatures(series[k]); if (f) feats[k] = f; }
      const rel3 = {}, rel1 = {}, hz = {}, oz = {};
      for (const [k, f] of Object.entries(feats)) { rel3[k] = f.r3 != null && r3 != null ? f.r3 - r3 : null; rel1[k] = f.r1 != null && r1 != null ? f.r1 - r1 : null; hz[k] = heatOf[k] ?? null; oz[k] = own[k] ? own[k].score : null; }
      const z3 = zMap(rel3), z1 = zMap(rel1), zh = zMap(hz), zo = zMap(oz);
      const prevNames = Object.fromEntries(((prev[th.id] && prev[th.id].names) || []).map((x) => [x.key, x])), foundBy = Object.fromEntries(((input.found && input.found[th.id]) || []).map((x) => [x.key, x]));
      const names = [];
      for (const k of cand) {
        const f = feats[k], status = (th.keys || []).includes(k) ? 'active' : (th.pool || []).includes(k) ? 'pool' : 'found';
        if (!f) { names.push({ key: k, status, action: status === 'active' ? 'keep' : 'hold', why: 'no price history yet' }); continue; }
        const sc = 0.35 * (z3[k] || 0) + 0.15 * (z1[k] || 0) + 0.2 * 2 * f.trend + 0.15 * (zh[k] || 0) + 0.15 * (zo[k] || 0);
        const pv = prevNames[k] && prevNames[k].score, liq = liquidOk(k, f, o);
        let action = status === 'active' ? 'keep' : 'hold', why = [];
        if (rel3[k] != null) why.push(`${rel3[k] >= 0 ? '+' : ''}${(rel3[k] * 100).toFixed(1)}% vs theme over 3 months`);
        why.push(f.trend >= 0.5 ? 'uptrend' : f.trend <= -0.5 ? 'downtrend' : 'mixed trend');
        if (own[k] && own[k].score) why.push(`owners ${own[k].score > 0 ? '+' : ''}${own[k].score.toFixed(1)}`);
        if (Object.keys(feats).length < o.minNames) { /* too few names with history to compare fairly */ }
        else if (status === 'active') {
          if (sc <= o.dropAt && pv != null && pv <= o.dropAt && f.trend < 0) action = 'drop';
          else if (sc <= o.dropAt) { action = 'watch'; why.push('weak; drops if still weak at the next review'); }
          else if (!liq) { action = 'watch'; why.push('thinly traded'); }
        } else if (Object.keys(feats).length < o.minNames) { /* as above */ }
        else if (liq && f.trend >= 0 && (sc >= o.addStrong || (sc >= o.addAt && pv != null && pv >= o.watchAt))) action = 'add';
        else if (sc >= o.watchAt) { action = 'watch'; if (!liq) why.push('thinly traded'); else if (sc < o.addStrong && (pv == null || pv < o.watchAt)) why.push('needs a second strong review'); }
        names.push({ key: k, status, score: +sc.toFixed(3), r1: f.r1, r3: f.r3, rel3: rel3[k], trend: f.trend, offHigh: f.offHigh, heat: hz[k], owners: oz[k], turnover: f.turnover, liquid: liq, action, why: why.join(' · '), src: foundBy[k] ? foundBy[k].source || null : null });
      }
      // keep the active list bounded: lowest scorers beyond maxActive become drop suggestions
      const act = names.filter((x) => x.status === 'active' && x.score != null).sort((a, b) => a.score - b.score), adds = names.filter((x) => x.action === 'add').length;
      let over = act.length + adds - o.maxActive; for (const x of act) { if (over <= 0) break; if (x.action !== 'drop') { x.action = 'drop'; x.why += ' · theme is full'; } over--; }
      names.sort((a, b) => (b.score ?? -9) - (a.score ?? -9));
      const quad = quadOf(ratio, mom), heats = keys.map((k) => heatOf[k]).filter((x) => x != null).sort((a, b) => b - a).slice(0, 5), owns = keys.map((k) => own[k] && own[k].score).filter((x) => x != null);
      out[th.id] = { id: th.id, name: th.name, sector: th.sector || 'My themes', region, bench: th.bench || null, members: ix.members, quad, ratio, mom, tail, b50: b0.b50, b200: b0.b200, dB50: b0.b50 != null && b10.b50 != null ? b0.b50 - b10.b50 : null,
        r1, r3, r6, rel1: r1 != null && mret.r1 != null ? r1 - mret.r1 : null, rel3: r3 != null && mret.r3 != null ? r3 - mret.r3 : null,
        heat: heats.length ? heats.reduce((a, x) => a + x, 0) / heats.length : null, owners: owns.length ? owns.reduce((a, x) => a + x, 0) / owns.length : null, names };
      if (benchSer && mkt) { const rb = rrg(benchSer, series[MARKET_REF.us] || mkt); if (rb) { const i = rb.ratio.length - 1; rot[th.bench] = { ratio: rb.ratio[i], mom: rb.mom[i], quad: quadOf(rb.ratio[i], rb.mom[i]), score: rotScore(rb.ratio[i], rb.mom[i]), date: rb.dates[i] }; } }
    }
    for (const t of Object.values(out)) t.at = at;
    const spy = series[MARKET_REF.us];
    if (spy) for (const k of input.rotKeys || []) if (!rot[k] && series[k] && k !== MARKET_REF.us) { const g = rrg(series[k], spy); if (g) { const i = g.ratio.length - 1; if (g.ratio[i] != null) rot[k] = { ratio: g.ratio[i], mom: g.mom[i], quad: quadOf(g.ratio[i], g.mom[i]), score: rotScore(g.ratio[i], g.mom[i]), date: g.dates[i] }; } }
    return finishReview({ at, themes: out, rot, opts: o }, input.prev);
  }
  // Score themes against each other, set verdicts, and list suggestions and moves. Runs over the merged set, so themes
  // reviewed on different days still rank together.
  function finishReview(rv, prevReview) {
    const out = rv.themes, prev = (prevReview && prevReview.themes) || {}, at = rv.at;
    const live = Object.values(out).filter((t) => !t.skipped);
    const zr = zMap(Object.fromEntries(live.map((t) => [t.id, t.ratio]))), zm = zMap(Object.fromEntries(live.map((t) => [t.id, t.mom]))), zb = zMap(Object.fromEntries(live.map((t) => [t.id, t.b50]))),
      zhh = zMap(Object.fromEntries(live.map((t) => [t.id, t.heat]))), zoo = zMap(Object.fromEntries(live.map((t) => [t.id, t.owners])));
    for (const t of live) {
      t.score = +(0.35 * (zr[t.id] || 0) + 0.25 * (zm[t.id] || 0) + 0.2 * (zb[t.id] || 0) + 0.1 * (zhh[t.id] || 0) + 0.1 * (zoo[t.id] || 0)).toFixed(3);
      const rising = t.dB50 != null && t.dB50 > 0.05, pq = prev[t.id] && prev[t.id].quad;
      if (t.quad === 'Leading') { t.verdict = t.b50 >= 0.5 ? 'Overweight' : 'Hold'; t.why = `outperforming and still accelerating${t.b50 != null ? `; ${Math.round(t.b50 * 100)}% of names above their 50-day average` : ''}`; }
      else if (t.quad === 'Improving') { t.verdict = rising || (t.b50 || 0) >= 0.5 ? 'Explore' : 'Watch'; t.why = `still behind the market but turning up${rising ? '; breadth widening' : ''}`; }
      else if (t.quad === 'Weakening') { t.verdict = 'Trim'; t.why = 'ahead of the market but losing momentum; take profits, don’t add'; }
      else if (t.quad === 'Lagging') { t.verdict = 'Avoid'; t.why = 'behind the market and still slowing'; if ((t.owners || 0) > 1) t.why += '; insiders are buying, worth watching for a turn'; }
      else { t.verdict = 'Watch'; t.why = 'not enough history yet'; }
      if (pq && pq !== t.quad) t.changed = `${pq} → ${t.quad}`;
    }
    const order = live.slice().sort((a, b) => b.score - a.score).map((t) => t.id);
    const suggestions = [];
    for (const t of live) for (const x of t.names) if (x.action === 'add' || x.action === 'drop') suggestions.push({ theme: t.id, key: x.key, action: x.action, score: x.score, why: x.why });
    const from = live.filter((t) => t.verdict === 'Trim' || t.verdict === 'Avoid').sort((a, b) => a.score - b.score), to = live.filter((t) => t.verdict === 'Overweight' || t.verdict === 'Explore').sort((a, b) => b.score - a.score);
    const moves = []; for (let i = 0; i < Math.min(3, from.length, to.length); i++) moves.push({ from: from[i].id, to: to[i].id, why: `${from[i].name} is ${from[i].quad.toLowerCase()}; ${to[i].name} is ${to[i].quad.toLowerCase()}` });
    return { at, themes: out, order, suggestions, moves, rot: rv.rot || {}, opts: rv.opts };
  }
  // Carry forward themes not reviewed this time (each keeps its own `at`), then re-rank everything together.
  function mergeReviews(prev, cur) {
    if (!prev || !prev.themes) return cur;
    const themes = { ...prev.themes, ...cur.themes }, rot = { ...(prev.rot || {}), ...(cur.rot || {}) };
    return finishReview({ at: cur.at, themes, rot, opts: cur.opts }, prev);
  }
  function mergeScans(prev, cur) {
    if (!prev || !prev.themes) return cur;
    const themes = {}; for (const [id, t] of Object.entries(prev.themes)) themes[id] = { ...t, at: t.at || prev.generatedAt };
    for (const [id, t] of Object.entries(cur.themes)) themes[id] = { ...t, at: cur.generatedAt };
    return { ...cur, themes };
  }
  /**
   * Which themes to scan and review today, within a budget of keys: themes a strategy trades, themes holding your
   * positions, the best-ranked themes from the last review, then the rest in rotation by day (oldest first).
   */
  function scanPlan(themes, o = {}) {
    const max = o.maxKeys || 160, held = new Set(o.held || []), strat = new Set(o.themeIds || []), rv = o.review, scanAt = o.scanAt || {};
    const top = new Set(rv && rv.order ? rv.order.filter((id) => rv.themes[id] && /Overweight|Explore/.test(rv.themes[id].verdict || '')).slice(0, 6) : []);
    const pri = (t) => (strat.has(t.id) ? 0 : (t.keys || []).some((k) => held.has(k)) ? 1 : top.has(t.id) ? 2 : 3);
    const age = (t) => (scanAt[t.id] ? Date.parse(scanAt[t.id]) : 0);
    const order = themes.slice().sort((a, b) => pri(a) - pri(b) || age(a) - age(b));
    const pick = [], keys = new Set();
    for (const t of order) {
      const add = [...(t.keys || []), ...(t.pool || []), ...(t.bench ? [t.bench] : [])].filter((k) => !keys.has(k));
      if (pick.length && keys.size + add.length > max && pri(t) > 1) continue;
      pick.push(t.id); add.forEach((k) => keys.add(k));
    }
    return { themes: pick, keys: [...keys], marketKeys: [MARKET_REF.us, MARKET_REF.cx, ...MARKET_REF.idx] };
  }
  // Apply chosen suggestions to themes: add moves a name into the active list, drop moves it to the reserve pool.
  function applySuggestions(themes, picks) {
    const by = {}; for (const p of picks || []) (by[p.theme] = by[p.theme] || []).push(p);
    return themes.map((t) => {
      const ps = by[t.id]; if (!ps) return t;
      let keys = (t.keys || []).slice(), pool = (t.pool || []).slice();
      for (const p of ps) {
        if (p.action === 'add' && !keys.includes(p.key)) { keys.push(p.key); pool = pool.filter((k) => k !== p.key); }
        if (p.action === 'drop' && keys.includes(p.key)) { keys = keys.filter((k) => k !== p.key); if (!pool.includes(p.key)) pool.push(p.key); }
      }
      return { ...t, keys, pool };
    });
  }

  /* ---------- owners: insiders, large holders and conviction funds ---------- */
  const tag = (x, t) => { const m = new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`).exec(x); return m ? m[1] : null; };
  const tagAll = (x, t) => { const out = [], re = new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, 'g'); let m; while ((m = re.exec(x))) out.push(m[1]); return out; };
  const val = (x, t) => { const v = tag(x || '', t); if (v == null) return null; const inner = tag(v, 'value'); return (inner != null ? inner : v).replace(/<[^>]+>/g, '').trim(); };
  const flag = (v) => v != null && /^(1|true)$/i.test(String(v).trim());
  // SEC Form 4 XML (ownershipDocument) -> owner, role and non-derivative transactions.
  function parseForm4(xml) {
    if (!xml || !/ownershipDocument/.test(xml)) return null;
    const iss = tag(xml, 'issuer') || '', rel = tag(xml, 'reportingOwnerRelationship') || '';
    const owners = tagAll(xml, 'reportingOwner').map((r) => val(r, 'rptOwnerName')).filter(Boolean);
    const title = val(rel, 'officerTitle') || '';
    const role = /chief executive|ceo\b|president/i.test(title) ? 'CEO' : /chief financial|cfo\b/i.test(title) ? 'CFO' : flag(val(rel, 'isOfficer')) ? 'Officer' : flag(val(rel, 'isDirector')) ? 'Director' : flag(val(rel, 'isTenPercentOwner')) ? '10% owner' : 'Other';
    const docPlan = flag(val(xml, 'aff10b5One'));
    const tx = tagAll(xml, 'nonDerivativeTransaction').map((t) => {
      const fn = (t.match(/footnoteId id="[^"]+"/g) || []).map((s) => s.slice(15, -1));
      return { date: (val(t, 'transactionDate') || '').slice(0, 10), code: (val(tag(t, 'transactionCoding') || '', 'transactionCode') || '').trim(), shares: num(val(t, 'transactionShares')), price: num(val(t, 'transactionPricePerShare')),
        ad: val(t, 'transactionAcquiredDisposedCode'), after: num(val(t, 'sharesOwnedFollowingTransaction')), direct: val(t, 'directOrIndirectOwnership'), fn };
    }).filter((t) => t.date && t.code);
    // footnotes that mention a 10b5-1 plan mark those transactions as pre-planned
    const notes = Object.fromEntries(tagAll(xml, 'footnote').length ? (xml.match(/<footnote id="[^"]+">[\s\S]*?<\/footnote>/g) || []).map((f) => [/id="([^"]+)"/.exec(f)[1], f]) : []);
    for (const t of tx) t.plan = docPlan || t.fn.some((id) => /10b5-1/i.test(notes[id] || ''));
    return { ticker: (val(iss, 'issuerTradingSymbol') || '').toUpperCase(), owner: owners.join(' & '), role, title, tx };
  }
  const ROLE_W = { CEO: 1.5, CFO: 1.5, Officer: 1.2, Director: 1.0, '10% owner': 0.7, Other: 0.5 };
  // Open-market purchases (code P) carry the signal; non-plan sales (code S) count lightly against; grants, exercises,
  // tax withholding and gifts are ignored, as are 10b5-1 plan trades.
  function ownerScoreUS(filings, now, days) {
    const t0 = typeof now === 'number' ? now : Date.parse(now || new Date().toISOString()), win = (days || 90) * 864e5;
    let buyPts = 0, sellPts = 0, buyUSD = 0, sellUSD = 0, planSells = 0; const buyers = new Set(), sellers = new Set(), top = [];
    for (const f of filings || []) for (const t of f.tx || []) {
      const age = t0 - Date.parse(t.date); if (!(age >= -864e5 && age <= win)) continue;
      const value = (t.shares || 0) * (t.price || 0), decay = Math.exp(-Math.max(0, age) / (45 * 864e5)), w = ROLE_W[f.role] || 0.5;
      if (t.code === 'P' && value > 0) {
        const frac = t.after > 0 ? t.shares / t.after : 1, size = 1 + Math.min(1, frac * 2);
        buyPts += w * size * decay * Math.log10(1 + value / 1e4); buyUSD += value; buyers.add(f.owner);
        top.push({ date: t.date, who: f.owner, role: f.role, side: 'buy', shares: t.shares, price: t.price, value });
      } else if (t.code === 'S' && value > 0) {
        if (t.plan) { planSells++; continue; }
        sellPts += 0.25 * w * decay * Math.log10(1 + value / 1e4); sellUSD += value; sellers.add(f.owner);
        top.push({ date: t.date, who: f.owner, role: f.role, side: 'sell', shares: t.shares, price: t.price, value });
      }
    }
    const cluster = buyers.size > 1 ? 0.5 * (buyers.size - 1) : 0;
    top.sort((a, b) => (b.side === 'buy') - (a.side === 'buy') || b.value - a.value);
    return { score: +(buyPts + (buyPts > 0 ? cluster : 0) - sellPts).toFixed(3), buys: top.filter((x) => x.side === 'buy').length, buyers: buyers.size, buyUSD, sells: top.filter((x) => x.side === 'sell').length, sellers: sellers.size, sellUSD, planSells, top: top.slice(0, 4), src: 'SEC Form 4' };
  }
  // Pluang's IDX shareholder list -> a compact snapshot (names, %), insiders flagged by their "(Director)"/"(Commissioner)" suffix.
  function holdersFromIdx(payload) {
    const sh = (((payload && payload.data) || {}).companyProfile || {}).shareholders || [];
    return sh.filter((h) => h && h.name && typeof h.percentage === 'number').map((h) => ({ n: String(h.name).slice(0, 60), p: h.percentage }));
  }
  function ownerScoreIDX(older, newer) {
    if (!older || !newer) return null;
    const mo = new Map(older.holders.map((h) => [h.n, h.p])), mn = new Map(newer.holders.map((h) => [h.n, h.p])), names = new Set([...mo.keys(), ...mn.keys()]), ch = [];
    let score = 0;
    for (const n of names) {
      if (/^shareholders?\s*</i.test(n) || /scripless|public|masyarakat/i.test(n)) continue;
      const a = mo.get(n), b = mn.get(n), d = (b ?? 0) - (a ?? 0); if (Math.abs(d) < 0.01) continue;
      const insider = /\((director|commissioner|direktur|komisaris)/i.test(n), treasury = /treasury/i.test(n);
      let pts;
      if (treasury) pts = d > 0 ? Math.min(2, d * 5) : 0;
      else if (insider) pts = d > 0 ? Math.min(2.5, 1 + d * 10) : Math.max(-1, d * 5);
      else if (a == null && b >= 5) pts = 1; else if (b == null && a >= 5) pts = -0.5;
      else pts = d > 0 ? Math.min(2, d / 0.5) : Math.max(-1, d / 1);
      score += pts; ch.push({ who: n, from: a ?? null, to: b ?? null, d: +d.toFixed(3), kind: treasury ? 'buyback' : insider ? 'insider' : 'holder', pts: +pts.toFixed(2) });
    }
    ch.sort((x, y) => Math.abs(y.pts) - Math.abs(x.pts));
    return { score: +score.toFixed(3), from: older.at, to: newer.at, changes: ch.slice(0, 6), src: 'Pluang shareholder list' };
  }
  // Append a snapshot only when holdings changed; keep the last 8.
  function pushHolderSnap(snaps, holders, at) {
    const list = (snaps || []).slice(), last = list[list.length - 1], sig = (h) => JSON.stringify(h.map((x) => [x.n, x.p]));
    if (!holders.length) return list;
    if (last && sig(last.holders) === sig(holders)) return list;
    list.push({ at, holders }); return list.slice(-8);
  }
  // Fund conviction from the latest 13F quarter (lagged up to 45 days): counts of notable funds adding vs cutting.
  function ownerScoreFunds(f) { if (!f) return null; const s = (f.buys || 0) + (f.adds || 0) - (f.reduces || 0) - (f.sells || 0); return { score: +(0.3 * Math.sign(s) * Math.log2(1 + Math.abs(s))).toFixed(3), ...f, src: '13F (lagged)' }; }
  function ownersSummary(parts, now) {
    const byKey = {};
    for (const [k, v] of Object.entries(parts.us || {})) byKey[k] = { ...v };
    for (const [k, v] of Object.entries(parts.idx || {})) if (v) byKey[k] = { ...v };
    for (const [k, v] of Object.entries(parts.funds || {})) { const f = ownerScoreFunds(v); if (!f) continue; const b = byKey[k] = byKey[k] || { score: 0 }; b.funds = f; b.score = +((b.score || 0) + f.score).toFixed(3); }
    return { at: typeof now === 'string' ? now : new Date(now || Date.now()).toISOString(), byKey };
  }

  /* ---------- risk guardrails ---------- */
  const DEFAULT_RISK = { maxPosPct: 50, classCapPct: { us: 100, idx: 100, cx: 30 }, dailyLossPct: 5, ddPausePct: 25, killLive: false };
  const riskExempt = (s) => !!(s.benchmark || s.preset || s.riskExempt || s.type === 'rebalance' || s.type === 'dca');

  /* ---------- live book check: the live book against real Pluang holdings ---------- */
  const CAT_CLS = (t) => { t = String(t || '').toLowerCase(); return /crypto/.test(t) ? 'cx' : /indo|idx|indonesia/.test(t) ? 'idx' : /us|global|equity|stock/.test(t) ? 'us' : null; };
  function holdingsFromPayload(p) {
    const out = {}, cats = (p && p.data && p.data.assetCategories) || [];
    for (const c of Array.isArray(cats) ? cats : Object.values(cats)) {
      const cls = CAT_CLS(c.category || c.title || c.name || c.key);
      for (const h of c.holdings || c.assets || c.rows || []) {
        const sym = h.symbol || h.assetSymbol || h.code; if (!sym || !cls) continue;
        const qs = h.quantity ?? h.qty ?? h.totalQuantity ?? h.units;
        let q = typeof qs === 'number' ? qs : num(qs); if (q == null) continue;
        if (cls === 'idx' && /lot/i.test(String(qs))) q *= 100;
        out[cls + ':' + sym] = (out[cls + ':' + sym] || 0) + q;
      }
    }
    return out;
  }
  function reconcile(liveBook, holdingsPayload, txPayload, tickets, now) {
    const book = normBook(liveBook), real = holdingsPayload ? holdingsFromPayload(holdingsPayload) : null;
    const mine = {}; for (const p of Object.values(book.positions)) if (p.qty > 0) mine[p.key] = (mine[p.key] || 0) + p.qty;
    const rows = [];
    if (real) for (const k of new Set([...Object.keys(mine), ...Object.keys(real)])) {
      const a = mine[k] || 0, b = real[k] || 0, tol = Math.max(1e-6, Math.max(a, b) * 0.005);
      const status = Math.abs(a - b) <= tol ? 'ok' : !b ? 'not at Pluang' : !a ? 'not in book' : 'quantity differs';
      rows.push({ key: k, book: a, pluang: b, diff: b - a, status });
    }
    const tx = Array.isArray(txPayload && txPayload.data) ? txPayload.data : [];
    const cutoff = Date.parse(now || new Date().toISOString()) - 7 * 864e5, notes = [];
    for (const t of tickets || []) {
      if (t.status !== 'executed' || !t.fill || Date.parse(t.fill.ts) < cutoff) continue;
      const hit = tx.some((r) => String(r.assetSymbol || '').toUpperCase().startsWith(t.sym) && String(r.action || '').toLowerCase().startsWith(t.side.toLowerCase()) && !/cancel|reject|fail/i.test(r.status || ''));
      if (!hit && tx.length) notes.push({ kind: 'ticket', key: t.key, msg: `${t.side} ${t.sym} marked executed here, but not in Pluang’s 20 latest transactions` });
    }
    for (const r of tx.filter((r) => r.isOpenOrder)) {
      const sym = String(r.assetSymbol || '').toUpperCase();
      if (!(tickets || []).some((t) => t.status === 'pending' && sym.startsWith(t.sym))) notes.push({ kind: 'open', msg: `Open order at Pluang with no pending ticket here: ${r.action} ${r.assetSymbol} ${r.assetQuantity || ''}` });
    }
    const issues = rows.filter((r) => r.status !== 'ok').length + notes.filter((n) => n.kind === 'ticket').length;
    return { at: now || new Date().toISOString(), checked: !!real, rows, notes, issues };
  }

  /* ---------- alerts ---------- */
  // alert: {id, kind, key?, theme?, value?, active, state?, lastFired?, cooldownH?}
  // ctx: {market, scan, tickets, halted:[names], recon, corp, now}
  function evalAlerts(alerts, ctx) {
    const fired = [], state = {}, now = ctx.now || new Date().toISOString(), today = now.slice(0, 10);
    const m = ctx.market || {}, sym = (k) => (k ? parseKey(k).sym : '');
    for (const a of alerts || []) {
      if (a.active === false) continue;
      let on = false, msg = '', val = null;
      const px = a.key && m[a.key] ? m[a.key].price : null, rsi = a.key && m[a.key] && m[a.key].tech ? m[a.key].tech.RSI_12 : null;
      if (a.kind === 'price_above' && px != null) { on = px >= a.value; val = px; msg = `${sym(a.key)} at ${px} (above ${a.value})`; }
      else if (a.kind === 'price_below' && px != null) { on = px <= a.value; val = px; msg = `${sym(a.key)} at ${px} (below ${a.value})`; }
      else if (a.kind === 'rsi_below' && rsi != null) { on = rsi <= a.value; val = rsi; msg = `${sym(a.key)} RSI 12 at ${rsi.toFixed(1)} (≤ ${a.value})`; }
      else if (a.kind === 'rsi_above' && rsi != null) { on = rsi >= a.value; val = rsi; msg = `${sym(a.key)} RSI 12 at ${rsi.toFixed(1)} (≥ ${a.value})`; }
      else if ((a.kind === 'heat_above' || a.kind === 'heat_jump') && ctx.scan && ctx.scan.themes) {
        const hits = [];
        for (const [tid, t] of Object.entries(ctx.scan.themes)) { if (a.theme && a.theme !== tid) continue; for (const r of t.rows || []) { if (a.key && r.key !== a.key) continue; if (a.kind === 'heat_above' ? r.heat >= a.value : r.delta != null && r.delta >= a.value) hits.push(`${sym(r.key)} ${a.kind === 'heat_above' ? r.heat.toFixed(2) : '▲' + r.delta.toFixed(2)}`); } }
        on = hits.length > 0; msg = a.kind === 'heat_above' ? `Heat ≥ ${a.value}: ${hits.slice(0, 4).join(', ')}` : `Heat jumped ≥ ${a.value}: ${hits.slice(0, 4).join(', ')}`;
        val = hits.join('|');
      }
      else if (a.kind === 'ticket_pending') { const n = (ctx.tickets || []).filter((t) => t.status === 'pending').length; on = n > 0; val = n; msg = `${n} live ticket${n === 1 ? '' : 's'} waiting to be placed in Pluang`; }
      else if (a.kind === 'strategy_halted') { const h = ctx.halted || []; on = h.length > 0; val = h.join('|'); msg = `Paused by guardrail: ${h.join(', ')}`; }
      else if (a.kind === 'book_mismatch' && ctx.recon && ctx.recon.checked) { on = ctx.recon.issues > 0; val = ctx.recon.issues; msg = `Live book differs from Pluang in ${ctx.recon.issues} place${ctx.recon.issues === 1 ? '' : 's'}`; }
      else if (a.kind === 'cum_soon' && ctx.corp) {
        const days = a.value || 3, held = new Set(ctx.heldKeys || []), hits = [];
        for (const [k, c] of Object.entries(ctx.corp)) { if (!held.has(k)) continue; for (const e of c.events || []) if (e.type === 'div' && e.cum && e.cum >= today && (Date.parse(e.cum) - Date.parse(today)) / 864e5 <= days) hits.push(`${sym(k)} cum ${e.cum} (${e.amt}/share)`); }
        on = hits.length > 0; val = hits.join('|'); msg = `Dividend cum date soon: ${hits.join(', ')}`;
      } else if (a.kind === 'group_dd' && ctx.books) {
        // a group of strategies (by their `group`, or every non-benchmark one) falling a % from its high, from the
        // equity and peak each run stores per sleeve; summing peaks makes it a little early, never late
        const bk = ctx.books[a.book === 'live' ? 'live' : 'paper'] || {}, meta = bk.meta || {};
        const ids = (ctx.strategies || []).filter((s) => s.enabled && !s.benchmark && (a.group ? s.group === a.group : true) && (a.book !== 'live' || s.live)).map((s) => s.id);
        let eq = 0, pk = 0; for (const id of ids) { const mm = meta[id]; if (mm && mm.eq > 0 && mm.peak > 0) { eq += mm.eq; pk += mm.peak; } }
        if (!(pk > 0)) continue;
        const dd = eq / pk - 1; on = dd <= -Math.abs(a.value || 0) / 100; val = +(dd * 100).toFixed(1);
        msg = `${a.group || 'Your strategies'} ${(-dd * 100).toFixed(1)}% below their high (${a.book === 'live' ? 'live' : 'paper'})`;
      } else continue;
      // fire on the rising edge (or when what matches changed), at most once per cooldown
      const was = a.state && a.state.on, sameVal = a.state && String(a.state.val) === String(val);
      const cool = (a.cooldownH ?? 20) * 3600e3, recent = a.lastFired && Date.parse(now) - Date.parse(a.lastFired) < cool;
      state[a.id] = { on, val, at: now };
      const numeric = typeof val === 'number' && !/heat|ticket|halted|mismatch/.test(a.kind);  // group_dd is numeric: fires once per breach
      if (on && (!was || (!numeric && !sameVal)) && !recent) fired.push({ id: a.id, kind: a.kind, key: a.key || null, msg: (a.note ? a.note + ' — ' : '') + msg, at: now });
    }
    return { fired, state };
  }

  /* ---------- strategies ---------- */
  // Each returns intents: {key, side, valueIDR?, qty?, all?, reason}
  const STRATS = {
    rebalance(s, c) {
      const p = s.params || {}, t = p.targets || {};
      const drift = p.driftPct ?? 5, minIDR = p.minTradeIDR ?? 100000;
      const E = c.equity; if (E <= 0) return [];
      const keys = new Set([...Object.keys(t), ...c.ownKeys()]);
      const sumW = Object.values(t).reduce((a, w) => a + (+w || 0), 0);
      const idle = (c.cash() - Math.max(0, 1 - sumW) * E) / E * 100; // cash above the intended cash weight
      const out = [];
      for (const key of keys) {
        const w = +t[key] || 0, cur = c.heldValue(key), tgt = w * E;
        const off = Math.abs(cur - tgt) / E * 100;
        const first = w > 0 && cur === 0, gone = w === 0 && cur > 0;
        const deploy = idle >= drift && cur < tgt;
        if (off < drift && !first && !gone && !deploy) continue;
        const d = tgt - cur;
        if (Math.abs(d) < minIDR && !gone) continue;
        out.push(gone ? { key, side: 'SELL', all: true, reason: 'not in targets' }
          : { key, side: d > 0 ? 'BUY' : 'SELL', valueIDR: Math.abs(d), reason: `rebalance ${pct(cur / E)} → ${pct(w)}` });
      }
      return out;
    },
    trend(s, c) {
      const p = s.params || {}, syms = p.symbols || [];
      const fast = p.fast || 'SMA_50', slow = p.slow || 'SMA_200';
      if (!syms.length || c.equity <= 0) return [];
      const per = c.equity / syms.length, out = [];
      for (const key of syms) {
        const px = c.price(key), t = c.tech(key);
        const f = t && t[fast], sl = t && t[slow];
        if (px == null || f == null || sl == null) { c.warn(`${s.name}: no ${fast}/${slow} for ${key}`); continue; }
        const up = px > f && f > sl, held = c.held(key) > 0;
        if (held && !up) out.push({ key, side: 'SELL', all: true, reason: `trend off: px ${fmt(px)} vs ${fast} ${fmt(f)} / ${slow} ${fmt(sl)}` });
        else if (!held && up) out.push({ key, side: 'BUY', valueIDR: per, reason: `trend on: px > ${fast} > ${slow}` });
      }
      return out;
    },
    meanrev(s, c) {
      const p = s.params || {}, syms = p.symbols || [];
      const rk = p.rsiKey || 'RSI_12', lo = p.buyBelow ?? 30, hi = p.sellAbove ?? 70;
      const slice = (p.slicePct ?? 50) / 100, sl = (p.stopLossPct ?? 8) / 100, tp = (p.takeProfitPct ?? 12) / 100;
      if (!syms.length || c.equity <= 0) return [];
      const per = c.equity / syms.length, out = [];
      for (const key of syms) {
        const px = c.price(key), t = c.tech(key), rsi = t && t[rk];
        if (px == null || rsi == null) { c.warn(`${s.name}: no ${rk} for ${key}`); continue; }
        const pos = c.pos(key), hv = c.heldValue(key);
        if (pos && pos.qty > 0) {
          const pnl = px / pos.avg - 1;
          if (pnl <= -sl) { out.push({ key, side: 'SELL', all: true, reason: `stop-loss ${pct(pnl)}` }); continue; }
          if (pnl >= tp) { out.push({ key, side: 'SELL', all: true, reason: `take-profit ${pct(pnl)}` }); continue; }
          if (rsi >= hi) { out.push({ key, side: 'SELL', all: true, reason: `${rk} ${rsi.toFixed(1)} ≥ ${hi}` }); continue; }
          if (rsi <= lo && hv < per * (1 - slice / 2)) out.push({ key, side: 'BUY', valueIDR: Math.min(per * slice, per - hv), reason: `${rk} ${rsi.toFixed(1)} ≤ ${lo}, add` });
        } else if (rsi <= lo) out.push({ key, side: 'BUY', valueIDR: per * slice, reason: `${rk} ${rsi.toFixed(1)} ≤ ${lo}` });
      }
      return out;
    },
    model(s, c) {
      // Hold the top-K symbols whose model forecast (horizon log return) clears minEdgePct; equal weight.
      const p = s.params || {}, m = p.model || 'gbm', syms = p.symbols || [];
      const k = Math.max(1, p.topK || 3), edge = (p.minEdgePct ?? 0.3) / 100;
      if (!syms.length || c.equity <= 0) return [];
      const scored = syms.map((key) => ({ key, f: c.ml(key, m) })).filter((x) => x.f && typeof x.f.pred === 'number');
      if (!scored.length) { c.warn(`${s.name}: no ${m} forecasts available`); return []; }
      // Buffer to limit churn: a held name stays while it ranks inside keepTop and its forecast is still positive.
      const keepTop = Math.max(k, p.keepTop || 2 * k);
      // Rank by risk-adjusted forecast (z) so volatile assets don't win just by moving more; edge is on the raw forecast.
      const by = (x) => (p.rankBy === 'pred' || typeof x.f.z !== 'number' ? x.f.pred : x.f.z);
      const ranked = scored.slice().sort((a, b) => by(b) - by(a));
      const own = new Set(c.ownKeys());
      const keep = ranked.filter((x, i) => own.has(x.key) && i < keepTop && x.f.pred > 0).slice(0, k);
      const add = ranked.filter((x) => !own.has(x.key) && x.f.pred >= edge).slice(0, k - keep.length);
      const pick = new Set(keep.concat(add).map((x) => x.key));
      const per = c.equity / k, out = [];
      for (const key of c.ownKeys()) if (!pick.has(key)) {
        const f = c.ml(key, m);
        if (!f) { c.warn(`${s.name}: no ${m} forecast for held ${key}, holding`); continue; } // missing data is not a sell signal
        out.push({ key, side: 'SELL', all: true, reason: `${m} forecast ${pct(f.pred)}, out of top ${keepTop}` });
      }
      for (const key of pick) {
        const hv = c.heldValue(key), f = c.ml(key, m);
        if (hv < per * 0.5) out.push({ key, side: 'BUY', valueIDR: per - hv, reason: `${m} forecast ${pct(f.pred)} (top ${k})` });
      }
      return out;
    },
    theme(s, c) {
      // Rotate into the hottest names of a theme. Re-ranks once per ISO week (fewer fees); between re-ranks it only
      // sells a holding whose heat has turned clearly negative.
      const p = s.params || {}, g = p.theme, syms = p.symbols || [];
      const k = Math.max(1, p.topK || 3), keepTop = Math.max(k, p.keepTop || 2 * k), minHeat = p.minHeat ?? 0.25;
      if (!syms.length || c.equity <= 0) return [];
      const scored = syms.map((key) => ({ key, h: c.heat(key, g) })).filter((x) => x.h && typeof x.h.heat === 'number');
      if (scored.length < Math.min(3, syms.length)) { c.warn(`${s.name}: heat scores missing for theme ${g}`); return []; }
      const wk = isoWeek(c.local), weekly = (p.every || 'weekly') === 'weekly';
      const own = c.ownKeys(), out = [];
      if (weekly && c.meta.lastRank === wk) {
        for (const key of own) { const h = c.heat(key, g); if (h && h.heat < -0.5) out.push({ key, side: 'SELL', all: true, reason: `heat ${h.heat.toFixed(2)}, cooled off` }); }
        return out;
      }
      c.meta.lastRank = wk;
      const ranked = scored.slice().sort((a, b) => b.h.heat - a.h.heat), ownSet = new Set(own);
      const keep = ranked.filter((x, i) => ownSet.has(x.key) && i < keepTop && x.h.heat > 0).slice(0, k);
      const add = ranked.filter((x) => !ownSet.has(x.key) && x.h.heat >= minHeat).slice(0, k - keep.length);
      const pick = new Set(keep.concat(add).map((x) => x.key)), per = c.equity / k;
      for (const key of own) if (!pick.has(key)) {
        const h = c.heat(key, g);
        if (!h) { c.warn(`${s.name}: no heat for held ${key}, holding`); continue; }
        out.push({ key, side: 'SELL', all: true, reason: `heat ${h.heat.toFixed(2)}, out of top ${keepTop}` });
      }
      for (const key of pick) {
        const hv = c.heldValue(key), h = c.heat(key, g);
        if (hv < per * 0.5) out.push({ key, side: 'BUY', valueIDR: per - hv, reason: `heat ${h.heat.toFixed(2)} (top ${k} of ${g})` });
      }
      return out;
    },
    sector(s, c) {
      // Rotate among sector ETFs by relative strength against the market: hold the top N in the Leading or Improving
      // quadrant, re-ranked weekly; between re-ranks only sell a holding that falls into Lagging. With the regime filter,
      // half the money stays in cash while the market is below its 200-day average.
      const p = s.params || {}, syms = p.symbols || [], k = Math.max(1, p.top || 3), keepTop = Math.max(k, p.keepTop || 2 * k), mk = p.marketKey || 'us:SPY';
      if (!syms.length || c.equity <= 0) return [];
      const scored = syms.map((key) => ({ key, r: c.rot(key) })).filter((x) => x.r && x.r.score != null);
      if (scored.length < Math.min(3, syms.length)) { c.warn(`${s.name}: rotation scores missing`); return []; }
      const own = c.ownKeys().filter((x) => x !== mk), out = [], wk = isoWeek(c.local);
      if ((p.every || 'weekly') === 'weekly' && c.meta.lastRank === wk) {
        for (const key of own) { const r = c.rot(key); if (r && r.quad === 'Lagging') out.push({ key, side: 'SELL', all: true, reason: `${r.quad} vs market` }); }
        return out;
      }
      c.meta.lastRank = wk;
      let scale = 1;
      if (p.regime !== false) { const px = c.price(mk), t = c.tech(mk); if (px != null && t && t.SMA_200 != null && px < t.SMA_200) scale = 0.5; }
      const okQ = (r) => (p.requireLeading === false ? true : r.quad === 'Leading' || r.quad === 'Improving');
      const ranked = scored.slice().sort((a, b) => b.r.score - a.r.score), ownSet = new Set(own);
      const keep = ranked.filter((x, i) => ownSet.has(x.key) && i < keepTop && x.r.quad !== 'Lagging').slice(0, k);
      const add = ranked.filter((x) => !ownSet.has(x.key) && okQ(x.r)).slice(0, k - keep.length);
      const pick = new Set(keep.concat(add).map((x) => x.key)), per = c.equity * scale / k;
      for (const key of own) if (!pick.has(key)) { const r = c.rot(key); if (!r) { c.warn(`${s.name}: no rotation score for held ${key}, holding`); continue; } out.push({ key, side: 'SELL', all: true, reason: `${r.quad}, out of top ${keepTop}` }); }
      for (const key of pick) {
        const hv = c.heldValue(key), r = c.rot(key);
        if (hv < per * 0.5) out.push({ key, side: 'BUY', valueIDR: per - hv, reason: `${r.quad}, rank score ${r.score.toFixed(1)}${scale < 1 ? ' (half size: market under its 200-day)' : ''}` });
        else if (hv > per * 1.6) out.push({ key, side: 'SELL', valueIDR: hv - per, reason: `trim to ${scale < 1 ? 'half ' : ''}target` });
      }
      return out;
    },
    dca(s, c) {
      const p = s.params || {}, every = p.every || 'weekly';
      const d = c.local; // Date shifted to WIB, read with getUTC*
      const wd = d.getUTCDay() || 7; // 1=Mon..7=Sun
      let pk;
      if (every === 'daily') pk = d.toISOString().slice(0, 10);
      else if (every === 'monthly') { if (d.getUTCDate() < (p.dom || 1)) return []; pk = d.toISOString().slice(0, 7); }
      else { if (wd < (p.weekday || 1)) return []; pk = isoWeek(d); }
      if (c.meta.lastPeriod === pk) return [];
      c.meta.lastPeriod = pk;
      return (p.legs || []).filter((l) => l.amountIDR > 0).map((l) => ({ key: l.key, side: 'BUY', valueIDR: l.amountIDR, reason: `DCA ${every} ${pk}` }));
    },
  };

  function isoWeek(d) {
    const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day);
    const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    return t.getUTCFullYear() + '-W' + String(Math.ceil(((t - y0) / 864e5 + 1) / 7)).padStart(2, '0');
  }
  function fmt(x) { return x >= 1000 ? Math.round(x).toLocaleString('en-US') : (+x).toFixed(2); }

  /* ---------- run ---------- */
  /**
   * input: { now, mode:'paper'|'live', fx, fees?, strategies:[...], book, market:{key:{price, tech:{SMA_50:..}}} }
   * returns { runId, mode, orders, fills, tickets, book, snapshot, warnings }
   */
  function run(input) {
    const now = input.now || new Date().toISOString();
    const mode = input.mode === 'live' ? 'live' : 'paper';
    const fx = +input.fx; if (!(fx > 0)) throw new Error('fx (USD->IDR) is required');
    const fees = input.fees || {}, market = input.market || {};
    const original = normBook(input.book);
    let book = normBook(input.book); // scratch book: always simulated so later decisions see earlier ones
    const warnings = [], orders = [];
    const runId = now.replace(/[-:.TZ]/g, '').slice(0, 14);
    const local = new Date(Date.parse(now) + 7 * 3600e3), today = local.toISOString().slice(0, 10);
    const risk = Object.assign({}, DEFAULT_RISK, input.risk || {}), bt = !!input.backtest;
    risk.classCapPct = Object.assign({}, DEFAULT_RISK.classCapPct, (input.risk || {}).classCapPct || {});
    const halted = [], blocked = [];
    // corporate actions first: dividends paid and splits applied to positions held before today's trades
    let income = [];
    if (input.corp) {
      income = applyCorp(book, input.corp, today, fx, input.divTax, runId, now, mode);
      if (mode === 'live') { const o2 = normBook(original); o2.meta = book.meta; for (const [k, p] of Object.entries(book.positions)) if (o2.positions[k]) { o2.positions[k].qty = p.qty; o2.positions[k].avg = p.avg; } for (const [sid, sl] of Object.entries(book.sleeves)) if (o2.sleeves[sid]) o2.sleeves[sid].cash = sl.cash; Object.assign(original, o2); }
      else { Object.assign(original, clone(book)); }
    }
    const killed = mode === 'live' && risk.killLive;
    if (killed) warnings.push('Live kill switch is on: no tickets written');
    // Live tickets only ever come from strategies explicitly marked live; every enabled strategy keeps running on paper.
    if (mode === 'live' && !(input.strategies || []).some((x) => x.enabled && x.live === true)) warnings.push('No strategy is marked live: no tickets written');
    for (const s of (input.strategies || []).filter((x) => x.enabled && TYPES.includes(x.type) && (mode !== 'live' || x.live === true))) {
      const sl = book.sleeves[s.id] = book.sleeves[s.id] || { cash: 0, funded: 0 }, cap = +s.capital || 0;
      if (sl.funded !== cap) { sl.cash += cap - (sl.funded || 0); sl.funded = cap; }
    }
    const startVal = valueBook(book, market, fx), classVal = { us: 0, idx: 0, cx: 0 };
    for (const p of Object.values(book.positions)) if (p.qty > 0) classVal[p.cls] = (classVal[p.cls] || 0) + positionValueIDR(p, market, fx);

    for (const s of (input.strategies || []).filter((x) => x.enabled && TYPES.includes(x.type) && (mode !== 'live' || x.live === true))) {
      const sl = book.sleeves[s.id] = book.sleeves[s.id] || { cash: 0, funded: 0 };
      const cap = +s.capital || 0;
      if (sl.funded !== cap) { sl.cash += cap - (sl.funded || 0); sl.funded = cap; }
      const meta = book.meta[s.id] = book.meta[s.id] || {};
      // guardrails: drawdown pause (needs a human to resume) and a daily loss limit on new buys
      const eq0 = sleeveEquity(book, s.id, market, fx).equity;
      if (meta.peakFor !== cap || !(meta.peak > 0)) { meta.peak = eq0; meta.peakFor = cap; }
      meta.peak = Math.max(meta.peak, eq0);
      const dd = meta.peak > 0 ? eq0 / meta.peak - 1 : 0;
      meta.eq = eq0; meta.eqAt = now;
      const ddLim = s.ddPausePct != null ? +s.ddPausePct : risk.ddPausePct;   // a strategy may carry its own, looser or tighter, pause level
      if (!s.benchmark && ddLim > 0 && dd <= -ddLim / 100 && !meta.halted) {
        if (bt) { if (!meta.wouldHalt) meta.wouldHalt = { at: today, dd }; }
        else { meta.halted = { at: now, dd, reason: `drawdown ${pct(dd)} passed the ${ddLim}% limit` }; halted.push(s.name); }
      }
      if (meta.halted && !bt) { warnings.push(`${s.name}: paused by guardrail (${meta.halted.reason}); resume it on the page`); continue; }
      if (killed) continue;
      if (!meta.day || meta.day.d !== today) meta.day = { d: today, eq: eq0 };
      const dayLoss = meta.day.eq > 0 ? eq0 / meta.day.eq - 1 : 0, noBuys = !bt && risk.dailyLossPct > 0 && dayLoss <= -risk.dailyLossPct / 100;
      const ctx = {
        local, meta,
        equity: sleeveEquity(book, s.id, market, fx).equity,
        cash: () => book.sleeves[s.id].cash,
        price: (k) => priceOf(market, k),
        tech: (k) => (market[k] && market[k].tech) || null,
        ml: (k, m) => (market[k] && market[k].ml && market[k].ml[m]) || null,
        heat: (k, g) => (market[k] && market[k].heat && market[k].heat[g]) || null,
        rot: (k) => (market[k] && market[k].rot) || null,
        pos: (k) => book.positions[posId(s.id, k)] || null,
        held: (k) => (book.positions[posId(s.id, k)] || {}).qty || 0,
        heldValue: (k) => { const p = book.positions[posId(s.id, k)]; return p && p.qty > 0 ? positionValueIDR(p, market, fx) : 0; },
        ownKeys: () => Object.values(book.positions).filter((p) => p.strat === s.id && p.qty > 0).map((p) => p.key),
        warn: (m) => warnings.push(m),
      };
      let intents;
      try { intents = STRATS[s.type](s, ctx) || []; } catch (e) { warnings.push(`${s.name}: ${e.message}`); continue; }
      intents.sort((a, b) => (a.side === b.side ? 0 : a.side === 'SELL' ? -1 : 1)); // sells free cash first

      for (const it of intents) {
        const { cls, sym } = parseKey(it.key);
        const ref = priceOf(market, it.key);
        if (ref == null) { warnings.push(`${s.name}: no price for ${it.key}`); continue; }
        const ex = execPrice(it.side, it.key, market[it.key], input.fill, today), px = ex.price;
        if (px == null) { warnings.push(`${s.name}: ${it.key} ${it.side} not filled, ${ex.why}`); blocked.push({ strat: s.id, key: it.key, side: it.side, why: ex.why }); continue; }
        if (it.side === 'BUY') {
          if (noBuys) { warnings.push(`${s.name}: no new buys today, down ${pct(dayLoss)} (daily limit ${risk.dailyLossPct}%)`); continue; }
          if (!riskExempt(s) && risk.maxPosPct > 0 && it.valueIDR != null) {
            const room = risk.maxPosPct / 100 * eq0 - ctx.heldValue(it.key);
            if (room <= 0) { warnings.push(`${s.name}: ${it.key} already at the ${risk.maxPosPct}% position cap`); continue; }
            if (it.valueIDR > room) { it.valueIDR = room; warnings.push(`${s.name}: ${it.key} buy trimmed to the ${risk.maxPosPct}% position cap`); }
          }
          const cc = risk.classCapPct[cls];
          if (cc != null && cc < 100 && it.valueIDR != null) {
            const room = cc / 100 * startVal.equityIDR - (classVal[cls] || 0);
            if (room <= 0) { warnings.push(`${s.name}: ${cls} at the ${cc}% asset-class cap`); continue; }
            if (it.valueIDR > room) { it.valueIDR = room; warnings.push(`${s.name}: ${it.key} buy trimmed to the ${cc}% ${cls} cap`); }
          }
        }
        const f = fxFactor(cls, fx), bps = feeBps(cls, it.side, fees) / 1e4;
        let qty;
        if (it.side === 'SELL') {
          const have = ctx.held(it.key);
          qty = it.all ? have : roundQty(cls, Math.min(have, it.valueIDR / (px * f)));
          if (cls === 'idx' && !it.all) qty = Math.min(qty, have);
        } else {
          const cash = book.sleeves[s.id].cash;
          const want = Math.min(it.valueIDR, cash / (1 + bps));
          qty = roundQty(cls, want / (px * f));
          if (want < it.valueIDR * 0.999) warnings.push(`${s.name}: ${it.key} buy capped by sleeve cash`);
        }
        if (!(qty > 0)) { warnings.push(`${s.name}: ${it.key} ${it.side} rounds to 0${cls === 'idx' ? ' (below 1 lot)' : ''}`); continue; }
        const o = {
          id: `${runId}-${orders.length + 1}`, runId, ts: now, strat: s.id, stratName: s.name,
          key: it.key, cls, sym, side: it.side, qty, price: px, ccy: CCY[cls], orderType: ORDER_TYPE[cls],
          valueIDR: qty * px * f, reason: it.reason,
        };
        if (ex.price !== ref) o.refPrice = ref;
        book = applyFill(book, o, fx, fees).book;
        classVal[cls] = (classVal[cls] || 0) + (o.side === 'BUY' ? 1 : -1) * o.valueIDR;
        orders.push(o);
      }
    }

    let outBook, fills = [], tickets = [];
    if (mode === 'paper') {
      outBook = book;
      // recompute fills on the original book so the fill records carry fee detail
      let b = original;
      for (const o of orders) { const r = applyFill(b, o, fx, fees); b = r.book; fills.push({ ...r.fill, book: 'paper' }); }
    } else {
      // live: keep the real book; only carry forward funding + strategy meta (e.g. DCA period markers)
      outBook = original;
      for (const id of Object.keys(book.sleeves)) {
        const o = outBook.sleeves[id] = outBook.sleeves[id] || { cash: 0, funded: 0 };
        if (o.funded !== book.sleeves[id].funded) { o.cash += book.sleeves[id].funded - (o.funded || 0); o.funded = book.sleeves[id].funded; }
      }
      outBook.meta = book.meta;
      tickets = killed ? [] : orders.map((o) => ({ ...o, status: 'pending' }));
    }
    fills = income.concat(fills);
    for (const p of Object.values(outBook.positions)) { const px = priceOf(market, p.key); if (px != null) p.last = px; }
    const v = valueBook(outBook, market, fx);
    return {
      runId, mode, now, orders, fills, tickets, book: outBook, warnings, halted, blocked, income, killed,
      snapshot: { id: runId, ts: now, mode, fx, equityIDR: v.equityIDR, cashIDR: v.cashIDR, byStrat: v.byStrat },
    };
  }

  /* ---------- market normalisation (raw Pluang tool payloads -> market map) ---------- */
  function flattenTech(payload) {
    const d = payload && (payload.data || payload);
    const ind = (d && (d.indicators || d)) || {};
    const out = {};
    const take = (arr) => (arr || []).forEach((x) => { if (x && x.key != null && typeof x.value === 'number') out[x.key] = x.value; });
    const ma = ind.movingAverages || {}, osc = ind.oscillators || {}, sr = ind.supportAndResistance || {};
    take(ma.simpleIndicators); take(ma.exponentialIndicators); take(osc.indicators); take(sr.indicators);
    const sum = (d && (d.overallSummary || d.summary)) || null;
    if (sum && sum.signal) out._signal = sum.signal;
    if (ma.movingAveragesSummary) out._ma = ma.movingAveragesSummary.signal;
    if (osc.oscillatorsSummary) out._osc = osc.oscillatorsSummary.signal;
    return out;
  }
  function pricesFromPayload(cls, payload) {
    const rows = (payload && (payload.data || payload)) || [];
    const out = {};
    for (const r of Array.isArray(rows) ? rows : []) {
      const px = cls === 'idx' ? r.lastPrice : r.midPrice;
      if (r.symbol && px > 0) out[cls + ':' + r.symbol] = { price: px, prevClose: r.prevClosePrice || null, mcapIDR: r.stats && r.stats.market_cap ? big(r.stats.market_cap) : undefined };
    }
    return out;
  }

  /** Merge a predictor output ({models:{name:{preds:{key:{pred,z}}}}}) into a market map, in place. */
  function mergeSignals(market, sig) {
    for (const [name, mm] of Object.entries((sig && sig.models) || {})) {
      for (const [key, f] of Object.entries(mm.preds || {})) {
        const m = market[key] = market[key] || {};
        m.ml = Object.assign({}, m.ml || {}, { [name]: f });
      }
    }
    return market;
  }

  /* ---------- indicators (for backtests; live runs use Pluang's own) ---------- */
  function indicators(close) {
    const n = close.length, out = {};
    for (const p of [5, 10, 20, 50, 100, 200]) {
      const sma = new Array(n).fill(null), ema = new Array(n).fill(null), a = 2 / (p + 1);
      let sum = 0, e = null;
      for (let i = 0; i < n; i++) {
        sum += close[i]; if (i >= p) sum -= close[i - p];
        if (i >= p - 1) sma[i] = sum / p;
        e = e == null ? close[i] : a * close[i] + (1 - a) * e;
        if (i >= p - 1) ema[i] = e;
      }
      out['SMA_' + p] = sma; out['EMA_' + p] = ema;
    }
    for (const p of [6, 12, 14]) {
      const rsi = new Array(n).fill(null); let ag = 0, al = 0;
      for (let i = 1; i < n; i++) {
        const d = close[i] - close[i - 1], g = Math.max(d, 0), l = Math.max(-d, 0);
        if (i <= p) { ag += g / p; al += l / p; } else { ag = (ag * (p - 1) + g) / p; al = (al * (p - 1) + l) / p; }
        if (i >= p) rsi[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
      }
      out['RSI_' + p] = rsi;
    }
    return out;
  }

  /** Time-weighted index (start 100) from equity + funded capital per step; plus summary metrics. */
  function scoreSeries(dates, equity, funded, holdout) {
    const idx = []; let v = 100, prev = null;
    for (let i = 0; i < equity.length; i++) {
      const e = equity[i], f = funded[i];
      if (e == null) { idx.push(null); continue; }
      if (prev == null) v = f ? (e / f) * 100 : 100;
      else { const flow = (f || 0) - (prev.f || 0); v *= prev.e > 0 ? (e - flow) / prev.e : 1; }
      idx.push(v); prev = { e, f };
    }
    const seg = (from) => {
      const pts = idx.map((x, i) => [i, x]).filter(([i, x]) => x != null && i >= from);
      if (pts.length < 2) return null;
      const vals = pts.map((p) => p[1]); let peak = -Infinity, dd = 0;
      for (const x of vals) { peak = Math.max(peak, x); dd = Math.min(dd, x / peak - 1); }
      const rets = vals.slice(1).map((x, i) => x / vals[i] - 1), m = rets.reduce((a, x) => a + x, 0) / rets.length;
      const sd = Math.sqrt(rets.reduce((a, x) => a + (x - m) ** 2, 0) / Math.max(1, rets.length - 1));
      const days = (Date.parse(dates[pts[pts.length - 1][0]]) - Date.parse(dates[pts[0][0]])) / 864e5;
      const ret = vals[vals.length - 1] / vals[0] - 1;
      return { ret, annRet: days > 20 ? Math.pow(1 + ret, 365 / days) - 1 : null, maxDD: dd, vol: sd * Math.sqrt(252), sharpe: sd > 0 && rets.length >= 20 ? (m / sd) * Math.sqrt(252) : null };
    };
    const h = Math.max(0, dates.length - (holdout || 0));
    const fit = holdout && h > 1 ? scoreSeries(dates.slice(0, h + 1), equity.slice(0, h + 1), funded.slice(0, h + 1)).all : null;
    return { index: idx, all: seg(0), fit, holdout: holdout ? seg(h) : null };
  }

  /**
   * Replay strategies over history, one evaluation per calendar date (09:13 UTC).
   * input: { series:{key:{dates:['YYYY-MM-DD'], close:[]}}, strategies, start, end, fx, fees,
   *          mlHistory?:{dates:[], models:{name:{key:[pred|null]}}}, holdout? (dates, default 63) }
   * Indicators are computed locally from closes (close to, not identical with, Pluang's).
   * USD assets convert at a constant fx, so currency moves are not part of the result.
   */
  function backtest(input) {
    const fx = +input.fx, fees = input.fees || {}, holdout = input.holdout ?? 63;
    const strategies = (input.strategies || []).map((s) => ({ ...s, enabled: true }));
    const keys = new Set(); strategies.forEach((s) => strategyKeys(s).forEach((k) => keys.add(k)));
    const S = {};
    for (const k of keys) {
      const ser = input.series[k]; if (!ser || !ser.dates.length) continue;
      const lr = ser.close.map((c, i) => (i ? Math.log(c / ser.close[i - 1]) : 0)), vol = ser.close.map((_, i) => {
        if (i < 20) return null; const w = lr.slice(i - 19, i + 1), m = w.reduce((a, x) => a + x, 0) / 20;
        return Math.sqrt(w.reduce((a, x) => a + (x - m) ** 2, 0) / 19);
      });
      S[k] = { dates: ser.dates, close: ser.close, open: ser.open, high: ser.high, low: ser.low, vol: ser.vol, ind: indicators(ser.close), rv: vol, i: -1 };
    }
    const missing = [...keys].filter((k) => !S[k]);
    const cal = [...new Set(Object.values(S).flatMap((s) => s.dates))].filter((d) => (!input.start || d >= input.start) && (!input.end || d <= input.end)).sort();
    const ml = input.mlHistory, mlIdx = ml ? { i: -1 } : null, mlLast = {};
    const fillModel = (input.fill && input.fill.model) || DEFAULT_FILL.model, incomeBy = {};
    const corp = input.corp ? adjustCorpForSeries(input.corp, input.series) : null;
    if (corp) { const b0 = emptyBook(); b0.meta._corp = { last: (input.start || '2000-01-01') }; }
    const ids = strategies.map((s) => s.id), themeStrats = strategies.filter((s) => s.type === 'theme' && s.params && s.params.theme);
    const rotPre = {};
    for (const s of strategies.filter((x) => x.type === 'sector')) {
      const mk = (s.params && s.params.marketKey) || 'us:SPY', mser = input.series[mk];
      for (const k of (s.params && s.params.symbols) || []) if (!rotPre[k] && input.series[k] && mser) { const g = rrg(input.series[k], mser); if (g) rotPre[k] = g; }
    }
    const addDays = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
    const eq = Object.fromEntries(ids.map((id) => [id, []])), fu = Object.fromEntries(ids.map((id) => [id, []]));
    const orders = [], warnCount = {};
    let book = emptyBook();
    if (input.corp && cal.length) book.meta._corp = { last: cal[0] };
    for (const d of cal) {
      const market = {};
      for (const [k, s] of Object.entries(S)) {
        while (s.i + 1 < s.dates.length && s.dates[s.i + 1] <= d) s.i++;
        if (s.i < 0) continue;
        const tech = {}; for (const [name, arr] of Object.entries(s.ind)) if (arr[s.i] != null) tech[name] = arr[s.i];
        market[k] = { price: s.close[s.i], tech };
        // orders decided on today's close fill at the next session's open (or close if no open), unless locked at a limit
        const j = s.i + 1;
        if (fillModel !== 'mid' && j < s.dates.length && s.dates[s.i] === d) {
          const op = (s.open && s.open[j]) || s.close[j], locked = s.high && s.low && s.high[j] != null && s.high[j] === s.low[j] && Math.abs(op / s.close[s.i] - 1) > 0.05;
          market[k].exec = { price: op, ref: s.close[s.i], date: s.dates[j], locked };
        }
      }
      if (ml) {
        // advance through forecast dates, remembering each symbol's latest forecast (markets close on different days)
        while (mlIdx.i + 1 < ml.dates.length && ml.dates[mlIdx.i + 1] <= d) {
          mlIdx.i++;
          for (const [name, byKey] of Object.entries(ml.models || {})) for (const [k, arr] of Object.entries(byKey)) {
            if (arr[mlIdx.i] != null) { (mlLast[name] = mlLast[name] || {})[k] = { v: arr[mlIdx.i], d: ml.dates[mlIdx.i] }; }
          }
        }
        {
          for (const [name, byKey] of Object.entries(mlLast)) for (const [k, last] of Object.entries(byKey)) {
            if ((Date.parse(d) - Date.parse(last.d)) / 864e5 > (ml.maxAgeDays || 7)) continue;
            const v = last.v;
            let f = { pred: v };
            if (ml.value === 'z') { const s = S[k], vol = s && s.i >= 0 ? s.rv[s.i] : null; if (vol == null) continue; f = { z: v, pred: v * vol * Math.sqrt(ml.horizon || 5) }; }
            const m = market[k] = market[k] || {}; m.ml = Object.assign({}, m.ml || {}, { [name]: f });
          }
        }
      }
      for (const [k, g] of Object.entries(rotPre)) {
        const s = S[k]; if (!s || s.i < 0) continue;
        const r = g.ratio[s.i], m = g.mom[s.i]; if (r == null || m == null) continue;
        (market[k] = market[k] || {}).rot = { ratio: r, mom: m, quad: quadOf(r, m), score: rotScore(r, m) };
      }
      for (const ts of themeStrats) {
        const feats = {}; for (const k of ts.params.symbols || []) { const s = S[k]; if (s && s.i >= 0 && s.dates[s.i] >= addDays(d, -5)) feats[k] = heatFeatures(s, s.i); }
        const hs = heatScores(feats, null, null, input.heatWeights);
        for (const [k, h] of Object.entries(hs)) { const m = market[k] = market[k] || {}; (m.heat = m.heat || {})[ts.params.theme] = h; }
      }
      const r = run({ now: d + 'T09:13:00Z', mode: 'paper', fx, fees, strategies, book, market, corp, divTax: input.divTax, fill: input.fill, risk: input.risk, backtest: true });
      book = r.book;
      for (const f of r.income) { incomeBy[f.strat] = (incomeBy[f.strat] || 0) + f.valueIDR; }
      for (const id of ids) { const b = r.snapshot.byStrat[id]; eq[id].push(b ? b.equity : null); fu[id].push(b ? b.funded : null); }
      for (const o of r.orders) orders.push({ date: d, strat: o.strat, side: o.side, key: o.key, qty: o.qty, price: o.price, valueIDR: o.valueIDR, reason: o.reason });
      for (const w of r.warnings) { const k = w.split(':')[0]; warnCount[k] = (warnCount[k] || 0) + 1; }
    }
    const results = {};
    for (const id of ids) {
      const sc = scoreSeries(cal, eq[id], fu[id], holdout);
      results[id] = { index: sc.index, all: sc.all, fit: sc.fit, holdout: sc.holdout, trades: orders.filter((o) => o.strat === id).length, incomeIDR: incomeBy[id] || 0, wouldHalt: (book.meta[id] || {}).wouldHalt || null };
    }
    return { dates: cal, results, orders, missing, warnings: warnCount, holdout, book };
  }

  /* ---------- overfitting: is the best backtest just the luckiest? ---------- */
  // Standard normal CDF and inverse (Acklam), enough precision for these tests.
  function normCdf(x) { const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2), p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return x > 0 ? 1 - p : p; }
  function normInv(p) {
    if (p <= 0) return -Infinity; if (p >= 1) return Infinity;
    const a = [-39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269, -30.6647980661472, 2.50662827745924], b = [-54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197, -13.2806815528857], c = [-0.00778489400243029, -0.322396458041136, -2.40075827716184, -2.54973253934373, 4.37466414146497, 2.93816398269878], d = [0.00778469570904146, 0.32246712907004, 2.445134137143, 3.75440866190742];
    const q = p < 0.02425 ? Math.sqrt(-2 * Math.log(p)) : p > 0.97575 ? Math.sqrt(-2 * Math.log(1 - p)) : null;
    if (q != null) { const x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); return p < 0.5 ? x : -x; }
    const r = p - 0.5, r2 = r * r; return (((((a[0] * r2 + a[1]) * r2 + a[2]) * r2 + a[3]) * r2 + a[4]) * r2 + a[5]) * r / (((((b[0] * r2 + b[1]) * r2 + b[2]) * r2 + b[3]) * r2 + b[4]) * r2 + 1);
  }
  // Per-period Sharpe with the higher moments the deflated Sharpe needs.
  function retStats(r) {
    const x = (r || []).filter((v) => v != null && isFinite(v)), n = x.length; if (n < 10) return null;
    const m = x.reduce((a, v) => a + v, 0) / n, v2 = x.reduce((a, v) => a + (v - m) ** 2, 0) / n, sd = Math.sqrt(v2);
    if (!(sd > 0)) return { n, mean: m, sd: 0, sr: 0, skew: 0, kurt: 3 };
    const skew = x.reduce((a, v) => a + ((v - m) / sd) ** 3, 0) / n, kurt = x.reduce((a, v) => a + ((v - m) / sd) ** 4, 0) / n;
    return { n, mean: m, sd, sr: m / sd, skew, kurt };
  }
  // Probabilistic Sharpe ratio (Bailey & López de Prado 2012): P(true SR > srStar) given n, skew and kurtosis.
  function psr(st, srStar) { if (!st || st.n < 10) return null; const den = Math.sqrt(Math.max(1e-12, 1 - st.skew * st.sr + ((st.kurt - 1) / 4) * st.sr * st.sr)); return normCdf(((st.sr - (srStar || 0)) * Math.sqrt(st.n - 1)) / den); }
  // Deflated Sharpe ratio (Bailey & López de Prado 2014): the PSR against the best Sharpe you would expect from
  // `trials` tries of pure noise, given how much the tried Sharpes vary.
  function expectedMaxSR(trials, srVar) { const N = Math.max(2, trials), g = 0.5772156649; return Math.sqrt(Math.max(0, srVar)) * ((1 - g) * normInv(1 - 1 / N) + g * normInv(1 - 1 / (N * Math.E))); }
  function deflatedSharpe(st, trials, srVar) { if (!st) return null; const sr0 = expectedMaxSR(trials, srVar); return { sr0, dsr: psr(st, sr0) }; }
  // Probability of backtest overfitting via combinatorially symmetric cross-validation (Bailey, Borwein, López de Prado
  // & Zhu 2017). M: T rows (periods) x N columns (strategies) of returns. Split rows into S blocks; for every way of
  // picking half the blocks as "in sample", find the best strategy there and see where it ranks on the other half.
  // PBO = share of splits where the in-sample winner lands in the bottom half out of sample.
  function pboCscv(M, S) {
    const T = M.length, N = T ? M[0].length : 0; S = S || 10; if (N < 2 || T < S * 5) return null;
    const blk = []; for (let b = 0; b < S; b++) blk.push([Math.floor((b * T) / S), Math.floor(((b + 1) * T) / S)]);
    // per block sums for fast Sharpe: sum, sum of squares, count per strategy
    const bs = blk.map(([a, z]) => { const s1 = new Array(N).fill(0), s2 = new Array(N).fill(0); for (let t = a; t < z; t++) for (let j = 0; j < N; j++) { const v = M[t][j] || 0; s1[j] += v; s2[j] += v * v; } return { s1, s2, n: z - a }; });
    const sr = (sel) => { const out = new Array(N).fill(0); let n = 0; const s1 = new Array(N).fill(0), s2 = new Array(N).fill(0); for (const b of sel) { n += bs[b].n; for (let j = 0; j < N; j++) { s1[j] += bs[b].s1[j]; s2[j] += bs[b].s2[j]; } } for (let j = 0; j < N; j++) { const m = s1[j] / n, v = s2[j] / n - m * m; out[j] = v > 0 ? m / Math.sqrt(v) : 0; } return out; };
    const combos = []; (function rec(start, cur) { if (cur.length === S / 2) { combos.push(cur.slice()); return; } for (let i = start; i < S; i++) { cur.push(i); rec(i + 1, cur); cur.pop(); } })(0, []);
    const lambdas = [], isSR = [], oosSR = [], winners = {};
    for (const c of combos) {
      const inSet = new Set(c), oos = []; for (let b = 0; b < S; b++) if (!inSet.has(b)) oos.push(b);
      const a = sr(c), o = sr(oos); let best = 0; for (let j = 1; j < N; j++) if (a[j] > a[best]) best = j;
      const below = o.filter((v) => v < o[best]).length, eq = o.filter((v) => v === o[best]).length;
      const w = (below + (eq + 1) / 2) / (N + 1);           // relative rank in (0,1)
      lambdas.push(Math.log(w / (1 - w))); isSR.push(a[best]); oosSR.push(o[best]); winners[best] = (winners[best] || 0) + 1;
    }
    const pbo = lambdas.filter((l) => l <= 0).length / lambdas.length;
    // slope of OOS on IS Sharpe for the selected strategies: negative = what looked best did worse later
    const mi = isSR.reduce((a, v) => a + v, 0) / isSR.length, mo = oosSR.reduce((a, v) => a + v, 0) / oosSR.length;
    const cov = isSR.reduce((a, v, i) => a + (v - mi) * (oosSR[i] - mo), 0), vi = isSR.reduce((a, v) => a + (v - mi) ** 2, 0);
    return { pbo, splits: combos.length, S, N, T, lambdas, isSR, oosSR, slope: vi > 0 ? cov / vi : null, probLoss: oosSR.filter((v) => v < 0).length / oosSR.length, winners };
  }
  // Report for a backtest run. bt: {dates, results:{id:{index}}}; ids: strategies to compare; trials: how many variants
  // were tried in total (versions, models, parameter edits), which is what the deflated Sharpe deflates by.
  function overfitReport(bt, ids, opt) {
    opt = opt || {}; ids = (ids || Object.keys((bt && bt.results) || {})).filter((id) => bt.results[id] && bt.results[id].index);
    if (!bt || ids.length < 2) return null;
    const idx = ids.map((id) => bt.results[id].index), T = bt.dates.length, rows = [], dates = [];
    for (let t = 1; t < T; t++) {
      const r = idx.map((a) => (a[t] != null && a[t - 1] != null && a[t - 1] > 0 ? a[t] / a[t - 1] - 1 : null));
      if (r.some((v) => v == null)) continue;          // only periods where every strategy was running
      if (r.every((v) => v === 0)) continue;           // closed days (weekends without crypto)
      rows.push(r); dates.push(bt.dates[t]);
    }
    if (rows.length < 60) return { ids, short: true, periods: rows.length };
    const per = ids.map((id, j) => retStats(rows.map((r) => r[j])));
    const srs = per.map((p) => (p ? p.sr : 0)), msr = srs.reduce((a, v) => a + v, 0) / srs.length;
    const srVar = srs.reduce((a, v) => a + (v - msr) ** 2, 0) / Math.max(1, srs.length - 1);
    const trials = Math.max(ids.length, opt.trials || 0), ann = Math.sqrt(opt.periodsPerYear || 252);
    const strat = {};
    ids.forEach((id, j) => { const p = per[j]; if (!p) return; const d = deflatedSharpe(p, trials, srVar); strat[id] = { sharpe: p.sr * ann, psr: psr(p, 0), dsr: d.dsr, sr0: d.sr0 * ann, skew: p.skew, kurt: p.kurt, n: p.n }; });
    const S = opt.S || (rows.length >= 160 ? 16 : rows.length >= 100 ? 10 : 8);
    const cv = pboCscv(rows, Math.min(S, 12));       // 12 blocks -> 924 splits; plenty, and quick in a browser
    return { ids, periods: rows.length, from: dates[0], to: dates[dates.length - 1], trials, srVar, strat, cscv: cv,
      verdict: !cv ? null : cv.pbo < 0.2 ? 'low' : cv.pbo < 0.5 ? 'some' : 'high' };
  }
  // Model forecasts: Bonferroni-style bar for the IC t-value when several models were tried.
  function tBar(models, alpha) { const m = Math.max(1, models || 1); return normInv(1 - (alpha || 0.05) / (2 * m)); }

  /* ---------- hierarchical risk parity (López de Prado 2016) ---------- */
  function covCorr(R) {
    const T = R.length, N = T ? R[0].length : 0, mean = new Array(N).fill(0);
    for (const r of R) for (let j = 0; j < N; j++) mean[j] += r[j] / T;
    const cov = Array.from({ length: N }, () => new Array(N).fill(0));
    for (const r of R) for (let i = 0; i < N; i++) { const di = r[i] - mean[i]; for (let j = i; j < N; j++) cov[i][j] += di * (r[j] - mean[j]); }
    for (let i = 0; i < N; i++) for (let j = i; j < N; j++) { cov[i][j] /= Math.max(1, T - 1); cov[j][i] = cov[i][j]; }
    const sd = cov.map((row, i) => Math.sqrt(Math.max(0, row[i])));
    const corr = cov.map((row, i) => row.map((v, j) => (sd[i] > 0 && sd[j] > 0 ? Math.max(-1, Math.min(1, v / (sd[i] * sd[j]))) : i === j ? 1 : 0)));
    return { cov, corr, sd, mean };
  }
  // Agglomerative clustering on correlation distance d = sqrt((1 - rho) / 2). linkage: 'single' (the paper) or 'average'.
  function hcluster(corr, linkage) {
    const N = corr.length, dist = corr.map((r) => r.map((v) => Math.sqrt(Math.max(0, (1 - v) / 2))));
    let clusters = new Map(); for (let i = 0; i < N; i++) clusters.set(i, { id: i, items: [i], h: 0 });
    const D = new Map(), key = (a, b) => (a < b ? a + ',' + b : b + ',' + a);
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) D.set(key(i, j), dist[i][j]);
    const merges = []; let next = N;
    while (clusters.size > 1) {
      let best = null; const ids = [...clusters.keys()];
      for (let x = 0; x < ids.length; x++) for (let y = x + 1; y < ids.length; y++) { const d = D.get(key(ids[x], ids[y])); if (best == null || d < best[2]) best = [ids[x], ids[y], d]; }
      const [a, b, d] = best, A = clusters.get(a), B = clusters.get(b), C = { id: next, items: A.items.concat(B.items), h: d, left: a, right: b };
      clusters.delete(a); clusters.delete(b);
      for (const o of clusters.keys()) {
        const da = D.get(key(a, o)), db = D.get(key(b, o));
        D.set(key(next, o), linkage === 'average' ? (da * A.items.length + db * B.items.length) / (A.items.length + B.items.length) : Math.min(da, db));
      }
      clusters.set(next, C); merges.push({ id: next, left: a, right: b, h: d, size: C.items.length }); next++;
    }
    const nodes = new Map(); for (let i = 0; i < N; i++) nodes.set(i, { id: i, leaf: true });
    for (const m of merges) nodes.set(m.id, m);
    const order = []; (function walk(id) { const n = nodes.get(id); if (n.leaf) order.push(id); else { walk(n.left); walk(n.right); } })(next - 1);
    return { merges, order, dist };
  }
  function hrpWeights(cov, order) {
    const N = cov.length, w = new Array(N).fill(1);
    const clusterVar = (items) => { const iv = items.map((i) => 1 / Math.max(1e-12, cov[i][i])), s = iv.reduce((a, v) => a + v, 0), ww = iv.map((v) => v / s); let v = 0; items.forEach((i, a) => items.forEach((j, b) => { v += ww[a] * ww[b] * cov[i][j]; })); return v; };
    const stack = [order.slice()];
    while (stack.length) {
      const c = stack.pop(); if (c.length < 2) continue;
      const half = Math.floor(c.length / 2), L = c.slice(0, half), R = c.slice(half), vL = clusterVar(L), vR = clusterVar(R), a = 1 - vL / (vL + vR);
      for (const i of L) w[i] *= a; for (const i of R) w[i] *= 1 - a; stack.push(L, R);
    }
    return w;
  }
  // R: T x N returns. Returns HRP, inverse-variance and equal weights, plus the tree for drawing.
  function hrp(R, opt) {
    opt = opt || {}; const N = R.length ? R[0].length : 0; if (N < 2) return null;
    const { cov, corr, sd } = covCorr(R), tree = hcluster(corr, opt.linkage || 'single'), w = hrpWeights(cov, tree.order);
    const iv = sd.map((s) => 1 / Math.max(1e-12, s * s)), ivs = iv.reduce((a, v) => a + v, 0);
    const portVol = (ww) => { let v = 0; for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) v += ww[i] * ww[j] * cov[i][j]; return Math.sqrt(Math.max(0, v)); };
    const ew = new Array(N).fill(1 / N), ivp = iv.map((v) => v / ivs);
    // risk contribution: w_i (Σw)_i / σ_p², the share of portfolio variance each holding carries
    const rc = (ww) => { const pv = portVol(ww) ** 2; return ww.map((wi, i) => (pv > 0 ? (wi * cov[i].reduce((a, c, j) => a + c * ww[j], 0)) / pv : 0)); };
    return { w, ivp, ew, corr, sd, cov, order: tree.order, merges: tree.merges, vol: { hrp: portVol(w), ivp: portVol(ivp), ew: portVol(ew) }, rc: { hrp: rc(w), ivp: rc(ivp), ew: rc(ew) } };
  }
  // Daily log-ish returns on a common calendar (dates where every series has a close), from {key:{dates, close}}.
  function alignReturns(series, keys, from, to) {
    const ok = keys.filter((k) => series[k] && series[k].dates && series[k].dates.length > 30);
    const maps = ok.map((k) => { const m = new Map(); series[k].dates.forEach((d, i) => { if (series[k].close[i] > 0) m.set(d, series[k].close[i]); }); return m; });
    let dates = [...maps[0] ? maps[0].keys() : []].filter((d) => maps.every((m) => m.has(d)) && (!from || d >= from) && (!to || d <= to)).sort();
    const R = []; for (let t = 1; t < dates.length; t++) R.push(maps.map((m) => m.get(dates[t]) / m.get(dates[t - 1]) - 1));
    return { keys: ok, dates: dates.slice(1), R };
  }
  // Walk-forward check: every `every` sessions re-estimate on the trailing `lookback` sessions, hold until the next refit.
  function hrpBacktest(series, keys, opt) {
    opt = opt || {}; const lb = opt.lookback || 252, ev = opt.every || 21, a = alignReturns(series, keys);
    if (a.keys.length < 3 || a.R.length < lb + ev * 3) return null;
    const N = a.keys.length, curve = { hrp: [100], ivp: [100], ew: [100] }, dates = [a.dates[lb - 1]];
    let W = null, drift = null;
    for (let t = lb; t < a.R.length; t++) {
      if ((t - lb) % ev === 0) { const h = hrp(a.R.slice(t - lb, t), opt); W = { hrp: h.w.slice(), ivp: h.ivp.slice(), ew: h.ew.slice() }; drift = { hrp: W.hrp.slice(), ivp: W.ivp.slice(), ew: W.ew.slice() }; }
      for (const m of ['hrp', 'ivp', 'ew']) {
        const ww = drift[m], r = a.R[t]; let pr = 0; for (let j = 0; j < N; j++) pr += ww[j] * r[j];
        const tot = ww.reduce((s, x, j) => s + x * (1 + r[j]), 0); drift[m] = ww.map((x, j) => (x * (1 + r[j])) / (tot || 1));
        curve[m].push(curve[m][curve[m].length - 1] * (1 + pr));
      }
      dates.push(a.dates[t]);
    }
    const stats = (c) => { const r = c.slice(1).map((v, i) => v / c[i] - 1), m = r.reduce((s, x) => s + x, 0) / r.length, sd = Math.sqrt(r.reduce((s, x) => s + (x - m) ** 2, 0) / (r.length - 1)); let pk = -Infinity, dd = 0; for (const v of c) { pk = Math.max(pk, v); dd = Math.min(dd, v / pk - 1); } return { ret: c[c.length - 1] / c[0] - 1, vol: sd * Math.sqrt(252), sharpe: sd > 0 ? (m / sd) * Math.sqrt(252) : null, maxDD: dd }; };
    return { keys: a.keys, dates, curve, stats: { hrp: stats(curve.hrp), ivp: stats(curve.ivp), ew: stats(curve.ew) }, lookback: lb, every: ev };
  }

  /* ---------- heat: what is "heating up" in a theme ---------- */
  // Price features at index i of a series {close, high?, low?, vol?}. Pure and causal: uses data up to i only.
  function heatFeatures(ser, i) {
    const c = ser.close; if (i == null) i = c.length - 1;
    if (i < 64 || c[i] == null) return null;
    const lr = []; for (let j = i - 19; j <= i; j++) lr.push(Math.log(c[j] / c[j - 1]));
    const m = lr.reduce((a, x) => a + x, 0) / 20, sd = Math.sqrt(lr.reduce((a, x) => a + (x - m) ** 2, 0) / 19) || 1e-9;
    const m1 = c[i] / c[i - 21] - 1, m3 = c[i] / c[i - 63] - 1;
    let hi = 0; for (let j = Math.max(0, i - 251); j <= i; j++) if (c[j] > hi) hi = c[j];
    const avg = (arr, a, b) => { let s = 0, n = 0; for (let j = a; j <= b; j++) if (arr[j] != null && arr[j] > 0) { s += arr[j]; n++; } return n ? s / n : null; };
    let act = null, actKind = null;
    if (ser.vol && ser.vol[i] != null) { const a = avg(ser.vol, i - 4, i), b = avg(ser.vol, i - 24, i - 5); if (a && b) { act = Math.log(a / b); actKind = 'volume'; } }
    if (act == null && ser.high && ser.low) {
      const rng = (j) => (ser.high[j] != null && ser.low[j] != null && c[j] ? (ser.high[j] - ser.low[j]) / c[j] : null);
      const r = []; for (let j = i - 24; j <= i; j++) r.push(rng(j));
      const a = avg(r, 20, 24), b = avg(r, 0, 19); if (a && b) { act = Math.log(a / b); actKind = 'range'; }
    }
    return { m1, m3, m1z: m1 / (sd * Math.sqrt(21)), m3z: m3 / (sd * Math.sqrt(63)), nearHi: c[i] / hi, act, actKind, vol20: sd };
  }
  const zs = (vals) => {
    const ok = vals.filter((v) => v != null && isFinite(v)); if (ok.length < 3) return vals.map(() => null);
    const m = ok.reduce((a, x) => a + x, 0) / ok.length, sd = Math.sqrt(ok.reduce((a, x) => a + (x - m) ** 2, 0) / (ok.length - 1)) || 1;
    return vals.map((v) => (v == null || !isFinite(v) ? null : Math.max(-3, Math.min(3, (v - m) / sd))));
  };
  const BUZZ = { quiet: -0.5, normal: 0, elevated: 0.7, viral: 1.2 };
  const HEAT_W = { price: 0.6, news: 0.3, web: 0.1, flow: 0.15 };
  // Sub-signals inside each group: weights are relative within the group (renormalised over those available).
  const HEAT_PARTS = {
    price: [['m1z', '1-month move, per unit of volatility', 1], ['m3z', '3-month move, per unit of volatility', 1], ['hi', 'Closeness to the 52-week high', 1], ['act', 'Trading activity vs its usual (volume, or daily range)', 1]],
    news: [['sent', 'Pluang news sentiment, 7 days', 0.6], ['buzz', 'News count, last 3 days vs before', 0.4]],
    web: [['wsent', 'Web read: tone', 1], ['wbuzz', 'Web read: buzz level', 1], ['soc', 'Social posts and engagement', 1]],
    flow: [['f5', 'Net foreign buying, 5 sessions', 0.4], ['f20', 'Net foreign buying, 20 sessions', 0.3], ['fk', 'Foreign ownership change, last month (KSEI)', 0.3]],
  };
  // Foreign flow (IDX): rec = { daily:[{d, net}] (IDR, newest last), ksei:{asOf, fpct, dpp, dIDR} }; ser = price series with vol.
  // Intensities are net rupiah over the stock's own typical daily value traded, so big and small caps compare.
  function flowFeatures(rec, ser, i) {
    if (!rec) return null;
    let adv = null;
    if (ser && ser.close && ser.vol) {
      if (i == null) i = ser.close.length - 1;
      let sum = 0, n = 0; for (let j = Math.max(0, i - 19); j <= i; j++) if (ser.vol[j] > 0 && ser.close[j] > 0) { sum += ser.vol[j] * ser.close[j]; n++; }
      adv = n ? sum / n : null;
    }
    const d = (rec.daily || []).filter((x) => x && typeof x.net === 'number');
    const net = (n) => (d.length >= Math.min(n, 3) ? d.slice(-n).reduce((a, x) => a + x.net, 0) : null);
    const n5 = net(5), n20 = d.length >= 10 ? net(20) : null;
    let streak = 0; for (let j = d.length - 1; j >= 0; j--) { const sg = Math.sign(d[j].net); if (!sg) break; if (!streak || Math.sign(streak) === sg) streak += sg; else break; }
    const k = rec.ksei || null;
    return { n5, n20, f5: adv && n5 != null ? n5 / adv : null, f20: adv && n20 != null ? n20 / adv : null,
      fk: k && k.dIDR != null && adv ? k.dIDR / (adv * 21) : k && k.dpp != null ? k.dpp : null,
      adv, streak, days: d.length, last: d.length ? d[d.length - 1].d : null, fpct: k ? k.fpct : null, dpp: k ? k.dpp : null, kAsOf: k ? k.asOf : null };
  }
  // feats: {key: heatFeatures}, news: {key: {n3, n14, bull, bear, neutral, score?}}, web: {key: {sent, buzz, social?}}, flow: {key: flowFeatures}
  // Scores are relative within the group (a theme): heat 0 is the theme's average, +1 is one spread above it.
  // Each name also gets `x`, the full working: every sub-signal's raw value and z-score, each group's score,
  // weight and contribution, so the page can show exactly how the number was made.
  function heatScores(feats, news, web, weights, flow) {
    const w = Object.assign({}, HEAT_W, weights || {}), keys = Object.keys(feats).filter((k) => feats[k]);
    news = news || {}; web = web || {}; flow = flow || {};
    const sentOf = (n) => (typeof n.score === 'number' ? n.score : ((n.bull || 0) - (n.bear || 0)) / ((n.bull || 0) + (n.bear || 0) + (n.neutral || 0) + 2));
    const buzzOf = (n) => { const prior = Math.max(0, (n.n14 || 0) - (n.n3 || 0)) * 3 / 11; return Math.log(((n.n3 || 0) + 1) / (prior + 1)); };
    const socOf = (wb) => { const so = wb && wb.social; return so ? Math.log1p(so.n24) + 0.3 * Math.log1p(so.eng24 || 0) + 0.2 * Math.log1p(so.n7) : null; };
    const raw = {
      m1z: (k) => feats[k].m1z, m3z: (k) => feats[k].m3z, hi: (k) => feats[k].nearHi, act: (k) => feats[k].act,
      sent: (k) => (news[k] ? sentOf(news[k]) : null), buzz: (k) => (news[k] ? buzzOf(news[k]) : null),
      soc: (k) => socOf(web[k]),
      f5: (k) => (flow[k] ? flow[k].f5 : null), f20: (k) => (flow[k] ? flow[k].f20 : null), fk: (k) => (flow[k] ? flow[k].fk : null),
    };
    const R = {}, Z = {};
    for (const [id, f] of Object.entries(raw)) { R[id] = keys.map((k) => { const v = f(k); return v == null || !isFinite(v) ? null : v; }); Z[id] = zs(R[id]); }
    const out = {};
    keys.forEach((k, i) => {
      const x = { groups: {}, w: {} };
      // web: an absolute read (tone and a buzz label from the cloud run) plus the social z-score
      const wb = web[k];
      const webParts = wb ? { wsent: Math.max(-1, Math.min(1, +wb.sent || 0)) * 0.5, wbuzz: BUZZ[wb.buzz] ?? 0, soc: Z.soc[i] != null ? 0.4 * Z.soc[i] : null } : null;
      for (const [g, list] of Object.entries(HEAT_PARTS)) {
        const parts = list.map(([id, label, pw]) => {
          if (g === 'web') return { id, label, w: pw, raw: id === 'wsent' ? (wb ? +wb.sent || 0 : null) : id === 'wbuzz' ? (wb ? wb.buzz || null : null) : R.soc[i], z: webParts ? webParts[id] : null };
          return { id, label, w: pw, raw: R[id][i], z: Z[id][i] };
        });
        let score = null;
        if (g === 'web') score = webParts ? parts.reduce((a, p) => a + (p.z || 0), 0) : null;
        else if (g === 'news') { const s0 = parts[0].z, s1 = parts[1].z; score = s0 == null && s1 == null ? null : s0 != null && s1 != null ? 0.6 * s0 + 0.4 * s1 : s0 != null ? s0 : s1; }
        else { const ok = parts.filter((p) => p.z != null), ws = ok.reduce((a, p) => a + p.w, 0); score = ok.length ? ok.reduce((a, p) => a + p.w * p.z, 0) / ws : null; }
        x.groups[g] = { score, w: w[g] || 0, parts };
      }
      let num = 0, den = 0;
      for (const g of Object.keys(HEAT_PARTS)) { const G = x.groups[g]; if (G.score != null && G.w > 0) { num += G.w * G.score; den += G.w; } }
      if (!den) return;
      for (const g of Object.keys(HEAT_PARTS)) { const G = x.groups[g]; G.share = G.score != null && G.w > 0 ? G.w / den : 0; G.contrib = G.score != null && G.w > 0 ? (G.w * G.score) / den : 0; }
      x.den = den;
      const G = x.groups;
      out[k] = { heat: num / den, price: G.price.score, news: G.news.score, web: G.web.score, flow: G.flow.score,
        m1: feats[k].m1, m3: feats[k].m3, nearHi: feats[k].nearHi, act: feats[k].act, actKind: feats[k].actKind,
        sent: news[k] ? sentOf(news[k]) : null, buzz: news[k] ? buzzOf(news[k]) : null, x };
    });
    return out;
  }
  // KSEI monthly "Balancepos" file (pipe-separated): scripless holdings per security by investor type, local vs foreign.
  function kseiParse(text) {
    const lines = String(text || '').split(/\r?\n/).filter(Boolean), out = {}; if (lines.length < 2) return { asOf: null, rows: out };
    const head = lines[0].split('|').map((x) => x.trim()), iTot = head.indexOf('Total'), iTot2 = head.lastIndexOf('Total');
    let asOf = null;
    for (const ln of lines.slice(1)) {
      const c = ln.split('|'); if (c.length < head.length || c[2] !== 'EQUITY') continue;
      const local = +c[iTot], foreign = +c[iTot2], price = +c[4];
      if (!isFinite(local) || !isFinite(foreign)) continue;
      if (!asOf) { const m = /(\d{2})-([A-Z]{3})-(\d{4})/.exec(c[0]); if (m) asOf = `${m[3]}-${String('JANFEBMARAPRMAYJUNJULAUGSEPOCTNOVDEC'.indexOf(m[2]) / 3 + 1).padStart(2, '0')}-${m[1]}`; }
      out[c[1].trim()] = { local, foreign, price };
    }
    return { asOf, rows: out };
  }
  // Two KSEI months -> per IDX key: foreign share of scripless holdings, its change in percentage points, and the
  // change in foreign-held shares valued at the latest month-end price (rupiah).
  function flowFromKsei(cur, prev) {
    const out = {};
    for (const [code, a] of Object.entries((cur && cur.rows) || {})) {
      const b = prev && prev.rows && prev.rows[code], t1 = a.local + a.foreign; if (!t1) continue;
      const s1 = a.foreign / t1, rec = { asOf: cur.asOf, fpct: +(100 * s1).toFixed(2) };
      if (b && b.local + b.foreign > 0) { const s0 = b.foreign / (b.local + b.foreign); rec.dpp = +(100 * (s1 - s0)).toFixed(3); rec.dIDR = Math.round((a.foreign - b.foreign) * a.price); rec.prevAsOf = prev.asOf; }
      out['idx:' + code] = rec;
    }
    return out;
  }
  // Indo Premier broker summary fragment with fd=F: footer "T. Val : 1.7 T" is foreign buying, "F. NVal : -2.3 T" the net.
  function ipotNumber(t) { const m = /(-?[\d.,]+)\s*([KMBT])?/.exec(String(t || '').replace(/\s+/g, ' ')); if (!m) return null; const n = parseFloat(m[1].replace(/,/g, '')); return isFinite(n) ? n * ({ K: 1e3, M: 1e6, B: 1e9, T: 1e12 }[m[2]] || 1) : null; }
  function ipotForeign(html) {
    const txt = String(html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
    if (/Invalid stock code/i.test(txt)) return null;
    const grab = (label) => { const i = txt.indexOf(label); return i < 0 ? null : ipotNumber(txt.slice(i + label.length, i + label.length + 24).replace(/^\s*:\s*/, '')); };
    const buy = grab('T. Val'), net = grab('F. NVal');
    return net == null ? null : { buy, net, sell: buy != null ? buy - net : null };
  }
  // Merge daily foreign nets into a rolling ledger: ledger {key: [{d, net, src}]}, rows [{key, d, net, src}]; keeps the
  // newest `keep` sessions. A complete source (ipot, idx) replaces a partial one (news top lists) for the same day.
  function mergeFlowDaily(ledger, rows, keep) {
    const out = Object.assign({}, ledger || {}), rank = { news: 1, ipot: 2, idx: 3 };
    for (const r of rows || []) {
      if (!r || !r.key || !r.d || typeof r.net !== 'number') continue;
      const arr = (out[r.key] || []).slice(), i = arr.findIndex((x) => x.d === r.d);
      if (i >= 0) { if ((rank[r.src] || 0) >= (rank[arr[i].src] || 0)) arr[i] = { d: r.d, net: r.net, src: r.src || null }; }
      else arr.push({ d: r.d, net: r.net, src: r.src || null });
      arr.sort((a, b) => a.d.localeCompare(b.d)); out[r.key] = arr.slice(-(keep || 30));
    }
    return out;
  }
  // The flow record heat reads, per key: daily ledger + latest KSEI month.
  function flowRecords(ledger, ksei) {
    const out = {}, keys = new Set([...Object.keys(ledger || {}), ...Object.keys(ksei || {})]);
    for (const k of keys) out[k] = { daily: (ledger && ledger[k]) || [], ksei: (ksei && ksei[k]) || null };
    return out;
  }

  // Compact working for storage: per group [score, share, contrib] and per part [raw, z] (null when missing).
  const r3 = (v) => (v == null || typeof v !== 'number' || !isFinite(v) ? (typeof v === 'string' ? v : null) : +v.toFixed(3));
  function packWorking(x) {
    if (!x) return null;
    const o = {};
    for (const [g, G] of Object.entries(x.groups)) o[g] = [r3(G.score), r3(G.share), r3(G.contrib), G.parts.map((p) => [r3(p.raw), r3(p.z)])];
    return o;
  }
  // Inverse of packWorking, with labels and weights, for the page.
  function unpackWorking(o, weights) {
    if (!o) return null;
    const w = Object.assign({}, HEAT_W, weights || {}), groups = {};
    for (const [g, list] of Object.entries(HEAT_PARTS)) {
      const v = o[g] || [null, 0, 0, []];
      groups[g] = { score: v[0], share: v[1] || 0, contrib: v[2] || 0, w: w[g] || 0, parts: list.map(([id, label, pw], j) => ({ id, label, w: pw, raw: (v[3][j] || [])[0] ?? null, z: (v[3][j] || [])[1] ?? null })) };
    }
    return { groups };
  }

  // Pluang news → counts and sentiment. US/crypto rows carry Pluang's own per-ticker sentiment and a relative
  // timestamp ("5 hours ago"); IDX rows carry an ISO postedDate and no sentiment (the cloud run scores those).
  function newsTime(row, now) {
    const t = row.postedDate || row.publishedAt || row.timeStamp || row.date; if (!t) return null;
    const abs = Date.parse(t); if (!isNaN(abs) && /\d{4}-\d{2}-\d{2}/.test(t)) return abs;
    const m = /(\d+|an?|one)\s+(second|minute|min|hour|hr|day|week|month)s?\s+ago/i.exec(t);
    if (m) { const n = /^\d+$/.test(m[1]) ? +m[1] : 1, u = { second: 1e3, minute: 6e4, min: 6e4, hour: 36e5, hr: 36e5, day: 864e5, week: 6048e5, month: 2592e6 }[m[2].toLowerCase()]; return now - n * u; }
    if (/yesterday/i.test(t)) return now - 864e5;
    if (/just now|moments? ago/i.test(t)) return now;
    return isNaN(abs) ? null : abs;
  }
  function newsStats(rows, now, idxScore) {
    const out = { n3: 0, n7: 0, n14: 0, bull: 0, bear: 0, neutral: 0, heads: [] };
    for (const r of rows || []) {
      const ts = newsTime(r, now); if (ts == null) continue;
      const age = (now - ts) / 864e5; if (age > 14 || age < -1) continue;
      out.n14++; if (age <= 3) out.n3++;
      const s = String(r.sentiment || '').toLowerCase();
      if (age <= 7) { out.n7++; if (s.startsWith('bull') || s === 'positive') out.bull++; else if (s.startsWith('bear') || s === 'negative') out.bear++; else if (s) out.neutral++; }
      if (out.heads.length < 2) out.heads.push({ t: String(r.title || r.name || '').slice(0, 160), s: s || null, pub: r.publisher || null, url: r.url || null, ts: new Date(ts).toISOString() });
    }
    if (idxScore && typeof idxScore.score === 'number') { out.score = Math.max(-1, Math.min(1, idxScore.score)); out.note = idxScore.note || null; }
    return out;
  }
  // Build one scan: per theme, every candidate's heat and its parts. Pure: same inputs, same output.
  // input: { themes, series: {key:{dates,close,high?,low?,vol?}}, news: {key: rows}, nlp: {idx:{key:{score,note}}, web:{key:{sent,buzz,note,sources}}}, prev: earlier scan, now, weights }
  function scanThemes(input) {
    const now = input.now ? Date.parse(input.now) : Date.now(), nlp = input.nlp || {}, prev = input.prev || null;
    const themes = {}, hot = [];
    for (const th of input.themes || []) {
      const feats = {}, news = {}, web = {}, flw = {};
      for (const k of th.keys) {
        if (input.flow && input.flow[k]) { const f = flowFeatures(input.flow[k], (input.series || {})[k]); if (f) flw[k] = f; }
        const s = (input.series || {})[k]; if (s && s.close && s.close.length) feats[k] = heatFeatures(s, s.close.length - 1);
        if (input.news && input.news[k]) news[k] = newsStats(input.news[k], now, nlp.idx && nlp.idx[k]);
        if (nlp.web && nlp.web[k]) web[k] = { ...nlp.web[k] };
        if (input.social && input.social[k] && input.social[k].length) { web[k] = web[k] || {}; web[k].social = socialStats(input.social[k], now); }
      }
      const hs = heatScores(feats, news, web, input.weights, flw);
      const prevRows = prev && prev.themes && prev.themes[th.id] ? Object.fromEntries(prev.themes[th.id].rows.map((r) => [r.key, r.heat])) : {};
      const rows = Object.entries(hs).map(([key, h]) => {
        const n = news[key] || null, w = web[key] || null, ph = prevRows[key];
        const row = { key, heat: +h.heat.toFixed(3), price: h.price == null ? null : +h.price.toFixed(3), news: h.news == null ? null : +h.news.toFixed(3), web: h.web == null ? null : +h.web.toFixed(3),
          m1: +h.m1.toFixed(4), m3: +h.m3.toFixed(4), nearHi: +h.nearHi.toFixed(4), act: h.act == null ? null : +h.act.toFixed(3), actKind: h.actKind,
          n7: n ? n.n7 : null, bull: n ? n.bull : null, bear: n ? n.bear : null, sent: h.sent == null ? null : +h.sent.toFixed(3), buzz: h.buzz == null ? null : +h.buzz.toFixed(3),
          heads: n ? n.heads : [], idxNote: n && n.note ? n.note : null, webNote: w ? w.note || null : null, webBuzz: w ? w.buzz || null : null, webSources: w && w.sources ? w.sources.slice(0, 3) : null,
          social: w && w.social ? { n24: w.social.n24, n7: w.social.n7, eng24: w.social.eng24, bySrc: w.social.bySrc, top: w.social.top.slice(0, 2).map((p) => ({ ...p, t: p.t.slice(0, 200) })) } : null,
          prevHeat: ph == null ? null : ph, flow: h.flow == null ? null : +h.flow.toFixed(3),
          fl: flw[key] ? { n5: flw[key].n5, n20: flw[key].n20, streak: flw[key].streak, days: flw[key].days, last: flw[key].last, fpct: flw[key].fpct, dpp: flw[key].dpp, kAsOf: flw[key].kAsOf, daily: (input.flow[key].daily || []).slice(-20).map((x) => [x.d, Math.round(x.net)]) } : null,
          x: packWorking(h.x) };
        row.delta = ph == null ? null : +(row.heat - ph).toFixed(3);
        row.hotWhy = row.heat >= 1 ? 'top of its theme' : row.delta != null && row.delta >= 0.5 && row.heat > 0.3 ? 'rising fast' : null;
        if (row.hotWhy) hot.push({ theme: th.id, key, heat: row.heat, delta: row.delta, why: row.hotWhy });
        return row;
      }).sort((a, b) => b.heat - a.heat);
      themes[th.id] = { name: th.name, rows, coverage: { price: Object.values(feats).filter(Boolean).length, news: Object.keys(news).length, web: Object.keys(web).length, flow: Object.keys(flw).length, social: Object.values(web).filter((x) => x.social).length, of: th.keys.length } };
    }
    hot.sort((a, b) => b.heat - a.heat);
    return { generatedAt: new Date(now).toISOString(), weights: Object.assign({}, HEAT_W, input.weights || {}), themes, hot, nlpAt: nlp.at || null };
  }
  // Attach a scan's heat to a market snapshot so theme strategies can read it: market[key].heat[themeId].
  function mergeHeat(market, scan) {
    if (!scan || !scan.themes) return market;
    for (const [id, t] of Object.entries(scan.themes)) for (const r of t.rows || []) { const m = market[r.key] = market[r.key] || {}; (m.heat = m.heat || {})[id] = r; }
    return market;
  }
  // Did the top-ranked names beat their theme over the next `horizon` trading days?
  // rankings: [{date:'YYYY-MM-DD', order:[keys best first]}]; series: {key:{dates,close}}
  function forwardCheck(rankings, series, opt) {
    const h = (opt && opt.horizon) || 5, top = (opt && opt.top) || 3, spreads = [];
    for (const r of rankings) {
      const fwd = {};
      for (const k of r.order) {
        const s = series[k]; if (!s) continue;
        let i = -1; for (let j = s.dates.length - 1; j >= 0; j--) if (s.dates[j] <= r.date) { i = j; break; }
        if (i < 0 || i + h >= s.close.length || r.date > addDaysISO(s.dates[i], 5)) continue;
        fwd[k] = s.close[i + h] / s.close[i] - 1;
      }
      const all = Object.values(fwd); if (all.length < top + 2) continue;
      const tops = r.order.filter((k) => k in fwd).slice(0, top).map((k) => fwd[k]);
      const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
      spreads.push({ date: r.date, top: avg(tops), all: avg(all), spread: avg(tops) - avg(all) });
    }
    const n = spreads.length; if (!n) return { n: 0 };
    const m = spreads.reduce((a, x) => a + x.spread, 0) / n, sd = n > 1 ? Math.sqrt(spreads.reduce((a, x) => a + (x.spread - m) ** 2, 0) / (n - 1)) : null;
    return { n, horizon: h, top, spread: m, topAvg: spreads.reduce((a, x) => a + x.top, 0) / n, allAvg: spreads.reduce((a, x) => a + x.all, 0) / n,
      hit: spreads.filter((x) => x.spread > 0).length / n, t: sd ? m / (sd / Math.sqrt(n)) : null, from: spreads[0].date, to: spreads[n - 1].date };
  }
  const addDaysISO = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
  // Price-heat check over history: every `every` sessions, rank the theme by price heat, measure the next `horizon` sessions.
  function heatCheck(series, keys, opt) {
    const o = Object.assign({ every: 5, horizon: 5, top: 3, lookback: 252 }, opt || {});
    const cal = [...new Set(keys.flatMap((k) => (series[k] ? series[k].dates : [])))].sort();
    const dates = cal.slice(-(o.lookback + o.horizon), -o.horizon).filter((_, i) => i % o.every === 0), rankings = [];
    for (const d of dates) {
      const feats = {};
      for (const k of keys) { const s = series[k]; if (!s) continue; let i = -1; for (let j = s.dates.length - 1; j >= 0; j--) if (s.dates[j] <= d) { i = j; break; } if (i >= 64 && d <= addDaysISO(s.dates[i], 5)) feats[k] = heatFeatures(s, i); }
      const hs = heatScores(feats); const order = Object.keys(hs).sort((a, b) => hs[b].heat - hs[a].heat);
      if (order.length >= o.top + 2) rankings.push({ date: d, order });
    }
    return forwardCheck(rankings, series, o);
  }
  // Compact log line per scan, for checking later whether heat predicted anything.
  const scanLog = (scan) => ({ at: scan.generatedAt, t: Object.fromEntries(Object.entries(scan.themes).map(([id, t]) => [id, Object.fromEntries(t.rows.map((r) => [r.key, [r.heat, r.price, r.news, r.web, r.flow ?? null]]))])) });

  const PRESETS = [
    { id: 'sixty40', name: '60/40', note: 'Classic balanced: US total market and US aggregate bonds.', targets: { 'us:VTI': 0.6, 'us:BND': 0.4 } },
    { id: 'allweather', name: 'All Weather', note: 'Ray Dalio’s risk-balanced mix as popularised by Tony Robbins: 30 stocks, 40 long and 15 intermediate Treasuries, 7.5 gold, 7.5 commodities.', targets: { 'us:VTI': 0.3, 'us:TLT': 0.4, 'us:IEF': 0.15, 'us:GLD': 0.075, 'us:DBC': 0.075 } },
    { id: 'permanent', name: 'Permanent Portfolio', note: 'Harry Browne: equal parts stocks, long Treasuries, gold and cash (T-bills).', targets: { 'us:VTI': 0.25, 'us:TLT': 0.25, 'us:GLD': 0.25, 'us:BIL': 0.25 } },
    { id: 'butterfly', name: 'Golden Butterfly', note: 'Fifths: total market, small caps (IWM as proxy for small value), long and short Treasuries, gold.', targets: { 'us:VTI': 0.2, 'us:IWM': 0.2, 'us:TLT': 0.2, 'us:SHY': 0.2, 'us:GLD': 0.2 } },
    { id: 'threefund', name: 'Three-fund', note: 'Bogleheads: US stocks, international stocks, bonds.', targets: { 'us:VTI': 0.5, 'us:VXUS': 0.3, 'us:BND': 0.2 } },
    { id: 'idtilt', name: 'Rupiah-tilted global', note: 'Home-biased: IDX blue chips, global stocks (VT) and gold.', targets: { 'idx:BBCA': 0.1, 'idx:BBRI': 0.1, 'idx:BMRI': 0.1, 'idx:TLKM': 0.05, 'idx:ASII': 0.05, 'us:VT': 0.4, 'us:GLD': 0.2 } },
  ];

  /* ---------- defaults ---------- */
  // Discovery themes: candidate pools checked against Pluang (Dec 2026). The scanner ranks each pool by heat.
  const THEMES = [
    { id: 'bigtech', name: 'Big tech, AI & chips', keys: ['us:AAPL', 'us:MSFT', 'us:NVDA', 'us:GOOGL', 'us:AMZN', 'us:META', 'us:TSLA', 'us:AVGO', 'us:TSM', 'us:AMD', 'us:ORCL', 'us:PLTR', 'us:ASML', 'us:MU', 'us:ARM', 'us:QCOM', 'us:CRM', 'us:NFLX', 'us:ANET', 'us:CRWD'] },
    { id: 'energy', name: 'Oil, gas & energy', keys: ['us:XOM', 'us:CVX', 'us:COP', 'us:OXY', 'us:SLB', 'us:EOG', 'us:MPC', 'us:VLO', 'us:SHEL', 'us:USO', 'us:BNO', 'us:UNG', 'us:CEG', 'us:CCJ', 'idx:ADRO', 'idx:AADI', 'idx:ITMG', 'idx:MEDC', 'idx:PGAS', 'idx:BUMI'] },
    { id: 'growth', name: 'Up-and-coming growth', keys: ['us:SOFI', 'us:HOOD', 'us:RKLB', 'us:IONQ', 'us:HIMS', 'us:APP', 'us:AFRM', 'us:COIN', 'us:NET', 'us:DDOG', 'us:SHOP', 'us:RDDT', 'us:ASTS', 'us:NU', 'us:DUOL', 'us:TEM', 'us:CRWV', 'us:RBLX', 'us:OKLO', 'us:AXON'] },
    { id: 'idxplus', name: 'IDX beyond blue chips', keys: ['idx:NCKL', 'idx:MBMA', 'idx:AMMN', 'idx:BREN', 'idx:CUAN', 'idx:BRPT', 'idx:GOTO', 'idx:BUKA', 'idx:EMTK', 'idx:ICBP', 'idx:INDF', 'idx:AMRT', 'idx:CPIN', 'idx:MAPI', 'idx:CTRA', 'idx:PWON', 'idx:TOWR', 'idx:MTEL', 'idx:ISAT', 'idx:BRIS'] },
  ];
  const DEFAULT_UNIVERSE = [
    { id: 'us-idx', name: 'US indexes', keys: ['us:SPY', 'us:QQQ', 'us:DIA', 'us:IWM'] },
    { id: 'us-sec', name: 'US sectors', keys: ['us:XLK', 'us:SMH', 'us:XLF', 'us:XLE'] },
    { id: 'idx-blue', name: 'IDX blue chips', keys: ['idx:BBCA', 'idx:BBRI', 'idx:BMRI', 'idx:TLKM', 'idx:ASII'] },
    { id: 'idx-bank', name: 'IDX banks', keys: ['idx:BBCA', 'idx:BBRI', 'idx:BMRI', 'idx:BBNI'] },
    { id: 'idx-cmd', name: 'IDX commodities', keys: ['idx:ANTM', 'idx:PTBA', 'idx:INCO', 'idx:MDKA'] },
    { id: 'cx', name: 'Crypto majors', keys: ['cx:BTC', 'cx:ETH', 'cx:SOL'] },
  ];
  const TEMPLATES = {
    rebalance: { capital: 50e6, params: { targets: { 'us:SPY': 0.3, 'us:QQQ': 0.2, 'idx:BBCA': 0.15, 'idx:BBRI': 0.1, 'idx:TLKM': 0.05, 'cx:BTC': 0.15, 'cx:ETH': 0.05 }, driftPct: 5, minTradeIDR: 100000 } },
    trend: { capital: 20e6, params: { symbols: ['us:QQQ', 'us:SMH', 'us:XLK', 'idx:BMRI', 'cx:SOL'], fast: 'SMA_50', slow: 'SMA_200' } },
    meanrev: { capital: 15e6, params: { symbols: ['idx:BBCA', 'idx:BBRI', 'idx:BMRI', 'idx:BBNI', 'idx:ASII'], rsiKey: 'RSI_12', buyBelow: 30, sellAbove: 70, slicePct: 50, stopLossPct: 8, takeProfitPct: 12 } },
    dca: { capital: 15e6, params: { every: 'weekly', weekday: 1, dom: 1, legs: [{ key: 'us:SPY', amountIDR: 300000 }, { key: 'cx:BTC', amountIDR: 200000 }] } },
    theme: { capital: 15e6, params: { theme: 'bigtech', topK: 3, keepTop: 6, minHeat: 0.25, every: 'weekly', symbols: ['us:AAPL', 'us:MSFT', 'us:NVDA', 'us:GOOGL', 'us:AMZN', 'us:META', 'us:TSLA', 'us:AVGO', 'us:TSM', 'us:AMD', 'us:ORCL', 'us:PLTR', 'us:ASML', 'us:MU', 'us:ARM', 'us:QCOM', 'us:CRM', 'us:NFLX', 'us:ANET', 'us:CRWD'] } },
    model: { capital: 15e6, params: { model: 'gbm', topK: 3, keepTop: 6, minEdgePct: 0.3, symbols: ['us:SPY', 'us:QQQ', 'us:DIA', 'us:IWM', 'us:XLK', 'us:SMH', 'us:XLF', 'us:XLE', 'idx:BBCA', 'idx:BBRI', 'idx:BMRI', 'idx:BBNI', 'idx:TLKM', 'idx:ASII', 'idx:ANTM', 'idx:PTBA', 'idx:INCO', 'idx:MDKA', 'cx:BTC', 'cx:ETH', 'cx:SOL'] } },
    sector: { capital: 20e6, params: { symbols: ['us:ITA', 'us:SHLD', 'us:GRID', 'us:BOTZ', 'us:SMH', 'us:XLB', 'us:LIT', 'us:COPX', 'us:GDX', 'us:URA', 'us:ICLN', 'us:XLE', 'us:XLV', 'us:XBI', 'us:XLF', 'us:XLP', 'us:XLY', 'us:CIBR', 'us:XLK', 'us:XLU'], marketKey: 'us:SPY', top: 3, keepTop: 6, every: 'weekly', regime: false, requireLeading: true } },
  };

  return {
    CCY, ORDER_TYPE, DEFAULT_FEES, TYPES, MODELS, DEFAULT_UNIVERSE, TEMPLATES, PRESETS, THEMES, mergeSignals, indicators, backtest, scoreSeries,
    FOUNDATION_IDS, normCdf, normInv, retStats, psr, expectedMaxSR, deflatedSharpe, pboCscv, overfitReport, tBar, covCorr, hcluster, hrpWeights, hrp, alignReturns, hrpBacktest,
    heatFeatures, heatScores, HEAT_W, HEAT_PARTS, flowFeatures, packWorking, unpackWorking, kseiParse, flowFromKsei, ipotNumber, ipotForeign, mergeFlowDaily, flowRecords, idxTick, toTick, idxLimits, execPrice, DEFAULT_FILL, DEFAULT_RISK, DEFAULT_DIVTAX,
    CATALOG, mergeThemes, finishReview, mergeReviews, mergeScans, scanPlan, MARKET_REF, eqIndex, rrg, quadOf, rotScore, rotationScores, mergeRotation, reviewThemes, applySuggestions, REVIEW_DEFAULT,
    parseForm4, ownerScoreUS, holdersFromIdx, ownerScoreIDX, pushHolderSnap, ownerScoreFunds, ownersSummary,
    MARKET_CAL, macroEvents, sessionStatus, usEtOffset, fundFromIdx, fundFromUs, normPost, socialStats, socialQueries,
    perfBreakdown, exposure, correlation, goalSim, monthlyNeeded, taxSummary, treemap,
    corpDate, corpFromIdx, corpFromUs, adjustCorpForSeries, applyCorp, holdingsFromPayload, reconcile, evalAlerts, newsTime, newsStats, scanThemes, mergeHeat, scanLog, forwardCheck, heatCheck,
    parseKey, roundQty, emptyBook, requiredData, strategyKeys, heldKeys,
    valueBook, positionValueIDR, sleeveEquity, applyFill, run, flattenTech, pricesFromPayload, isoWeek,
  };
});
