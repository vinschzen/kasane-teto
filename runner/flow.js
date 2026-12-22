#!/usr/bin/env node
/*
 * Foreign-flow fetcher for IDX names (cloud runner, step 3f).
 *
 *   node runner/flow.js <dir> [--keys keys.json] [--date YYYY-MM-DD] [--ksei-only]
 *
 * 1. KSEI monthly holdings by investor type (local vs foreign), no login or key:
 *    https://www.ksei.co.id/id/publikasi/data-dan-statistik/kepemilikan-efek lists BalanceposEfekYYYYMMDD.zip.
 *    Downloads the newest two months and writes ksei-YYYYMMDD.txt (skips months already in <dir>).
 * 2. Daily foreign buy/sell per stock from Indo Premier's public broker-summary fragment (fd=F):
 *    https://www.indopremier.com/module/saham/include/data-brokersummary.php?code=X&start=MM/DD/YYYY&end=MM/DD/YYYY&fd=F&board=all
 *    Writes ipot-<SYM>-<date>.html. The server answers bursts of spurious 404/502s, so each call is retried with
 *    backoff; after the first 2 symbols fail the source is treated as unreachable and skipped (exit code stays 0).
 * Then `node engine/run.js flow <dir> flow.json` merges these with flow-news.json and the previous ledger.
 * Public statistics only; nothing here trades or logs in anywhere.
 */
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const [dir, ...rest] = process.argv.slice(2);
if (!dir) { console.error('usage: flow.js <dir> [--keys keys.json] [--date YYYY-MM-DD] [--ksei-only]'); process.exit(2); }
const arg = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : null; };
fs.mkdirSync(dir, { recursive: true });
const UA = 'Mozilla/5.0 (X11; Linux x86_64) kasane-teto research';
const curl = (url, out, timeout) => {
  try { const code = execFileSync('curl', ['-sS', '-L', '-m', String(timeout || 40), '-A', UA, '-o', out, '-w', '%{http_code}', url], { encoding: 'utf8' }); return +code; }
  catch (e) { return 0; }
};
const sleep = (ms) => execFileSync('sleep', [String(ms / 1000)]);
const report = { ksei: [], ipot: { ok: 0, fail: 0, skipped: false } };

// 1. KSEI
{
  const page = path.join(dir, '_ksei.html');
  if (curl('https://www.ksei.co.id/id/publikasi/data-dan-statistik/kepemilikan-efek', page, 40) === 200) {
    const files = [...new Set((fs.readFileSync(page, 'utf8').match(/storage\/Download\/BalanceposEfek\d{8}\.zip/g) || []))].sort().reverse().slice(0, 2);
    for (const f of files) {
      const ymd = /(\d{8})/.exec(f)[1], txt = path.join(dir, `ksei-${ymd}.txt`);
      if (fs.existsSync(txt)) { report.ksei.push(ymd + ' (cached)'); continue; }
      const zip = path.join(dir, `_ksei-${ymd}.zip`);
      if (curl('https://www.ksei.co.id/' + f, zip, 90) === 200) {
        try { fs.writeFileSync(txt, execFileSync('unzip', ['-p', zip], { maxBuffer: 64e6 })); report.ksei.push(ymd); } catch (e) { report.ksei.push(ymd + ' unzip failed'); }
      } else report.ksei.push(ymd + ' download failed');
    }
  } else report.ksei.push('listing page unreachable');
}

// 2. Indo Premier daily foreign net (latest completed session)
if (!rest.includes('--ksei-only')) {
  const keys = arg('--keys') ? JSON.parse(fs.readFileSync(arg('--keys'), 'utf8')) : [];
  const syms = [...new Set(keys.filter((k) => /^idx:/.test(k)).map((k) => k.slice(4)))];
  const d = arg('--date') || new Date(Date.now() + 7 * 36e5 - (new Date().getUTCHours() < 9 ? 864e5 : 0)).toISOString().slice(0, 10);
  const [y, m, dd] = d.split('-'), us = `${m}/${dd}/${y}`;
  let streak = 0;
  for (const s of syms) {
    const out = path.join(dir, `ipot-${s}-${d}.html`);
    if (fs.existsSync(out)) continue;
    let ok = false;
    for (let t = 0; t < 3 && !ok; t++) {
      const code = curl(`https://www.indopremier.com/module/saham/include/data-brokersummary.php?code=${encodeURIComponent(s)}&start=${us}&end=${us}&fd=F&board=all`, out, 25);
      ok = code === 200 && /F\. NVal/.test(fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '');
      if (!ok) sleep(500 * (t + 1));
    }
    if (ok) { report.ipot.ok++; streak = 0; } else { try { fs.unlinkSync(out); } catch (e) { /* none */ } report.ipot.fail++; streak++; }
    if (streak >= 2 && report.ipot.ok === 0) { report.ipot.skipped = true; break; }
  }
}
for (const f of fs.readdirSync(dir)) if (f.startsWith('_ksei')) fs.unlinkSync(path.join(dir, f));
console.log(JSON.stringify(report));
