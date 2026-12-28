#!/usr/bin/env node
'use strict';
/**
 * Two tabs on one company's CRM, in a real browser, over the real handlers
 * and a real Postgres, signed in with real tokens: the CRM's records saved
 * one change at a time (build 7, PR 5 G3), on Turf and Paving.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-crm-sync-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser;
 *      CRM_SYNC_SHOTS=<dir> also saves pictures of a clash's message and of a
 *      Replace all landing, over stand-in data)
 *
 * Before build 7 each CRM save put the tab's whole copy of the key over the
 * stored one: a colleague's contact added since the tab read was gone after
 * the next edit, a contact deleted in one tab came back from the other, two
 * touches logged at once kept one, and a CSV Replace all was refused by the
 * wipe guard every time. Each page here (tab A sales, tab B level 3, both
 * open on the CRM before either changes anything):
 *
 *   - People: A adds a contact, B edits another's title: both stored, each
 *     as operations, never a whole save;
 *   - Companies (and on Turf Schools): A changes a company's phone, B adds a
 *     school; Opportunities: A sets the status, B the stage, and on Turf
 *     both moves are in the status log; Fields (Turf): one added, one renamed;
 *     a touch logged in each tab: both kept;
 *   - the same field: A's change made first, its request slow; B's lands
 *     meanwhile; B's value stands, and A's line names the contact, the field
 *     and the list in plain words;
 *   - a delete against an edit: the contact stays deleted and the editor is
 *     told;
 *   - a CSV Append through the import dialog, and a CSV Replace all: one PUT
 *     on a fresh read, the schools kept (a colleague's school added after the
 *     page's read too), the person told it was saved;
 *   - a dropped connection: the change parked with its line, leaving asks,
 *     Sign Out asks (Cancel stays), back online it is stored;
 *   - a failed first read: the change waits with its line and no remove,
 *     and is sent once the poll's read is answered;
 *   - a build 6 tab (the page at b185ee4d): from G5 its whole save of a
 *     CRM key is refused "reload" and nothing is stored; the job index
 *     names build 8 to a sales login (who may change the CRM), so the tab
 *     shows its out-of-date line, and the save's banner does not say the
 *     change was kept (before G5 such a tab still saved CRM keys whole and
 *     showed no out-of-date line);
 *   - while a colleague saves: the poll's reads that bring nothing draw
 *     nothing (the table being read stays as it is), one read on another
 *     tab is drawn when the CRM is opened again; A's own change answered
 *     while A is still in the table shows B's value in the other boxes, so
 *     a word added there builds on it; "＋ Add…" dismissed stores nothing;
 *   - by level: sales, level 3 and admin change the CRM; a level 1 or 2 tab
 *     is refused by the endpoint in words; Kiewit has no CRM.
 *
 * The build 6 page is read from git (b185ee4d): a clone without it prints
 * SKIP and exits non-zero (a skip is not a pass). Only this test's company
 * (P5G3CRM) is written, and it is taken off.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'crm-sync-secret';
process.env.DATABASE_URL = URL_;
const CO = 'P5G3CRM';
const SHOTS = process.env.CRM_SYNC_SHOTS || '';

// ── The builds: 7 this checkout, 6 the pages at b185ee4d ────────────────
const BUILD6 = 'b185ee4d';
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
if (!fileAt(BUILD6, 'tracker.html')) {
  console.log(`SKIP: the build 6 pages (${BUILD6}) are not in this clone's history (git fetch --deepen=300, then run again)`);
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
const H = { data: require(path.join(ROOT, 'api/data/[key].js')) };

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 900) : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return false; }
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const J = v => JSON.stringify(v);

const PAGES = {
  T: { file: 'tracker.html', division: 'turf',   prefix: 'fct_',        name: 'Turf' },
  P: { file: 'paving.html',  division: 'paving', prefix: 'fct_paving_', name: 'Paving' },
  K: { file: 'kiewit-pinetree.html', division: 'kiewit', prefix: 'fct_kiewit_', name: 'Kiewit' },
};
const crmKey = (X, k) => `${PAGES[X].prefix}crm_${k}`;
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PEOPLE = {
  sales: { turf: 'sales', paving: 'sales' },
  l3: { turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3' },
  admin: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' },
  l2: { turf: 'level2', paving: 'level2', kiewit: 'level2', mansio: 'level2' },
  l1: { turf: 'level1', paving: 'level1', kiewit: 'level1', mansio: 'level1' },
};
const U = {};
async function teardown() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM deleted_records WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'CRM Sync Test', $2)`, [CO, DIVS]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = 'p5g3_' + name;
    const divs = Object.keys(roles);
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'level1', $3::jsonb) RETURNING id`,
      [username, CO, J(roles)]);
    U[name] = {
      token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }),
      user: { id: row.id, username, name: username, companyCode: CO, role: roles.turf, divisionRoles: roles, allowedDivisions: divs, isPlatformAdmin: false },
    };
  }
}
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, J(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };

// Stand-in data: invented names, round figures.
const JOB = 'p5g3job';
const school = (id, name, more) => Object.assign({ id, company_name: name, contact_type: 'High School', state: 'PA', city: 'Springfield' }, more || {});
const CRM = () => ({
  people: [
    { id: 'p1', name: 'Dana Reyes', company: 'Mill Park High', title: 'Coach', work_email: 'dana@millpark.test', city: 'Springfield' },
    { id: 'p2', name: 'Lee Ash', company: 'Elm Builders', title: '', work_email: '', city: '' },
  ],
  companies: [
    { id: 'c1', company_name: 'Elm Builders', contact_type: 'Contractor', work_phone: '555-0100' },
    school('s1', 'Mill Park High'),
  ],
  opportunities: [{ id: 'o1', name: 'Mill Park turf', company: 'Mill Park High', stage: 'Prospecting', status: 'Open', value: '500000' }],
  fields: [{ id: 'f1', company_id: 's1', company_name: 'Mill Park High', field_name: 'Main stadium' }],
  touches: [], status_log: [],
});
const LISTS = () => ({
  employees: [], equipment: [], suppliers: [], field_types: ['Soccer'], job_classes: [], infill_types: [], cost_codes: [],
  crm_contact_types: ['Coach', 'Athletic Director'], crm_org_types: ['Contractor', 'High School'], crm_field_types: [], crm_turf_products: [],
  crm_sources: [], crm_loss_reasons: [], crm_lead_contacts: [], _crm_lists_seeded: true,
});
async function seed(X) {
  const P = PAGES[X];
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
  await putKey(P.prefix + 'project_' + JOB, { id: JOB, 'project-name': 'Mill Park Field', status: 'In Progress', bidItems: [] });
  await putKey(P.prefix + 'projects_index', { ids: [JOB], _ts: 1000 });
  await putKey(P.prefix + 'lists', LISTS());
  const c = CRM();
  const keys = X === 'T' ? Object.keys(c) : ['people', 'companies', 'opportunities'];
  for (const k of keys) await putKey(crmKey(X, k), c[k]);
  if (X === 'T') await putKey('fct_crm_news', { items: [] });
}
const stored = async (X, k) => (await getKey(crmKey(X, k))) || [];
const byId = (arr, id) => (Array.isArray(arr) ? arr : []).find(x => x && x.id === id);

// ── The pages ────────────────────────────────────────────────────────────
let BASE = '';
const server = http.createServer((rq, res) => {
  const m = /^\/b([67])\/(.*)$/.exec(decodeURIComponent(rq.url.split('?')[0]));
  let body = null;
  if (m && m[1] === '6') body = fileAt(BUILD6, m[2]);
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
const IS_CRM = /^fct_(?:paving_|kiewit_|mansio_)?crm_(?:people|companies|opportunities|fields|touches|status_log)$/;
// A tab: `X` the page, `who` the person, `build` 7 (this checkout) or 6.
// tab.hold(): its CRM writes wait until released; tab.drop = n: its next n
// CRM writes fail on the way; opts.failRead: the first read of that key fails.
async function openTab(X, who, build = 7, opts = {}) {
  const P = PAGES[X];
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 }, locale: 'en-US', deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await ctx.newPage();
  const tab = { X, who, build, ctx, page, errors: [], log: [], dialogs: [], held: null, drop: 0, answer: null, failRead: opts.failRead || null };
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
      const e = { m, key, url: rq.url(), body: rq.postData() || '' };
      tab.log.push(e);
      if (m === 'GET' && tab.failRead === key) { tab.failRead = null; e.status = 500; return json({ error: 'Unavailable' }, 500); }
      if (IS_CRM.test(key) && m !== 'GET') {
        if (tab.drop > 0) { tab.drop--; e.status = 0; return route.abort('failed').catch(() => {}); }
        if (tab.held) await tab.held.promise;
      }
      const out = await viaHandler(H.data, route, { ...qy, key });
      e.status = out.status; e.answer = out.body; e.headers = out.headers;
      return;
    }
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
const crmWrites = tab => tab.log.filter(e => IS_CRM.test(e.key) && e.m !== 'GET');
const opsOf = e => { try { const b = JSON.parse(e.body); return Array.isArray(b && b.ops) ? b.ops : null; } catch { return null; } };
const lines = tab => tab.page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(l => l.textContent.replace(/×$/, '').trim()));
const clearLines = tab => tab.page.evaluate(() => document.querySelectorAll('#job-notices .job-notice').forEach(l => l.remove()));
const saveError = tab => tab.page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || {}).textContent || '' : '';
});
// What the page does every minute (_pollCrm), for one key.
const read = (tab, key) => tab.page.evaluate(k => _listReadSoon(k), key).then(() => quiet(tab));
async function openCrm(tab, panel) {
  await tab.page.evaluate(() => { const b = document.querySelector('.tab-btn[data-tab="crm"]'); if (b) b.click(); });
  await tab.page.evaluate(p => crmSwitchTab(p), panel);
  await sleep(150);
}
const cell = (tab, root, id, field) => tab.page.locator(`#crm-${root}-root [data-crm-id="${id}"][data-crm-field="${field}"]`).first();
// Typed into a box and left, as a person does.
async function typeIn(loc, value) {
  await loc.click();
  await loc.fill(value);
  await loc.press('Tab');
}
async function blur(tab) { await tab.page.evaluate(() => document.activeElement && document.activeElement.blur()); }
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
// A CSV through the page's own import dialog: `mode` append or replace.
async function importCsv(tab, type, csv, mode) {
  await tab.page.evaluate(({ type, csv }) => _crmShowUploadModal(type, new File([csv], `${type}.csv`, { type: 'text/csv' })), { type, csv });
  await tab.page.waitForSelector('#crm-upload-modal', { timeout: 10000 });
  if (mode === 'replace') await tab.page.check('#crm-upload-modal input[name="crm-import-mode"][value="replace"]');
  await tab.page.click('#crm-upload-modal .btn-green');
}

// ── Two tabs on one page's CRM ───────────────────────────────────────────
async function twoTabs(X, opts = {}) {
  const P = PAGES[X];
  const T = X === 'T';
  console.log(`\n[${P.name} (${P.file}): two tabs, sales and level 3, open on the CRM before either changes anything]`);
  await seed(X);
  const A = await openTab(X, 'sales'), B = await openTab(X, 'l3');
  assert('(control) both tabs read the CRM, and sent no CRM write of their own', crmWrites(A).length === 0 && crmWrites(B).length === 0
    && await A.page.evaluate(k => _listLoaded(k), crmKey(X, 'people')), J([crmWrites(A), crmWrites(B)].map(l => l.map(e => e.m + ' ' + e.key))));

  // People: an add and an edit.
  await openCrm(A, 'people'); await openCrm(B, 'people');
  const newId = await A.page.evaluate(() => { const had = new Set(crmPeople.map(p => p.id)); addCrmPerson(); return crmPeople.find(p => !had.has(p.id)).id; });
  await typeIn(cell(A, 'people', newId, 'name'), 'Rae Fir');
  await typeIn(cell(B, 'people', 'p2', 'title'), 'Athletic Director');
  await sleep(800); await quiet(A); await quiet(B);
  let v = await stored(X, 'people');
  assert('People: A\'s new contact and B\'s title both stored', (byId(v, newId) || {}).name === 'Rae Fir' && (byId(v, 'p2') || {}).title === 'Athletic Director'
    && (byId(v, 'p1') || {}).name === 'Dana Reyes' && v.length === 3, J(v));
  assert('  each sent as operations, never a whole save', [...crmWrites(A), ...crmWrites(B)].every(e => e.m === 'POST' && opsOf(e))
    && crmWrites(A).flatMap(opsOf).some(o => o.op === 'add') && crmWrites(B).flatMap(opsOf).every(o => o.op === 'set' && o.match === 'p2'),
    J([...crmWrites(A), ...crmWrites(B)].map(e => [e.m, e.key, opsOf(e)])));
  await blur(A); await blur(B);
  await read(A, crmKey(X, 'people')); await read(B, crmKey(X, 'people'));
  assert('  each tab shows both once it reads the CRM', await A.page.evaluate(() => crmPeople.find(p => p.id === 'p2').title === 'Athletic Director')
    && await B.page.evaluate(id => crmPeople.some(p => p.id === id && p.name === 'Rae Fir'), newId));

  // Companies (and Schools on Turf).
  await openCrm(A, 'companies');
  await typeIn(cell(A, 'companies', 'c1', 'work_phone'), '555-0101');
  let schoolId = null;
  if (T) {
    await openCrm(B, 'schools');
    schoolId = await B.page.evaluate(() => { const had = new Set(crmCompanies.map(c => c.id)); addCrmSchool(); return crmCompanies.find(c => !had.has(c.id)).id; });
    await typeIn(cell(B, 'schools', schoolId, 'company_name'), 'Oak Ridge Academy');
  } else {
    await openCrm(B, 'companies');
    schoolId = await B.page.evaluate(() => { const had = new Set(crmCompanies.map(c => c.id)); addCrmCompany(); return crmCompanies.find(c => !had.has(c.id)).id; });
    await typeIn(cell(B, 'companies', schoolId, 'company_name'), 'Oak Ridge Paving');
  }
  await sleep(800); await quiet(A); await quiet(B);
  v = await stored(X, 'companies');
  assert(`Companies: A's phone and B's new ${T ? 'school' : 'company'} both stored`, (byId(v, 'c1') || {}).work_phone === '555-0101'
    && /Oak Ridge/.test((byId(v, schoolId) || {}).company_name || '') && Boolean(byId(v, 's1')), J(v));

  // Opportunities, and on Turf the status log.
  await read(A, crmKey(X, 'opportunities')); await read(B, crmKey(X, 'opportunities'));
  await openCrm(A, 'opportunities'); await openCrm(B, 'opportunities');
  await cell(A, 'opportunities', 'o1', 'status').selectOption('Won');
  await cell(B, 'opportunities', 'o1', 'stage').selectOption('Proposal');
  await sleep(800); await quiet(A); await quiet(B);
  v = await stored(X, 'opportunities');
  assert('Opportunities: A\'s status and B\'s stage, on one opportunity, both stored', (byId(v, 'o1') || {}).status === 'Won' && (byId(v, 'o1') || {}).stage === 'Proposal', J(v));
  if (T) {
    const log = await stored(X, 'status_log');
    assert('  both moves are in the status log', log.length === 2 && log.some(e => e.field === 'Status' && e.to === 'Won') && log.some(e => e.field === 'Stage' && e.to === 'Proposal'),
      J([log, [...crmWrites(A), ...crmWrites(B)].filter(e => /status_log/.test(e.key)).map(e => [e.m, e.status, e.body.slice(0, 300), e.answer])]));

    // Fields: one added, one renamed.
    const fid = await A.page.evaluate(() => { const had = new Set(crmFields.map(f => f.id)); addCrmField('s1', 'schools'); return crmFields.find(f => !had.has(f.id)).id; });
    await A.page.evaluate(id => { crmFields.find(f => f.id === id).field_name = 'Practice field'; saveCrmFields(); }, fid);
    await B.page.evaluate(() => { crmFields.find(f => f.id === 'f1').field_name = 'Stadium field'; saveCrmFields(); });
    await sleep(800); await quiet(A); await quiet(B);
    v = await stored(X, 'fields');
    assert('Fields: A\'s new field and B\'s renamed one both stored', (byId(v, fid) || {}).field_name === 'Practice field' && (byId(v, 'f1') || {}).field_name === 'Stadium field', J(v));

    // A touch in each tab.
    for (const [tab, note] of [[A, 'Called about the turf bid'], [B, 'Sent the brochure']]) {
      await tab.page.evaluate(() => openCrmTouch('person', 'p1'));
      await tab.page.fill('#crm-touch-note', note);
      await tab.page.click('#crm-touch-overlay .btn-green');
    }
    await sleep(800); await quiet(A); await quiet(B);
    v = await stored(X, 'touches');
    assert('a touch logged in each tab: both kept', v.length === 2 && v.some(t => t.note === 'Called about the turf bid') && v.some(t => t.note === 'Sent the brochure'), J(v));
    assert('  each an add, never a remove', [...crmWrites(A), ...crmWrites(B)].filter(e => e.key === 'fct_crm_touches').every(e => (opsOf(e) || [null]).every(o => o && o.op === 'add')));
  }

  // The same field: A's change first, its request slow; B's lands meanwhile.
  await read(A, crmKey(X, 'people')); await read(B, crmKey(X, 'people'));
  await openCrm(A, 'people'); await openCrm(B, 'people');
  A.hold();
  await typeIn(cell(A, 'people', 'p1', 'work_email'), 'dana.reyes@millpark.test');
  await sleep(1500);
  await typeIn(cell(B, 'people', 'p1', 'work_email'), 'dreyes@millpark.test');
  await sleep(800); await quiet(B);
  await sleep(500);
  A.held.release();
  await sleep(300); await quiet(A);
  v = await stored(X, 'people');
  assert('the same field: B\'s value, the later change, stands', (byId(v, 'p1') || {}).work_email === 'dreyes@millpark.test', J(byId(v, 'p1')));
  let said = await lines(A);
  assert('  A is told, naming the contact, the field and the list in plain words',
    said.some(t => /The email of “Dana Reyes” on the CRM People list was changed by someone else meanwhile; your value “dana\.reyes@millpark\.test” was not saved\./.test(t)), J(said));
  await blur(A);
  await until(async () => (await cell(A, 'people', 'p1', 'work_email').inputValue().catch(() => '')) === 'dreyes@millpark.test', 4000);
  assert('  A\'s tab shows B\'s value', (await cell(A, 'people', 'p1', 'work_email').inputValue()) === 'dreyes@millpark.test');
  if (opts.shots) await shot(A, 'crm-clash-message.png');
  await clearLines(A);

  // A delete against a later edit.
  await read(A, crmKey(X, 'people')); await read(B, crmKey(X, 'people'));
  A.answer = d => d.accept();
  await A.page.evaluate(() => deleteCrmPerson('p2'));
  A.answer = null;
  await sleep(800); await quiet(A);
  await typeIn(cell(B, 'people', 'p2', 'city'), 'Springfield');
  await sleep(800); await quiet(B);
  v = await stored(X, 'people');
  said = await lines(B);
  assert('a contact deleted in A, then edited in B: it stays deleted', !byId(v, 'p2'), J(v));
  assert('  and B is told', said.some(t => /Your change to “Lee Ash” on the CRM People list was not kept: someone deleted it meanwhile\./.test(t)), J(said));
  await clearLines(B);

  // CSV Append through the import dialog.
  await blur(A); await blur(B);
  const before = (await stored(X, 'people')).length;
  await importCsv(A, 'people', 'Name,Company,Title\nAda Lin,Mill Park High,Coach\nBo Kim,Elm Builders,Owner\n', 'append');
  await sleep(800); await quiet(A);
  v = await stored(X, 'people');
  assert('a CSV Append: the file\'s contacts added beside the stored ones, as one import', v.length === before + 2 && v.some(p => p.name === 'Ada Lin') && v.some(p => p.name === 'Bo Kim')
    && crmWrites(A).filter(e => e.m === 'PUT').length === 0, J(v.map(p => p.name)));

  // CSV Replace all: a colleague's school added after A's read is kept.
  const coKey = crmKey(X, 'companies');
  if (T) {
    await B.page.evaluate(() => { crmCompanies.unshift({ id: 's9', company_name: 'River Bend High', contact_type: 'High School', state: 'PA', city: 'Riverton' }); saveCrmCompanies(); });
    await sleep(800); await quiet(B);
  }
  const putsBefore = crmWrites(A).filter(e => e.m === 'PUT').length;
  await importCsv(A, 'companies', 'Company Name,Contact Type,Work Phone\nOak Paving,Contractor,555-0200\nAsh Supply,Contractor,555-0300\n', 'replace');
  await until(async () => (await lines(A)).some(t => /was replaced with|was not saved/.test(t)), 15000);
  await quiet(A);
  v = await stored(X, 'companies');
  const puts = crmWrites(A).filter(e => e.m === 'PUT').slice(putsBefore);
  const names = v.map(c => c.company_name).sort();
  assert(`a CSV Replace all: the companies are the file's${T ? ', and every school stays (the colleague\'s added after this tab\'s read too)' : ''}`,
    T ? J(names) === J(['Ash Supply', 'Mill Park High', 'Oak Paving', 'Oak Ridge Academy', 'River Bend High'])
      : J(names) === J(['Ash Supply', 'Oak Paving']), J(names));
  assert('  one PUT, on the version just read, with force, answered 200 (the wipe guard does not refuse it)', puts.length === 1 && puts[0].status === 200
    && /\?(?:.*&)?versions=1/.test(puts[0].url) && /force=1/.test(puts[0].url) && Boolean(JSON.parse(puts[0].body).baseVersion), J(puts.map(e => [e.status, e.url, e.answer])));
  said = await lines(A);
  assert('  the person is told it was saved', said.some(t => new RegExp(`The CRM Companies${T ? ' and Schools' : ''} list was replaced with the 2 companies from the file, and saved\\.`).test(t)), J(said));
  assert('  the page shows what was written', J(await A.page.evaluate(() => crmCompanies.map(c => c.company_name).sort())) === J(names));
  if (opts.shots) { await openCrm(A, 'companies'); await shot(A, 'crm-replace-all-saved.png'); }
  await clearLines(A);

  // A dropped connection: parked, the leave prompt, Sign Out, back online.
  await read(A, crmKey(X, 'people'));
  await openCrm(A, 'people');
  A.drop = 4;
  await typeIn(cell(A, 'people', 'p1', 'city'), 'Riverton');
  await until(async () => (await lines(A)).some(t => /not saved yet/.test(t)), 10000);
  said = await lines(A);
  assert('a dropped connection: sent four times, then parked with its line', A.drop === 0
    && said.some(t => /Your change to the CRM People list is not saved yet: someone else kept saving the list, or the connection failed\. It is kept on this page and tried again every minute\./.test(t)), J(said));
  assert('  nothing stored yet, and the tab still shows the change', (byId(await stored(X, 'people'), 'p1') || {}).city === 'Springfield'
    && (await cell(A, 'people', 'p1', 'city').inputValue()) === 'Riverton');
  let asked = null;
  A.answer = d => { asked = d.type(); return d.dismiss(); };
  await A.page.close({ runBeforeUnload: true });
  await until(() => asked !== null, 4000);
  assert('  leaving asks first (Stay keeps the page)', asked === 'beforeunload' && !A.page.isClosed(), J([asked, A.page.isClosed()]));
  // A page that closed without asking (the code before build 7): what
  // follows is checked on a page that is not there, so each check fails.
  if (A.page.isClosed()) {
    assert('  Sign Out asks first, naming the list; Cancel stays signed in', false, 'the page closed without asking');
    assert('  back online it is sent again and stored, and the line goes', false, 'the page closed without asking');
    assert('no whole save of a CRM key from either tab but the Replace all, no save banner, no page error', false, 'the page closed without asking');
    await A.ctx.close(); await B.ctx.close();
    return;
  }
  asked = null;
  A.answer = d => { asked = d.message(); return d.dismiss(); };
  await A.page.evaluate(() => _jobSignOut());
  await until(() => asked !== null, 4000);
  assert('  Sign Out asks first, naming the list; Cancel stays signed in', /^The CRM People list has a change that is not saved yet\. Sign out anyway and lose it\?$/.test(asked || '')
    && await A.page.evaluate(() => !!localStorage.getItem('fct_token')), J([asked]));
  A.answer = null;
  await A.page.evaluate(() => window.dispatchEvent(new Event('online')));
  await sleep(300); await quiet(A);
  v = await stored(X, 'people');
  assert('  back online it is sent again and stored, and the line goes', (byId(v, 'p1') || {}).city === 'Riverton'
    && !(await lines(A)).some(t => /not saved yet/.test(t)), J([byId(v, 'p1'), await lines(A)]));

  const whole = [...crmWrites(A), ...crmWrites(B)].filter(e => e.m === 'PUT' && e.key !== coKey);
  assert('no whole save of a CRM key from either tab but the Replace all, no save banner, no page error', whole.length === 0
    && (await saveError(A)) === '' && (await saveError(B)) === '' && A.errors.length === 0 && B.errors.length === 0,
    J([whole.map(e => e.key), await saveError(A), await saveError(B), A.errors, B.errors]));
  await A.ctx.close(); await B.ctx.close();
}

// ── A failed first read ──────────────────────────────────────────────────
async function failedRead(X) {
  const P = PAGES[X];
  console.log(`\n[${P.name}: the first read of the CRM's people fails]`);
  await seed(X);
  const key = crmKey(X, 'people');
  const C = await openTab(X, 'admin', 7, { failRead: key });
  assert('(control) the read failed, and the page took nothing as an empty list', !(await C.page.evaluate(k => _listLoaded(k), key))
    && (await C.page.evaluate(() => crmPeople.length)) === 0);
  await openCrm(C, 'people');
  const id = await C.page.evaluate(() => { const had = new Set(crmPeople.map(p => p.id)); addCrmPerson(); return crmPeople.find(p => !had.has(p.id)).id; });
  await typeIn(cell(C, 'people', id, 'name'), 'Nia Ray');
  await sleep(1000); await quiet(C);
  const said = await lines(C);
  assert('a contact added: nothing sent, no remove, and the line says it waits for the list to load', crmWrites(C).length === 0
    && said.some(t => /Your change to the CRM People list is not saved yet: the list has not loaded from the server\. It is sent once the list loads\./.test(t)), J(said));
  assert('  the leave prompt counts it', J(await C.page.evaluate(() => _jobUnsavedNames())) === J(['the CRM People list']));
  await blur(C);
  await read(C, key);
  await sleep(800); await quiet(C);
  const v = await stored(X, 'people');
  assert('the poll\'s read answered: the add is sent and lands beside the stored contacts', v.length === 3 && v.some(p => p.name === 'Nia Ray') && Boolean(byId(v, 'p1'))
    && crmWrites(C).every(e => e.m === 'POST' && (opsOf(e) || [null]).every(o => o && o.op === 'add')), J(v));
  assert('  the line goes, nothing left to save, no page error', !(await lines(C)).some(t => /not loaded/.test(t))
    && J(await C.page.evaluate(() => _jobUnsavedNames())) === '[]' && C.errors.length === 0, J([await lines(C), C.errors]));
  await C.ctx.close();
}

// ── A build-6 tab ────────────────────────────────────────────────────────
// G5 changed these checks: such a tab saved CRM keys whole and showed no
// out-of-date line. From G5 a list is saved whole only by a page of build 8
// (owner, 2026-12-19: "This page is out of date, so the change was not
// saved"), and the job index tells a login that may change the CRM so.
async function build6(X) {
  const P = PAGES[X];
  console.log(`\n[${P.name}: a build-6 tab (${BUILD6}): its whole save of a CRM key is refused, and it is told to reload (G5)]`);
  await seed(X);
  const T6 = await openTab(X, 'sales', 6);
  assert('(control) the tab is build 6', await T6.page.evaluate(() => FCT_PAGE_REV) === '6');
  await openCrm(T6, 'people');
  await typeIn(cell(T6, 'people', 'p1', 'title'), 'Head Coach');
  await sleep(800); await quiet(T6);
  const v = await stored(X, 'people');
  const puts = crmWrites(T6).filter(e => e.m === 'PUT');
  assert('a title changed: the whole key sent and refused (409), nothing stored', puts.length >= 1 && puts.every(e => e.status === 409 && e.key === crmKey(X, 'people'))
    && (byId(v, 'p1') || {}).title === 'Coach' && v.length === 2, J([puts.map(e => [e.status, e.key]), v]));
  const revs = T6.log.filter(e => e.key === P.prefix + 'projects_index' && e.m === 'GET' && e.headers).map(e => e.headers['x-fct-min-page-rev']);
  assert('the job index names build 8 to this sales login (who may change the CRM)', revs.length >= 1 && revs.every(r => r === '8'), J(revs));
  const said = await lines(T6);
  const banner = await saveError(T6);
  assert('  the out-of-date line shows, and the save\'s banner says reload, not that the change was kept',
    said.some(t => /This page is out of date\. Reload the page/.test(t)) && /out of date, so the change was not saved/.test(banner)
      && !/kept/i.test(banner) && T6.errors.length === 0, J([said, banner, T6.errors]));
  await T6.ctx.close();
}

// ── While a colleague saves (after G3's review) ──────────────────────────
async function whileSaving(X) {
  const P = PAGES[X];
  console.log(`\n[${P.name}: the CRM's tables while another tab saves]`);
  await seed(X);
  const A = await openTab(X, 'l3'), B = await openTab(X, 'admin');
  const keys = (X === 'T' ? ['people', 'companies', 'opportunities', 'fields', 'touches', 'status_log'] : ['people', 'companies', 'opportunities']).map(k => crmKey(X, k));
  await openCrm(A, 'people'); await openCrm(B, 'people');
  // A row of A's People table marked: drawn again, the mark is gone.
  const mark = () => A.page.evaluate(() => { const r = document.querySelector('#crm-people-root tbody tr'); if (r) r.__mark = 1; return Boolean(r); });
  const marked = () => A.page.evaluate(() => { const r = document.querySelector('#crm-people-root tbody tr'); return Boolean(r && r.__mark); });
  assert('(control) A\'s People table is drawn', await mark());
  for (const k of keys) await read(A, k);
  assert('the poll\'s reads finding every CRM list as it was draw nothing again: the table being read stays as it is', await marked());
  await A.page.evaluate(() => {
    const b = [...document.querySelectorAll('.tab-btn[data-tab]')].find(x => x.dataset.tab !== 'crm' && getComputedStyle(x).display !== 'none');
    b.click();
  });
  await sleep(300);
  await B.page.evaluate(() => { crmPeople.find(p => p.id === 'p1').title = 'Head Coach'; saveCrmPeople(); });
  await sleep(800); await quiet(B);
  await read(A, crmKey(X, 'people'));
  assert('A on another tab, a colleague\'s title read: taken, the CRM\'s table not drawn behind that tab', await A.page.evaluate(() => crmPeople.find(p => p.id === 'p1').title) === 'Head Coach'
    && await marked());
  await A.page.evaluate(() => document.querySelector('.tab-btn[data-tab="crm"]').click());
  await sleep(400);
  assert('  the CRM opened again: drawn, with the colleague\'s title', !(await marked()) && (await cell(A, 'people', 'p1', 'title').inputValue()) === 'Head Coach');

  // A's own change answered while A is still in the table: the answer brings
  // B's city; the city box shows it, and a word added to it builds on it.
  await B.page.evaluate(() => { crmPeople.find(p => p.id === 'p1').city = 'Riverton'; saveCrmPeople(); });
  await sleep(800); await quiet(B);
  assert('(control) B\'s city is stored, and A has not read it', (byId(await stored(X, 'people'), 'p1') || {}).city === 'Riverton'
    && (await cell(A, 'people', 'p1', 'city').inputValue()) === 'Springfield');
  const title = cell(A, 'people', 'p1', 'title');
  await title.click(); await title.fill('Coach and AD'); await title.press('Tab');
  await sleep(900); await quiet(A);
  const inTable = await A.page.evaluate(() => Boolean(document.activeElement && document.activeElement.closest('#crm-people-root')));
  assert('(control) A\'s title is stored, and A is still in the table', (byId(await stored(X, 'people'), 'p1') || {}).title === 'Coach and AD' && inTable);
  assert('while A is in the table, its other boxes show what its answer brought: the city box says B\'s "Riverton"',
    (await cell(A, 'people', 'p1', 'city').inputValue()) === 'Riverton', await cell(A, 'people', 'p1', 'city').inputValue());
  const city = cell(A, 'people', 'p1', 'city');
  await city.click(); await city.press('End'); await A.page.keyboard.type(' North'); await city.press('Tab');
  await sleep(900); await quiet(A);
  let v = byId(await stored(X, 'people'), 'p1') || {};
  assert('  " North" added to that box: "Riverton North" stored (not the old "Springfield North")', v.city === 'Riverton North', J(v));
  await blur(A);

  if (X === 'T') {
    // "＋ Add…" picked, its question dismissed.
    await read(A, crmKey(X, 'people'));
    const before = byId(await stored(X, 'people'), 'p1');
    const writes = crmWrites(A).length;
    A.dialogs.length = 0;
    await cell(A, 'people', 'p1', 'contact_type').selectOption('__crm_add__');
    await sleep(900); await quiet(A);
    const after = byId(await stored(X, 'people'), 'p1');
    assert('"＋ Add…" picked on a contact and its question dismissed: nothing stored or sent, the pick back where it was', A.dialogs.some(d => d.type === 'prompt')
      && J(after) === J(before) && crmWrites(A).length === writes && (await A.page.evaluate(() => crmPeople.find(p => p.id === 'p1').contact_type || '')) === ''
      && (await cell(A, 'people', 'p1', 'contact_type').inputValue()) === '', J([after, A.dialogs, crmWrites(A).slice(writes).map(e => e.body.slice(0, 200))]));
  }
  assert('no page error in either tab', A.errors.length === 0 && B.errors.length === 0, J([A.errors, B.errors]));
  await A.ctx.close(); await B.ctx.close();
}

// ── By level ─────────────────────────────────────────────────────────────
async function levels() {
  console.log('\n[Levels: who may change the CRM, through the endpoint]');
  await seed('T');
  const tryOp = (tab, key) => tab.page.evaluate(k => apiListOps(k, 'lvl.' + Math.random().toString(36).slice(2), [{ op: 'set', list: '', match: 'p1', fields: { title: 'Tried' }, expect: {} }]), key);
  for (const who of ['sales', 'l3', 'admin']) {
    const T = await openTab('T', who);
    const ans = await tryOp(T, 'fct_crm_people');
    assert(`Turf ${who === 'l3' ? 'level 3' : who}: a CRM change is taken`, ans.ok === true && ans.status === 200, J(ans));
    await T.ctx.close();
  }
  for (const who of ['l1', 'l2']) {
    const T = await openTab('T', who);
    const tabs = await T.page.evaluate(() => { const b = document.querySelector('.tab-btn[data-tab="crm"]'); return b ? getComputedStyle(b).display : 'none'; });
    const ans = await tryOp(T, 'fct_crm_people');
    assert(`Turf ${who === 'l1' ? 'level 1' : 'level 2'}: no CRM tab, and the endpoint refuses a CRM change in words`, tabs === 'none' && ans.status === 403
      && ans.detail === 'The CRM is changed by sales, level 3 and admin only, so this was not saved.', J([tabs, ans]));
    assert('  and the page sent no CRM write of its own', crmWrites(T).filter(e => !/^lvl\./.test((JSON.parse(e.body || '{}').rid) || '')).length === 0);
    await T.ctx.close();
  }
  await seed('P');
  const PL2 = await openTab('P', 'l2');
  const pans = await tryOp(PL2, 'fct_paving_crm_people');
  assert('Paving level 2: refused', pans.status === 403, J(pans));
  await PL2.ctx.close();
  await seed('K');
  const K = await openTab('K', 'admin');
  const kans = await tryOp(K, 'fct_kiewit_crm_people');
  assert('Kiewit admin: "This division has no CRM."', kans.status === 403 && kans.detail === 'This division has no CRM.', J(kans));
  assert('  the Kiewit page is build 11 too (G4 raised it to 8, PR 6 G3 to 9, PR 6 G5 to 10, PR 6 G7 to 11), with no CRM tab', await K.page.evaluate(() => FCT_PAGE_REV) === '11'
    && await K.page.evaluate(() => { const b = document.querySelector('.tab-btn[data-tab="crm"]'); return !b || getComputedStyle(b).display === 'none'; }));
  await K.ctx.close();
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
    await step(failedRead, 'T');
    await step(build6, 'T');
    await step(twoTabs, 'P');
    await step(failedRead, 'P');
    await step(build6, 'P');
    await step(whileSaving, 'T');
    await step(whileSaving, 'P');
    await step(levels);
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
