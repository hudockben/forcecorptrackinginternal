#!/usr/bin/env node
'use strict';
/**
 * Two tabs on one company, in a real browser, over the real handlers and a
 * real Postgres, signed in with real tokens: the construction-schedule
 * templates, the Scale of Economy entries and the Scale of Economy units
 * saved one change at a time (build 8, PR 5 G4), on Turf, Paving and Kiewit
 * Pinetree.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-templates-scale-sync-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser;
 *      G4_SHOTS=<dir> also saves pictures of a template menu showing another
 *      tab's template and of a unit clash line, over stand-in data)
 *
 * Before build 8 each of these saves put the tab's whole copy over the stored
 * one: a template saved in one tab was gone after the next save in another,
 * an entry sent from one tab took away the one sent from another, and a unit
 * set in one tab put back every unit another tab had changed. Here, on each
 * page (tab A level 3, tab B another level that may make the change):
 *
 *   - templates (Turf, Kiewit): one saved in A is one add, and B's menu shows
 *     it when B opens the menu; two saved at once both stand; one applied
 *     still saves the schedule the way PR 4 does; one deleted is one remove;
 *     one applied from a menu that still lists it after a colleague deleted
 *     it is not applied, and the person is told;
 *   - a failed template read: the menu says the templates could not be read
 *     (never "no templates"), a template saved then waits with its line and
 *     sends no remove, and is sent once a read answers;
 *   - Scale of Economy entries sent from two tabs at once: both stored; the
 *     poll's read while one is on its way keeps it; a manual delete is one
 *     remove;
 *   - units on different keys: both stored, each a set of its own key, the
 *     job's bid units following only after the set has landed (no job saved
 *     while it is held on its way, the same unit committed again meanwhile
 *     sending nothing); on the same key: the later change stands (rule 8),
 *     the earlier one's tab is told in words naming the unit, and saves no
 *     job;
 *   - a unit committed as the tab shows it, someone else having changed it
 *     since: nothing sent, a read shows the other unit, no job rewritten,
 *     the person told; a clear whose answers were lost, someone setting the
 *     unit before the retry: the receipt's answer read again, no job
 *     cleared, the person told; a set held back while someone changes the
 *     job's bid unit: that later change stands on the job, and the person
 *     is told;
 *   - a template applied, or saved, on one job while another is opened
 *     before the templates are read: neither job's tasks change, the
 *     person is told, and the template saved holds the first job's tasks;
 *   - a build 7 tab (the page at c43df079) and a build 6 tab (b185ee4d):
 *     from G5 their whole saves of the templates and the Scale of Economy
 *     entries are refused "reload" and nothing is stored; their unit set,
 *     one unit off the stored map, is taken, with the job's bid unit (owner
 *     2026-12-20, (A'')); the job index names build 8 to their level 3, so
 *     they show the out-of-date line (before G5 they saved all three whole
 *     with no out-of-date line);
 *   - by level, through the endpoint.
 *
 * The old pages are read from git: a clone without them prints SKIP and
 * exits non-zero (a skip is not a pass). Only this test's company (P5G4TPL)
 * is written, and it is taken off.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'g4-sync-secret';
process.env.DATABASE_URL = URL_;
const CO = 'P5G4TPL';
const SHOTS = process.env.G4_SHOTS || '';

// ── The builds: 8 this checkout, 7 the pages at c43df079, 6 at b185ee4d ──
const OLD = { 7: 'c43df079', 6: 'b185ee4d' };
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
for (const [b, sha] of Object.entries(OLD)) {
  if (!fileAt(sha, 'tracker.html')) {
    console.log(`SKIP: the build ${b} pages (${sha}) are not in this clone's history (git fetch --deepen=300, then run again)`);
    process.exit(1);
  }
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
const H = { data: require(path.join(ROOT, 'api/data/[key].js')), bid: require(path.join(ROOT, 'api/bid-items.js')) };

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
  T: { file: 'tracker.html', division: 'turf',   prefix: 'fct_',        name: 'Turf',   templates: true },
  P: { file: 'paving.html',  division: 'paving', prefix: 'fct_paving_', name: 'Paving', templates: false },
  K: { file: 'kiewit-pinetree.html', division: 'kiewit', prefix: 'fct_kiewit_', name: 'Kiewit Pinetree', templates: true },
};
// The keys of a page: Paving has no construction schedule.
const KEY = {
  tpl:   X => PAGES[X].prefix + 'conschedule_templates',
  scale: X => PAGES[X].prefix + 'scale_manual',
  units: X => PAGES[X].prefix + 'soe_units',
  sched: X => PAGES[X].prefix + 'conschedule_' + JOB,
  job:   X => PAGES[X].prefix + 'project_' + JOB,
};
const IS_LIST = /^fct_(?:paving_|kiewit_|mansio_)?(?:conschedule_templates|scale_manual|soe_units)$/;
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PEOPLE = {
  sales: { turf: 'sales', paving: 'sales' },
  l3: { turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3' },
  admin: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' },
  l2: { turf: 'level2', paving: 'level2', kiewit: 'level2', mansio: 'level2' },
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
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Template Scale Sync Test', $2)`, [CO, DIVS]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = 'p5g4_' + name;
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
const JOB = 'p5g4job';
const task = (id, description, duration) => ({ id, kind: 'task', status: 'Not Yet Started', priority: 'High', start: '', end: '', duration: String(duration),
  sched: '', schedRef: '', offField: false, code: '', subcode: '', description, deliverable: '', pct: 0 });
const tplTask = (description, duration) => ({ kind: 'task', status: 'Not Yet Started', priority: 'High', start: '', end: '', duration: String(duration),
  sched: '', tid: '', schedRef: '', offField: false, code: '', subcode: '', description, deliverable: '', pct: 0 });
const entry = (id, label, cc, sc, qty, cost) => ({ id, label, cost_code: cc, sub_code: sc, run_qty: qty, total_cost: cost, labor_hrs: 40, equip_hrs: 10,
  bid_qty: qty, bid_unit_cost: cost / qty, created_at: '2026-11-02' });
const LISTS = () => ({ employees: [], equipment: [], suppliers: [], field_types: ['Soccer'], job_classes: [], infill_types: [], cost_codes: [] });
async function seed(X) {
  const P = PAGES[X];
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
  await putKey(KEY.job(X), { id: JOB, 'project-name': 'Stand-in Field', status: 'In Progress', bidItems: [
    { id: 'b1', cost_code: '100', sub_code: '01', description: 'Base stone', unit: 'SF', quantity: '1000', unit_cost: '5' },
    { id: 'b2', cost_code: '200', sub_code: '02', description: 'Edge curb', unit: 'LF', quantity: '400', unit_cost: '12' },
  ] });
  await putKey(P.prefix + 'projects_index', { ids: [JOB], _ts: 1000 });
  await putKey(P.prefix + 'lists', LISTS());
  if (P.templates) {
    await putKey(KEY.tpl(X), [{ id: 't0', name: 'Base field', rows: [tplTask('Mobilize', 2), tplTask('Lay base', 6)] }]);
    await putKey(KEY.sched(X), { header: { heading: '', projectTitle: 'Stand-in Field', pm: '', company: '', date: '' }, rows: [task('r1', 'Excavate', 5)] });
  }
  await putKey(KEY.scale(X), [entry('e1', 'Elm lot', '100', '01', 1000, 5000), entry('e2', 'Oak lot', '200', '02', 400, 4800)]);
  await putKey(KEY.units(X), { '100||01': 'SF' });
}
const names = list => (Array.isArray(list) ? list : []).map(t => t && (t.name || t.label)).sort();
const storedJobUnits = async X => {
  const p = (await getKey(KEY.job(X))) || {};
  return Object.fromEntries((p.bidItems || []).map(b => [b.cost_code + '||' + b.sub_code, b.unit || '']));
};

// ── The pages ────────────────────────────────────────────────────────────
let BASE = '';
const server = http.createServer((rq, res) => {
  const m = /^\/b([678])\/(.*)$/.exec(decodeURIComponent(rq.url.split('?')[0]));
  let body = null;
  if (m && OLD[m[1]]) body = fileAt(OLD[m[1]], m[2]);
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
// A tab: `X` the page, `who` the person, `build` 8 (this checkout), 7 or 6.
// tab.hold(): its template, entry and unit writes wait until released;
// opts.failReads: { key: n }, the next n reads of that key fail;
// tab.holdGet: { key: defer() }, its reads of that key wait until released;
// tab.hook(e, route, query): sees each request first, 'handled' if it
// answered it itself.
async function openTab(X, who, build = 8, opts = {}) {
  const P = PAGES[X];
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 }, locale: 'en-US', deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await ctx.newPage();
  const tab = { X, who, build, ctx, page, errors: [], log: [], dialogs: [], held: null, answer: null, failReads: Object.assign({}, opts.failReads || {}) };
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
      const e = { m, key, url: rq.url(), body: rq.postData() || '', at: Date.now() };
      tab.log.push(e);
      if (m === 'GET' && tab.failReads[key] > 0) { tab.failReads[key]--; e.status = 500; e.doneAt = Date.now(); return json({ error: 'Unavailable' }, 500); }
      if (m === 'GET' && tab.holdGet && tab.holdGet[key]) await tab.holdGet[key].promise;
      if (tab.hook) { const r = await tab.hook(e, route, { ...qy, key }); if (r === 'handled') return; }
      if (IS_LIST.test(key) && m !== 'GET' && tab.held) await tab.held.promise;
      const out = await viaHandler(H.data, route, { ...qy, key });
      e.status = out.status; e.answer = out.body; e.headers = out.headers; e.doneAt = Date.now();
      return;
    }
    // A job's one bid line saved alone (PR 4): logged under the job's key.
    if (p === '/api/bid-items') {
      const e = { m, key: qy.projectKey || 'bid-items', line: true, url: rq.url(), body: rq.postData() || '', at: Date.now() };
      tab.log.push(e);
      const out = await viaHandler(H.bid, route, qy);
      e.status = out.status; e.answer = out.body; e.headers = out.headers; e.doneAt = Date.now();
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
const writesOf = (tab, key) => tab.log.filter(e => e.key === key && e.m !== 'GET');
const readsOf = (tab, key) => tab.log.filter(e => e.key === key && e.m === 'GET');
const opsOf = e => { try { const b = JSON.parse(e.body); return Array.isArray(b && b.ops) ? b.ops : null; } catch { return null; } };
const allOps = (tab, key) => writesOf(tab, key).flatMap(e => opsOf(e) || [{ op: 'WHOLE:' + e.m }]);
const defer = () => { let release; const promise = new Promise(r => { release = r; }); return { promise, release }; };
// A request given to its handler, its answer never reaching the page.
const handlerOnly = (route, query) => viaHandler(H.data, { request: () => route.request(), fulfill: async () => {} }, query);
// What the page's minute retry timer does.
const retryTick = tab => tab.page.evaluate(() => _listRetryTick());
const ofKey = (tab, key) => writesOf(tab, key).map(e => [e.m, e.status, (opsOf(e) || []).map(o => o.op + ':' + (o.match || '')).join(','),
  e.answer && e.answer.replayed ? 'replayed' : '', e.answer && Array.isArray(e.answer.results) ? e.answer.results.map(r => r.status).join(',') : '']);
const lines = tab => tab.page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(l => l.textContent.replace(/×$/, '').trim().replace(/^⚠\s*/, '')));
const saveError = tab => tab.page.evaluate(() => {
  const b = document.getElementById('save-error-banner');
  return b && b.style.display !== 'none' ? (document.getElementById('save-error-msg') || {}).textContent || '' : '';
});
// What the page's minute poll does for one key (_pollSoe, for the Scale keys).
const read = (tab, key) => tab.page.evaluate(k => _listReadSoon(k), key).then(() => quiet(tab));
async function banner(tab) {
  await tab.page.evaluate(() => {
    if (document.getElementById('preview-stand-in')) return;
    const b = document.createElement('div');
    b.id = 'preview-stand-in';
    b.textContent = 'PREVIEW — STAND-IN DATA, NOT DATAWATCH';
    b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:10001;background:#dc2626;color:#fff;font:700 15px/1.2 system-ui,sans-serif;'
      + 'letter-spacing:0.06em;text-align:center;padding:9px 0';
    document.body.appendChild(b);
  });
}
async function shot(tab, file) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await banner(tab);
  await tab.page.screenshot({ path: path.join(SHOTS, file) });
  await tab.page.evaluate(() => document.querySelectorAll('#preview-stand-in, .g4-shot-label').forEach(b => b.remove()));
}

// ── The schedule and its template menus ──────────────────────────────────
async function openSchedule(tab) {
  await tab.page.evaluate(() => schedulesSwitchTab('construction'));
  await tab.page.evaluate(id => _csLoadJob(id), JOB);
  await tab.page.waitForSelector('button[onclick*="_csSaveAsTemplate"]', { timeout: 15000 });
  await sleep(300); await quiet(tab);
}
const menu = (tab, id = 'cs-tmpl-apply') => tab.page.$$eval(`#${id} option`, os => os.map(o => ({ v: o.value, t: o.textContent, off: o.disabled })));
const menuNames = async (tab, id) => (await menu(tab, id)).filter(o => o.v).map(o => o.t).sort();
const tplId = async (tab, name, id) => ((await menu(tab, id)).find(o => o.t === name) || {}).v;
// A template menu pressed, as a person opens it (the native list itself is
// not drawn in a headless browser).
async function pressMenu(tab, id = 'cs-tmpl-apply') {
  await tab.page.locator('#' + id).dispatchEvent('mousedown');
  await sleep(300); await quiet(tab);
}
async function saveAsTemplate(tab, name) {
  tab.answer = d => (d.type() === 'prompt' ? d.accept(name) : d.accept());
  await tab.page.click('button[onclick*="_csSaveAsTemplate"]');
}

// ── The Scale of Economy ─────────────────────────────────────────────────
async function openScale(tab) {
  await tab.page.evaluate(() => analyticsSwitchTab('scale'));
  await sleep(300); await quiet(tab);
}
const entries = tab => tab.page.evaluate(() => scaleManualEntries.map(e => e.label).sort());
// An entry sent from Cost Tracking's "send to Scale of Economy" pop-up.
async function sendEntry(tab, label, cc, sc) {
  await tab.page.evaluate(({ label, cc, sc }) => {
    const btn = document.createElement('button');
    btn.id = 'g4-send-src'; btn.textContent = 'send'; btn.style.cssText = 'position:fixed;top:120px;left:20px';
    document.body.appendChild(btn);
    _soeSendFromCT(btn, cc, sc, 500, 3000, 30, 8, 500, 6);
    document.getElementById('soe-send-label').value = label;
  }, { label, cc, sc });
  await tab.page.locator('#soe-send-pop button', { hasText: 'Send' }).click();
  await tab.page.evaluate(() => { const b = document.getElementById('g4-send-src'); if (b) b.remove(); });
}
const unitCell = (tab, cc, sc) => tab.page.locator(`#scale-content span[onclick*="_soeEditUnit('${cc}','${sc}'"]`).first();
// A unit typed into its cell and Enter pressed ('' clears it).
async function setUnit(tab, cc, sc, value) {
  await unitCell(tab, cc, sc).click();
  if (value) await tab.page.keyboard.type(value);
  else await tab.page.keyboard.press('Backspace');
  await tab.page.keyboard.press('Enter');
}
const shownUnit = (tab, cc, sc) => unitCell(tab, cc, sc).textContent().then(t => t.trim()).catch(() => '?');

// ── Templates from two tabs ──────────────────────────────────────────────
async function templates(X, opts = {}) {
  const P = PAGES[X], key = KEY.tpl(X);
  console.log(`\n[${P.name}: construction templates from two tabs]`);
  await seed(X);
  const otherLevel = X === 'T' ? 'sales' : 'l2';
  const A = await openTab(X, 'l3'), B = await openTab(X, otherLevel);
  await openSchedule(A); await openSchedule(B);
  assert('(control) both tabs\' menus list the stored template', J(await menuNames(A)) === J(['Base field']) && J(await menuNames(B)) === J(['Base field']));

  await saveAsTemplate(A, 'Spring field');
  await sleep(800); await quiet(A);
  assert('A saves "Spring field": stored beside the other, as one add (no whole save, no remove)', J(names(await getKey(key))) === J(['Base field', 'Spring field'])
    && J(allOps(A, key).map(o => o.op)) === J(['add']), J([await getKey(key), allOps(A, key)]));
  assert('  A\'s menus show it at once', (await menuNames(A)).includes('Spring field') && (await menuNames(A, 'cs-tmpl-delete')).includes('Spring field'));
  assert('(control) B has not read since: its menu does not list it yet', !(await menuNames(B)).includes('Spring field'));
  const before = readsOf(B, key).length;
  await pressMenu(B);
  assert('B opens the Apply menu: the templates are read again, and "Spring field" is in it', readsOf(B, key).length === before + 1
    && J(await menuNames(B)) === J(['Base field', 'Spring field']), J(await menu(B)));
  if (opts.shots && SHOTS) {
    // The native list is not drawn headless: the menu is shown opened, as a list.
    await B.page.evaluate(() => {
      const s = document.getElementById('cs-tmpl-apply');
      s.size = s.options.length; s.style.maxWidth = 'none'; s.style.height = 'auto'; s.style.position = 'relative'; s.style.zIndex = '20';
      s.scrollIntoView({ block: 'center' });
      const r = s.getBoundingClientRect();
      const l = document.createElement('div');
      l.className = 'g4-shot-label';
      l.textContent = 'Tab B (sales): the Apply template menu as it opens, read again. “Spring field” was saved a moment ago in tab A (level 3).';
      l.style.cssText = `position:fixed;left:${Math.max(8, r.left - 330)}px;top:${r.bottom + 10}px;width:520px;z-index:10002;background:#0f172a;color:#e2e8f0;`
        + 'border:2px solid #22c55e;border-radius:8px;padding:10px 12px;font:600 13px/1.4 system-ui,sans-serif';
      document.body.appendChild(l);
    });
    await shot(B, 'g4-template-menu-other-tab.png');
    await B.page.evaluate(() => { const s = document.getElementById('cs-tmpl-apply'); s.removeAttribute('size'); s.style.position = ''; s.style.zIndex = ''; s.style.height = ''; s.style.maxWidth = '170px'; });
  }

  // Two saved at once: A's on its way while B's lands.
  A.hold();
  await saveAsTemplate(A, 'Summer field');
  await until(async () => writesOf(A, key).some(e => e.status === undefined), 5000);
  await saveAsTemplate(B, 'Autumn field');
  await sleep(800); await quiet(B);
  A.held.release();
  await sleep(800); await quiet(A);
  assert('two saved at once ("Summer field" in A, held; "Autumn field" in B): both stand, beside the others', J(names(await getKey(key))) === J(['Autumn field', 'Base field', 'Spring field', 'Summer field']),
    J(names(await getKey(key))));
  assert('  each tab sent adds only, never a remove or a whole save', allOps(A, key).every(o => o.op === 'add') && allOps(B, key).every(o => o.op === 'add'),
    J([allOps(A, key), allOps(B, key)]));
  await pressMenu(A); await pressMenu(B);
  assert('  both menus, opened, list all four', J(await menuNames(A)) === J(names(await getKey(key))) && J(await menuNames(B)) === J(names(await getKey(key))));

  // Applied: PR 4's schedule save, the templates untouched.
  const writesBefore = writesOf(B, key).length;
  B.answer = d => d.accept();
  await B.page.selectOption('#cs-tmpl-apply', await tplId(B, 'Base field'));
  await sleep(1200); await quiet(B);
  const sched = (await getKey(KEY.sched(X))) || {};
  assert('B applies "Base field" (confirming the replace): the schedule saved with its tasks', J((sched.rows || []).map(r => r.description)) === J(['Mobilize', 'Lay base'])
    && B.dialogs.some(d => d.type === 'confirm' && /Replace the current task list with template “Base field”/.test(d.message)), J([sched.rows, B.dialogs]));
  assert('  applying sends nothing to the templates', writesOf(B, key).length === writesBefore);

  // Deleted in A.
  A.answer = d => d.accept();
  const autumn = await tplId(A, 'Autumn field', 'cs-tmpl-delete');
  const aOps = allOps(A, key).length;
  await A.page.selectOption('#cs-tmpl-delete', autumn);
  await sleep(1000); await quiet(A);
  assert('A deletes "Autumn field": gone, the other three stay, as one remove', J(names(await getKey(key))) === J(['Base field', 'Spring field', 'Summer field'])
    && J(allOps(A, key).slice(aOps).map(o => o.op)) === J(['remove']), J([names(await getKey(key)), allOps(A, key).slice(aOps)]));
  assert('  and A\'s menus no longer list it', !(await menuNames(A)).includes('Autumn field') && !(await menuNames(A, 'cs-tmpl-delete')).includes('Autumn field'));

  // B picks it from a menu that still lists it.
  assert('(control) B\'s menu still lists "Autumn field" (B has not read since)', (await menuNames(B)).includes('Autumn field'));
  const schedWrites = writesOf(B, KEY.sched(X)).length;
  await B.page.evaluate(id => { const s = document.getElementById('cs-tmpl-apply'); s.value = id; s.dispatchEvent(new Event('change')); }, await tplId(B, 'Autumn field'));
  await sleep(1000); await quiet(B);
  const said = await lines(B);
  assert('B applies it anyway: not applied, and B is told it was deleted by someone else', said.some(t => t === 'The template “Autumn field” was deleted by someone else meanwhile, so it was not applied.')
    && J(((await getKey(KEY.sched(X))) || {}).rows.map(r => r.description)) === J(['Mobilize', 'Lay base']) && writesOf(B, KEY.sched(X)).length === schedWrites, J(said));
  assert('  B\'s menus drop it', !(await menuNames(B)).includes('Autumn field'));
  assert('no save banner, no page error in either tab', (await saveError(A)) === '' && (await saveError(B)) === '' && A.errors.length === 0 && B.errors.length === 0,
    J([A.errors, B.errors]));
  await A.ctx.close(); await B.ctx.close();
}

// ── A failed template read, then a save ──────────────────────────────────
async function failedTemplateRead(X) {
  const P = PAGES[X], key = KEY.tpl(X);
  console.log(`\n[${P.name}: a failed template read, then a template saved]`);
  await seed(X);
  const C = await openTab(X, 'l3', 8, { failReads: { [key]: 2 } });
  await openSchedule(C);
  const m = await menu(C);
  assert('the read failed: the menu says the templates could not be read, never "No templates saved yet"', m.some(o => o.off && o.t === 'The saved templates could not be read: open this menu again to retry')
    && !m.some(o => /No templates saved yet/.test(o.t)) && m.filter(o => o.v).length === 0, J(m));
  await saveAsTemplate(C, 'Winter field');
  await sleep(1000); await quiet(C);
  const said = await lines(C);
  assert('a template saved while the read fails again: nothing sent (no remove), and the line says it waits for the list', writesOf(C, key).length === 0
    && said.some(t => /^Your change to the Construction Templates list is not saved yet: the list has not loaded from the server\. It is sent once the list loads\./.test(t)), J([said, allOps(C, key)]));
  assert('  the stored templates are untouched', J(names(await getKey(key))) === J(['Base field']));
  await pressMenu(C);
  await sleep(800); await quiet(C);
  assert('the menu opened again, the read answers: the template is sent as one add and lands beside the stored one', J(names(await getKey(key))) === J(['Base field', 'Winter field'])
    && J(allOps(C, key).map(o => o.op)) === J(['add']), J([await getKey(key), allOps(C, key)]));
  assert('  the menu lists both, the line goes, no page error', J(await menuNames(C)) === J(['Base field', 'Winter field']) && !(await lines(C)).some(t => /not saved yet/.test(t))
    && C.errors.length === 0, J([await lines(C), C.errors]));
  await C.ctx.close();
}

// ── Scale of Economy entries from two tabs ───────────────────────────────
async function scaleEntries(X) {
  const P = PAGES[X], key = KEY.scale(X);
  console.log(`\n[${P.name}: Scale of Economy entries from two tabs]`);
  await seed(X);
  const A = await openTab(X, 'l3'), B = await openTab(X, 'admin');
  await openScale(A); await openScale(B);
  assert('(control) both tabs hold the stored entries', J(await entries(A)) === J(['Elm lot', 'Oak lot']) && J(await entries(B)) === J(['Elm lot', 'Oak lot']));

  A.hold();
  await sendEntry(A, 'North lot', '100', '01');
  await until(async () => writesOf(A, key).some(e => e.status === undefined), 5000);
  await sendEntry(B, 'South lot', '200', '02');
  await sleep(800); await quiet(B);
  // The minute poll's read in A while A's entry is on its way.
  await A.page.evaluate(k => _listReadSoon(k), key);
  await sleep(300);
  assert('the poll\'s read in A while A\'s entry is on its way: B\'s entry taken, A\'s kept', J(await entries(A)) === J(['Elm lot', 'North lot', 'Oak lot', 'South lot']),
    J(await entries(A)));
  A.held.release();
  await sleep(800); await quiet(A);
  assert('two sent at once ("North lot" in A, held; "South lot" in B): both stored beside the others', J(names(await getKey(key))) === J(['Elm lot', 'North lot', 'Oak lot', 'South lot']),
    J(names(await getKey(key))));
  assert('  each tab sent one add, never a whole save', J(allOps(A, key).map(o => o.op)) === J(['add']) && J(allOps(B, key).map(o => o.op)) === J(['add']),
    J([allOps(A, key), allOps(B, key)]));
  await read(B, key);
  assert('  the Scale of Economy in B, read again, shows A\'s entry', (await B.page.evaluate(() => document.getElementById('scale-content').textContent)).includes('North lot'));

  // A manual delete in B.
  B.answer = d => d.accept();
  const bOps = allOps(B, key).length;
  await B.page.evaluate(() => document.querySelector('#scale-content button[onclick*="_soeDeleteManual(\'e1\')"]').click());
  await sleep(1000); await quiet(B);
  assert('B removes "Elm lot" (✕, confirmed): gone, the other three stay, as one remove', J(names(await getKey(key))) === J(['North lot', 'Oak lot', 'South lot'])
    && J(allOps(B, key).slice(bOps).map(o => o.op)) === J(['remove']), J([names(await getKey(key)), allOps(B, key).slice(bOps)]));
  await read(A, key);
  assert('  A, read again, no longer holds it; nothing of A\'s is sent', J(await entries(A)) === J(['North lot', 'Oak lot', 'South lot']) && allOps(A, key).length === 1);
  assert('no save banner, no line, no page error in either tab', (await saveError(A)) === '' && (await saveError(B)) === '' && (await lines(A)).length === 0
    && (await lines(B)).length === 0 && A.errors.length === 0 && B.errors.length === 0, J([await lines(A), await lines(B), A.errors, B.errors]));
  await A.ctx.close(); await B.ctx.close();
}

// ── Scale of Economy units from two tabs ─────────────────────────────────
async function units(X, opts = {}) {
  const P = PAGES[X], key = KEY.units(X), job = KEY.job(X);
  console.log(`\n[${P.name}: Scale of Economy units from two tabs]`);
  await seed(X);
  const A = await openTab(X, 'l3'), B = await openTab(X, 'admin');
  await openScale(A); await openScale(B);
  assert('(control) the unit cells show the stored setting', await shownUnit(A, '100', '01') === 'SF' && await shownUnit(B, '100', '01') === 'SF');

  // Different keys. A's set held on its way: no job saved while it is, the
  // same unit committed again meanwhile sending and reading nothing.
  A.hold();
  await setUnit(A, '100', '01', 'SY');
  await until(async () => writesOf(A, key).some(e => e.status === undefined), 5000);
  await sleep(1500);
  const aReads = readsOf(A, key).length;
  await unitCell(A, '100', '01').click();
  await A.page.keyboard.press('Enter');
  await sleep(1500);
  assert('A\'s set on its way (held), the same unit committed again meanwhile: no job saved, nothing more sent or read', writesOf(A, job).length === 0
    && writesOf(A, key).length === 1 && readsOf(A, key).length === aReads, J([ofKey(A, job), ofKey(A, key), readsOf(A, key).length - aReads]));
  await setUnit(B, '200', '02', 'FT');
  await sleep(1200); await quiet(B);
  A.held.release();
  await sleep(1200); await quiet(A); await quiet(B);
  assert('A sets 100 / 01, B sets 200 / 02: both stored', J(await getKey(key)) === J({ '100||01': 'SY', '200||02': 'FT' }), J(await getKey(key)));
  const setsA = allOps(A, key), setsB = allOps(B, key);
  assert('  each a set of its own key alone, weighed against the value its tab read', J(setsA.map(o => [o.op, o.match, o.value, o.expect])) === J([['set', '100||01', 'SY', 'SF']])
    && J(setsB.map(o => [o.op, o.match, o.value, o.expect])) === J([['set', '200||02', 'FT', '']]), J([setsA, setsB]));
  const after = t => {
    const done = writesOf(t, key)[0] && writesOf(t, key)[0].doneAt, jobs = writesOf(t, job);
    return { ok: jobs.length >= 1 && jobs.every(e => e.at >= done) && jobs[jobs.length - 1].status === 200, d: jobs.map(e => [e.line ? 'line' : 'whole', e.at - done, e.status]) };
  };
  assert('  the job\'s bid unit followed in each tab only after its set had landed (a Conflict on the job met as PR 4 does)', after(A).ok && after(B).ok, J([after(A).d, after(B).d]));
  assert('  A\'s job saved for its one change, once', writesOf(A, job).filter(e => e.status === 200).length === 1, J(ofKey(A, job)));
  assert('  the job holds both bid units', J(await storedJobUnits(X)) === J({ '100||01': 'SY', '200||02': 'FT' }), J(await storedJobUnits(X)));
  await read(A, key); await read(B, key);
  assert('  both tabs, read again, show both', await shownUnit(A, '200', '02') === 'FT' && await shownUnit(B, '100', '01') === 'SY');

  // The same key: A's change made first, on its way while B's lands.
  const aJobs = writesOf(A, job).length;
  A.hold();
  await setUnit(A, '100', '01', 'CY');
  await until(async () => writesOf(A, key).some(e => e.status === undefined), 5000);
  await sleep(1500);
  await setUnit(B, '100', '01', 'LF');
  await sleep(1200); await quiet(B);
  A.held.release();
  await sleep(1500); await quiet(A);
  const said = await lines(A);
  assert('the same key, A\'s change ("CY") made before B\'s ("LF"), which landed first: B\'s stands', (await getKey(key))['100||01'] === 'LF', J(await getKey(key)));
  assert('  A is told in words naming the unit, the value that stands and its own',
    said.includes('The unit of “100 / 01” on the Scale of Economy units list was changed to “LF” by someone else meanwhile; your value “CY” was not saved.'), J(said));
  assert('  A\'s set answered Conflict saved no job; the job has B\'s unit', writesOf(A, job).length === aJobs && (await storedJobUnits(X))['100||01'] === 'LF',
    J([writesOf(A, job).length - aJobs, await storedJobUnits(X)]));
  assert('  A\'s table shows the unit that stands', await shownUnit(A, '100', '01') === 'LF', await shownUnit(A, '100', '01'));
  if (opts.shots && SHOTS) {
    await A.page.evaluate(() => {
      // Below the Scale of Economy table, clear of the line and the menu bar.
      const n = document.querySelector('#scale-content table');
      const r = n ? n.getBoundingClientRect() : { left: 20, bottom: 520 };
      const l = document.createElement('div');
      l.className = 'g4-shot-label';
      l.textContent = 'Tab A (level 3): its unit “CY” for 100 / 01 was on its way while tab B (admin) set “LF”, which landed first. B\'s stands; A is told.';
      l.style.cssText = `position:fixed;left:${Math.max(8, r.left)}px;top:${r.bottom + 120}px;width:560px;z-index:10002;background:#0f172a;color:#e2e8f0;`
        + 'border:2px solid #22c55e;border-radius:8px;padding:10px 12px;font:600 13px/1.4 system-ui,sans-serif';
      document.body.appendChild(l);
    });
    await shot(A, 'g4-unit-clash-line.png');
  }

  // The same key, the other way: A's change made after B's landed, A not
  // having read it: A's is the later change, and stands.
  await setUnit(B, '100', '01', 'SY');
  await sleep(1200); await quiet(B);
  await sleep(1500);
  const aSets = writesOf(A, key).length;
  await setUnit(A, '100', '01', 'TN');
  await sleep(1500); await quiet(A);
  const sent = writesOf(A, key).slice(aSets).map(e => (e.answer && e.answer.results || []).map(r => r.status));
  assert('A\'s change ("TN") made after B\'s ("SY") landed, A not having read it: answered Conflict, sent again, and stands',
    (await getKey(key))['100||01'] === 'TN' && J(sent) === J([['Conflict'], ['ok']]), J([await getKey(key), sent]));
  assert('  no line in A for it; the job follows A\'s unit', !(await lines(A)).some(t => /“TN”/.test(t)) && (await storedJobUnits(X))['100||01'] === 'TN',
    J([await lines(A), await storedJobUnits(X)]));

  // Escape: the typed unit thrown away.
  const nOps = allOps(A, key).length;
  await unitCell(A, '200', '02').click();
  await A.page.keyboard.type('XX');
  await A.page.keyboard.press('Escape');
  await sleep(800); await quiet(A);
  assert('a unit typed and Escape pressed: nothing sent, the cell as it was', allOps(A, key).length === nOps && await shownUnit(A, '200', '02') === 'FT'
    && (await getKey(key))['200||02'] === 'FT', J([allOps(A, key).slice(nOps), await shownUnit(A, '200', '02')]));

  // A clear: a remove of the key, weighed against the value read.
  const aOps = allOps(A, key).length;
  await read(A, key);
  await setUnit(A, '200', '02', '');
  await sleep(1200); await quiet(A);
  const cleared = allOps(A, key).slice(aOps);
  assert('A clears 200 / 02: a remove of that key, expecting "FT"; the key gone, the other kept', J(cleared.map(o => [o.op, o.match, o.expect])) === J([['remove', '200||02', 'FT']])
    && J(await getKey(key)) === J({ '100||01': 'TN' }), J([cleared, await getKey(key)]));
  assert('no save banner, no page error in either tab', (await saveError(A)) === '' && (await saveError(B)) === '' && A.errors.length === 0 && B.errors.length === 0,
    J([A.errors, B.errors]));
  await A.ctx.close(); await B.ctx.close();
}

// ── A unit committed as the tab shows it, its copy older than the job's ──
// Tab A's job copy already carries B's unit (a job save met B's rewrite and
// read the job again); its units copy has not been read since. A commits the
// unit its cell shows: nothing to send, and no job is rewritten to it unless
// a read shows it stored.
async function unitAsShown(X) {
  const P = PAGES[X], key = KEY.units(X), job = KEY.job(X);
  console.log(`\n[${P.name}: a unit committed as the tab shows it, someone else having changed it since the tab read it]`);
  await seed(X);
  const A = await openTab(X, 'l3'), B = await openTab(X, 'admin');
  await openScale(A); await openScale(B);
  await setUnit(B, '100', '01', 'LF');
  await sleep(1200); await quiet(B);
  assert('(control) B\'s unit "LF" stored, and the job follows', (await getKey(key))['100||01'] === 'LF' && (await storedJobUnits(X))['100||01'] === 'LF',
    J([await getKey(key), await storedJobUnits(X)]));
  await A.page.evaluate(id => { const p = getProj(id); p['project-name'] = 'Stand-in Field Two'; saveProject(id); }, JOB);
  await sleep(1500); await quiet(A);
  assert('(control) A\'s job copy has B\'s bid unit, its unit cell still "SF"', J(await A.page.evaluate(id => getProj(id).bidItems.map(b => b.unit), JOB)) === J(['LF', 'LF'])
    && await shownUnit(A, '100', '01') === 'SF', J(await A.page.evaluate(id => getProj(id).bidItems.map(b => b.unit), JOB)));
  const nOps = allOps(A, key).length, nJob = writesOf(A, job).length, nReads = readsOf(A, key).length;
  await unitCell(A, '100', '01').click();
  await A.page.keyboard.press('Enter');
  await sleep(1500); await quiet(A);
  assert('A presses Enter on "SF": nothing sent, the units read to check', allOps(A, key).length === nOps && readsOf(A, key).length === nReads + 1,
    J([allOps(A, key).slice(nOps), readsOf(A, key).length - nReads]));
  assert('  the job is not rewritten: it keeps "LF", as the units list does', writesOf(A, job).length === nJob && (await storedJobUnits(X))['100||01'] === 'LF'
    && (await getKey(key))['100||01'] === 'LF', J([ofKey(A, job).slice(nJob), await storedJobUnits(X), await getKey(key)]));
  const said = await lines(A);
  assert('  A is told, and its cell shows the unit stored', said.includes('The unit of “100 / 01” on the Scale of Economy units list was changed to “LF” by someone else meanwhile; your value “SF” was not saved.')
    && await shownUnit(A, '100', '01') === 'LF', J([said, await shownUnit(A, '100', '01')]));
  assert('no save banner, no page error', (await saveError(A)) === '' && A.errors.length === 0 && B.errors.length === 0, J([A.errors, B.errors]));
  await A.ctx.close(); await B.ctx.close();
}

// ── A clear whose answers were lost, answered from its receipt ───────────
async function replayedClear(X) {
  const P = PAGES[X], key = KEY.units(X), job = KEY.job(X);
  console.log(`\n[${P.name}: a unit cleared, its answers lost; someone sets it again before the retry, answered from the receipt]`);
  await seed(X);
  const A = await openTab(X, 'l3'), B = await openTab(X, 'admin');
  await openScale(A); await openScale(B);
  let n = 0;
  A.hook = async (e, route, query) => {
    if (e.key !== key || e.m === 'GET') return;
    n++;
    if (n === 1) await handlerOnly(route, query);
    if (n <= 4) { e.status = 0; e.doneAt = Date.now(); await route.abort('connectionreset').catch(() => {}); return 'handled'; }
  };
  await setUnit(A, '100', '01', '');
  await until(async () => n >= 4, 8000); await sleep(500);
  assert('(control) A\'s clear stored, its answers lost: waiting to be sent again, no job saved', (await getKey(key))['100||01'] === undefined
    && await A.page.evaluate(k => Boolean(_listQ[k] && _listQ[k].parked), key) && writesOf(A, job).length === 0);
  await read(B, key);
  await setUnit(B, '100', '01', 'LF'); await sleep(1200); await quiet(B);
  assert('(control) B sets "LF" after it: stored, and the job follows', (await getKey(key))['100||01'] === 'LF' && (await storedJobUnits(X))['100||01'] === 'LF');
  await retryTick(A); await sleep(1500); await quiet(A); await sleep(800); await quiet(A);
  const w = ofKey(A, key);
  assert('the retry: answered from the receipt (replayed), then the units read', w.some(x => x[3] === 'replayed'), J(w));
  assert('  B\'s unit stands, and the job keeps it: A cleared no job', (await getKey(key))['100||01'] === 'LF' && (await storedJobUnits(X))['100||01'] === 'LF'
    && writesOf(A, job).length === 0, J([await getKey(key), await storedJobUnits(X), ofKey(A, job)]));
  const said = await lines(A);
  assert('  A is told, and shows the unit that stands', said.includes('The unit of “100 / 01” on the Scale of Economy units list was cleared, then changed to “LF” by someone else meanwhile.')
    && await shownUnit(A, '100', '01') === 'LF', J([said, await shownUnit(A, '100', '01')]));
  await A.ctx.close(); await B.ctx.close();
}

// ── A unit set held back while someone changes the job's bid unit ────────
async function heldUnit(X) {
  const P = PAGES[X], key = KEY.units(X), job = KEY.job(X);
  console.log(`\n[${P.name}: a unit set held back (busy) while someone changes the job's bid unit; the set lands later]`);
  await seed(X);
  const A = await openTab(X, 'l3'), B = await openTab(X, 'admin');
  await openScale(A);
  let n = 0;
  A.hook = async (e, route) => {
    if (e.key !== key || e.m === 'GET') return;
    if (++n <= 4) { e.status = 503; e.doneAt = Date.now(); await route.fulfill({ status: 503, contentType: 'application/json', body: J({ error: 'Busy', detail: 'busy' }) }); return 'handled'; }
  };
  await setUnit(A, '100', '01', 'CY');
  await until(async () => n >= 4, 8000); await sleep(1500);
  await B.page.evaluate(id => { const p = projectsList.find(x => x.id === id); p.bidItems.find(b => b.id === 'b1').unit = 'YD'; saveProject(id); }, JOB);
  await sleep(2000); await quiet(B);
  assert('(control) A\'s set waits (busy), no job saved; B\'s later change of the job\'s bid unit stored', writesOf(A, job).length === 0 && (await getKey(key))['100||01'] === 'SF'
    && (await storedJobUnits(X))['100||01'] === 'YD', J([ofKey(A, job), await getKey(key), await storedJobUnits(X)]));
  await sleep(1500);
  await retryTick(A); await sleep(2000); await quiet(A); await sleep(1000); await quiet(A);
  assert('the set lands: the unit stored', (await getKey(key))['100||01'] === 'CY', J(await getKey(key)));
  assert('  B\'s change of the job\'s bid unit, made after A set the unit, stands', (await storedJobUnits(X))['100||01'] === 'YD', J([await storedJobUnits(X), ofKey(A, job)]));
  const said = await lines(A);
  assert('  A is told its unit was not put on the job', said.some(t => /changed by someone else meanwhile; your value “CY” was not saved/.test(t)), J(said));
  assert('no save banner, no page error', (await saveError(A)) === '' && A.errors.length === 0 && B.errors.length === 0, J([A.errors, B.errors]));
  await A.ctx.close(); await B.ctx.close();
}

// ── A template picked, or saved, while another job is opened ─────────────
async function seedTwoJobs(X) {
  const P = PAGES[X];
  await seed(X);
  await putKey(P.prefix + 'project_p5g4job2', { id: 'p5g4job2', 'project-name': 'Second Field', status: 'In Progress', bidItems: [] });
  await putKey(P.prefix + 'projects_index', { ids: [JOB, 'p5g4job2'], _ts: 1001 });
  await putKey(P.prefix + 'conschedule_p5g4job2', { header: { heading: '', projectTitle: 'Second Field', pm: '', company: '', date: '' }, rows: [task('q1', 'Other task', 3)] });
}
async function templateJobSwitch(X) {
  const P = PAGES[X], key = KEY.tpl(X);
  const rowsOf = async id => (((await getKey(P.prefix + 'conschedule_' + id)) || {}).rows || []).map(r => r.description);
  console.log(`\n[${P.name}: a template applied, or saved, on one job while another is opened before the templates are read]`);
  await seedTwoJobs(X);
  const A = await openTab(X, 'l3');
  await openSchedule(A);
  A.answer = d => d.accept();
  let g = defer(); A.holdGet = { [key]: g };
  await A.page.selectOption('#cs-tmpl-apply', await tplId(A, 'Base field'));
  await sleep(500);
  await A.page.evaluate(() => _csLoadJob('p5g4job2'));
  await sleep(800);
  A.holdGet = null; g.release();
  await sleep(1500); await quiet(A);
  assert('applied on the first job, the second opened before the read: neither job\'s tasks changed, nothing asked',
    J(await rowsOf('p5g4job2')) === J(['Other task']) && J(await rowsOf(JOB)) === J(['Excavate']) && !A.dialogs.some(d => d.type === 'confirm')
    && J(await A.page.evaluate(() => _csData.rows.map(r => r.description))) === J(['Other task']), J([await rowsOf('p5g4job2'), await rowsOf(JOB), A.dialogs]));
  const said = await lines(A);
  assert('  A is told it was not applied, naming the job to open', said.includes('The template “Base field” was not applied: another job was opened before the templates were read. Open Stand-in Field and apply it again.'),
    J(said));
  await A.page.evaluate(id => _csLoadJob(id), JOB);
  await sleep(800); await quiet(A);
  g = defer(); A.holdGet = { [key]: g };
  await saveAsTemplate(A, 'From job one');
  await sleep(500);
  await A.page.evaluate(() => _csLoadJob('p5g4job2'));
  await sleep(800);
  A.holdGet = null; g.release();
  await sleep(1500); await quiet(A);
  const t = ((await getKey(key)) || []).find(x => x.name === 'From job one');
  assert('saved as a template on the first job, the second opened before the read: it holds the first job\'s tasks', t && J(t.rows.map(r => r.description)) === J(['Excavate']),
    J(t && t.rows.map(r => r.description)));
  assert('no save banner, no page error', (await saveError(A)) === '' && A.errors.length === 0, J(A.errors));
  await A.ctx.close();
}

// ── An old tab (build 7 or 6) ────────────────────────────────────────────
// G5 changed these checks: such a tab saved the templates, the entries and
// the units whole, and showed no out-of-date line. From G5 a list is saved
// whole only by a page of build 8 (owner, 2026-12-19: "This page is out of
// date, so the change was not saved"); a build 5 to 7 map of the units is
// taken where it differs from the stored one in one unit at most (owner,
// 2026-12-20, (A'')); and the job index tells a level 3 so.
async function oldTab(X, build) {
  const P = PAGES[X];
  console.log(`\n[${P.name}: a build ${build} tab (${OLD[build]}): its whole saves refused but for one unit, and it is told to reload (G5)]`);
  await seed(X);
  const O = await openTab(X, 'l3', build);
  assert(`(control) the tab is build ${build}`, await O.page.evaluate(() => FCT_PAGE_REV) === String(build));
  if (P.templates) {
    await openSchedule(O);
    await saveAsTemplate(O, 'Old tab field');
    await sleep(1000); await quiet(O);
    const w = writesOf(O, KEY.tpl(X));
    assert('a template saved: the whole list put and refused (409), nothing stored', w.length >= 1 && w.every(e => e.m === 'PUT' && e.status === 409)
      && J(names(await getKey(KEY.tpl(X)))) === J(['Base field']), J([w.map(e => [e.m, e.status]), await getKey(KEY.tpl(X))]));
  }
  await openScale(O);
  await sendEntry(O, 'Old tab lot', '100', '01');
  await sleep(1000); await quiet(O);
  const ws = writesOf(O, KEY.scale(X));
  assert('an entry sent: the whole list put and refused (409), nothing stored', ws.length >= 1 && ws.every(e => e.m === 'PUT' && e.status === 409)
    && J(names(await getKey(KEY.scale(X)))) === J(['Elm lot', 'Oak lot']), J([ws.map(e => [e.m, e.status]), names(await getKey(KEY.scale(X)))]));
  await setUnit(O, '200', '02', 'FT');
  await sleep(1200); await quiet(O);
  const wu = writesOf(O, KEY.units(X));
  assert('a unit set: the whole map put, one unit off the stored map, so taken; the job\'s bid unit follows', wu.length >= 1 && wu.every(e => e.m === 'PUT' && e.status === 200)
    && J(await getKey(KEY.units(X))) === J({ '100||01': 'SF', '200||02': 'FT' }) && (await storedJobUnits(X))['200||02'] === 'FT',
    J([wu.map(e => [e.m, e.status, e.answer]), await getKey(KEY.units(X)), await storedJobUnits(X)]));
  const revs = O.log.filter(e => e.key === P.prefix + 'projects_index' && e.m === 'GET' && e.headers).map(e => e.headers['x-fct-min-page-rev']);
  assert('the job index names build 8 to this level 3 (who may change these lists)', revs.length >= 1 && revs.every(r => r === '8'), J(revs));
  const said = await lines(O);
  const banner = await saveError(O);
  // The old unit cell saved again on the blur of its own redraw, which threw
  // (fixed in build 8): that error alone is the old page's.
  const errs = O.errors.filter(m => !/Perhaps it was moved in a 'blur' event handler/.test(m));
  assert('  the out-of-date line shows, the banner says reload and not kept, no page error (but the old unit cell\'s own)',
    said.some(t => /This page is out of date\. Reload the page/.test(t)) && /out of date, so the change was not saved/.test(banner) && !/kept/i.test(banner)
    && errs.length === 0, J([said, banner, O.errors]));

  // A build 8 tab beside it: its change of another key stands with the old tab's.
  const N = await openTab(X, 'admin');
  await openScale(N);
  await setUnit(N, '100', '01', 'SY');
  await sleep(1200); await quiet(N);
  assert('a build 8 tab opened beside it sets 100 / 01: one set, and both tabs\' units stand', J(await getKey(KEY.units(X))) === J({ '100||01': 'SY', '200||02': 'FT' })
    && J(allOps(N, KEY.units(X)).map(o => o.op)) === J(['set']) && N.errors.length === 0, J([await getKey(KEY.units(X)), allOps(N, KEY.units(X))]));
  await O.ctx.close(); await N.ctx.close();
}

// ── By level ─────────────────────────────────────────────────────────────
async function levels() {
  console.log('\n[Levels: who may change templates, entries and units, through the endpoint]');
  const tryOps = (tab, key, ops) => tab.page.evaluate(({ k, o }) => apiListOps(k, 'lvl.' + Math.random().toString(36).slice(2), o), { k: key, o: ops });
  const addTpl = [{ op: 'add', list: '', entry: { id: 'tl', name: 'Level try', rows: [] } }];
  const addEntry = [{ op: 'add', list: '', entry: entry('el', 'Level lot', '300', '03', 100, 1000) }];
  const setUnitOp = [{ op: 'set', list: '', match: '300||03', value: 'CY', expect: '' }];
  const W = {
    tpl: d => `Construction templates are changed by ${d === 'turf' ? 'sales' : 'level 2'}, level 3 and admin only, so this was not saved.`,
    scale: 'Scale of Economy entries are changed by level 3 and admin only, so this was not saved.',
    units: 'The Scale of Economy units are changed by level 3 and admin only, so this was not saved.',
  };
  const ok = a => a.ok === true && a.status === 200;
  const refused = (a, words) => a.status === 403 && a.detail === words;

  await seed('T');
  const TS = await openTab('T', 'sales');
  assert('Turf sales: a template saved is taken', ok(await tryOps(TS, KEY.tpl('T'), addTpl)));
  await TS.ctx.close();
  const T2 = await openTab('T', 'l2');
  let a;
  assert('Turf level 2: a template refused in words', refused(a = await tryOps(T2, KEY.tpl('T'), addTpl), W.tpl('turf')), J(a));
  assert('Turf level 2: an entry refused in words', refused(a = await tryOps(T2, KEY.scale('T'), addEntry), W.scale), J(a));
  assert('Turf level 2: a unit refused in words', refused(a = await tryOps(T2, KEY.units('T'), setUnitOp), W.units), J(a));
  assert('  the level 2 page read no Scale of Economy entries and sent none of these of its own',
    readsOf(T2, KEY.scale('T')).length === 0 && T2.log.filter(e => IS_LIST.test(e.key) && e.m !== 'GET' && !/"rid":"lvl\./.test(e.body)).length === 0);
  await T2.ctx.close();
  const T3 = await openTab('T', 'l3');
  assert('Turf level 3: an entry and a unit are taken', ok(await tryOps(T3, KEY.scale('T'), addEntry)) && ok(await tryOps(T3, KEY.units('T'), setUnitOp)));
  await T3.ctx.close();

  await seed('P');
  const P2 = await openTab('P', 'l2');
  assert('Paving level 2: an entry and a unit refused in words', refused(await tryOps(P2, KEY.scale('P'), addEntry), W.scale)
    && refused(await tryOps(P2, KEY.units('P'), setUnitOp), W.units));
  await P2.ctx.close();
  const P3 = await openTab('P', 'l3');
  assert('Paving level 3: a unit is taken', ok(await tryOps(P3, KEY.units('P'), setUnitOp)));
  await P3.ctx.close();

  await seed('K');
  const K2 = await openTab('K', 'l2');
  assert('Kiewit level 2: a template saved is taken', ok(a = await tryOps(K2, KEY.tpl('K'), addTpl)), J(a));
  assert('Kiewit level 2: an entry and a unit refused in words', refused(await tryOps(K2, KEY.scale('K'), addEntry), W.scale)
    && refused(await tryOps(K2, KEY.units('K'), setUnitOp), W.units));
  assert('  the Kiewit page is build 10', await K2.page.evaluate(() => FCT_PAGE_REV) === '10');
  await K2.ctx.close();
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    await setup();
    // One scenario that stops short is one failure; the next still runs.
    // G4_ONLY=templates,units,... runs only those scenarios (a rerun).
    const only = process.env.G4_ONLY ? new Set(process.env.G4_ONLY.split(',')) : null;
    const step = async (fn, ...a) => {
      if (only && !only.has(fn.name)) return;
      try { await fn(...a); } catch (err) { failed++; console.error('  ✗ crashed:', err && err.stack || err); }
    };
    await step(templates, 'T', { shots: true });
    await step(templates, 'K');
    await step(failedTemplateRead, 'T');
    await step(failedTemplateRead, 'K');
    for (const X of ['T', 'P', 'K']) await step(scaleEntries, X);
    await step(units, 'T', { shots: true });
    await step(units, 'P');
    await step(units, 'K');
    for (const X of ['T', 'P', 'K']) { await step(unitAsShown, X); await step(replayedClear, X); await step(heldUnit, X); }
    await step(templateJobSwitch, 'T');
    await step(templateJobSwitch, 'K');
    for (const X of ['T', 'P', 'K']) { await step(oldTab, X, 7); await step(oldTab, X, 6); }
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
