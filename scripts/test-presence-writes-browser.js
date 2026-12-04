#!/usr/bin/env node
'use strict';
/**
 * A page's presence writes keep every other user's entry in fct_presence, on
 * every page that has the "Online:" list. In a real browser.
 *
 * Run: node scripts/test-presence-writes-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       default /opt/pw-browsers/chromium)
 *
 * fct_presence is one record shared by the whole company: each open page reads
 * it, puts its own user in, and writes the whole of it back every 30 seconds.
 * A page that wrote after a read that failed wrote a record holding no one but
 * its own user, and everyone else dropped off the list until their own next
 * heartbeat. On tracker, paving and kiewit-pinetree that happened on every
 * load: the first heartbeat ran before the page had declared API_BASE, further
 * down the same script, so its read always failed. Every page did it on a
 * read the server refused or that never reached it, and signing out did it
 * the same way. A refresh whose read failed also cleared the list on screen.
 *
 * Checked on all seven pages, over a stub server holding two other users: the
 * write made on load keeps them, and the list shows them at once; after a read
 * that is refused, or that never arrives, the heartbeat and signing out write
 * nothing and the list keeps showing them; signing out over a good read takes
 * this user out and keeps the others; and a stored value that is not a record
 * at all (a list, a string) is replaced by one that holds this user.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (cond()) return true;
  return cond();
}

const PAGES = [
  { file: 'tracker.html',         division: 'turf' },
  { file: 'paving.html',          division: 'paving' },
  { file: 'kiewit-pinetree.html', division: 'kiewit' },
  { file: 'intercompany.html',    division: 'intercompany' },
  { file: 'dust.html',            division: 'dust' },
  { file: 'quarry.html',          division: 'quarry' },
  { file: 'trucking.html',        division: 'trucking' },
];
const DIVS = PAGES.map(p => p.division);
const ME = '7';
const ADMIN = { id: 7, userId: 7, username: 'office', role: 'admin', companyCode: 'FCT', companyName: 'Force Corp',
  isPlatformAdmin: true, allowedDivisions: DIVS, divisionRoles: Object.fromEntries(DIVS.map(d => [d, 'admin'])) };

// The two other users signed in elsewhere, as the stub holds them.
const OTHERS = ts => ({
  u1: { username: 'ann', initials: 'AL', color: '#3498db', ts },
  u2: { username: 'bob', initials: 'BK', color: '#2ecc71', ts },
});
const keepsOthers = v => !!v && typeof v === 'object' && !Array.isArray(v)
  && ['u1', 'u2'].every(k => v[k] && v[k].username === OTHERS(0)[k].username && v[k].initials === OTHERS(0)[k].initials);
const hasMe = v => !!v && typeof v === 'object' && !!v[ME] && v[ME].username === 'office';

async function run(browser, { file, division }) {
  console.log(`\n${file}`);
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  const puts = [];   // the value of each PUT to fct_presence, in order
  // What a read of fct_presence meets: the record, a refusal, no answer, or a
  // stored value that is not a record.
  let mode = 'ok';
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ user, division }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The presence timers are kept, not started, so the test runs each one
    // when it means to and counts exactly the writes it made.
    const every = window.setInterval;
    window.__beats = [];
    window.__polls = [];
    window.setInterval = (fn, ms, ...rest) => {
      const src = typeof fn === 'function' ? String(fn) : '';
      if (/\bheartbeat\b/.test(src)) { window.__beats.push(fn); return 0; }
      if (/renderOnline\(/.test(src)) { window.__polls.push(fn); return 0; }
      return ms >= 60000 ? 0 : every(fn, ms, ...rest);
    };
  }, { user: ADMIN, division });
  await page.route('**/api/**', route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/data/fct_presence') {
      if (m === 'PUT') {
        let v; try { v = JSON.parse(req.postData() || '{}').value; } catch { v = '(unreadable)'; }
        puts.push(v);
        return json({ ok: true });
      }
      if (mode === 'refused') return json({ error: 'down for maintenance' }, 500);
      if (mode === 'unreached') return route.abort('connectionrefused').catch(() => {});
      if (mode === 'list') return json({ value: [1, 2], updated_at: null });
      if (mode === 'text') return json({ value: 'not a record', updated_at: null });
      return json({ value: OTHERS(Date.now()), updated_at: null });
    }
    if (p === '/api/data/_batch') return json({ values: {} });
    if (p === '/api/data/_keys') return json({ prefix: u.searchParams.get('prefix') || '', ids: [] });
    if (p.startsWith('/api/data/')) return json(m === 'GET' ? { value: null, updated_at: null } : { ok: true });
    if (p === '/api/daily-rows') return json(m === 'GET' ? { rows: [], hasMore: false } : { ok: true });
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    return json({ ok: true, value: null, user: null, employees: [], jobs: [], entries: [], rows: [], groups: [] });
  });

  const listed = () => page.evaluate(() =>
    [...document.querySelectorAll('#online-users .user-avatar')].map(a => a.getAttribute('title')));
  const beat = () => page.evaluate(() => Promise.all(window.__beats.map(f => Promise.resolve(f()).catch(() => {}))));
  const poll = () => page.evaluate(() => Promise.all(window.__polls.map(f => Promise.resolve(f()).catch(() => {}))));
  const canSignOut = () => page.evaluate(() => typeof window._presenceRemoveSelf === 'function');
  const signOut = () => page.evaluate(() => window._presenceRemoveSelf());

  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(() => document.readyState === 'complete' && window.__beats.length > 0, null, { timeout: 15000 });

  // ── On load ──
  await until(() => puts.length > 0, 6000);
  const first = puts[0];
  ok('on load, the page writes this user into the record', hasMe(first), JSON.stringify(first));
  ok('  and keeps both other users in it', keepsOthers(first), JSON.stringify(first));
  await page.waitForFunction(() => document.querySelectorAll('#online-users .user-avatar').length === 2, null, { timeout: 3000 }).catch(() => {});
  let seen = await listed();
  ok('  and the list shows them straight away', JSON.stringify(seen) === '["ann","bob"]', JSON.stringify(seen));

  // ── A read that fails ──
  for (const [m, label] of [['refused', 'refused by the server'], ['unreached', 'that never reaches the server']]) {
    mode = m;
    const n = puts.length;
    await beat();
    await sleep(400);
    ok(`after a read ${label}, the heartbeat writes nothing`, puts.length === n, JSON.stringify(puts.slice(n)));
    seen = await listed();
    ok('  and the list still shows the others', JSON.stringify(seen) === '["ann","bob"]', JSON.stringify(seen));
    if (await page.evaluate(() => window.__polls.length > 0)) {
      await poll();
      await sleep(300);
      seen = await listed();
      ok('  nor does the 30-second refresh clear it', JSON.stringify(seen) === '["ann","bob"]', JSON.stringify(seen));
    }
    if (await canSignOut()) {
      await signOut();
      await sleep(300);
      ok('  and signing out writes nothing either', puts.length === n, JSON.stringify(puts.slice(n)));
    }
  }

  // ── Signing out over a read that worked ──
  mode = 'ok';
  if (await canSignOut()) {
    const n = puts.length;
    await signOut();
    await until(() => puts.length > n, 2000);
    const v = puts[n];
    ok('signing out writes the record back without this user', puts.length === n + 1 && !!v && !(ME in v), JSON.stringify(puts.slice(n)));
    ok('  and with both other users still in it', keepsOthers(v), JSON.stringify(v));
  }

  // ── A stored value that is not a record ──
  for (const [m, label] of [['list', 'a list'], ['text', 'a string']]) {
    mode = m;
    const n = puts.length;
    await beat();
    await until(() => puts.length > n, 2000);
    const v = puts[puts.length - 1];
    ok(`a stored value that is not a record (${label}) is replaced by one holding this user`,
      puts.length > n && !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).join() === ME && hasMe(v),
      JSON.stringify(puts.slice(n)));
  }

  ok('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    for (const p of PAGES) await run(browser, p);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
