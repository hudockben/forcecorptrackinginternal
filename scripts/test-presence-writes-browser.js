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
 * Checked on all seven pages, over a stub server holding two other users and
 * this user's own entry from an earlier visit: the write made on load keeps
 * the others and freshens this user's entry, and the list shows the others at
 * once; after a read that is refused, or that never arrives, the heartbeat and
 * signing out write nothing and the list keeps showing them; signing out over
 * a good read takes this user out and keeps the others; and a stored value
 * that is not a record at all (a list, a string) is replaced by one that holds
 * this user.
 *
 * Then signing out the way users do, over a stub that keeps what is written,
 * and each time the record the server is left holding has the others and not
 * this user:
 *   - the Sign Out button on every page;
 *   - on intercompany and quarry, an account with that division alone: the
 *     division picker sends it straight back to the page, so the page's own
 *     Sign Out is its only way out (the pages had none, and such a user could
 *     not sign out at all);
 *   - from intercompany and quarry, an account with both, through Switch
 *     Division and the picker's Sign Out (which did not touch the record, so
 *     the user stayed on everyone's list for two more minutes).
 * The removals those pages and the picker make are sent with keepalive. On
 * the picker itself: a read that is refused, never arrives or holds no entry
 * for this user writes nothing; a read that hangs shows "Signing out…" and
 * holds the sign-out about two seconds; and a double click removes once.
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
// A list change goes as a POST of { rid, ops }, answered with one result per
// operation (api/lib/list-entries.js). Answered any other way, the job pages
// count the change as unsent and lay their "not saved yet" notice over the
// header, Sign Out included.
const listOpsAnswer = req => {
  let ops = [];
  try { ops = JSON.parse(req.postData() || '{}').ops || []; } catch { /* none */ }
  return { ok: true, version: 1, read: 1, age: 0, results: ops.map(() => ({ status: 'ok' })) };
};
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

// The two other users signed in elsewhere, as the stub holds them, and this
// user's own entry from an earlier visit: a write must freshen it, and signing
// out must take it out (a write that only put back what it read would not).
const OTHERS = ts => ({
  u1: { username: 'ann', initials: 'AL', color: '#3498db', ts },
  u2: { username: 'bob', initials: 'BK', color: '#2ecc71', ts },
});
const STORED = ts => ({ ...OTHERS(ts), [ME]: { username: 'office', initials: 'OLD', color: '#000000', ts: ts - 60000 } });
const keepsOthers = v => !!v && typeof v === 'object' && !Array.isArray(v)
  && ['u1', 'u2'].every(k => v[k] && v[k].username === OTHERS(0)[k].username && v[k].initials === OTHERS(0)[k].initials);
const hasMe = v => !!v && typeof v === 'object' && !!v[ME] && v[ME].username === 'office';
// This user's entry as the page writes it, not the one the stub held.
const freshMe = (v, since) => hasMe(v) && v[ME].initials === 'OF' && v[ME].ts >= since;

async function run(browser, { file, division }) {
  console.log(`\n${file}`);
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  const puts = [];   // the value of each PUT to fct_presence, in order
  let gets = 0;      // reads of fct_presence the stub has answered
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
      gets++;
      if (mode === 'refused') return json({ error: 'down for maintenance' }, 500);
      if (mode === 'unreached') return route.abort('connectionrefused').catch(() => {});
      if (mode === 'list') return json({ value: [1, 2], updated_at: null });
      if (mode === 'text') return json({ value: 'not a record', updated_at: null });
      return json({ value: STORED(Date.now()), updated_at: null });
    }
    if (p === '/api/data/_batch') return json({ values: {} });
    if (p === '/api/data/_keys') return json({ prefix: u.searchParams.get('prefix') || '', ids: [] });
    if (p.startsWith('/api/data/') && m === 'POST') return json(listOpsAnswer(req));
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

  const t0 = Date.now();
  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(() => document.readyState === 'complete' && window.__beats.length > 0, null, { timeout: 15000 });

  // ── On load ──
  await until(() => puts.length > 0, 6000);
  const first = puts[0];
  ok('on load, the page writes this user into the record, freshened', freshMe(first, t0), JSON.stringify(first && first[ME]));
  ok('  and keeps both other users in it', keepsOthers(first), JSON.stringify(first));
  await page.waitForFunction(() => document.querySelectorAll('#online-users .user-avatar').length === 2, null, { timeout: 3000 }).catch(() => {});
  let seen = await listed();
  ok('  and the list shows them straight away', JSON.stringify(seen) === '["ann","bob"]', JSON.stringify(seen));

  // ── A read that fails ──
  for (const [m, label] of [['refused', 'refused by the server'], ['unreached', 'that never reaches the server']]) {
    mode = m;
    const n = puts.length, g = gets;
    await beat();
    // tracker, paving and kiewit-pinetree start the heartbeat from a timer that
    // does not wait for it, so wait for its read, then for any write after it.
    await until(() => gets > g, 3000);
    await sleep(400);
    ok(`after a read ${label}, the heartbeat writes nothing`, gets > g && puts.length === n,
      gets > g ? JSON.stringify(puts.slice(n)) : 'the heartbeat made no read');
    seen = await listed();
    ok('  and the list still shows the others', JSON.stringify(seen) === '["ann","bob"]', JSON.stringify(seen));
    if (await page.evaluate(() => window.__polls.length > 0)) {
      await poll();
      await sleep(300);
      seen = await listed();
      ok('  nor does the 30-second refresh clear it', JSON.stringify(seen) === '["ann","bob"]', JSON.stringify(seen));
    }
    if (await canSignOut()) {
      const g2 = gets;
      await signOut();
      await sleep(300);
      ok('  and signing out writes nothing either', gets > g2 && puts.length === n,
        gets > g2 ? JSON.stringify(puts.slice(n)) : 'signing out made no read');
    }
  }

  // ── Signing out over a read that worked ──
  mode = 'ok';
  if (await canSignOut()) {
    const n = puts.length;
    await signOut();
    await until(() => puts.length > n, 2000);
    const v = puts[n];
    ok('signing out writes the record back without this user\'s entry', puts.length === n + 1 && !!v && typeof v === 'object' && !(ME in v),
      JSON.stringify(puts.slice(n)));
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

// A tab signed in as `user` once: signing out clears the storage, and the
// page it lands on has to find it cleared, so it is not seeded again on the
// way. Every page in it logs each write to fct_presence, and whether it was
// sent with keepalive, where the next page can read it (sentPuts).
// `presence` answers each read of fct_presence (with a json helper) and is
// told of each write; everything else answers as an empty company.
async function signedInTab(browser, division, presence, user = ADMIN) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(`${new URL(page.url()).pathname}: ${e.message}`));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ user, division }) => {
    const send = window.fetch;
    window.fetch = function (input, init) {
      try {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (/fct_presence/.test(url) && init && String(init.method || '').toUpperCase() === 'PUT') {
          const log = JSON.parse(sessionStorage.getItem('__presencePuts') || '[]');
          log.push({ from: location.pathname, keepalive: !!init.keepalive });
          sessionStorage.setItem('__presencePuts', JSON.stringify(log));
        }
      } catch { /* the log is the test's, never the page's problem */ }
      return send.apply(this, arguments);
    };
    if (sessionStorage.getItem('__seeded')) return;
    sessionStorage.setItem('__seeded', '1');
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
  }, { user, division });
  await page.route('**/api/**', route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/data/fct_presence') {
      if (m === 'PUT') {
        let v; try { v = JSON.parse(req.postData() || '{}').value; } catch { v = '(unreadable)'; }
        presence.wrote(v);
        return json({ ok: true });
      }
      return presence.read(route, json);
    }
    if (p === '/api/data/_batch') return json({ values: {} });
    if (p === '/api/data/_keys') return json({ prefix: u.searchParams.get('prefix') || '', ids: [] });
    if (p.startsWith('/api/data/') && m === 'POST') return json(listOpsAnswer(req));
    if (p.startsWith('/api/data/')) return json(m === 'GET' ? { value: null, updated_at: null } : { ok: true });
    if (p === '/api/daily-rows') return json(m === 'GET' ? { rows: [], hasMore: false } : { ok: true });
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    return json({ ok: true, value: null, user: null, employees: [], jobs: [], entries: [], rows: [], groups: [] });
  });
  return { page, errors };
}
const signedOut = page => page.waitForURL(/\/index\.html$/, { timeout: 8000 }).then(() => true, () => false);
const tokenLeft = page => page.evaluate(() => localStorage.getItem('fct_token')).catch(() => '(unreadable)');
const sentPuts  = page => page.evaluate(() => JSON.parse(sessionStorage.getItem('__presencePuts') || '[]')).catch(() => []);

// Accounts other than the platform admin, as the same user (ME, 'office').
// The division picker sends an account with one division that is not a
// platform admin straight into that division.
const ACCOUNT = roles => ({ id: 7, userId: 7, username: 'office', role: 'level3', companyCode: 'FCT',
  companyName: 'Force Corp', isPlatformAdmin: false, allowedDivisions: Object.keys(roles), divisionRoles: roles });
const ONLY = d => ACCOUNT({ [d]: 'level3' });
const BOTH = ACCOUNT({ intercompany: 'level3', quarry: 'level3' });

// ── Signing out the way each page's users do ──
// via 'page': the page's own Sign Out. 'bounce': Switch Division first, which
// for an account with one division comes straight back to the page, so its
// own Sign Out is the only way out. 'picker': Switch Division to the division
// picker, and its Sign Out. `keepalive`: the removal is sent with keepalive.
async function signOutFrom(browser, { file, division, user = ADMIN, via = 'page', who = 'platform admin', keepalive }) {
  console.log(`\n${file}, ${who}: signing out ${via === 'picker' ? 'from the division picker' : 'from the page'}`);
  let store = STORED(Date.now());   // what the server holds, as each write leaves it
  const writes = [];
  const { page, errors } = await signedInTab(browser, division, {
    read: (route, json) => json({ value: store, updated_at: null }),
    wrote: v => { writes.push(v); store = v; },
  }, user);
  const t0 = Date.now();
  await page.goto((await BASE) + '/' + file);
  await until(() => writes.length > 0, 8000);
  ok('the page puts this user on the list', freshMe(store, t0) && keepsOthers(store), JSON.stringify(store));

  const switchDivision = page.locator('button', { hasText: /^\s*Switch Division\s*$/ }).first();
  if (via === 'bounce') {
    const n = writes.length;
    await switchDivision.click();
    // Through the picker and back: the page loads again and writes again.
    const back = await until(() => writes.length > n, 8000) && /\/divisions\.html$/.test(page.url()) === false
      && new URL(page.url()).pathname === '/' + file;
    ok(`  Switch Division brings this account straight back to ${file}`, back, page.url());
  }
  if (via === 'picker') {
    await switchDivision.click();
    const there = await page.waitForURL(/\/divisions\.html$/, { timeout: 8000 }).then(() => true, () => false);
    ok('  Switch Division goes to the division picker', there, page.url());
    await page.locator('button.sign-out-btn').click({ timeout: 8000 }).catch(() => {});
  } else {
    const own = page.locator('button', { hasText: /^\s*Sign Out\s*$/ });
    const has = await own.first().isVisible().catch(() => false);
    ok('  the page has a Sign Out', has);
    if (has) await own.first().click();
  }
  ok('Sign Out lands on the sign-in page, signed out', await signedOut(page) && (await tokenLeft(page)) === null,
    page.url());
  await sleep(300);
  ok('  and the server is left with a record that does not list this user', !!store && typeof store === 'object' && !(ME in store),
    JSON.stringify(store));
  ok('  and still lists both other users', keepsOthers(store), JSON.stringify(store));
  if (keepalive) {
    const last = (await sentPuts(page)).slice(-1)[0];
    ok('  the write that takes this user out is sent with keepalive, so leaving the page cannot cancel it',
      !!last && last.keepalive === true, JSON.stringify(last));
  }
  ok('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.close();
}

// ── The division picker's Sign Out, at its edges ──
async function pickerSignOut(browser, label, answer, expect) {
  let reads = 0;
  const writes = [];
  const { page, errors } = await signedInTab(browser, 'turf', {
    read: (route, json) => { reads++; return answer(route, json); },
    wrote: v => writes.push(v),
  });
  await page.goto((await BASE) + '/divisions.html');
  const button = page.locator('button.sign-out-btn');
  await button.waitFor({ timeout: 8000 });
  const t = Date.now();
  if (expect.doubleClick) await button.dblclick(); else await button.click();
  if (expect.busy) {
    const state = await page.evaluate(() => {
      const b = document.querySelector('.sign-out-btn');
      return b ? { disabled: b.disabled, text: b.textContent.trim() } : null;
    }).catch(() => null);
    ok(`${label}: while it waits, Sign Out reads "Signing out…" and takes no more clicks`,
      !!state && state.disabled && state.text === 'Signing out…', JSON.stringify(state));
  }
  const out = await signedOut(page);
  const took = Date.now() - t;
  await sleep(400);
  ok(`${label}: signs out`, out && (await tokenLeft(page)) === null, `${page.url()} after ${took} ms`);
  if (expect.within) ok(`  within ${expect.within / 1000} s`, out && took < expect.within, `${took} ms`);
  if (expect.removes) {
    ok('  writes the record back once, without this user and with both others',
      reads === 1 && writes.length === 1 && !(ME in writes[0]) && keepsOthers(writes[0]),
      `${reads} read(s), writes ${JSON.stringify(writes)}`);
    const sent = await sentPuts(page);
    ok('  sent with keepalive, so leaving the page cannot cancel it',
      sent.length === 1 && sent[0].keepalive === true, JSON.stringify(sent));
  } else {
    ok('  reads the record, and writes nothing back', reads >= 1 && writes.length === 0,
      `${reads} read(s), writes ${JSON.stringify(writes)}`);
  }
  ok('  no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    for (const p of PAGES) await run(browser, p);
    for (const p of PAGES) {
      await signOutFrom(browser, { ...p, keepalive: ['intercompany', 'quarry'].includes(p.division) });
    }
    for (const d of ['intercompany', 'quarry']) {
      const p = PAGES.find(q => q.division === d);
      await signOutFrom(browser, { ...p, user: ONLY(d), who: `${d} only`, via: 'bounce', keepalive: true });
      await signOutFrom(browser, { ...p, user: BOTH, who: 'intercompany and quarry', via: 'picker', keepalive: true });
    }
    console.log('\ndivisions.html: Sign Out');
    await pickerSignOut(browser, 'with this user listed', (route, json) => json({ value: STORED(Date.now()) }),
      { removes: true });
    await pickerSignOut(browser, 'clicked twice', (route, json) => json({ value: STORED(Date.now()) }),
      { removes: true, doubleClick: true });
    await pickerSignOut(browser, 'over a read the server refuses', (route, json) => json({ error: 'down' }, 500), {});
    await pickerSignOut(browser, 'over a read that never reaches the server',
      route => route.abort('connectionrefused').catch(() => {}), {});
    await pickerSignOut(browser, 'with this user not listed', (route, json) => json({ value: OTHERS(Date.now()) }), {});
    await pickerSignOut(browser, 'over a stored value that is not a record', (route, json) => json({ value: [1, 2] }), {});
    await pickerSignOut(browser, 'over a read that never answers', () => {}, { within: 3000, busy: true });
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
