#!/usr/bin/env node
/*
 * Insider trades for US names from SEC EDGAR Form 4 filings (free, public).
 *
 *   node runner/owners.js <config.json> <outdir>
 *
 * config.json: { "keys": ["us:NVDA", ...], "userAgent": "kasane-teto research you@example.com",
 *                "days": 90, "maxFilings": 25, "prevDir": "<dir with earlier form4-<SYM>.json, optional>" }
 * Writes <outdir>/form4-<SYM>.json: parsed filings [{acc, filed, ticker, owner, role, title, tx:[...]}], newest first,
 * reusing filings already parsed in prevDir. Prints a summary. SEC asks automated tools to send a User-Agent with a
 * contact and to stay under 10 requests a second; this stays under 7. Uses curl so the sandbox proxy is honoured.
 */
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const E = require('../engine/engine.js');
const [, , cfgFile, outDir] = process.argv;
if (!cfgFile || !outDir) { console.error('usage: node runner/owners.js <config.json> <outdir>'); process.exit(2); }
const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')), ua = cfg.userAgent || 'kasane-teto personal research (github.com/vinschzen/kasane-teto)';
const days = cfg.days || 90, maxF = cfg.maxFilings || 25, since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
fs.mkdirSync(outDir, { recursive: true });
let last = 0;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function get(url) {
  const wait = 150 - (Date.now() - last); if (wait > 0) sleep(wait); last = Date.now();
  const out = execFileSync('curl', ['-sS', '--compressed', '--max-time', '30', '-H', `User-Agent: ${ua}`, '-H', 'Accept-Encoding: gzip, deflate', '-w', '\n%{http_code}', url], { maxBuffer: 64 << 20 }).toString();
  const i = out.lastIndexOf('\n'), code = +out.slice(i + 1);
  if (code !== 200) throw new Error(`HTTP ${code} for ${url.replace(/\?.*/, '')}`);
  return out.slice(0, i);
}
const summary = { tickers: 0, filings: 0, reused: 0, skipped: [], errors: [] };
let map;
try { map = Object.fromEntries(Object.values(JSON.parse(get('https://www.sec.gov/files/company_tickers.json'))).map((x) => [String(x.ticker).toUpperCase(), x.cik_str])); }
catch (e) { console.log(JSON.stringify({ error: 'SEC not reachable: ' + e.message })); process.exit(4); }
for (const key of cfg.keys || []) {
  const { cls, sym } = E.parseKey(key); if (cls !== 'us') continue;
  const cik = map[sym.replace('.', '-')] || map[sym]; if (!cik) { summary.skipped.push(sym + ' (no SEC filer: ETF or foreign issuer)'); continue; }
  try {
    const sub = JSON.parse(get(`https://data.sec.gov/submissions/CIK${String(cik).padStart(10, '0')}.json`)), r = sub.filings && sub.filings.recent;
    if (!r) { summary.skipped.push(sym); continue; }
    const prevFile = cfg.prevDir && path.join(cfg.prevDir, `form4-${sym}.json`);
    const prev = prevFile && fs.existsSync(prevFile) ? JSON.parse(fs.readFileSync(prevFile, 'utf8')) : [], have = new Map(prev.map((f) => [f.acc, f]));
    const out = [];
    for (let i = 0; i < r.form.length && out.length < maxF; i++) {
      if (r.form[i] !== '4' || r.filingDate[i] < since) continue;
      const acc = r.accessionNumber[i];
      if (have.has(acc)) { out.push(have.get(acc)); summary.reused++; continue; }
      const doc = String(r.primaryDocument[i] || '').replace(/^xsl[^/]+\//, '');
      if (!doc.endsWith('.xml')) continue;
      try {
        const f = E.parseForm4(get(`https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${acc.replace(/-/g, '')}/${doc}`));
        if (f) { out.push({ acc, filed: r.filingDate[i], ...f }); summary.filings++; }
      } catch (e) { summary.errors.push(`${sym} ${acc}: ${e.message}`); }
    }
    fs.writeFileSync(path.join(outDir, `form4-${sym}.json`), JSON.stringify(out));
    summary.tickers++;
  } catch (e) { summary.errors.push(`${sym}: ${e.message}`); }
}
console.log(JSON.stringify(summary));
