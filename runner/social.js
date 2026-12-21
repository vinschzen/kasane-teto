#!/usr/bin/env node
/*
 * Fetch recent social posts about a few symbols through Apify scrapers (X, Reddit, Threads).
 *
 *   APIFY_TOKEN=... node runner/social.js <config.json> <outdir>
 *
 * config.json: {
 *   "names": [{"key": "us:NVDA", "name": "NVIDIA"}],               // already capped by the caller
 *   "sources": { "x": {"on": true, "actor": "apidojo/tweet-scraper", "per": 50},
 *                "reddit": {"on": true, "actor": "trudax/reddit-scraper-lite", "per": 10},
 *                "threads": {"on": true, "actor": "futurizerush/threads-search-scraper-api", "per": 10, "input": {...optional template}} },
 *   "timeoutSec": 150
 * }
 * Writes <outdir>/social-<cls>-<SYM>.json (normalized posts) and prints a summary. The token never leaves the
 * Authorization header (read from a 0600 temp file), and is never printed.
 * Uses curl so the sandbox's HTTPS proxy is honoured.
 */
const fs = require('fs'), path = require('path'), os = require('os'), { execFile } = require('child_process');
const E = require('../engine/engine.js');
const [, , cfgFile, outDir] = process.argv;
const token = process.env.APIFY_TOKEN;
if (!cfgFile || !outDir) { console.error('usage: APIFY_TOKEN=... node runner/social.js <config.json> <outdir>'); process.exit(2); }
if (!token) { console.error('APIFY_TOKEN not set: skipping social posts'); process.exit(3); }
const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
fs.mkdirSync(outDir, { recursive: true });
const hdr = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ap-')), 'h');
fs.writeFileSync(hdr, `Authorization: Bearer ${token}\nContent-Type: application/json\n`, { mode: 0o600 });

// input templates per known actor; {q} = query, {n} = item cap. An "input" object in the config overrides these.
const TEMPLATES = {
  'apidojo/tweet-scraper': { searchTerms: ['{q}'], sort: 'Latest', maxItems: '{n}' },
  'trudax/reddit-scraper-lite': { searches: ['{q}'], searchPosts: true, searchComments: false, searchCommunities: false, searchUsers: false, sort: 'new', time: 'week', maxItems: '{n}', maxPostCount: '{n}', skipComments: true, proxy: { useApifyProxy: true } },
  'futurizerush/threads-search-scraper-api': { keywords: ['{q}'], maxResults: '{n}', searchType: 'recent' },
};
const fill = (t, q, n) => JSON.parse(JSON.stringify(t), (k, v) => (v === '{q}' ? q : v === '{n}' ? n : v));
const run = (actor, input, timeoutSec) => new Promise((resolve) => {
  const url = `https://api.apify.com/v2/acts/${actor.replace('/', '~')}/run-sync-get-dataset-items?timeout=${timeoutSec}&format=json&clean=true`;
  execFile('curl', ['-sS', '--max-time', String(timeoutSec + 30), '-X', 'POST', '-H', `@${hdr}`, '--data-binary', '@-', '-w', '\n%{http_code}', url], { maxBuffer: 64 << 20 }, (err, stdout) => {
    if (err && !stdout) return resolve({ ok: false, error: String(err.message).replace(token, '***').slice(0, 200) });
    const i = stdout.lastIndexOf('\n'), code = +stdout.slice(i + 1), body = stdout.slice(0, i);
    try { const j = JSON.parse(body); if (code >= 200 && code < 300 && Array.isArray(j)) return resolve({ ok: true, items: j }); resolve({ ok: false, code, error: JSON.stringify(j.error || j).slice(0, 300) }); }
    catch (e) { resolve({ ok: false, code, error: body.slice(0, 200) }); }
  }).stdin.end(JSON.stringify(input));
});
(async () => {
  const jobs = [], out = {}, summary = { calls: 0, ok: 0, failed: [], posts: {} };
  for (const { key, name } of cfg.names || []) {
    const q = E.socialQueries(key, name);
    for (const [src, sc] of Object.entries(cfg.sources || {})) {
      if (!sc || !sc.on || !q[src]) continue;
      const tpl = sc.input || TEMPLATES[sc.actor] || { searchTerms: ['{q}'], maxItems: '{n}' };
      jobs.push({ key, src, actor: sc.actor, input: fill(tpl, q[src], sc.per || 10) });
    }
  }
  let i = 0;
  const worker = async () => { while (i < jobs.length) { const j = jobs[i++]; summary.calls++;
    const r = await run(j.actor, j.input, cfg.timeoutSec || 150);
    if (!r.ok) { summary.failed.push({ key: j.key, src: j.src, actor: j.actor, code: r.code, error: r.error }); continue; }
    summary.ok++; (out[j.key] = out[j.key] || []).push(...r.items.map((it) => E.normPost(j.src, it)).filter((p) => p.t));
  } };
  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, worker));
  for (const [key, posts] of Object.entries(out)) {
    const { cls, sym } = E.parseKey(key), seen = new Set(), uniq = posts.filter((p) => { const id = p.url || p.t; if (seen.has(id)) return false; seen.add(id); return true; });
    fs.writeFileSync(path.join(outDir, `social-${cls}-${sym}.json`), JSON.stringify(uniq));
    summary.posts[key] = uniq.length;
  }
  fs.rmSync(path.dirname(hdr), { recursive: true, force: true });
  console.log(JSON.stringify(summary, null, 1));
})();
