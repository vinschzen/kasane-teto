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
  const TYPES = ['rebalance', 'trend', 'meanrev', 'dca', 'model'];
  const MODELS = { ridge: 'Ridge regression', gbm: 'Gradient-boosted trees' };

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
    if (s.type === 'trend' || s.type === 'meanrev' || s.type === 'model') return (p.symbols || []).slice();
    if (s.type === 'dca') return (p.legs || []).map((l) => l.key);
    return [];
  }
  function heldKeys(book) {
    return Object.values((book && book.positions) || {}).filter((p) => p.qty > 0).map((p) => p.key);
  }
  /** Which keys need a price, and which need technicals (DAILY). Pass every book you will value. */
  function requiredData(strategies, books) {
    const prices = new Set(), tech = new Set(), ml = new Set(), models = new Set();
    for (const s of strategies || []) {
      if (!s.enabled) continue;
      strategyKeys(s).forEach((k) => prices.add(k));
      if (s.type === 'trend' || s.type === 'meanrev') (s.params.symbols || []).forEach((k) => tech.add(k));
      if (s.type === 'model') { (s.params.symbols || []).forEach((k) => ml.add(k)); models.add(s.params.model || 'gbm'); }
    }
    for (const b of books || []) heldKeys(b).forEach((k) => prices.add(k));
    const group = (set) => { const g = { us: [], idx: [], cx: [] }; set.forEach((k) => { const { cls, sym } = parseKey(k); (g[cls] = g[cls] || []).push(sym); }); return g; };
    return { prices: [...prices].sort(), tech: [...tech].sort(), pricesByClass: group(prices), techByClass: group(tech),
      ml: [...ml].sort(), mlByClass: group(ml), models: [...models].sort() };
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
    const local = new Date(Date.parse(now) + 7 * 3600e3);

    for (const s of (input.strategies || []).filter((x) => x.enabled && TYPES.includes(x.type))) {
      const sl = book.sleeves[s.id] = book.sleeves[s.id] || { cash: 0, funded: 0 };
      const cap = +s.capital || 0;
      if (sl.funded !== cap) { sl.cash += cap - (sl.funded || 0); sl.funded = cap; }
      const meta = book.meta[s.id] = book.meta[s.id] || {};
      const ctx = {
        local, meta,
        equity: sleeveEquity(book, s.id, market, fx).equity,
        cash: () => book.sleeves[s.id].cash,
        price: (k) => priceOf(market, k),
        tech: (k) => (market[k] && market[k].tech) || null,
        ml: (k, m) => (market[k] && market[k].ml && market[k].ml[m]) || null,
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
        const px = priceOf(market, it.key);
        if (px == null) { warnings.push(`${s.name}: no price for ${it.key}`); continue; }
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
        book = applyFill(book, o, fx, fees).book;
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
      tickets = orders.map((o) => ({ ...o, status: 'pending' }));
    }
    for (const p of Object.values(outBook.positions)) { const px = priceOf(market, p.key); if (px != null) p.last = px; }
    const v = valueBook(outBook, market, fx);
    return {
      runId, mode, now, orders, fills, tickets, book: outBook, warnings,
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
      if (r.symbol && px > 0) out[cls + ':' + r.symbol] = { price: px, prevClose: r.prevClosePrice || null };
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
      S[k] = { dates: ser.dates, close: ser.close, ind: indicators(ser.close), vol, i: -1 };
    }
    const missing = [...keys].filter((k) => !S[k]);
    const cal = [...new Set(Object.values(S).flatMap((s) => s.dates))].filter((d) => (!input.start || d >= input.start) && (!input.end || d <= input.end)).sort();
    const ml = input.mlHistory, mlIdx = ml ? { i: -1 } : null, mlLast = {};
    const ids = strategies.map((s) => s.id);
    const eq = Object.fromEntries(ids.map((id) => [id, []])), fu = Object.fromEntries(ids.map((id) => [id, []]));
    const orders = [], warnCount = {};
    let book = emptyBook();
    for (const d of cal) {
      const market = {};
      for (const [k, s] of Object.entries(S)) {
        while (s.i + 1 < s.dates.length && s.dates[s.i + 1] <= d) s.i++;
        if (s.i < 0) continue;
        const tech = {}; for (const [name, arr] of Object.entries(s.ind)) if (arr[s.i] != null) tech[name] = arr[s.i];
        market[k] = { price: s.close[s.i], tech };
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
            if ((Date.parse(d) - Date.parse(last.d)) / 864e5 > 7) continue;
            const v = last.v;
            let f = { pred: v };
            if (ml.value === 'z') { const s = S[k], vol = s && s.i >= 0 ? s.vol[s.i] : null; if (vol == null) continue; f = { z: v, pred: v * vol * Math.sqrt(ml.horizon || 5) }; }
            const m = market[k] = market[k] || {}; m.ml = Object.assign({}, m.ml || {}, { [name]: f });
          }
        }
      }
      const r = run({ now: d + 'T09:13:00Z', mode: 'paper', fx, fees, strategies, book, market });
      book = r.book;
      for (const id of ids) { const b = r.snapshot.byStrat[id]; eq[id].push(b ? b.equity : null); fu[id].push(b ? b.funded : null); }
      for (const o of r.orders) orders.push({ date: d, strat: o.strat, side: o.side, key: o.key, qty: o.qty, price: o.price, valueIDR: o.valueIDR, reason: o.reason });
      for (const w of r.warnings) { const k = w.split(':')[0]; warnCount[k] = (warnCount[k] || 0) + 1; }
    }
    const results = {};
    for (const id of ids) {
      const sc = scoreSeries(cal, eq[id], fu[id], holdout);
      results[id] = { index: sc.index, all: sc.all, fit: sc.fit, holdout: sc.holdout, trades: orders.filter((o) => o.strat === id).length };
    }
    return { dates: cal, results, orders, missing, warnings: warnCount, holdout, book };
  }

  const PRESETS = [
    { id: 'sixty40', name: '60/40', note: 'Classic balanced: US total market and US aggregate bonds.', targets: { 'us:VTI': 0.6, 'us:BND': 0.4 } },
    { id: 'allweather', name: 'All Weather', note: 'Ray Dalio’s risk-balanced mix as popularised by Tony Robbins: 30 stocks, 40 long and 15 intermediate Treasuries, 7.5 gold, 7.5 commodities.', targets: { 'us:VTI': 0.3, 'us:TLT': 0.4, 'us:IEF': 0.15, 'us:GLD': 0.075, 'us:DBC': 0.075 } },
    { id: 'permanent', name: 'Permanent Portfolio', note: 'Harry Browne: equal parts stocks, long Treasuries, gold and cash (T-bills).', targets: { 'us:VTI': 0.25, 'us:TLT': 0.25, 'us:GLD': 0.25, 'us:BIL': 0.25 } },
    { id: 'butterfly', name: 'Golden Butterfly', note: 'Fifths: total market, small caps (IWM as proxy for small value), long and short Treasuries, gold.', targets: { 'us:VTI': 0.2, 'us:IWM': 0.2, 'us:TLT': 0.2, 'us:SHY': 0.2, 'us:GLD': 0.2 } },
    { id: 'threefund', name: 'Three-fund', note: 'Bogleheads: US stocks, international stocks, bonds.', targets: { 'us:VTI': 0.5, 'us:VXUS': 0.3, 'us:BND': 0.2 } },
    { id: 'idtilt', name: 'Rupiah-tilted global', note: 'Home-biased: IDX blue chips, global stocks (VT) and gold.', targets: { 'idx:BBCA': 0.1, 'idx:BBRI': 0.1, 'idx:BMRI': 0.1, 'idx:TLKM': 0.05, 'idx:ASII': 0.05, 'us:VT': 0.4, 'us:GLD': 0.2 } },
  ];

  /* ---------- defaults ---------- */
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
    model: { capital: 15e6, params: { model: 'gbm', topK: 3, keepTop: 6, minEdgePct: 0.3, symbols: ['us:SPY', 'us:QQQ', 'us:DIA', 'us:IWM', 'us:XLK', 'us:SMH', 'us:XLF', 'us:XLE', 'idx:BBCA', 'idx:BBRI', 'idx:BMRI', 'idx:BBNI', 'idx:TLKM', 'idx:ASII', 'idx:ANTM', 'idx:PTBA', 'idx:INCO', 'idx:MDKA', 'cx:BTC', 'cx:ETH', 'cx:SOL'] } },
  };

  return {
    CCY, ORDER_TYPE, DEFAULT_FEES, TYPES, MODELS, DEFAULT_UNIVERSE, TEMPLATES, PRESETS, mergeSignals, indicators, backtest, scoreSeries,
    parseKey, roundQty, emptyBook, requiredData, strategyKeys, heldKeys,
    valueBook, sleeveEquity, applyFill, run, flattenTech, pricesFromPayload, isoWeek,
  };
});
