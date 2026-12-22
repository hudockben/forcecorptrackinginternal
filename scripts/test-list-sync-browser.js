#!/usr/bin/env node
'use strict';
/**
 * Two tabs on one company's lists, in a real browser, over the real handlers
 * and a real Postgres, signed in with real tokens: the lists changed one
 * entry at a time (build 6, PR 5 G2), on Turf, Paving, Kiewit and Mansio.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-list-sync-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser;
 *      LIST_SYNC_SHOTS=<dir> also saves pictures of a clash's message and of
 *      a change waiting, over stand-in data)
 *
 * Before build 6 every change to a list saved the tab's whole copy of the
 * lists over the stored one: what a colleague added since the tab read was
 * gone, a machine a colleague removed came back, and a delete pressed after
 * a colleague's change wrote over it. Each page here (tab A level 3, tab B
 * admin, both open before either changes anything):
 *
 *   - both add (A an employee in Manage Lists, B a supplier on the Suppliers
 *     tab): both stored, and each tab shows both once it reads the lists;
 *   - different fields of one supplier (A its phone, B its website): both;
 *   - the same field: A's change made first, its request slow; B's change
 *     lands meanwhile; B's value (the later change) stands, A's line names
 *     the list, the supplier and the value not saved, A's tab shows B's
 *     value; A's next change, made after B's, is stored;
 *   - a remove against an edit: A presses ✕ on a machine (its request slow),
 *     B changes the machine's cost; the machine stays with B's cost and A is
 *     told its delete was not saved;
 *   - a supplier renamed (B) while A, from its older copy, edits the
 *     supplier's address: the address lands on the renamed supplier, and A's
 *     tab shows the new name;
 *   - a dropped connection: A's change is sent four times and parked, with
 *     its line ("not saved yet … tried again every minute"); leaving asks
 *     first, and so does Sign Out (Cancel stays signed in); back online it is
 *     sent again, stored, and the line goes;
 *   - a build-5 tab (the page at 9bd4ce11): from G5 its whole save of the
 *     lists is refused "reload" and nothing is stored; the job index names
 *     build 8 to a login that may change the lists (MIN_LIST_REV), so the
 *     tab shows its out-of-date line, and the save's banner does not say
 *     the change was kept. (Before G5 such a tab still saved the whole
 *     lists and showed no out-of-date line.)
 *
 * And by level: on Turf a level 2 adds a supplier from Procurement (stored
 * by its name alone); level 1 and 2 tabs, on every page, hold no rate and
 * send no list write of their own. Mansio is run for both adds and the same
 * field (its page is Kiewit's, built by scripts/build-kiewit-mansio.js).
 *
 * The build-5 page is read from git (9bd4ce11): a clone without it prints
 * SKIP and exits non-zero (a skip is not a pass). Only this test's company
 * (P5G2LIST) is written, and it is taken off.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'list-sync-secret';
process.env.DATABASE_URL = URL_;
const CO = 'P5G2LIST';
const SHOTS = process.env.LIST_SYNC_SHOTS || '';

// ── The builds: 6 this checkout, 5 the pages at 9bd4ce11 ────────────────
const BUILD5 = '9bd4ce11';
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
if (!fileAt(BUILD5, 'tracker.html')) {
  console.log(`SKIP: the build 5 pages (${BUILD5}) are not in this clone's history (git fetch --deepen=300, then run again)`);
  process.exit(1);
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
// The same entry, whatever order its fields were stored in.
const K = v => v && typeof v === 'object' && !Array.isArray(v) ? J(Object.keys(v).sort().map(k => [k, v[k]])) : J(v);

const PAGES = {
  T: { file: 'tracker.html',         division: 'turf',   prefix: 'fct_',        key: 'fct_lists',        name: 'Turf' },
  P: { file: 'paving.html',          division: 'paving', prefix: 'fct_paving_', key: 'fct_paving_lists', name: 'Paving' },
  K: { file: 'kiewit-pinetree.html', division: 'kiewit', prefix: 'fct_kiewit_', key: 'fct_kiewit_lists', name: 'Kiewit' },
  M: { file: 'kiewit-mansio.html',   division: 'mansio', prefix: 'fct_mansio_', key: 'fct_mansio_lists', name: 'Mansio' },
};
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PEOPLE = { admin: 'admin', l3: 'level3', l2: 'level2', l1: 'level1' };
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
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'List Sync Test', $2)`, [CO, DIVS]);
  for (const [name, role] of Object.entries(PEOPLE)) {
    const username = 'p5g2_' + name;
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
const JOB = 'p5g2job';
const LISTS = () => ({
  employees: [{ name: 'Ann Bell', non_prevailing_rate: 30, prevailing_rate: 50, job_class: 'Laborer' }],
  equipment: [{ name: 'Loader 9', unit_cost: 60 }, { name: 'Roller 4', unit_cost: 40 }],
  suppliers: [{ name: 'Acme Supply', state: 'PA', address: '1 Mill Rd', phone: '555-0100', website: 'acme.test' },
              { name: 'Bolt Bros', state: 'OH', address: '9 Dock St', phone: '555-0200', website: 'bolt.test' }],
  field_types: ['Soccer'], job_classes: ['Laborer'], infill_types: [], cost_codes: [{ value: '100', description: 'Base' }],
  // Made already, so Turf's first-run fill of it stays out of these
  // scenarios (fieldTypeSeed has it).
  project_field_types: [],
  _crm_lists_seeded: true,
});
async function seed(X) {
  const P = PAGES[X];
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM supplier_contacts WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM deleted_records WHERE company_code = $1', [CO]).catch(() => {});
  await putKey(P.prefix + 'project_' + JOB, { id: JOB, 'project-name': 'Mill Park Field', status: 'In Progress', bidItems: [] });
  await putKey(P.prefix + 'projects_index', { ids: [JOB], _ts: 1000 });
  await putKey(P.key, LISTS());
}
const stored = async X => (await getKey(PAGES[X].key)) || {};
const sup = (v, name) => (v.suppliers || []).find(s => s && s.name === name);

// ── The pages ────────────────────────────────────────────────────────────
let BASE = '';
const server = http.createServer((rq, res) => {
  const m = /^\/b([56])\/(.*)$/.exec(decodeURIComponent(rq.url.split('?')[0]));
  let body = null;
  if (m && m[1] === '5') body = fileAt(BUILD5, m[2]);
  else if (m) {
    const f = path.join(ROOT, m[2]);
    if (f.startsWith(ROOT + path.sep) && fs.existsSync(f) && !fs.statSync(f).isDirectory()) body = fs.readFileSync(f);
  }
  if (!body) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': /\.js$/.test(m[2]) ? 'text/javascript' : /\.css$/.test(m[2]) ? 'text/css' : 'text/html' });
  res.end(body);
});

// Each write is handed to its handler in the order it reaches the server.
let chain = Promise.resolve();
function viaHandler(handler, route, query) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  // The handler's headers go to the page with its answer: the out-of-date
  // line comes only from one (X-FCT-Min-Page-Rev).
  const run = () => new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers: rq.headers(), body };
    const headers = {};
    const vres = { statusCode: 200, setHeader(k, v) { headers[String(k).toLowerCase()] = String(v); return this; }, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o, headers }); return this; }, end() { resolve({ status: this.statusCode, body: null, headers }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message }, headers }));
  });
  const p = rq.method() === 'GET' ? run() : (chain = chain.then(run, run));
  return p.then(({ status, body: out, headers }) => {
    route.fulfill({ status, headers: Object.assign({}, headers, { 'content-type': 'application/json' }), body: J(out) }).catch(() => {});
    return { status, body: out, headers };
  });
}

let browser = null;
// A tab: `X` the page, `who` the person, `build` 6 (this checkout) or 5.
// tab.hold(): the tab's list writes wait until released; tab.drop = n: its
// next n list writes fail on the way (nothing reaches the server).
async function openTab(X, who, build = 6) {
  const P = PAGES[X];
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 }, locale: 'en-US', deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await ctx.newPage();
  const tab = { X, who, build, ctx, page, errors: [], log: [], dialogs: [], held: null, drop: 0, answer: null };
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
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const qy = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: J(b) }).catch(() => {});
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const e = { m, key, body: rq.postData() || '' };
      tab.log.push(e);
      if (key === P.key && m !== 'GET') {
        if (tab.drop > 0) { tab.drop--; e.status = 0; return route.abort('failed').catch(() => {}); }
        if (tab.held) await tab.held.promise;
      }
      const out = await viaHandler(H.data, route, { ...qy, key });
      e.status = out.status; e.answer = out.body; e.headers = out.headers;
      return;
    }
    if (p === '/api/supplier-contacts') { const out = await viaHandler(H.contacts, route, qy); tab.log.push({ m, key: 'contacts', status: out.status }); return; }
    if (p === '/api/procurement') { const out = await viaHandler(H.proc, route, qy); tab.log.push({ m, key: 'procurement', status: out.status }); return; }
    if (p === '/api/daily-rows') return json(m === 'GET' ? { rows: [], hasMore: false } : { ok: true });
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    if (p === '/api/projects') return json(m === 'GET' ? { projects: [] } : { ok: true });
    return json({});
  });
  tab.hold = () => { let release; const promise = new Promise(r => { release = r; }); tab.held = { promise, release: () => { tab.held = null; release(); } }; };
  await page.goto(`${BASE}/b${build}/${P.file}`);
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
const supBox = (tab, name, field) => tab.page.locator(`#supplier-root tr:has(input[data-sup-field="name"][value="${name}"]) input[data-sup-field="${field}"]`).first();
// Typed into a box and left, as a person does.
async function typeIn(loc, value) {
  await loc.click();
  await loc.fill(value);
  await loc.press('Tab');
}
async function openLists(tab, list) {
  await tab.page.evaluate(() => openModal());
  await tab.page.click(`#modal-tabs .modal-tab-btn[data-list="${list}"]`);
  await tab.page.waitForSelector(`#items-${list}`, { timeout: 10000 });
}
const itemBox = (tab, list, name, field) => tab.page.locator(`#items-${list} .list-item:has(input[data-field="name"][value="${name}"]) input[data-field="${field}"]`).first();
async function shot(tab, file) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await tab.page.evaluate(() => {
    if (document.getElementById('preview-stand-in')) return;
    const b = document.createElement('div');
    b.id = 'preview-stand-in';
    b.textContent = 'PREVIEW — STAND-IN DATA, NOT DATAWATCH';
    b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:10001;background:#dc2626;color:#fff;font:700 15px/1.2 system-ui,sans-serif;'
      + 'letter-spacing:0.06em;text-align:center;padding:9px 0';
    document.body.appendChild(b);
  });
  await tab.page.screenshot({ path: path.join(SHOTS, file) });
  await tab.page.evaluate(() => { const b = document.getElementById('preview-stand-in'); if (b) b.remove(); });
}

// ── Two tabs on one page's lists ─────────────────────────────────────────
async function twoTabs(X, opts = {}) {
  const P = PAGES[X];
  console.log(`\n[${P.name} (${P.file}): two tabs, level 3 and admin, open before either changes anything]`);
  await seed(X);
  const A = await openTab(X, 'l3'), B = await openTab(X, 'admin');
  assert('(control) both tabs read the lists, and sent no list write of their own', listWrites(A).length === 0 && listWrites(B).length === 0,
    J([listWrites(A), listWrites(B)].map(l => l.map(e => e.m))));

  // Both add.
  await openLists(A, 'employees');
  await A.page.fill('#new-employees', 'Dana Reyes');
  await A.page.fill('#new-emp-np-rate', '40');
  await A.page.fill('#new-emp-pw-rate', '60');
  await A.page.evaluate(() => addListItem('employees'));
  await openSuppliers(B);
  await B.page.evaluate(() => addSupplier());
  // The blank new row (build 5 had it as a blank supplier at the end).
  const fresh = B.page.locator('#supplier-root input[data-sup-new][data-sup-field="name"], #supplier-root input[data-sup-field="name"][value=""]').last();
  await typeIn(fresh, 'Cobalt Aggregates');
  await quiet(A); await quiet(B);
  let v = await stored(X);
  assert('both add: A\'s employee and B\'s supplier are both stored', (v.employees || []).some(e => e.name === 'Dana Reyes' && e.non_prevailing_rate === 40)
    && !!sup(v, 'Cobalt Aggregates') && !!sup(v, 'Acme Supply'), J([v.employees, (v.suppliers || []).map(s => s.name)]));
  const ops = tab => listWrites(tab).map(e => { try { const b = JSON.parse(e.body); return { ops: Array.isArray(b && b.ops) ? b.ops : [{ op: 'whole lists' }] }; } catch { return { ops: [] }; } });
  assert('  each sent as one operation (an add), never the whole lists', ops(A).length === 1 && J(ops(A)[0].ops.map(o => o.op)) === '["add"]'
    && ops(B).length === 1 && J(ops(B)[0].ops.map(o => [o.op, o.list])) === '[["add","suppliers"]]' && [...listWrites(A), ...listWrites(B)].every(e => e.m === 'POST'),
    J([ops(A), ops(B)]));
  await A.page.evaluate(() => closeModal());
  // B's cursor went on to the new row's next box: a read waits until a box
  // of the lists is left (nothing is redrawn under the cursor), so both
  // leave theirs first.
  for (const T of [A, B]) await T.page.evaluate(() => document.activeElement && document.activeElement.blur());
  await read(A); await read(B);
  assert('  each tab shows both once it reads the lists', await A.page.evaluate(() => lists.suppliers.some(s => s.name === 'Cobalt Aggregates'))
    && await B.page.evaluate(() => lists.employees.some(e => e.name === 'Dana Reyes')));

  // The same field: A's change first, its request slow; B's lands meanwhile.
  await openSuppliers(A);
  await openSuppliers(B);
  A.hold();
  await typeIn(supBox(A, 'Bolt Bros', 'phone'), '555-0301');
  await sleep(1500);
  await typeIn(supBox(B, 'Bolt Bros', 'phone'), '555-0302');
  await quiet(B);
  await sleep(500);
  A.held.release();
  await quiet(A);
  v = await stored(X);
  assert('the same field: B\'s value, the later change, stands', (sup(v, 'Bolt Bros') || {}).phone === '555-0302', J(sup(v, 'Bolt Bros')));
  let said = await lines(A);
  assert('  A is told, naming the list, the supplier and the value not saved',
    said.some(t => /The phone of “Bolt Bros” on the Suppliers list was changed by someone else meanwhile; your value “555-0301” was not saved\./.test(t)), J(said));
  await A.page.locator('#supplier-root').click({ position: { x: 5, y: 5 } });
  await until(async () => (await supBox(A, 'Bolt Bros', 'phone').inputValue().catch(() => '')) === '555-0302', 4000);
  assert('  A\'s tab shows B\'s value', (await supBox(A, 'Bolt Bros', 'phone').inputValue()) === '555-0302');
  if (opts.shots) await shot(A, 'list-clash-message.png');
  await typeIn(supBox(A, 'Bolt Bros', 'phone'), '555-0303');
  await quiet(A);
  v = await stored(X);
  assert('  A\'s next change, made after B\'s, is stored', (sup(v, 'Bolt Bros') || {}).phone === '555-0303', J(sup(v, 'Bolt Bros')));
  await A.page.evaluate(() => document.querySelectorAll('#job-notices .job-notice').forEach(l => l.remove()));

  if (!opts.short) {
    // Different fields of one supplier.
    await read(B);
    await typeIn(supBox(A, 'Acme Supply', 'phone'), '555-0111');
    await typeIn(supBox(B, 'Acme Supply', 'website'), 'acmesupply.test');
    await quiet(A); await quiet(B);
    v = await stored(X);
    assert('different fields: A\'s phone and B\'s website both stored', (sup(v, 'Acme Supply') || {}).phone === '555-0111'
      && (sup(v, 'Acme Supply') || {}).website === 'acmesupply.test', J(sup(v, 'Acme Supply')));

    // A supplier renamed by B while A, from its older copy, edits its address.
    await read(A); await read(B);
    await openSuppliers(A); await openSuppliers(B);
    await typeIn(supBox(B, 'Acme Supply', 'name'), 'Acme Supply Co');
    await quiet(B);
    await typeIn(supBox(A, 'Acme Supply', 'address'), '2 Mill Rd');
    await quiet(A);
    v = await stored(X);
    assert('a rename against an edit: the address lands on the renamed supplier', !sup(v, 'Acme Supply') && (sup(v, 'Acme Supply Co') || {}).address === '2 Mill Rd'
      && (sup(v, 'Acme Supply Co') || {}).website === 'acmesupply.test', J(v.suppliers));
    await A.page.locator('#supplier-root').click({ position: { x: 5, y: 5 } });
    assert('  A\'s tab shows the new name', await until(() => A.page.evaluate(() => lists.suppliers.some(s => s.name === 'Acme Supply Co') && !lists.suppliers.some(s => s.name === 'Acme Supply')), 4000));

    // A remove against an edit.
    await read(A); await read(B);
    await openLists(A, 'equipment');
    await openLists(B, 'equipment');
    A.hold();
    await A.page.locator('#items-equipment .list-item:has(input[data-field="name"][value="Roller 4"]) .remove-item').first().click();
    await A.page.click('.del-confirm .dc-yes');
    await sleep(1500);
    await typeIn(itemBox(B, 'equipment', 'Roller 4', 'unit_cost'), '45');
    await quiet(B);
    await sleep(500);
    A.held.release();
    await quiet(A);
    v = await stored(X);
    const roller = (v.equipment || []).find(e => e.name === 'Roller 4');
    assert('a remove made before a colleague\'s change: the machine stays, with B\'s cost', roller && Number(roller.unit_cost) === 45, J(v.equipment));
    said = await lines(A);
    assert('  A is told its delete was not saved', said.some(t => /Your delete of “Roller 4” on the Equipment list was not saved: someone changed it meanwhile\./.test(t)), J(said));
    assert('  A\'s tab shows the machine again', await until(() => A.page.evaluate(() => lists.equipment.some(e => e.name === 'Roller 4' && Number(e.unit_cost) === 45)), 4000));
    await A.page.evaluate(() => closeModal());
    await B.page.evaluate(() => closeModal());
    await A.page.evaluate(() => document.querySelectorAll('#job-notices .job-notice').forEach(l => l.remove()));

    // A dropped connection: parked, the leave prompt, Sign Out, back online.
    await openSuppliers(A);
    A.drop = 4;
    await typeIn(supBox(A, 'Bolt Bros', 'website'), 'boltbros.test');
    await until(async () => (await lines(A)).some(t => /not saved yet/.test(t)), 8000);
    said = await lines(A);
    assert('a dropped connection: sent four times, then parked with its line',
      A.drop === 0 && said.some(t => /Your change to the Suppliers list is not saved yet: someone else kept saving the list, or the connection failed\. It is kept on this page and tried again every minute\./.test(t)), J(said));
    assert('  nothing stored yet, and the tab still shows the change', (sup(await stored(X), 'Bolt Bros') || {}).website === 'bolt.test'
      && (await supBox(A, 'Bolt Bros', 'website').inputValue()) === 'boltbros.test');
    if (opts.shots) await shot(A, 'list-change-waiting.png');
    let asked = null;
    A.answer = d => { asked = d.type(); return d.dismiss(); };
    await A.page.close({ runBeforeUnload: true });
    await until(() => asked !== null, 4000);
    assert('  leaving asks first (Stay keeps the page)', asked === 'beforeunload' && !A.page.isClosed(), J([asked, A.page.isClosed()]));
    asked = null;
    A.answer = d => { asked = d.message(); return d.dismiss(); };
    await A.page.evaluate(() => _jobSignOut());
    await until(() => asked !== null, 4000);
    assert('  Sign Out asks first, naming the list; Cancel stays signed in', /^The Suppliers list has a change that is not saved yet\. Sign out anyway and lose it\?$/.test(asked || '')
      && /\/b6\//.test(A.page.url()) && await A.page.evaluate(() => !!localStorage.getItem('fct_token')), J([asked, A.page.url()]));
    A.answer = null;
    await A.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await quiet(A);
    v = await stored(X);
    assert('  back online it is sent again and stored, and the line goes', (sup(v, 'Bolt Bros') || {}).website === 'boltbros.test'
      && !(await lines(A)).some(t => /not saved yet/.test(t)), J([sup(v, 'Bolt Bros'), await lines(A)]));
  }

  assert('no whole save of the lists from either tab, no save banner, no page error', [...listWrites(A), ...listWrites(B)].every(e => e.m === 'POST')
    && (await saveError(A)) === '' && (await saveError(B)) === '' && A.errors.length === 0 && B.errors.length === 0,
    J([[...listWrites(A), ...listWrites(B)].map(e => e.m), await saveError(A), await saveError(B), A.errors, B.errors]));
  await A.ctx.close(); await B.ctx.close();
}

// ── A build-5 tab ────────────────────────────────────────────────────────
// G5 changed these checks: such a tab saved the whole lists and showed no
// out-of-date line. From G5 a list is saved whole only by a page of build 8
// (owner, 2026-12-19: "This page is out of date, so the change was not
// saved"), and the job index tells a login that may change the lists so.
async function build5(X) {
  const P = PAGES[X];
  console.log(`\n[${P.name}: a build-5 tab (${BUILD5}): its whole save of the lists is refused, and it is told to reload (G5)]`);
  await seed(X);
  const T5 = await openTab(X, 'l3', 5);
  assert('(control) the tab is build 5', await T5.page.evaluate(() => FCT_PAGE_REV) === '5');
  await T5.page.evaluate(() => openModal());
  await T5.page.click('#modal-tabs .modal-tab-btn[data-list="field_types"]');
  await T5.page.fill('#new-field_types', 'Rugby');
  await T5.page.evaluate(() => addListItem('field_types'));
  await quiet(T5);
  const v = await stored(X);
  const puts = listWrites(T5).filter(e => e.m === 'PUT');
  assert('a field type added: the whole lists sent and refused (409), nothing stored', puts.length >= 1 && puts.every(e => e.status === 409)
    && J(v.field_types) === '["Soccer"]' && (v.suppliers || []).length === 2, J([puts.map(e => e.status), v.field_types]));
  const revs = T5.log.filter(e => e.key === P.prefix + 'projects_index' && e.m === 'GET' && e.headers).map(e => e.headers['x-fct-min-page-rev']);
  assert('the job index names build 8 to this level 3 (who may change the lists)', revs.length >= 1 && revs.every(r => r === '8'), J(revs));
  const said = await lines(T5);
  const banner = await saveError(T5);
  assert('  the out-of-date line shows, and the save\'s banner says reload, not that the change was kept',
    said.some(t => /This page is out of date\. Reload the page/.test(t)) && /out of date, so the change was not saved/.test(banner)
      && !/kept/i.test(banner) && T5.errors.length === 0, J([said, banner, T5.errors]));
  await T5.ctx.close();
}

// ── The job cards' Field Type list, filled on first run ──────────────────
// Turf's Project Field Types start with the sports, added one by one by the
// first level 3 or admin page to find the list never made. Two such tabs
// opening at once add each sport once; a page below level 3 adds none; and
// a list someone emptied stays empty.
const SPORTS = ['Football', 'Soccer', 'Baseball', 'Softball', 'Lacrosse', 'Field Hockey', 'Multi-Sport', 'Practice', 'Track Infield', 'Other'];
async function fieldTypeSeed(X) {
  const P = PAGES[X];
  console.log(`\n[${P.name}: the job cards' Field Type list on first run]`);
  const unmade = async () => {
    await seed(X);
    const v = LISTS();
    delete v.project_field_types;
    await putKey(P.key, v);
  };
  const addsOf = tab => listWrites(tab).flatMap(e => { try { return (JSON.parse(e.body).ops || []).filter(o => o.list === 'project_field_types'); } catch { return []; } });

  await unmade();
  const L1 = await openTab(X, 'l1'), L2 = await openTab(X, 'l2');
  assert(`${P.name}: levels 1 and 2 add none of it (Manage Lists is level 3's)`,
    addsOf(L1).length === 0 && addsOf(L2).length === 0 && !('project_field_types' in (await stored(X))), J([addsOf(L1), addsOf(L2)]));
  await L1.ctx.close(); await L2.ctx.close();

  // Both open at once, so each may read the list before the other's adds land.
  const [A, B] = await Promise.all([openTab(X, 'l3'), openTab(X, 'admin')]);
  await quiet(A); await quiet(B);
  const v = await stored(X);
  if (X === 'T') {
    assert('Turf: two tabs opening on a list never made leave each sport on it once, in order',
      J(v.project_field_types) === J(SPORTS), J(v.project_field_types));
    assert('  sent as adds, one sport each, never the whole lists',
      addsOf(A).concat(addsOf(B)).every(o => o.op === 'add' && SPORTS.includes(o.entry)) && addsOf(A).length + addsOf(B).length >= SPORTS.length
        && [...listWrites(A), ...listWrites(B)].every(e => e.m === 'POST'), J([addsOf(A).length, addsOf(B).length]));
    console.log(`    (adds sent: level 3 tab ${addsOf(A).length}, admin tab ${addsOf(B).length})`);
    assert('  the other lists untouched', J(v.field_types) === '["Soccer"]' && (v.suppliers || []).length === 2 && (v.employees || []).length === 1, J(v));
    const said = [...await lines(A), ...await lines(B)];
    assert('  no line, no save banner, no page error, in either tab', !said.length && (await saveError(A)) === '' && (await saveError(B)) === ''
      && A.errors.length === 0 && B.errors.length === 0, J([said, A.errors, B.errors]));
    await A.page.evaluate(id => { goToProject(id); const c = document.getElementById('pcard-' + id); if (c && !c.classList.contains('expanded')) toggleCard(id); }, JOB);
    await A.page.waitForSelector(`select[data-field-type-job="${JOB}"]`, { timeout: 10000 }).catch(() => {});
    const shown = await A.page.evaluate(id => [...document.querySelectorAll(`select[data-field-type-job="${id}"] option`)].map(o => o.value).filter(Boolean), JOB);
    assert('  and the job card offers them', J(shown) === J(SPORTS), J(shown));
  } else {
    assert(`${P.name}: the list is not filled (its kinds of work are the office's to name)`,
      !('project_field_types' in v) && addsOf(A).length === 0 && addsOf(B).length === 0, J([v.project_field_types, addsOf(A), addsOf(B)]));
  }
  await A.ctx.close(); await B.ctx.close();

  if (X === 'T') {
    // Emptied by the office: made, so it stays empty.
    await seed(X);
    const C = await openTab(X, 'admin');
    assert('Turf: a list someone emptied is not filled again', addsOf(C).length === 0 && J((await stored(X)).project_field_types) === '[]',
      J([addsOf(C), (await stored(X)).project_field_types]));
    await C.ctx.close();
  }
}

// ── By level ─────────────────────────────────────────────────────────────
async function levels(X) {
  const P = PAGES[X];
  console.log(`\n[${P.name}: levels 1 and 2]`);
  await seed(X);
  for (const who of ['l1', 'l2']) {
    const T = await openTab(X, who);
    const held = await T.page.evaluate(() => JSON.stringify({ e: lists.employees, q: lists.equipment, s: lists.suppliers }));
    assert(`${who === 'l1' ? 'level 1' : 'level 2'}: the tab holds no rate and no supplier detail, and sends no list write of its own`,
      !/non_prevailing_rate"\s*:\s*30|prevailing_rate"\s*:\s*50|unit_cost"\s*:\s*(60|40)|555-0100|1 Mill Rd/.test(held) && listWrites(T).length === 0, held);
    if (X === 'T' && who === 'l2') {
      const got = await T.page.evaluate(() => fctAddSupplier('Mulch  Mart').then(n => n, e => 'threw: ' + e.message));
      await quiet(T);
      const v = await stored(X);
      assert('level 2, Turf: Procurement adds a supplier, one add, stored by its name alone', got === 'Mulch Mart' && J(sup(v, 'Mulch Mart')) === '{"name":"Mulch Mart"}'
        && listWrites(T).length === 1 && listWrites(T)[0].m === 'POST', J([got, v.suppliers, listWrites(T).map(e => e.m)]));
      assert('  the suppliers already there kept whole', K(sup(v, 'Acme Supply')) === K(LISTS().suppliers[0]), J(sup(v, 'Acme Supply')));
      const again = await T.page.evaluate(() => fctAddSupplier('acme supply').then(n => n, e => 'threw: ' + e.message));
      await quiet(T);
      assert('  a name already listed resolves to it, nothing sent', again === 'Acme Supply' && listWrites(T).length === 1, J([again, listWrites(T).length]));
    }
    assert('  no save banner, no page error', (await saveError(T)) === '' && T.errors.length === 0, J([await saveError(T), T.errors]));
    await T.ctx.close();
  }
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    await setup();
    // One scenario that stops short is one failure; the next still runs.
    const step = async (fn, ...a) => {
      try { await fn(...a); } catch (err) { failed++; console.error('  ✗ crashed:', err && err.stack || err); }
    };
    await step(twoTabs, 'T', { shots: true });
    await step(build5, 'T');
    await step(levels, 'T');
    await step(fieldTypeSeed, 'T');
    await step(twoTabs, 'P');
    await step(build5, 'P');
    await step(levels, 'P');
    await step(fieldTypeSeed, 'P');
    await step(twoTabs, 'K');
    await step(build5, 'K');
    await step(levels, 'K');
    await step(twoTabs, 'M', { short: true });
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
