#!/usr/bin/env node
'use strict';
/**
 * A sales tab, against the server as it is now: the job pages in a real
 * browser at 1280x800, over the real handlers and a real Postgres, signed in
 * with real tokens.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-sales-job-identity-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * The sales level is sent a job's identity alone: none of its contract,
 * change orders, split by year, retention or invoices (api/lib/money-redact.js
 * salesJobShown), and a sales save keeps each of them as stored
 * (api/lib/job-money-keep.js keepSalesHidden). Many users keep a job page
 * open for days, so a tab of each build is opened as the sales level, its job
 * carrying the contract, the invoices and a Daily Tracking row still embedded
 * in its record (which a page moves out as it loads, saving the record):
 *
 *   build 4  this checkout's pages, Turf (its browser holding an older copy
 *            of the job, with the contract and invoices it read before this)
 *            and Paving: the tab shows each of its tabs, with no error; it
 *            holds no contract, invoice or retention, nor its copy in the
 *            browser's storage; no tab draws any of the job's dollar figures;
 *            the embedded row is moved out, and the record it saves keeps the
 *            contract and the invoices as stored;
 *   build 3  the pages that first said build 3, Turf: the same tabs, no
 *   build 2  error, nothing of the job's money held; the record's save, which
 *            changes nothing but moves the row out, is answered ok with
 *            nothing written (one that changed anything would be refused:
 *            the server takes job saves from build 5 on), sent once, the
 *            record as stored, its row not lost;
 *   level 1  (build 4, the control) still holds the contract and invoices.
 *
 * And two more, build 4, Turf:
 *
 *   a job on the old single list with no record of its own, which the page
 *   puts back as it loads: a sales tab's save of it is refused (409), once,
 *   said in the save banner, nothing stored, no page error; a level 1 tab
 *   then makes its record with the old list's contract and invoices;
 *   the same, Turf and Paving, in one browser: the sales tab keeps its copy
 *   of that job (read without the contract and invoices) and lists the job,
 *   and the login is moved up to level 3: its next tab in that browser makes
 *   the record from the old list, whole (200), holds the contract, keeps the
 *   whole job in the browser's storage and shows no "not saved" banner
 *   (before: it took the sales copy kept in the browser, its save was refused
 *   on every load and the job stayed without its contract);
 *   a level 2 tab whose login is moved down to sales changes the contract on
 *   the job card: the save lands, the stored contract is kept as it was, and
 *   the save banner says so.
 *
 * And this checkout's Turf page, sales (the owner's call of 2026-12-22): the
 * Construction Schedule tab shows "Not shown at your level" where the PM
 * goes, on screen and in the PDF, never the name, and offers no PM to type;
 * the emailed report leaves the PM's line out (the owner's call of
 * 2026-12-23); its save keeps the stored PM. The Schedule tab shows
 * a line's change orders as their net ("CO +200"); the tab holds one net
 * change order a line and no pin, and its job save keeps every change order
 * and the pin as stored. Level 1 (the control) holds the PM and every change
 * order.
 *
 * The pages are read from git: a shallow clone missing either commit prints
 * SKIP and exits non-zero (a skip is not a pass; `git fetch --deepen=300`).
 * Only this test's company (SALESBR) is written, and it is taken off.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'sales-identity-browser-secret';
process.env.DATABASE_URL = URL_;
const CO = 'SALESBR';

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
  projects: require(path.join(ROOT, 'api/projects.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

const PEOPLE = { sales: { turf: 'sales' }, psales: { paving: 'sales' }, l1: { turf: 'level1' }, l2: { turf: 'level2' } };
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
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sales Identity Browser Test', $2)`, [CO, ['turf', 'paving']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = 'salesbr_' + name;
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'level1', $3::jsonb) RETURNING id`,
      [username, CO, JSON.stringify(roles)]);
    U[name] = {
      token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }),
      // What sign-in hands the page (login.js), for its own idea of the level.
      user: { id: row.id, username, name: username, companyCode: CO, role: roles.turf || 'level1', divisionRoles: roles,
              allowedDivisions: Object.keys(roles), isPlatformAdmin: false },
    };
  }
}
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };

// What the sales level is not sent, and the job's dollar figures as a page
// might draw them.
const HIDDEN = ['contract-amount', 'contract_amount', 'contract-value', 'contract_value', 'revised-amount', 'revised_amount',
  'contract-cos', 'contract-years', 'retention', 'invoices', 'invoiced', 'invoiceCombosGone'];
const FIGURES = /250,?000|263,?000|121,?000|140,?000|\$13,?000|13,000\b/;
const J = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));

const JOB = 'salesbrjob';
const day = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const RECORD = () => ({
  id: JOB, 'project-name': 'Northfield Fields', 'job-number': '26-410', status: 'In Progress',
  client: 'Northfield Schools', pm: 'Dana', 'start-date': day(30), 'end-date': day(-90),
  'contract-amount': '250000', 'contract-value': '250000', 'revised-amount': '263000', retention: '7',
  'contract-cos': [{ id: 'cco1', amount: '13000', note: 'Extra field', date: day(20) }],
  'contract-years': { rest: '2027', years: [{ year: '2026', amount: '140000', bid: '70000' }] },
  invoices: [{ id: 'inv1', number: '5001', amount: '121000', date: day(10) }],
  invoiced: '121000',
  bidItems: [{ id: 'b1', cost_code: 'Sod', sub_code: 'Install', unit: 'SY', quantity: '1000', unit_cost: '50', change_orders: [] }],
  dailyRows: [{ id: 'emb1', date: day(3), employee: 'Ann', job_class: 'Laborer', labor_hours: '8', rate: '31', cost_code: 'Sod', sub_code: 'Install', field_type: 'Labor' }],
});
// The copy a browser kept from before this rule: the contract and invoices
// it read then, since changed by the office.
const OLD_COPY = () => Object.assign(RECORD(), { 'revised-amount': '255000', invoices: [], invoiced: '0', dailyRows: [] });

async function seed(prefix) {
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM trucking_entries WHERE company_code = $1', [CO]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await putKey(prefix + 'project_' + JOB, RECORD());
  await putKey(prefix + 'projects_index', { ids: [JOB], _ts: 1000 });
  await putKey(prefix + 'lists', { equipment: [{ name: 'Excavator 320', unit_cost: 85 }], employees: [{ name: 'Ann', non_prevailing_rate: 31, job_class: 'Laborer' }], suppliers: [] });
}

// ── The pages ────────────────────────────────────────────────────────────
let BASE = '';
const server = http.createServer((rq, res) => {
  const m = /^\/b(\d)\/(.*)$/.exec(decodeURIComponent(rq.url.split('?')[0]));
  let body = m && BUILDS[m[1]] ? fileAt(BUILDS[m[1]], m[2]) : null;
  if (m && m[1] === '4') {
    const f = path.join(ROOT, m[2]);
    if (f.startsWith(ROOT + path.sep) && fs.existsSync(f) && !fs.statSync(f).isDirectory()) body = fs.readFileSync(f);
  }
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
// `page0`: the page (file, division, the key prefix its jobs are kept under).
// `local`: a copy of the job this browser's storage already holds.
// `ctx`: a browser profile already used, its storage kept (a new tab in it).
async function openTab(build, who, page0, local = null, ctx0 = null) {
  const ctx = ctx0 || await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ t, user, division, local, listKey }) => {
    if (!sessionStorage.getItem('salesbr_seeded')) {
      sessionStorage.setItem('salesbr_seeded', '1');
      localStorage.setItem('fct_token', t);
      localStorage.setItem('fct_user', JSON.stringify(user));
      localStorage.setItem('fct_division', division);
      if (local) {
        // Under the key each build keeps it by: the company and user's, and the older bare one.
        localStorage.setItem(listKey + '@' + encodeURIComponent(user.companyCode) + '/' + encodeURIComponent(user.username), JSON.stringify(local));
        localStorage.setItem(listKey, JSON.stringify(local));
      }
    }
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { t: U[who].token, user: U[who].user, division: page0.division, local, listKey: page0.prefix + 'projects' });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const qy = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const note = key => { const e = { m, key }; log.push(e); return e; };
    if (p.startsWith('/api/data/')) { const key = decodeURIComponent(p.slice('/api/data/'.length)); const e = note(key); e.status = await viaHandler(H.data, route, { ...qy, key }); return; }
    if (p === '/api/bid-items') { const e = note('bid-items'); e.status = await viaHandler(H.bid, route, qy); return; }
    if (p === '/api/daily-rows') { const e = note('daily-rows'); e.status = await viaHandler(H.rows, route, qy); return; }
    if (p === '/api/trucking') { const e = note('trucking'); e.status = await viaHandler(H.trucking, route, qy); return; }
    if (p === '/api/projects') { const e = note('projects'); e.status = await viaHandler(H.projects, route, qy); return; }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/documents') return json(m === 'GET' ? { documents: [], folders: [] } : { ok: true });
    if (p === '/api/procurement') return json(m === 'GET' ? { rows: [] } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/job-overtime') return json({ jobs: {} });
    return json({});
  });
  await page.goto(`${BASE}/b${build}/${page0.file}`);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded, null, { timeout: 30000 });
  await quiet(log);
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

// What the tab holds of the job, in memory and in the browser's storage.
const held = (page, prefix) => page.evaluate(({ job, listKey }) => {
  const mem = (typeof projectsList !== 'undefined' ? projectsList : []).find(p => p && p.id === job) || null;
  const stores = Object.keys(localStorage).filter(k => k === listKey || k.startsWith(listKey + '@')).map(k => localStorage.getItem(k));
  return { mem, stores };
}, { job: JOB, listKey: prefix + 'projects' });

// Each tab the page offers this login, opened as a person does: a Schedules
// menu item where the tab has one, else its button. What it draws, and
// whether it shows.
async function eachTab(tab) {
  const tabs = await tab.page.evaluate(() => (typeof perm !== 'undefined' && perm && perm.visibleTabs ? [...perm.visibleTabs] : []));
  const out = [];
  for (const t of tabs) {
    const before = tab.errors.length;
    const opened = await tab.page.evaluate(t => {
      const item = document.getElementById('schedules-item-' + t);
      const btn = document.querySelector(`.tab-btn[data-tab="${t}"]`);
      const el = item || btn;
      if (!el) return false;
      el.click();
      return true;
    }, t);
    await quiet(tab.log, 600);
    const seen = await tab.page.evaluate(t => {
      const panel = document.getElementById('tab-' + t);
      const r = panel ? panel.getBoundingClientRect() : null;
      return { shown: Boolean(panel && panel.classList.contains('active') && r.height > 0 && getComputedStyle(panel).display !== 'none'),
        text: document.body.innerText };
    }, t);
    out.push({ t, opened, shown: seen.shown, text: seen.text, errors: tab.errors.slice(before) });
  }
  return { tabs, out };
}

function checkTabs(label, r, expected) {
  assert(`${label}: the tabs it offers (${expected.join(', ')})`, J(r.tabs.slice().sort()) === J(expected.slice().sort()), J(r.tabs));
  for (const x of r.out) {
    assert(`${label}: ${x.t} opens and shows, no error`, x.opened && x.shown && x.errors.length === 0, J({ opened: x.opened, shown: x.shown, errors: x.errors }));
    const m = x.text.match(FIGURES);
    assert(`${label}: ${x.t} draws none of the job's dollar figures`, !m, m && x.text.slice(Math.max(0, m.index - 120), m.index + 60));
    assert(`${label}: ${x.t} draws no "NaN" or "undefined"`, !/\bNaN\b|\bundefined\b/.test(x.text),
      (x.text.match(/.{0,80}\b(NaN|undefined)\b.{0,40}/) || [''])[0]);
  }
}
function checkHeld(label, h) {
  assert(`${label}: the tab holds the job, by its name`, h.mem && h.mem['project-name'] === 'Northfield Fields', J(h.mem));
  assert(`${label}: none of its contract, change orders, split by year, retention or invoices`, h.mem && HIDDEN.every(k => !(k in h.mem)),
    J(h.mem && HIDDEN.filter(k => k in h.mem)));
  assert(`${label}: nor its copy in the browser's storage`, h.stores.length > 0 && h.stores.every(s => !FIGURES.test(s) && !/"(contract-amount|revised-amount|retention|invoices|invoiced)"/.test(s)),
    h.stores.map(s => s.slice(0, 300)).join(' | '));
}
async function checkStored(label, prefix) {
  const v = await getKey(prefix + 'project_' + JOB);
  const was = RECORD();
  assert(`${label}: the stored contract, change orders, split by year, retention and invoices as they were, no mark stored`,
    v && HIDDEN.every(k => J(v[k]) === J(was[k])) && J(v.bidItems) === J(was.bidItems) && !('contractHidden' in v), J(v));
  const row = (await q('SELECT employee, labor_hours::float8 AS h FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, 'emb1']))[0];
  assert(`${label}: the embedded Daily Tracking row is not lost (stored as a row, 8 hours)`, row && row.employee === 'Ann' && row.h === 8, J(row));
  return v;
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const TURF = { file: 'tracker.html', division: 'turf', prefix: 'fct_' };
  const PAVING = { file: 'paving.html', division: 'paving', prefix: 'fct_paving_' };
  try {
    await setup();

    console.log('\n[build 4, Turf sales, its browser holding an older copy of the job with the contract and invoices]');
    await seed('fct_');
    let tab = await openTab(4, 'sales', TURF, [OLD_COPY()]);
    checkHeld('build 4, Turf sales', await held(tab.page, 'fct_'));
    let saves = tab.log.filter(e => e.m === 'PUT' && e.key === 'fct_project_' + JOB);
    assert('build 4, Turf sales: the record saved once as the row moves out, taken (200)', saves.length === 1 && saves[0].status === 200, J(saves));
    let v = await checkStored('build 4, Turf sales', 'fct_');
    assert('build 4, Turf sales: the record no longer carries the row', v && !(Array.isArray(v.dailyRows) && v.dailyRows.length), J(v && v.dailyRows));
    checkTabs('build 4, Turf sales', await eachTab(tab), ['crm', 'schedule', 'construction', 'po', 'docs', 'trucking']);
    assert('build 4, Turf sales: no page error', tab.errors.length === 0, J(tab.errors));
    await tab.ctx.close();

    console.log('\n[build 4, Paving sales]');
    await seed('fct_paving_');
    tab = await openTab(4, 'psales', PAVING);
    checkHeld('build 4, Paving sales', await held(tab.page, 'fct_paving_'));
    saves = tab.log.filter(e => e.m === 'PUT' && e.key === 'fct_paving_project_' + JOB);
    assert('build 4, Paving sales: the record saved once as the row moves out, taken (200)', saves.length === 1 && saves[0].status === 200, J(saves));
    v = await checkStored('build 4, Paving sales', 'fct_paving_');
    assert('build 4, Paving sales: the record no longer carries the row', v && !(Array.isArray(v.dailyRows) && v.dailyRows.length), J(v && v.dailyRows));
    checkTabs('build 4, Paving sales', await eachTab(tab), ['crm', 'schedule', 'po', 'docs', 'trucking']);
    assert('build 4, Paving sales: no page error', tab.errors.length === 0, J(tab.errors));
    await tab.ctx.close();

    for (const build of [3, 2]) {
      console.log(`\n[build ${build} (${BUILDS[build].slice(0, 7)}), Turf sales]`);
      await seed('fct_');
      tab = await openTab(build, 'sales', TURF);
      checkHeld(`build ${build}, Turf sales`, await held(tab.page, 'fct_'));
      saves = tab.log.filter(e => e.m === 'PUT' && e.key === 'fct_project_' + JOB);
      // Its copy as read, the row moved out: it changes nothing, so it is
      // answered ok and nothing is written (checkStored: the record as
      // stored). A change from it would be refused (409 Reload).
      assert(`build ${build}, Turf sales: the record's save, changing nothing, answered ok (nothing written), sent once`, saves.length <= 1 && saves.every(s => s.status === 200), J(saves));
      await checkStored(`build ${build}, Turf sales`, 'fct_');
      const r = await eachTab(tab);
      checkTabs(`build ${build}, Turf sales`, r, r.tabs.length ? r.tabs : ['(none)']);
      assert(`build ${build}, Turf sales: no page error`, tab.errors.length === 0, J(tab.errors));
      await tab.ctx.close();
    }

    console.log('\n[build 4, Turf sales, a job on the old single list with no record of its own]');
    await seed('fct_');
    // Its bid lines unpriced: a priced one is refused below level 3 as before.
    const OLDJOB = () => Object.assign(RECORD(), { id: 'oldjob', 'project-name': 'Old Field', 'job-number': '19-007', dailyRows: [],
      bidItems: [{ id: 'ob1', cost_code: 'Paint', sub_code: 'Lines', unit: 'EA', quantity: '4', change_orders: [] }] });
    await putKey('fct_projects', [OLDJOB()]);
    tab = await openTab(4, 'sales', TURF);
    // The save banner, or (from build 5, Turf) the job saves' message list,
    // where a job's refused or kept save is said.
    const banner = pg => pg.evaluate(() => {
      const b = document.getElementById('save-error-banner'), m = document.getElementById('save-error-msg');
      const lines = [...document.querySelectorAll('#job-notices .job-notice .job-notice-msg')].map(el => el.textContent);
      if (lines.length) return { shown: true, text: lines.join(' | ') };
      return { shown: Boolean(b && b.style.display !== 'none'), text: m ? m.textContent : '' };
    });
    const oldSaves = tab.log.filter(e => e.m === 'PUT' && e.key === 'fct_project_oldjob');
    assert('old list, Turf sales: the job put back on the list, by its name', await tab.page.evaluate(() => projectsList.some(p => p.id === 'oldjob' && p['project-name'] === 'Old Field')));
    assert('old list, Turf sales: its record\'s save refused (409), sent once', oldSaves.length === 1 && oldSaves[0].status === 409, J(oldSaves));
    assert('old list, Turf sales: no record stored', (await getKey('fct_project_oldjob')) === undefined, J(await getKey('fct_project_oldjob')));
    let b = await banner(tab.page);
    assert('old list, Turf sales: the save banner says it was not saved', b.shown && /no record on the server yet/.test(b.text) && /not saved/.test(b.text), J(b));
    assert('old list, Turf sales: no page error', tab.errors.length === 0, J(tab.errors));
    await tab.ctx.close();
    tab = await openTab(4, 'l1', TURF);
    const l1Saves = tab.log.filter(e => e.m === 'PUT' && e.key === 'fct_project_oldjob');
    v = await getKey('fct_project_oldjob');
    assert('old list, then Turf level 1: the record made (200), with the old list\'s contract, retention and invoices', l1Saves.length === 1 && l1Saves[0].status === 200
      && v && v['contract-amount'] === '250000' && v.retention === '7' && J(v.invoices) === J(OLDJOB().invoices) && !('contractHidden' in v), J({ l1Saves, v }));
    assert('old list, then Turf level 1: no page error', tab.errors.length === 0, J(tab.errors));
    await tab.ctx.close();

    // The same browser: the sales login's tab keeps its copy of the old-list
    // job (read without the contract and invoices) and lists the job, and the
    // login is moved up to level 3. Its next tab, in that browser, gives the
    // job its record from the old list, whole, and holds the contract.
    for (const [pg0, who] of [[TURF, 'sales'], [PAVING, 'psales']]) {
      const lbl = `moved up, ${pg0.division}`;
      console.log(`\n[build 4, ${pg0.division} sales keeps its copy of a job on the old single list with no record, then is moved up to level 3]`);
      await seed(pg0.prefix);
      await putKey(pg0.prefix + 'projects', [OLDJOB()]);
      const rec = pg0.prefix + 'project_oldjob';
      tab = await openTab(4, who, pg0);
      const stash = pg => pg.evaluate(listKey => Object.keys(localStorage).filter(k => k === listKey || k.startsWith(listKey + '@'))
        .map(k => { try { return (JSON.parse(localStorage.getItem(k)) || []).find(p => p && p.id === 'oldjob') || null; } catch { return null; } })
        .filter(Boolean), pg0.prefix + 'projects');
      const salesKept = await stash(tab.page);
      const idx = await getKey(pg0.prefix + 'projects_index');
      assert(`${lbl}: (as sales) the browser keeps the job, read without its contract`, salesKept.length > 0
        && salesKept.every(p => p.contractHidden === true && !('contract-amount' in p)), J(salesKept));
      assert(`${lbl}: (as sales) the job is listed, and has no record`, idx && Array.isArray(idx.ids) && idx.ids.includes('oldjob')
        && (await getKey(rec)) === undefined, J({ idx, rec: await getKey(rec) }));
      const ctx = tab.ctx;
      await tab.page.close();
      const role = { [pg0.division]: 'level3' };
      await q('UPDATE users SET division_roles = $1::jsonb WHERE company_code = $2 AND username = $3', [JSON.stringify(role), CO, 'salesbr_' + who]);
      const wasUser = U[who].user;
      U[who].user = Object.assign({}, wasUser, { role: role.turf || 'level1', divisionRoles: role });
      tab = await openTab(4, who, pg0, null, ctx);
      const upSaves = tab.log.filter(e => e.m === 'PUT' && e.key === rec);
      v = await getKey(rec);
      assert(`${lbl}: the level 3 tab makes the record (200), once`, upSaves.length === 1 && upSaves[0].status === 200, J(upSaves));
      assert(`${lbl}: with the old list's contract, retention and invoices, no mark stored`, v && v['contract-amount'] === '250000'
        && v.retention === '7' && J(v.invoices) === J(OLDJOB().invoices) && !('contractHidden' in v), J(v));
      const mem = await tab.page.evaluate(() => { const p = projectsList.find(x => x.id === 'oldjob'); return p ? { c: p['contract-amount'], h: p.contractHidden } : null; });
      assert(`${lbl}: the tab holds the job with its contract`, mem && mem.c === '250000' && mem.h === undefined, J(mem));
      const upKept = await stash(tab.page);
      assert(`${lbl}: and the browser's copy is the whole job now`, upKept.length > 0 && upKept.every(p => p['contract-amount'] === '250000' && !p.contractHidden), J(upKept));
      b = await banner(tab.page);
      assert(`${lbl}: no "not saved" banner`, !b.shown, J(b));
      assert(`${lbl}: no page error`, tab.errors.length === 0, J(tab.errors));
      U[who].user = wasUser;
      await q('UPDATE users SET division_roles = $1::jsonb WHERE company_code = $2 AND username = $3', [JSON.stringify(PEOPLE[who]), CO, 'salesbr_' + who]);
      await ctx.close();
    }

    console.log('\n[build 4, a Turf level 2 tab, its login moved down to sales since, changes the contract]');
    await seed('fct_');
    tab = await openTab(4, 'l2', TURF);
    await q('UPDATE users SET division_roles = $1::jsonb WHERE company_code = $2 AND username = $3', [JSON.stringify({ turf: 'sales' }), CO, 'salesbr_l2']);
    const before = tab.log.length;
    await tab.page.evaluate(job => updateProjectField(job, 'contract-amount', '300000'), JOB);
    await sleep(900);
    await quiet(tab.log);
    const moved = tab.log.slice(before).filter(e => e.m === 'PUT' && e.key === 'fct_project_' + JOB);
    v = await getKey('fct_project_' + JOB);
    assert('moved down: the job saved once, taken (200)', moved.length === 1 && moved[0].status === 200, J(moved));
    assert('moved down: the stored contract kept as it was', v && v['contract-amount'] === '250000', J(v && v['contract-amount']));
    b = await banner(tab.page);
    // The level 2 copy carries the card too, and each hidden key a sales save
    // sends is named whatever its value (SF-009): the line for both. It asks
    // for no reload (SF-043): the stored values are kept on the server.
    assert('moved down: the save banner says the contract and card were kept, and asks for no reload', b.shown
      && b.text.endsWith(require(path.join(ROOT, 'api/lib/job-money-keep.js')).SALES_KEPT_BOTH_DETAIL)
      && !/reload/i.test(b.text) && !/kept locally/.test(b.text), J(b));
    assert('moved down: no page error', tab.errors.length === 0, J(tab.errors));
    await q('UPDATE users SET division_roles = $1::jsonb WHERE company_code = $2 AND username = $3', [JSON.stringify(PEOPLE.l2), CO, 'salesbr_l2']);
    await tab.ctx.close();

    // The owner's call of 2026-12-22: the sales level is not sent a
    // construction schedule's PM, each bid line's change orders (one net
    // entry in their place) or the job's Home pin, and its saves keep them.
    console.log('\n[build 4, Turf sales: the construction schedule without its PM, the bid lines\' change orders as their net]');
    await seed('fct_');
    const COS = [{ id: 'co1', date: day(20), qty_delta: '300', note: 'Extra field' }, { id: 'co2', date: day(10), qty_delta: '-100', note: 'Less sod' }];
    const WITH_COS = () => Object.assign(RECORD(), { pinned: true, dailyRows: [],
      bidItems: [{ id: 'b1', cost_code: 'Sod', sub_code: 'Install', unit: 'SY', quantity: '1000', unit_cost: '50', change_orders: COS }] });
    await putKey('fct_project_' + JOB, WITH_COS());
    const CS_KEY = 'fct_conschedule_' + JOB;
    const SCHED = { header: { heading: 'Northfield Schools', projectTitle: 'Northfield Fields', pm: 'Pat Example', company: CO, date: '12/1/26', notes: 'Gate on Elm' },
      rows: [{ id: 'r1', kind: 'task', code: 'MB', description: 'Mobilize', start: day(-10), end: day(-12) },
             { id: 'r2', kind: 'task', code: 'GR', description: 'Grade', start: day(-13), end: day(-18) }],
      projectId: JOB };
    await putKey(CS_KEY, SCHED);
    tab = await openTab(4, 'sales', TURF);
    await tab.page.evaluate(() => { const el = document.getElementById('schedules-item-construction') || document.querySelector('.tab-btn[data-tab="construction"]'); if (el) el.click(); });
    await tab.page.evaluate(job => _csLoadJob(job), JOB);
    await until(() => tab.page.evaluate(() => typeof _csData !== 'undefined' && !!_csData && Array.isArray(_csData.rows)));
    await quiet(tab.log);
    let cs = await tab.page.evaluate(() => {
      const panel = document.getElementById('tab-construction');
      let pdf = '';
      const was = window.dwReportTab;
      window.dwReportTab = () => ({ fill: h => { pdf = h; } });
      try { _csExportPdf(); } finally { window.dwReportTab = was; }
      const gantt = document.getElementById('cs-gantt-header');
      return { text: panel ? panel.innerText : '', html: panel ? panel.innerHTML : '', hidden: _csData.pmHidden === true,
        pm: (_csData.header || {}).pm, email: _csBuildEmailReportHtml(), pdf,
        gantt: gantt ? gantt.innerText : null, ganttHtml: gantt ? gantt.innerHTML : '' };
    });
    assert('* schedule, Turf sales: the PM\'s name nowhere on the tab; "Not shown at your level" where it goes', !cs.text.includes('Pat Example')
      && cs.text.includes('Not shown at your level') && /data-cs-pm-hidden="1"/.test(cs.html), cs.text.slice(0, 600));
    // The header repeated above the Gantt chart (screen, print and email
    // draw it) says so too, not a dash.
    assert('* schedule, Turf sales: the header above the Gantt chart says "Not shown at your level" where the PM goes, no name',
      cs.gantt !== null && cs.gantt.includes('Not shown at your level') && !cs.gantt.includes('Pat Example') && /data-cs-pm-hidden="1"/.test(cs.ganttHtml),
      String(cs.gantt).slice(0, 400));
    assert('* schedule, Turf sales: the tab holds the copy read without the PM (pmHidden), and offers no PM to type', cs.hidden && !cs.pm
      && !/_csHeaderEdit\('pm'/.test(cs.html), JSON.stringify({ hidden: cs.hidden, pm: cs.pm }));
    assert('* schedule, Turf sales: the PDF names no PM, saying "Not shown at your level"',
      !cs.pdf.includes('Pat Example') && cs.pdf.includes('Not shown at your level'),
      (cs.pdf.match(/.{0,40}Project Manager.{0,160}/) || [''])[0]);
    // The emailed report leaves the PM's line out altogether (the owner's
    // call of 2026-12-23): no label, no "Not shown at your level".
    assert('* schedule, Turf sales: the emailed report has no Project Manager line, no "Not shown at your level", no name',
      !cs.email.includes('Pat Example') && !cs.email.includes('Not shown at your level') && !/Project Manager/.test(cs.email)
        && /Project Title/.test(cs.email) && /Company/.test(cs.email),
      (cs.email.match(/.{0,80}Project (Manager|Title).{0,300}/) || [''])[0]);
    let before2 = tab.log.length;
    await tab.page.evaluate(() => { _csHeaderEdit('pm', 'Someone Else'); _csHeaderEdit('notes', 'Gate on Oak'); _csSaveNow(); });
    await sleep(400);
    await quiet(tab.log);
    const csSaves = tab.log.slice(before2).filter(e => e.m === 'PUT' && e.key === CS_KEY);
    let csAfter = await getKey(CS_KEY);
    assert('* schedule, Turf sales: its save taken (200), the PM as stored, its change taken, no mark stored', csSaves.length >= 1
      && csSaves.every(e => e.status === 200) && csAfter && csAfter.header.pm === 'Pat Example' && csAfter.header.notes === 'Gate on Oak'
      && !('pmHidden' in csAfter), JSON.stringify({ csSaves, csAfter }));
    // The Schedule tab: the line's change orders as their net, the page's
    // copy of the job without them or the pin.
    const sched = await tab.page.evaluate(job => {
      const p = projectsList.find(x => x.id === job);
      return { html: renderScheduleProjectDetail(p), cos: p.bidItems[0].change_orders, pinned: 'pinned' in p };
    }, JOB);
    assert('Schedule tab, Turf sales: the line shows its change orders as their net (CO +200)', /CO \+200/.test(sched.html.replace(/<[^>]+>/g, ' ')),
      (sched.html.replace(/<[^>]+>/g, ' ').match(/.{0,60}CO .{0,40}/) || [''])[0]);
    assert('* Turf sales: the tab holds one net change order for the line, no date or note of one, and no pin',
      J(sched.cos) === J([{ id: 'net', net: true, qty_delta: 200 }]) && !sched.pinned, JSON.stringify(sched.cos));
    before2 = tab.log.length;
    await tab.page.evaluate(job => updateProjectField(job, 'end-date', '2027-07-01'), JOB);
    await sleep(900);
    await quiet(tab.log);
    const jobSaves = tab.log.slice(before2).filter(e => e.m === 'PUT' && e.key === 'fct_project_' + JOB);
    v = await getKey('fct_project_' + JOB);
    assert('Turf sales: its job save taken (200), every change order and the pin as stored, its date taken', jobSaves.length === 1 && jobSaves[0].status === 200
      && J(v.bidItems[0].change_orders) === J(COS) && v.pinned === true && v['end-date'] === '2027-07-01', JSON.stringify({ jobSaves, v: v && { bid: v.bidItems, pinned: v.pinned } }));
    assert('schedule and Schedule tab, Turf sales: no page error', tab.errors.length === 0, J(tab.errors));
    await tab.ctx.close();
    await putKey(CS_KEY, SCHED);
    tab = await openTab(4, 'l1', TURF);
    await tab.page.evaluate(job => _csLoadJob(job), JOB);
    await until(() => tab.page.evaluate(() => typeof _csData !== 'undefined' && !!_csData && Array.isArray(_csData.rows)));
    cs = await tab.page.evaluate(() => ({ pm: (_csData.header || {}).pm, hidden: _csData.pmHidden === true, cos: projectsList.find(x => x.id === 'salesbrjob').bidItems[0].change_orders,
      email: _csBuildEmailReportHtml() }));
    assert('schedule, Turf level 1 (the control): the PM as stored, every change order', cs.pm === 'Pat Example' && !cs.hidden && J(cs.cos) === J(COS),
      JSON.stringify(Object.assign({}, cs, { email: undefined })));
    assert('schedule, Turf level 1 (the control): the emailed report names the PM under Project Manager',
      /Project Manager<\/div><div [^>]*>Pat Example</.test(cs.email) && !cs.email.includes('Not shown at your level'),
      (cs.email.match(/.{0,80}Project Manager.{0,200}/) || [''])[0]);
    await tab.ctx.close();

    console.log('\n[build 4, Turf level 1 (the control): the contract and invoices still sent]');
    await seed('fct_');
    tab = await openTab(4, 'l1', TURF);
    const h = await held(tab.page, 'fct_');
    assert('build 4, Turf level 1: the tab holds the contract, the retention and the invoices', h.mem && h.mem['contract-amount'] === '250000'
      && h.mem.retention === '7' && Array.isArray(h.mem.invoices) && h.mem.invoices[0].amount === '121000', J(h.mem));
    assert('build 4, Turf level 1: no page error', tab.errors.length === 0, J(tab.errors));
    await tab.ctx.close();
  } catch (err) {
    failed++;
    console.error('  ✗ threw:', err && err.stack || err);
  } finally {
    await browser.close().catch(() => {});
    server.close();
    await teardown().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
