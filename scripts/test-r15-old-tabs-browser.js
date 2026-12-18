#!/usr/bin/env node
'use strict';
/**
 * Tabs left open on an older build of a job page, against the server as it
 * is now: the page each build served, in a real browser, over the real
 * handlers and a real Postgres, signed in with real tokens.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-r15-old-tabs-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * Many users keep a job page open for days. Whatever the server stops sending
 * them or starts keeping, a tab of an older build must keep working, or fail
 * safe: no entry lost, no stored money replaced by a blank or 0. The builds:
 *
 *   build 2  bbf3c6c's pages: every level is drawn the Trucking tab's Rate
 *   build 3  the pages that first said build 3: sales sees no rate
 *
 * Checked (trucking rates kept on the server, api/trucking.js):
 *   - build 3, sales: a new entry, a truck type and a job picked, the hours
 *     typed: the entry and its Daily Tracking row carry the list's rate, the
 *     hours as typed (as before: the page itself fills the rate);
 *   - build 3, sales, the equipment list re-priced since the tab loaded: a
 *     truck type picked stores the list's rate now, not the tab's old copy;
 *   - build 2, sales, 999 typed into a Rate: the stored rate stays, the
 *     hours typed afterwards are saved, and the page shows no error;
 *   - build 3, level 2, a Rate emptied: the stored rate stays.
 *
 * The pages are read from git: a shallow clone missing either commit prints
 * SKIP and exits non-zero (a skip is not a pass; `git fetch --deepen=300`).
 * Only this test's company (R15OLDTAB) is written, and it is taken off.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path   = require('path');
const http   = require('http');
const fs     = require('fs');
const Module = require('module');
const { execFileSync } = require('child_process');
const { Pool } = require('pg');

const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';
const URL_   = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'r15-old-tabs-secret';
process.env.DATABASE_URL = URL_;
const CO = 'R15OLDTAB';

// ── The builds ───────────────────────────────────────────────────────────
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
function commitOf(ref) { try { return git('rev-parse', '--verify', '--quiet', ref + '^{commit}').trim(); } catch { return ''; } }
function firstWith(text) {
  try { return git('log', '--format=%H', '-S' + text, '--', 'tracker.html').trim().split('\n').filter(Boolean).pop() || ''; }
  catch { return ''; }
}
const BUILDS = { 2: commitOf('bbf3c6c'), 3: firstWith("const FCT_PAGE_REV = '3';") };
for (const [n, sha] of Object.entries(BUILDS)) {
  if (!sha) {
    console.log(`SKIP: the build ${n} pages are not in this clone's history (git fetch --deepen=300, then run again)`);
    process.exit(1);
  }
}
const fileCache = new Map();
function fileAt(sha, rel) {
  const k = sha + ':' + rel;
  if (!fileCache.has(k)) {
    let body = null;
    try { body = execFileSync('git', ['show', k], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { body = null; }
    fileCache.set(k, body);
  }
  return fileCache.get(k);
}

// ── The server: the real handlers on Postgres ────────────────────────────
const pool = new Pool({ connectionString: URL_, max: 6 });
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return pool.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return pool.query(text, vals).then(r => r.rows);
};
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return orig.apply(this, arguments);
};
const jwt = require('jsonwebtoken');
const H = {
  data:     require(path.join(ROOT, 'api/data/[key].js')),
  bid:      require(path.join(ROOT, 'api/bid-items.js')),
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
  trucking: require(path.join(ROOT, 'api/trucking.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

const PEOPLE = { sales: { turf: 'sales' }, l2: { turf: 'level2' } };
const U = {};
async function teardown() {
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM trucking_entries WHERE company_code = $1', [CO]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Old Tabs Test', $2)`, [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = 'r15old_' + name;
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'level1', $3::jsonb) RETURNING id`,
      [username, CO, JSON.stringify(roles)]);
    U[name] = {
      token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }),
      // What sign-in hands the page (login.js), for its own idea of the level.
      user: { id: row.id, username, name: username, companyCode: CO, role: roles.turf, divisionRoles: roles,
              allowedDivisions: Object.keys(roles), isPlatformAdmin: false },
    };
  }
}
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const entry = async id => ((await getKey('fct_trucking:turf')) || []).find(e => e && e.id === id) || {};
const rowOf = async id => (await q(`SELECT equip_unit_cost::float8 AS rate, equip_hours::float8 AS hours, equipment FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, String(id)]))[0];

const JOB = 'r15oldjob';
const LISTS = (triAxle = 95) => ({ equipment: [{ name: 'Tri-Axle 12', unit_cost: triAxle }, { name: 'Dump Truck 7', unit_cost: 88 }],
  employees: [{ name: 'Dale', non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Trucking' }], suppliers: [] });
const TR = (id, extra) => Object.assign({ id, tr_number: 'TR-' + id, driver: 'Dale', truck_type: 'Dump Truck 7', project_id: '',
  date: '2026-12-10', material_hauled: 'Stone', loads: '3', rate: '100', hours: '8', status: 'pending', notes: '', cost_code: '', sub_code: '' }, extra || {});
async function seed(lists = LISTS()) {
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM trucking_entries WHERE company_code = $1', [CO]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await putKey('fct_project_' + JOB, { id: JOB, 'project-name': 'Hauling Job', status: 'In Progress', 'contract-amount': '50000',
    bidItems: [{ id: 'b1', cost_code: 'Haul', sub_code: 'Stone', unit: 'TN', quantity: '100', unit_cost: '5', change_orders: [] }] });
  await putKey('fct_projects_index', { ids: [JOB], _ts: 1000 });
  await putKey('fct_lists', lists);
  await putKey('fct_trucking:turf', [TR('t1'), TR('t2', { rate: '88' })]);
}

// ── The pages ────────────────────────────────────────────────────────────
let BASE = '';
const server = http.createServer((rq, res) => {
  const m = /^\/b(\d)\/(.*)$/.exec(decodeURIComponent(rq.url.split('?')[0]));
  const body = m && BUILDS[m[1]] ? fileAt(BUILDS[m[1]], m[2]) : null;
  if (!body) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': /\.js$/.test(m[2]) ? 'text/javascript' : /\.css$/.test(m[2]) ? 'text/css' : 'text/html' });
  res.end(body);
});

// Each write is handed to its handler in the order the page sent it, one at
// a time: what reaches the server first is answered first.
let chain = Promise.resolve();
function viaHandler(handler, route, query) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  const run = () => new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers: rq.headers(), body };
    const vres = { statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; }, end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  });
  const p = rq.method() === 'GET' ? run() : (chain = chain.then(run, run));
  return p.then(({ status, body: out }) => {
    route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(out) }).catch(() => {});
    return status;
  });
}

let browser = null;
async function openTab(build, who) {
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ t, user }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', 'turf');
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: U[who].token, user: U[who].user });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const qy = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const note = key => { const e = { m, key }; log.push(e); return e; };
    if (p.startsWith('/api/data/')) { const key = decodeURIComponent(p.slice('/api/data/'.length)); const e = note(key); e.status = await viaHandler(H.data, route, { ...qy, key }); return; }
    if (p === '/api/bid-items') { const e = note('bid-items'); e.status = await viaHandler(H.bid, route, qy); return; }
    if (p === '/api/daily-rows') { const e = note('daily-rows'); e.status = await viaHandler(H.rows, route, qy); return; }
    if (p === '/api/trucking') { const e = note('trucking'); e.status = await viaHandler(H.trucking, route, qy); return; }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    return json({});
  });
  await page.goto(`${BASE}/b${build}/tracker.html`);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded, null, { timeout: 30000 });
  await quiet(log);
  await page.click('.tab-btn[data-tab="trucking"]');
  await page.waitForFunction(() => document.querySelectorAll('#trucking-root input[data-tr-field="hours"]').length > 0, null, { timeout: 15000 });
  return { ctx, page, errors, log };
}
// No request for 1.5 s, and none still being answered.
async function quiet(log, ms = 1500) {
  let last = -1;
  await until(async () => {
    const n = log.length, open = log.some(e => e.status === undefined);
    const done = n === last && !open; last = n; if (!done) await sleep(ms); return done;
  }, 60000);
  await chain;
}
const saveError = page => page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? document.getElementById('save-error-msg').textContent : '';
});
// A combobox pick, as the page commits it: the value, then a change.
const pick = (page, id, field, value, cbValue) => page.evaluate(({ id, field, value, cbValue }) => {
  const el = document.querySelector(`#trucking-root input[data-tr-id="${id}"][data-tr-field="${field}"]`);
  if (!el) throw new Error('no ' + field + ' box for ' + id);
  el.value = value;
  if (cbValue !== undefined) el.dataset.cbValue = cbValue;
  el.dispatchEvent(new Event('change', { bubbles: true }));
}, { id, field, value, cbValue });
const type = async (page, id, field, value) => {
  const sel = `#trucking-root input[data-tr-id="${id}"][data-tr-field="${field}"]`;
  await page.fill(sel, '');
  await page.type(sel, value);
};

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    await setup();

    console.log(`\n[build 3 (${BUILDS[3].slice(0, 7)}), sales: a new entry, a truck type and a job picked, the hours typed]`);
    await seed();
    let tab = await openTab(3, 'sales');
    assert('(control) the tab draws no Rate for sales', await tab.page.evaluate(() => !document.querySelector('#trucking-root input[data-tr-field="rate"]')));
    const newId = await tab.page.evaluate(() => { addTR(); return truckingEntries[truckingEntries.length - 1].id; });
    await quiet(tab.log);
    await pick(tab.page, newId, 'truck_type', 'Tri-Axle 12');
    await quiet(tab.log);
    await pick(tab.page, newId, 'project_id', 'Hauling Job', JOB);
    await quiet(tab.log);
    await type(tab.page, newId, 'hours', '6');
    await quiet(tab.log);
    let e = await entry(newId);
    assert('the entry: Tri-Axle 12 at the list\'s 95, the job, 6 hours', e.truck_type === 'Tri-Axle 12' && e.rate === '95' && e.project_id === JOB && e.hours === '6', JSON.stringify(e));
    let row = e.tr_row_id ? await rowOf(e.tr_row_id) : null;
    assert('its Daily Tracking row: Tri-Axle 12 at 95, 6 hours', row && row.equipment === 'Tri-Axle 12' && row.rate === 95 && row.hours === 6, JSON.stringify(row));
    assert('the entries it did not touch keep their rates', (await entry('t1')).rate === '100' && (await entry('t2')).rate === '88');
    assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    console.log('\n[build 3, sales: the equipment list re-priced since the tab loaded]');
    await seed();
    tab = await openTab(3, 'sales');
    await putKey('fct_lists', LISTS(99));                                   // an office edit, after the tab read the lists
    await pick(tab.page, 't1', 'truck_type', 'Tri-Axle 12');
    await quiet(tab.log);
    e = await entry('t1');
    assert('Tri-Axle 12 picked on t1: the list\'s rate now, 99 (not the tab\'s old 95, nor t1\'s 100)', e.truck_type === 'Tri-Axle 12' && e.rate === '99', JSON.stringify(e));
    assert('(control) the tab itself still holds 95', await tab.page.evaluate(() => truckingEntries.find(t => t.id === 't1').rate === '95'));
    await type(tab.page, 't1', 'hours', '7');
    await quiet(tab.log);
    e = await entry('t1');
    assert('the hours typed next (the tab sending its 95): 7 hours, the rate 99', e.hours === '7' && e.rate === '99', JSON.stringify(e));
    await tab.ctx.close();

    console.log(`\n[build 2 (${BUILDS[2].slice(0, 7)}), sales: 999 typed into a Rate]`);
    await seed();
    tab = await openTab(2, 'sales');
    assert('(control) the build 2 tab draws a Rate box for sales', await tab.page.evaluate(() => !!document.querySelector('#trucking-root input[data-tr-id="t1"][data-tr-field="rate"]')));
    await type(tab.page, 't1', 'rate', '999');
    await quiet(tab.log);
    assert('the stored rate stays 100', (await entry('t1')).rate === '100', JSON.stringify(await entry('t1')));
    await type(tab.page, 't1', 'hours', '9');
    await quiet(tab.log);
    e = await entry('t1');
    assert('the hours typed after it are saved (9), the rate still 100', e.hours === '9' && e.rate === '100', JSON.stringify(e));
    assert('nothing holding a rate stored blank or 0', ((await getKey('fct_trucking:turf')) || []).every(x => parseFloat(x.rate) > 0), JSON.stringify(await getKey('fct_trucking:turf')));
    assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();

    console.log('\n[build 3, level 2: a Rate emptied]');
    await seed();
    tab = await openTab(3, 'l2');
    await type(tab.page, 't2', 'rate', '');
    await quiet(tab.log);
    assert('(control) the tab sent it blank', await tab.page.evaluate(() => truckingEntries.find(t => t.id === 't2').rate === ''));
    assert('the stored rate stays 88', (await entry('t2')).rate === '88', JSON.stringify(await entry('t2')));
    assert('no save error shown, no page error', (await saveError(tab.page)) === '' && tab.errors.length === 0, (await saveError(tab.page)) + ' ' + tab.errors.join(' | '));
    await tab.ctx.close();
  } catch (err) {
    failed++;
    console.error('  ✗ crashed:', err && err.stack || err);
  } finally {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await browser.close().catch(() => {});
    server.close();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
