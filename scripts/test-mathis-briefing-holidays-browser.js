#!/usr/bin/env node
'use strict';
/**
 * The morning list passes over the job pages' holidays, seen on both cards in
 * the browser (ontology plan Q10, answer A; api/lib/work-calendar.js).
 *
 * Run: PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-mathis-briefing-holidays-browser.js
 *      (skips cleanly when playwright is not installed)
 *
 * Unlike test-mathis-briefing-browser.js, whose stub answers ?briefing=1 with
 * a made-up briefing, this one answers it with the real route
 * (api/ai/mathis-module.js and api/lib/mathis-briefing.js), its clock and the
 * page's both stopped at the same instant; the database is replaced by fixed
 * rows (two Turf jobs in progress, neither with a daily entry on the day the
 * line names), and no model is called.
 *
 *   - Monday 2026-12-28, 10:00 Eastern (Christmas, Fri Dec 25, a holiday):
 *     the floating window's card on a division page and the Mathis page's
 *     card both read "No daily entry for Thu Dec 24 ...", never Dec 25;
 *   - the same Monday at 23:30 Eastern (Tuesday in UTC): still Thu Dec 24;
 *   - Tuesday 2027-01-19, after Martin Luther King Jr. Day on the Monday:
 *     both cards read Fri Jan 15;
 *   - an ordinary Tuesday (2026-12-22) reads the Monday, Dec 21.
 *
 * No database and no network. Every name is invented.
 */
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);
const src = f => fs.readFileSync(root(f));

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test/test';
process.env.JWT_SECRET   = process.env.JWT_SECRET   || 'test-secret-for-briefing-holidays';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key';
const jwt = require('jsonwebtoken');
const COMPANY = 'TC';

// ── The database: the account row only (every record comes from fixed rows) ──
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = { id: neonPath, filename: neonPath, loaded: true, exports: { neon: () => (strings) => {
  const text = strings.join('?');
  if (/FROM\s+users u\s+JOIN\s+companies c/.test(text)) {
    return Promise.resolve([{ division_roles: { turf: 'level1' }, divisions: null, role: 'level1', is_platform_admin: false,
      company_code: COMPANY, allowed_divisions: null }]);
  }
  return Promise.resolve([]);
} } };
let modelCalled = 0;
function FakeAnthropic() { this.messages = { create: () => { modelCalled++; throw new Error('no model in the briefing'); } }; }
const sdkPath = require.resolve('@anthropic-ai/sdk');
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const handler = require(root('api/ai/mathis-module.js'));
const data    = require(root('api/lib/mathis-data'));
const digests = require(root('api/lib/mathis-digests.js'));
const B = handler.briefing;
let NOW = Date.parse('2026-12-28T15:00:00Z');
B.clock.now = () => NOW;
if (handler.pulse && handler.pulse.clock) handler.pulse.clock.now = () => NOW;

// Two Turf jobs in progress; each has daily entries, never on a day a line
// here names (so the dailies line reads "on 2 of 2 jobs in progress").
const job = (name, job_number) => ({ division: 'turf', job: name, job_number, status: 'In Progress', complete: false,
  start_date: '2026-06-01', bid_budget: 1, projected_final_cost: 1, cost_to_date: 1, contract: 1 });
const daily = (name, job_number, date) => ({ division: 'turf', job: name, job_number, date, cost_code: 'C1', sub_code: 'A',
  quantity: 10, field_type: 'Production', labor_hours: 8, crew_size: 2, employee: 'Test Foreman One' });
const FIX = {
  jobs: [job('Sample Field Job A', '101'), job('Sample Field Job B', '102')],
  daily_entries: [daily('Sample Field Job A', '101', '2026-12-10'), daily('Sample Field Job B', '102', '2027-01-08')],
};
for (const ds of data.registry.values()) {
  ds.load = async (c, opts) => {
    const rows = (FIX[ds.key] || []).map(r => Object.assign({}, r));
    return opts.divisions ? rows.filter(r => opts.divisions.includes(r.division)) : rows;
  };
}
digests.buildDigest = async () => ({ error: true });
digests.jobHistory = async () => ({ error: true });

const TOKEN = jwt.sign({ userId: 41, username: 'testuser41', companyCode: COMPANY, role: 'level1', divisionRoles: { turf: 'level1' },
  isPlatformAdmin: false }, process.env.JWT_SECRET);

function startStub() {
  const S = { briefs: [] };
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const file = (res, body, type) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p === '/api/ai/mathis-module') {
      const sp = u.searchParams;
      if (sp.get('catalog')) return json(res, 200, { fieldOnly: false,
        divisions: [{ division: 'turf', name: 'Turf Management', level: 'basic', means: 'stand-in', narrows: true }],
        datasets: [{ key: 'jobs', label: 'Jobs', bestTier: 'basic' }] });
      if (sp.get('pulse')) return json(res, 200, { asOf: new Date(NOW).toISOString(), divisions: [] });
      if (sp.has('briefing')) {
        // The real route.
        const query = Object.fromEntries(sp.entries());
        const r = { statusCode: 200, headers: {}, body: null };
        const out = { setHeader: (k, v) => { r.headers[k] = v; }, status: c => { r.statusCode = c; return out; },
          json: b => { r.body = b; return out; }, end: () => out };
        await handler({ method: 'GET', headers: { authorization: req.headers.authorization || '' }, query }, out);
        S.briefs.push({ division: sp.get('division'), body: r.body });
        return json(res, r.statusCode, r.body);
      }
      return json(res, 200, { threads: [] });
    }
    if (p === '/api/ai/mathis-library') return json(res, 403, { error: 'No library for this login.' });
    if (p === '/mathis.html') return file(res, src('mathis.html'), 'text/html; charset=utf-8');
    if (p === '/division.html') return file(res, '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>Turf</title><script>const DIVISION = \'turf\';</script><script src="mathis.js" defer></script></head>' +
      '<body style="margin:0;background:#0f1115;color:#e6e6e6;font-family:system-ui"><h1 style="padding:16px">Turf</h1></body></html>',
      'text/html; charset=utf-8');
    if (p === '/mathis.js') return file(res, src('mathis.js'), 'text/javascript; charset=utf-8');
    if (p === '/mathis-neurons.js') return file(res, src('mathis-neurons.js'), 'text/javascript; charset=utf-8');
    if (p.startsWith('/_vercel/')) return file(res, '', 'text/javascript');
    if (p.startsWith('/api/data/')) {
      const k = p.slice(10);
      if (k === '_batch') return json(res, 200, { values: {} });
      if (k === '_keys') return json(res, 200, { ids: [] });
      return json(res, 200, { value: null, updatedAt: null });
    }
    if (p.startsWith('/api/')) return json(res, 200, {});
    const TYPES = { '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
    const f = path.join(ROOT, decodeURIComponent(p));
    if (TYPES[path.extname(f)] && f.startsWith(ROOT + path.sep) && fs.existsSync(f) && fs.statSync(f).isFile()) return file(res, fs.readFileSync(f), TYPES[path.extname(f)]);
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, S, base: 'http://127.0.0.1:' + server.address().port })));
}

(async () => {
  let passed = 0, failed = 0;
  const ok = (l, c, d) => {
    if (c) { passed++; console.log('  ✓ ' + l); }
    else { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + (typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 600) : '')); }
  };
  const { server, S, base } = await startStub();
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  const browser = await chromium.launch(launch);
  const EXPECTED = /Failed to load resource: the server responded with a status of (403|404|500|503)/;

  async function openAt(where, at) {
    NOW = at;
    B.engineCache.clear(); B.digestCache.clear();
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    await ctx.addInitScript(t => {
      localStorage.setItem('fct_token', t);
      localStorage.setItem('fct_user', JSON.stringify({ username: 'testuser41' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
    }, TOKEN);
    const p = await ctx.newPage();
    p.setDefaultTimeout(8000);
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    await p.addInitScript(t => {
      const R = Date, off = t - R.now();
      class D extends R { constructor(...a) { if (a.length) super(...a); else super(R.now() + off); } static now() { return R.now() + off; } }
      window.Date = D;
    }, at);
    await p.goto(base + (where === 'module' ? '/mathis.html' : '/division.html'));
    await p.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 8000 });
    return { ctx, p };
  }
  /** The card's text: the floating window's (opened, then tapped open) or the Mathis page's. */
  async function cardText(where, at) {
    S.briefs = [];
    const { ctx, p } = await openAt(where, at);
    let text = null;
    if (where === 'module') {
      await p.waitForSelector('#mathis-module .mathis-hello .mathis-brief', { timeout: 6000 }).catch(() => {});
      text = await p.evaluate(() => { const c = document.querySelector('#mathis-module .mathis-hello .mathis-brief'); return c && c.textContent; });
    } else {
      await p.click('#mathis-launch');
      await p.waitForSelector('#mathis-panel .mathis-brief', { timeout: 6000 }).catch(() => {});
      if (await p.$('#mathis-panel .mathis-brief.shut')) await p.click('.mathis-brief-sum');
      text = await p.evaluate(() => { const c = document.querySelector('#mathis-panel .mathis-brief'); return c && c.textContent; });
    }
    const keys = await p.evaluate(() => Object.keys(localStorage).filter(k => k.indexOf('fct_mathis_brief') === 0));
    const errors = p.errors.slice();
    await ctx.close();
    return { text, keys, errors, briefs: S.briefs.slice() };
  }

  const CASES = [
    { at: Date.parse('2026-12-28T15:00:00Z'), what: 'Monday 2026-12-28, 10:00 Eastern (Christmas on the Friday)', day: '2026-12-28',
      want: 'No daily entry for Thu Dec 24 on 2 of 2 jobs in progress', never: /Dec 25/ },
    { at: Date.parse('2026-12-29T04:30:00Z'), what: 'the same Monday at 23:30 Eastern (Tuesday in UTC)', day: '2026-12-28',
      want: 'No daily entry for Thu Dec 24 on 2 of 2 jobs in progress', never: /Dec 25|Mon Dec 28/ },
    { at: Date.parse('2027-01-19T15:00:00Z'), what: 'Tuesday 2027-01-19 (Martin Luther King Jr. Day on the Monday)', day: '2027-01-19',
      want: 'No daily entry for Fri Jan 15 on 2 of 2 jobs in progress', never: /Jan 18/ },
    { at: Date.parse('2026-12-22T15:00:00Z'), what: 'an ordinary Tuesday, 2026-12-22', day: '2026-12-22',
      want: 'No daily entry for Mon Dec 21 on 2 of 2 jobs in progress', never: /Fri Dec 18/ },
  ];
  for (const c of CASES) {
    console.log(`\n══════════ ${c.what} ══════════`);
    for (const where of ['division', 'module']) {
      const label = where === 'module' ? 'the Mathis page\'s card' : 'the floating window\'s card (division page)';
      try {
        const r = await cardText(where, c.at);
        const sent = r.briefs[0] && r.briefs[0].body && r.briefs[0].body.briefing;
        ok(`${label}: "${c.want}"`, r.text && r.text.includes(c.want) && !c.never.test(r.text),
          { text: r.text && r.text.slice(0, 300), prev: sent && sent.prev });
        ok(`  read from the real route once (${where === 'module' ? 'every division' : 'division=turf'}), for the office day ${c.day}`,
          r.briefs.length === 1 && r.briefs[0].division === (where === 'module' ? null : 'turf') && sent && sent.today === c.day,
          r.briefs.map(b => [b.division, b.body && b.body.briefing && b.body.briefing.today]));
        if (where === 'division') {
          ok('  the day remembered under the office day', r.keys.length === 1 && r.keys[0].endsWith('_turf_' + c.day), r.keys);
        }
        ok('  no page errors', !r.errors.length, r.errors);
      } catch (e) {
        ok(`${label} ran to the end`, false, (e.stack || e.message).split('\n').slice(0, 4).join(' | '));
      }
    }
  }
  ok('no model was ever called', modelCalled === 0);

  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
