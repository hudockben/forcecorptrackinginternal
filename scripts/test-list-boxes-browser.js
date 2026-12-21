#!/usr/bin/env node
'use strict';
/**
 * The list boxes as a person uses them, in a real browser, over the real
 * handlers and a real Postgres (build 6, PR 5 G2): what was found in review
 * and fixed.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-list-boxes-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 *   - G2-V1: a name changed, then a click or a Tab into the next box and
 *     typing (the Suppliers tab, Manage Lists, a new supplier row), on Turf,
 *     Paving, Kiewit and Mansio. Before, leaving the name box redrew the
 *     table from inside its change event: the box gone to was replaced, and
 *     what was typed next went nowhere, with nothing said.
 *   - G2-V2: a supplier, an employee and a pick-list entry stored with no
 *     name (an older page's "+ Add" nobody typed in) are named, changed and
 *     deleted. Before, nothing was sent and nothing said.
 *   - G2-V3: a name typed and the page closed or reloaded with the cursor
 *     still in the box: the browser asks first, and the rename is stored.
 *     Before, it was lost without a question.
 *   - G2-V4: Procurement's "+ Add as new supplier" while the add cannot be
 *     sent (kept on the page to try again): never "Added". Before, the toast
 *     said "Added" while nothing was stored.
 *   - G2-V6: the minute's read of the lists with the cursor in a box that is
 *     not the lists' (a reminder's note) is taken at once; with the cursor
 *     in a supplier box it waits until the box is left. Before, any box on
 *     the page held the lists back.
 *
 * Only this test's company (P5G2BOX) is written, and it is taken off.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path   = require('path');
const http   = require('http');
const fs     = require('fs');
const Module = require('module');
const { Pool } = require('pg');

const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';
const URL_   = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'list-boxes-secret';
process.env.DATABASE_URL = URL_;
const CO = 'P5G2BOX';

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
  proc:     require(path.join(ROOT, 'api/procurement.js')),
  contacts: require(path.join(ROOT, 'api/supplier-contacts.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const J = v => JSON.stringify(v);

const PAGES = {
  T: { file: 'tracker.html',         division: 'turf',   prefix: 'fct_',        key: 'fct_lists',        name: 'Turf' },
  P: { file: 'paving.html',          division: 'paving', prefix: 'fct_paving_', key: 'fct_paving_lists', name: 'Paving' },
  K: { file: 'kiewit-pinetree.html', division: 'kiewit', prefix: 'fct_kiewit_', key: 'fct_kiewit_lists', name: 'Kiewit' },
  M: { file: 'kiewit-mansio.html',   division: 'mansio', prefix: 'fct_mansio_', key: 'fct_mansio_lists', name: 'Mansio' },
};
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PEOPLE = { admin: 'admin', l3: 'level3', l2: 'level2' };
const U = {};
async function teardown() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM supplier_contacts WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM procurement_items WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM deleted_records WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'List Boxes Test', $2)`, [CO, DIVS]);
  for (const [name, role] of Object.entries(PEOPLE)) {
    const username = 'p5g2box_' + name;
    const roles = Object.fromEntries(DIVS.map(d => [d, role]));
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'level1', $3::jsonb) RETURNING id`,
      [username, CO, J(roles)]);
    U[name] = {
      token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }),
      user: { id: row.id, username, name: username, companyCode: CO, role, divisionRoles: roles, allowedDivisions: DIVS, isPlatformAdmin: false },
    };
  }
}
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, J(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };

// Stand-in data: invented names, round figures.
const JOB = 'p5g2boxjob';
const LISTS = () => ({
  employees: [{ name: 'Ann Bell', non_prevailing_rate: 30, prevailing_rate: 50, job_class: 'Laborer' }],
  equipment: [{ name: 'Loader 9', unit_cost: 60 }],
  suppliers: [{ name: 'Acme Supply', state: 'PA', address: '1 Mill Rd', phone: '555-0100', website: 'acme.test' },
              { name: 'Bolt Bros', state: 'OH', address: '9 Dock St', phone: '555-0200', website: 'bolt.test' }],
  field_types: ['Soccer'], job_classes: ['Laborer'], infill_types: [], cost_codes: [{ value: '100', description: 'Base' }],
  _crm_lists_seeded: true,
});
async function seed(X, lists) {
  const P = PAGES[X];
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM supplier_contacts WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM procurement_items WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM deleted_records WHERE company_code = $1', [CO]).catch(() => {});
  await putKey(P.prefix + 'project_' + JOB, { id: JOB, 'project-name': 'Mill Park Field', status: 'In Progress', bidItems: [] });
  await putKey(P.prefix + 'projects_index', { ids: [JOB], _ts: 1000 });
  await putKey(P.key, lists || LISTS());
}
const stored = async X => (await getKey(PAGES[X].key)) || {};
const named = (arr, name) => (arr || []).find(s => s && (typeof s === 'string' ? s : s.name) === name);

// A handler answered as the server answers: its status, headers and body.
function answer(handler, method, query, headers, body) {
  return new Promise(resolve => {
    const hs = {};
    const vreq = { method, query, headers, body };
    const vres = { statusCode: 200, setHeader(k, v) { hs[String(k).toLowerCase()] = String(v); return this; }, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o, headers: hs }); return this; }, end() { resolve({ status: this.statusCode, body: null, headers: hs }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message }, headers: hs }));
  });
}
// Each write is handed to its handler in the order it reaches the server.
let chain = Promise.resolve();
const inTurn = (method, run) => (method === 'GET' ? run() : (chain = chain.then(run, run)));

// ── The pages, and /api/data/* answered here too: a request sent as the
// page closes (keepalive) is not seen by the page's route.
const direct = [];
let BASE = '';
const server = http.createServer((rq, res) => {
  const u = decodeURIComponent(rq.url.split('?')[0]);
  if (u.startsWith('/api/data/')) {
    let chunks = '';
    rq.on('data', c => { chunks += c; });
    rq.on('end', async () => {
      let body = {}; try { body = chunks ? JSON.parse(chunks) : {}; } catch { body = {}; }
      const key = u.slice('/api/data/'.length);
      const e = { m: rq.method, key, body: chunks };
      direct.push(e);
      const query = { ...Object.fromEntries(new URL(rq.url, 'http://x').searchParams), key };
      const out = await inTurn(rq.method, () => answer(H.data, rq.method, query, rq.headers, body));
      e.status = out.status;
      res.writeHead(out.status, Object.assign({}, out.headers, { 'content-type': 'application/json' }));
      res.end(J(out.body));
    });
    return;
  }
  const m = /^\/b6\/(.*)$/.exec(u);
  const f = m ? path.join(ROOT, m[1]) : '';
  if (!m || !f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': /\.js$/.test(m[1]) ? 'text/javascript' : /\.css$/.test(m[1]) ? 'text/css' : 'text/html' });
  res.end(fs.readFileSync(f));
});

let browser = null;
async function openTab(X, who) {
  const P = PAGES[X];
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const tab = { X, who, ctx, page, errors: [], log: [], dialogs: [], answer: null, fail: [] };
  page.on('pageerror', e => tab.errors.push(e.message));
  page.on('dialog', d => { tab.dialogs.push({ type: d.type(), message: d.message() }); (tab.answer ? tab.answer(d) : d.dismiss()).catch(() => {}); });
  await page.addInitScript(({ t, user, division }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'mansio', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The minute timers (polls, the retry timer) are run by the test.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: U[who].token, user: U[who].user, division: P.division });
  const via = async (handler, route, query) => {
    const rq = route.request();
    let body = {};
    try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
    const out = await inTurn(rq.method(), () => answer(handler, rq.method(), query, rq.headers(), body));
    await route.fulfill({ status: out.status, headers: Object.assign({}, out.headers, { 'content-type': 'application/json' }), body: J(out.body) }).catch(() => {});
    return out;
  };
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const qy = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: J(b) }).catch(() => {});
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const e = { m, key, body: rq.postData() || '' };
      tab.log.push(e);
      // tab.fail: the tab's next list writes fail on the way ('abort') or are refused ('e403').
      if (key === P.key && m !== 'GET' && tab.fail.length) {
        const how = tab.fail.shift();
        e.status = how === 'abort' ? 0 : 403;
        if (how === 'abort') return route.abort('failed').catch(() => {});
        return json({ error: 'Forbidden', detail: 'The suppliers are changed by level 3 and admin only, so this was not saved.' }, 403);
      }
      const out = await via(H.data, route, { ...qy, key });
      e.status = out.status; e.answer = out.body;
      return;
    }
    if (p === '/api/supplier-contacts') { const out = await via(H.contacts, route, qy); tab.log.push({ m, key: 'contacts', status: out.status }); return; }
    if (p === '/api/procurement') { const out = await via(H.proc, route, qy); tab.log.push({ m, key: 'procurement', status: out.status }); return; }
    if (p === '/api/daily-rows') return json(m === 'GET' ? { rows: [], hasMore: false } : { ok: true });
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    return json({});
  });
  await page.goto(`${BASE}/b6/${P.file}`);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded
    && typeof _listsLoaded !== 'undefined' && _listsLoaded, null, { timeout: 30000 });
  await quiet(tab);
  return tab;
}
// No request for a second, and none still being answered.
async function quiet(tab, ms = 1000) {
  let last = -1;
  await until(async () => {
    const n = tab.log.length, open = tab.log.some(e => e.status === undefined);
    const done = n === last && !open; last = n; if (!done) await sleep(ms); return done;
  }, 60000);
  await chain;
}
const listWrites = tab => tab.log.filter(e => e.key === PAGES[tab.X].key && e.m !== 'GET');
const lines = tab => tab.page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(l => l.textContent.replace(/×$/, '').trim()));
const saveError = tab => tab.page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || {}).textContent || '' : '';
});
// What the page does every minute (pollLists, inside its own closure).
const read = tab => tab.page.evaluate(() => _listReadSoon(LISTS_KEY)).then(() => quiet(tab));
async function openSuppliers(tab) {
  await tab.page.evaluate(() => adminSwitchTab('supplier'));
  await tab.page.waitForSelector('#supplier-root input[data-sup-field="name"]', { timeout: 10000 });
}
async function openLists(tab, list) {
  await tab.page.evaluate(() => { if (!document.querySelector('#modal-overlay.open, #modal-overlay.active')) openModal(); });
  await tab.page.click(`#modal-tabs .modal-tab-btn[data-list="${list}"]`);
  await tab.page.waitForSelector(`#items-${list}`, { timeout: 10000 });
}
// The supplier row (by its place, found once by the name it shows) and an employee's row.
async function supRow(tab, name) {
  const i = await tab.page.$$eval('#supplier-root tbody tr', (rows, n) => rows.findIndex(r => {
    const b = r.querySelector('input[data-sup-field="name"]:not([data-sup-new])'); return b && b.value === n;
  }), name);
  return tab.page.locator('#supplier-root tbody tr').nth(i);
}
async function itemRow(tab, list, name) {
  const i = await tab.page.$$eval(`#items-${list} .list-item`, (rows, n) => rows.findIndex(r => {
    const b = r.querySelector('input[data-field="name"]'); return b && b.value === n;
  }), name);
  return tab.page.locator(`#items-${list} .list-item`).nth(i);
}
const focused = tab => tab.page.evaluate(() => { const a = document.activeElement; return a ? `${a.tagName}:${a.dataset.supField || a.dataset.field || a.id || ''}` : ''; });

// ── G2-V1: a name changed, then the next box ────────────────────────────
async function nextBox(X) {
  const P = PAGES[X];
  console.log(`\n[${P.name}: a name changed, then a click or a Tab into the next box and typing (G2-V1)]`);
  await seed(X);
  const A = await openTab(X, 'l3');
  await openSuppliers(A);

  // A click into the same row's phone box.
  let row = await supRow(A, 'Acme Supply');
  await row.locator('input[data-sup-field="name"]').click();
  await row.locator('input[data-sup-field="name"]').fill('Acme South');
  await row.locator('input[data-sup-field="phone"]').click();
  const at = await focused(A);
  await A.page.keyboard.press('Control+A');
  await A.page.keyboard.type('555-4444');
  await A.page.keyboard.press('Tab');
  await sleep(800); await quiet(A);
  let v = await stored(X);
  assert('Suppliers tab: renamed, then a click into its phone box: the box keeps the cursor, and the phone typed is stored',
    at === 'INPUT:phone' && named(v.suppliers, 'Acme South') && named(v.suppliers, 'Acme South').phone === '555-4444', J([at, v.suppliers]));

  // Tab into the next box.
  row = await supRow(A, 'Bolt Bros');
  await row.locator('input[data-sup-field="name"]').click();
  await row.locator('input[data-sup-field="name"]').fill('Bolt Brothers');
  await A.page.keyboard.press('Tab');
  const next = await focused(A);
  await A.page.keyboard.press('Control+A');
  await A.page.keyboard.type('5 Oak Ln');
  await A.page.keyboard.press('Tab');
  await sleep(800); await quiet(A);
  v = await stored(X);
  const bb = named(v.suppliers, 'Bolt Brothers');
  assert('  renamed, then Tab and typing: what was typed is stored in the box tabbed into',
    bb && next !== 'BODY:' && /^INPUT:|^SELECT:/.test(next) && J(bb).includes('5 Oak Ln'), J([next, bb]));

  // A new supplier row: its name, then a click into its phone.
  await A.page.evaluate(() => addSupplier());
  const nb = A.page.locator('#supplier-root input[data-sup-new][data-sup-field="name"]').last();
  await nb.click(); await nb.fill('Delta Stone');
  await A.page.locator('#supplier-root input[data-sup-new][data-sup-field="phone"]').last().click();
  const atNew = await focused(A);
  await A.page.keyboard.type('555-3333');
  await A.page.keyboard.press('Tab');
  await sleep(800); await quiet(A);
  v = await stored(X);
  assert('  a new supplier row: named, then a click into its phone: the phone typed is stored on it',
    atNew === 'INPUT:phone' && named(v.suppliers, 'Delta Stone') && named(v.suppliers, 'Delta Stone').phone === '555-3333', J([atNew, v.suppliers]));

  // Manage Lists: an employee renamed, then a click into the PW rate.
  await openLists(A, 'employees');
  const item = await itemRow(A, 'employees', 'Ann Bell');
  await item.locator('input[data-field="name"]').click();
  await item.locator('input[data-field="name"]').fill('Ann Bell-Ray');
  await item.locator('input[data-field="prevailing_rate"]').click();
  const atRate = await focused(A);
  await A.page.keyboard.press('Control+A');
  await A.page.keyboard.type('77');
  await A.page.keyboard.press('Tab');
  await sleep(1200); await quiet(A);
  v = await stored(X);
  const ann = named(v.employees, 'Ann Bell-Ray');
  assert('Manage Lists: an employee renamed, then a click into the PW rate: the rate typed is stored',
    atRate === 'INPUT:prevailing_rate' && ann && Number(ann.prevailing_rate) === 77, J([atRate, v.employees]));
  assert('  nothing said, no page error', (await lines(A)).length === 0 && A.errors.length === 0, J([await lines(A), A.errors]));
  await A.ctx.close();
}

// ── G2-V2: entries stored with no name ──────────────────────────────────
async function blanks(X) {
  const P = PAGES[X];
  console.log(`\n[${P.name}: a supplier, an employee and a field type stored with no name (G2-V2)]`);
  const l = LISTS();
  l.suppliers.push({ name: '', state: '', address: '', phone: '', website: '' }, { name: '', state: '', address: '', phone: '', website: '' });
  l.employees.push({ name: '', non_prevailing_rate: 0, prevailing_rate: 0, job_class: '' });
  l.field_types.push('');
  await seed(X, l);
  const A = await openTab(X, 'l3');
  await openSuppliers(A);
  const blankRows = async () => A.page.$$eval('#supplier-root tbody tr', rows => rows.map((r, i) => {
    const b = r.querySelector('input[data-sup-field="name"]:not([data-sup-new])'); return b && b.value === '' ? i : -1;
  }).filter(i => i >= 0));
  const rowsAt = await blankRows();
  assert('(control) the two suppliers with no name are drawn as rows', rowsAt.length === 2, J(rowsAt));
  let row = A.page.locator('#supplier-root tbody tr').nth(rowsAt[0]);
  await row.locator('input[data-sup-field="phone"]').click();
  await row.locator('input[data-sup-field="phone"]').fill('555-0007');
  await row.locator('input[data-sup-field="phone"]').press('Tab');
  await sleep(800); await quiet(A);
  let v = await stored(X);
  assert('a phone typed on one: stored on it', (v.suppliers || []).some(s => s.name === '' && s.phone === '555-0007'), J(v.suppliers));
  row = A.page.locator('#supplier-root tbody tr').nth((await blankRows())[0]);
  const nameBox = row.locator('input[data-sup-field="name"]');
  await nameBox.click(); await nameBox.fill('Delta Stone'); await nameBox.press('Tab');
  await sleep(800); await quiet(A);
  v = await stored(X);
  assert('  named "Delta Stone": stored under the name with its phone, one supplier with no name left',
    named(v.suppliers, 'Delta Stone') && named(v.suppliers, 'Delta Stone').phone === '555-0007' && v.suppliers.filter(s => s.name === '').length === 1, J(v.suppliers));
  A.answer = d => d.accept();
  await A.page.evaluate(() => document.activeElement && document.activeElement.blur());
  await sleep(300);
  const left = await blankRows();
  if (left.length) await A.page.locator('#supplier-root tbody tr').nth(left[0]).locator('.del-btn').click();
  await sleep(800); await quiet(A);
  v = await stored(X);
  assert('  the other deleted (✕, confirmed): no supplier with no name left, Delta Stone kept',
    left.length === 1 && !v.suppliers.some(s => s.name === '') && Boolean(named(v.suppliers, 'Delta Stone')), J([left, A.dialogs, v.suppliers]));

  await openLists(A, 'employees');
  const be = A.page.locator('#items-employees .list-item input[data-field="name"]').nth(await A.page.$$eval('#items-employees .list-item input[data-field="name"]', bs => bs.findIndex(b => b.value === '')));
  await be.click(); await be.fill('Eve Park'); await be.press('Tab');
  await sleep(800); await quiet(A);
  v = await stored(X);
  assert('Manage Lists: the employee with no name, named "Eve Park": stored, nobody left without a name',
    Boolean(named(v.employees, 'Eve Park')) && !v.employees.some(e => e.name === ''), J(v.employees));

  await openLists(A, 'field_types');
  const fi = await A.page.$$eval('#items-field_types .list-item', rows => rows.findIndex(r => { const b = r.querySelector('input[type="text"]'); return b && b.value === ''; }));
  if (fi >= 0) {
    await A.page.locator('#items-field_types .list-item').nth(fi).locator('.remove-item').click();
    await A.page.click('.del-confirm .dc-yes').catch(() => {});
  }
  await sleep(800); await quiet(A);
  v = await stored(X);
  assert('  the blank field type removed: gone from the stored list', fi >= 0 && J(v.field_types) === '["Soccer"]', J([fi, v.field_types]));
  assert('  every change sent and answered ok, nothing said, no page error',
    listWrites(A).length >= 5 && listWrites(A).every(e => e.status === 200) && (await lines(A)).length === 0 && A.errors.length === 0,
    J([listWrites(A).map(e => [e.status, e.body.slice(0, 160)]), await lines(A), A.errors]));
  await A.ctx.close();
}

// ── G2-V3: a name typed, then the page closed or reloaded ───────────────
async function leaving(X) {
  const P = PAGES[X];
  console.log(`\n[${P.name}: a name typed, then the page closed or reloaded with the cursor still in the box (G2-V3)]`);
  await seed(X);
  let A = await openTab(X, 'l3');
  await openSuppliers(A);
  let row = await supRow(A, 'Acme Supply');
  await row.locator('input[data-sup-field="name"]').click();
  await row.locator('input[data-sup-field="name"]').fill('Acme Supply Inc');
  let asked = null;
  A.answer = d => { asked = d.type(); return d.accept(); };
  await A.page.close({ runBeforeUnload: true });
  await until(async () => Boolean(named((await stored(X)).suppliers, 'Acme Supply Inc')), 5000);
  let v = await stored(X);
  assert('a supplier\'s name typed, the tab closed: the browser asks first; on Leave the rename is stored',
    asked === 'beforeunload' && Boolean(named(v.suppliers, 'Acme Supply Inc')) && !named(v.suppliers, 'Acme Supply'), J([asked, v.suppliers.map(s => s.name)]));
  await A.ctx.close();

  await seed(X);
  A = await openTab(X, 'l3');
  await openLists(A, 'employees');
  const item = await itemRow(A, 'employees', 'Ann Bell');
  await item.locator('input[data-field="name"]').click();
  await item.locator('input[data-field="name"]').fill('Ann Bell-Ray');
  asked = null;
  A.answer = d => { asked = d.type(); return d.accept(); };
  await A.page.reload().catch(() => {});
  await until(async () => Boolean(named((await stored(X)).employees, 'Ann Bell-Ray')), 5000);
  v = await stored(X);
  assert('  an employee\'s name typed in Manage Lists, the page reloaded: asked first, and the rename is stored',
    asked === 'beforeunload' && Boolean(named(v.employees, 'Ann Bell-Ray')), J([asked, v.employees.map(s => s.name)]));
  await A.ctx.close();

  await seed(X);
  A = await openTab(X, 'l3');
  await openSuppliers(A);
  row = await supRow(A, 'Bolt Bros');
  await row.locator('input[data-sup-field="name"]').click();
  await row.locator('input[data-sup-field="name"]').fill('Bolt Bros');
  asked = null;
  A.answer = d => { asked = d.type(); return d.accept(); };
  await A.page.close({ runBeforeUnload: true });
  await sleep(500);
  assert('  (control) the name as it was: not asked', asked === null, J(asked));
  await A.ctx.close();
}

// ── G2-V4: Procurement's add, not sent ──────────────────────────────────
async function procAdd() {
  console.log('\n[Turf level 2: Procurement "+ Add as new supplier", stored, and kept on the page to try again (G2-V4)]');
  await seed('T');
  for (const id of ['p5g2box1', 'p5g2box2']) {
    await q(`INSERT INTO procurement_items (id, company_code, division, project_id, description, vendor) VALUES ($1, $2, 'turf', $3, 'Drain pipe', '') ON CONFLICT (id) DO NOTHING`, [id, CO, JOB]);
  }
  const A = await openTab('T', 'l2');
  // Every toast said (each goes after three seconds).
  await A.page.evaluate(() => {
    window.__toasts = [];
    new MutationObserver(ms => ms.forEach(m => m.addedNodes.forEach(n => {
      if (n.classList && n.classList.contains('fctproc-toast')) window.__toasts.push(n.textContent);
    }))).observe(document.body, { childList: true });
  });
  await A.page.click('.tab-btn[data-tab="procurement"]');
  await A.page.waitForSelector('#fctproc-proj');
  const pj = A.page.locator('#fctproc-proj');
  await pj.click(); await pj.fill('mill');
  await A.page.locator('.cb-menu:not([hidden]) .cb-opt', { hasText: 'Mill Park Field' }).first().click();
  const addVia = async (id, name) => {
    const input = A.page.locator(`#procurement-root [data-pr="${id}"][data-pf="vendor"]`);
    await input.waitFor({ timeout: 15000 });
    await input.click();
    await input.fill(name);
    const opt = A.page.locator('.cb-menu:not([hidden]) .cb-opt', { hasText: `+ Add "${name}" as new supplier` }).first();
    await opt.waitFor({ timeout: 5000 });
    await opt.click();
    await sleep(2500); await quiet(A);
    return A.page.evaluate(() => window.__toasts.splice(0));
  };
  let toasts = await addVia('p5g2box1', 'Mulch Mart');
  assert('(control) the add stored: "Added" said', toasts.some(t => /Added "Mulch Mart"/.test(t)) && Boolean(named((await stored('T')).suppliers, 'Mulch Mart')), J(toasts));
  A.fail = ['abort', 'abort', 'abort', 'abort'];
  toasts = await addVia('p5g2box2', 'Ferguson Waterworks');
  const said = await lines(A);
  assert('the add cannot be sent (kept on the page, tried again every minute): never "Added"', !toasts.some(t => /Added/.test(t)), J(toasts));
  assert('  the list\'s line says it is not saved yet, and Procurement says it is not on the list yet',
    said.some(t => /Suppliers list is not saved yet/.test(t)) && /not saved yet/.test(await saveError(A)), J([said, await saveError(A)]));
  assert('  nothing stored', !named((await stored('T')).suppliers, 'Ferguson Waterworks'));
  assert('  no page error', A.errors.length === 0, J(A.errors));
  await A.ctx.close();
}

// ── G2-V6: the minute's read, the cursor in a box elsewhere ─────────────
async function readsElsewhere(X) {
  const P = PAGES[X];
  console.log(`\n[${P.name}: the minute's read of the lists with the cursor in a box (G2-V6)]`);
  await seed(X);
  const A = await openTab(X, 'l3');
  const colleague = async name => {
    const out = await answer(H.data, 'POST', { key: P.key }, { authorization: `Bearer ${U.admin.token}`, 'x-fct-page-rev': '6' },
      { rid: `colleague.${name.replace(/\W/g, '')}.${Date.now()}`, ops: [{ op: 'add', list: 'employees', entry: { name, non_prevailing_rate: 0, prevailing_rate: 0, job_class: '' } }] });
    return out.status;
  };
  const shown = () => A.page.evaluate(() => (lists.employees || []).map(e => (typeof e === 'string' ? e : e.name)));
  await A.page.click('#dl-input');
  assert('(control) the cursor is in a reminder\'s note box, not a box of the lists', (await focused(A)) === 'INPUT:dl-input', await focused(A));
  assert('(control) a colleague adds an employee', (await colleague('Gus Hale')) === 200);
  await read(A);
  assert('the read with the cursor there: taken at once (the page\'s lists and pickers have Gus Hale)', (await shown()).includes('Gus Hale'), J(await shown()));
  await openSuppliers(A);
  await (await supRow(A, 'Acme Supply')).locator('input[data-sup-field="address"]').click();
  await colleague('Hal Ives');
  await read(A);
  assert('with the cursor in a supplier box: the read waits (nothing redrawn under it)', !(await shown()).includes('Hal Ives') && (await focused(A)) === 'INPUT:address', J([await shown(), await focused(A)]));
  await A.page.click('#dl-input').catch(async () => { await A.page.evaluate(() => document.activeElement.blur()); });
  await sleep(300); await quiet(A);
  assert('  made once the box is left for one elsewhere', (await shown()).includes('Hal Ives'), J(await shown()));
  assert('  no page error', A.errors.length === 0, J(A.errors));
  await A.ctx.close();
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const run = async (name, fn, ...a) => { try { await fn(...a); } catch (e) { failed++; console.error(`  ✗ ${name} stopped: ${e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e}`); } };
  try {
    await setup();
    for (const X of ['T', 'P', 'K', 'M']) await run(`next box (${X})`, nextBox, X);
    for (const X of ['T', 'K']) await run(`blank entries (${X})`, blanks, X);
    await run('leaving (T)', leaving, 'T');
    await run('leaving (P)', leaving, 'P');
    await run('Procurement add (T)', procAdd);
    await run('reads (T)', readsElsewhere, 'T');
    await run('reads (K)', readsElsewhere, 'K');
  } finally {
    await teardown().catch(() => {});
    await browser.close().catch(() => {});
    server.close(); await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
