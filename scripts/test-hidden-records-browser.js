#!/usr/bin/env node
'use strict';
/**
 * The job pages, against the server as it is now, as each level: what they
 * ask for that the login never sees, and what an older tab does when the
 * server stops sending it. A real browser at 1280x800, over the real handlers
 * and a real Postgres, signed in with real tokens.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-hidden-records-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * The CRM and Lucius are read by sales, level 3 and admin only (api/data/[key].js
 * CRM_ONLY). Checked:
 *
 *   this checkout's pages, level 1 and 2 (Turf, Paving, Kiewit Pinetree,
 *   Kiewit Mansio, and a login that is sales in Turf and level 1 in Paving
 *   on the Paving page): as they load and through two minutes of polls, not
 *   one request for a CRM or Lucius record, nor the CRM's pick lists filled
 *   (a write for the CRM tab they do not have); each tab offered opens, no
 *   page error. Turf sales and level 3: the CRM read and its lists filled
 *   (the control);
 *   the pages of build 8 (abb0f50a) and build 7 (c43df079), left open as
 *   level 1 and 2 (Turf, Paving; build 8 Kiewit Pinetree): they still ask,
 *   and are refused: no error banner (but the out-of-date line on build 7
 *   tabs of logins that may change a list: Turf level 2, Turf and Paving
 *   sales), no page error, no request asked again
 *   within a poll (no retry storm), no CRM or Lucius write, every CRM and
 *   Lucius record and the job as stored; each tab offered opens;
 *   the same builds and this checkout's, Turf and Paving sales, the job read
 *   without its card (its people, terms, crew and details): the tab holds no
 *   PM, GC or crew; each tab offered opens; the record saved as its embedded
 *   Daily Tracking row moves out keeps every card value, the contract and the
 *   invoices as stored, with no banner; the row, read without who worked,
 *   moves out with its employee, job class and hours; the CRM still read;
 *   Turf sales, this checkout's and build 8's Construction Schedule: a job
 *   whose schedule names its PM loads without it (the sales level is not
 *   sent it: the owner's call of 2026-12-22), a task edited saves ("Saved"),
 *   and the saved PM stays; a job with no schedule yet loads and saves the
 *   same, no PM stored, with no error;
 *   this checkout's pages, Turf and Paving sales, a job worked eight days by
 *   a crew with hours: the Schedule tab, the Daily PM report (on screen and
 *   printed) and the schedule PDF say the hours left are "Not shown at your
 *   level" (never a dash), name no crew or machine, draw no dash where the
 *   crew was, and mark the pace trend as by the quantity a day; the emailed
 *   Daily PM (its build and what the Email button hands the email window)
 *   has no Crew or Equipment line at all, in Turf and, since the owner's
 *   answer of 2026-12-25, in Paving; level 1 on the same job sees the hours
 *   left, the crew and the trend by the hour, and its email names the crew
 *   (the control).
 *
 * The pages are read from git: a clone missing either commit prints SKIP and
 * exits non-zero (a skip is not a pass; `git fetch --deepen=300`). Only this
 * test's company (HIDDENBR) is written, and it is taken off.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'hidden-records-browser-secret';
process.env.DATABASE_URL = URL_;
delete process.env.ANTHROPIC_API_KEY;
const CO = 'HIDDENBR';

// ── The builds ───────────────────────────────────────────────────────────
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
function commitOf(ref) { try { return git('rev-parse', '--verify', '--quiet', ref + '^{commit}').trim(); } catch { return ''; } }
const BUILDS = { 8: commitOf('abb0f50a'), 7: commitOf('c43df079') };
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
const J = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  t_l1: { turf: 'level1' }, t_l2: { turf: 'level2' }, t_sales: { turf: 'sales' }, t_l3: { turf: 'level3' },
  p_l1: { paving: 'level1' }, p_l2: { paving: 'level2' }, p_sales: { paving: 'sales' },
  k_l1: { kiewit: 'level1' }, k_l2: { kiewit: 'level2' }, m_l1: { mansio: 'level1' }, m_l2: { mansio: 'level2' },
  mix: { turf: 'sales', paving: 'level1' },
};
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
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Hidden Records Browser Test', $2)`, [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = 'hiddenbr_' + name;
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'level1', $3::jsonb) RETURNING id`,
      [username, CO, JSON.stringify(roles)]);
    U[name] = {
      token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }),
      user: { id: row.id, username, name: username, companyCode: CO, role: Object.values(roles)[0], divisionRoles: roles,
              allowedDivisions: Object.keys(roles), isPlatformAdmin: false },
    };
  }
}
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };

// ── What is stored ───────────────────────────────────────────────────────
const CRM_RE = /^fct_(?:(?:paving_|kiewit_|mansio_)?crm_|lucius_)/;
const CRM = {
  fct_crm_people: [{ id: 'cp1', name: 'Pat Example', company: 'Example Schools', title: 'Athletic Director' }],
  fct_crm_companies: [{ id: 'cc1', name: 'Example Schools', city: 'Northfield', state: 'MN' }],
  fct_crm_opportunities: [{ id: 'co1', name: 'North Field Turf', company_id: 'cc1', value: '100000', stage: 'Lead' }],
  fct_crm_fields: [{ id: 'cf1', company_id: 'cc1', name: 'Main Field' }],
  fct_crm_news: { items: [{ id: 'n1', title: 'A field opens', region: 'us' }], regions: {} },
  fct_crm_status_log: [{ id: 'sl1', opp_id: 'co1', from: 'Lead', to: 'Bid', at: '2026-12-01T00:00:00.000Z' }],
  fct_crm_touches: [{ id: 'tc1', person_id: 'cp1', at: '2026-12-01T00:00:00.000Z', kind: 'call' }],
  fct_lucius_fields: [{ id: 'lf1', name: 'Example Park', lat: 45, lng: -93 }],
  fct_lucius_locations: [{ id: 'll1', name: 'Northfield' }],
  fct_lucius_config: { radius: 10 },
  fct_paving_crm_people: [{ id: 'pp1', name: 'Lee Example', company: 'Example County' }],
  fct_paving_crm_companies: [{ id: 'pc1', name: 'Example County' }],
  fct_paving_crm_opportunities: [{ id: 'po1', name: 'County Lot', company_id: 'pc1', value: '50000', stage: 'Lead' }],
  fct_kiewit_crm_people: [{ id: 'kp1', name: 'Kim Example' }],
  fct_kiewit_crm_companies: [{ id: 'kc1', name: 'Example Mine' }],
  fct_kiewit_crm_opportunities: [{ id: 'ko1', name: 'Haul Road', value: '20000' }],
  fct_mansio_crm_people: [{ id: 'mp1', name: 'Max Example' }],
  fct_mansio_crm_companies: [{ id: 'mc1', name: 'Example Pit' }],
  fct_mansio_crm_opportunities: [{ id: 'mo1', name: 'Pit Road', value: '20000' }],
};
const CARD = {
  gc: 'Example Builders', pm: 'Dana Example', super: 'Sam Example', superintendent: 'Sam Example', estimator: 'Eli Example',
  'client-contact': 'Pat Example', 'contract-type': 'Lump Sum', prevailing_wage: true, 'contract-days': '120',
  assigned_employees: ['Ann Example'], assigned_equipment: ['Loader 1'], address: '100 Field Rd', scope: 'Sod and seed',
  notes: 'Gate code 1000', sqft: '40000', site: 'North Campus',
};
const CARD_KEYS = Object.keys(CARD);
const MONEY = { 'contract-amount': '200000', retention: '5', invoices: [{ id: 'inv1', number: '1001', amount: '50000', date: '2027-04-01' }] };
const JOB = 'hbjob', JOB2 = 'hbjob2';
const day = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const RECORD = (id, name, embedded) => Object.assign({
  id, 'project-name': name, 'job-number': '26-1' + id.length, status: 'In Progress', client: 'Example Schools', 'city-state': 'Northfield, MN',
  'start-date': day(30), 'end-date': day(-90),
  bidItems: [{ id: 'b1', cost_code: 'Sod', sub_code: 'Install', unit: 'SY', quantity: '1000', unit_cost: '20', change_orders: [] }],
}, CARD, MONEY, embedded ? {
  dailyRows: [{ id: 'emb1', date: day(3), employee: 'Ann Example', job_class: 'Laborer', labor_hours: '8', rate: '30', cost_code: 'Sod', sub_code: 'Install', field_type: 'Labor' }],
} : {});
const SCHEDULE = () => ({
  v: 1, workWeek: 5,
  header: { heading: 'Example Schools', projectTitle: 'North Field', pm: 'Dana Example', company: 'Example Co', date: '2027-01-04' },
  rows: [{ id: 'cst1', kind: 'task', status: 'Not Yet Started', priority: 'High', start: '', end: '', duration: '5', sched: 'seq', offField: false,
           code: '', subcode: '', description: 'Mobilize', deliverable: '', pct: 0, deps: [] }],
});

const PAGES = {
  turf:   { file: 'tracker.html', division: 'turf', prefix: 'fct_' },
  paving: { file: 'paving.html', division: 'paving', prefix: 'fct_paving_' },
  kiewit: { file: 'kiewit-pinetree.html', division: 'kiewit', prefix: 'fct_kiewit_' },
  mansio: { file: 'kiewit-mansio.html', division: 'mansio', prefix: 'fct_mansio_' },
};
async function seed({ embedded = false } = {}) {
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM trucking_entries WHERE company_code = $1', [CO]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  for (const [k, v] of Object.entries(CRM)) await putKey(k, v);
  for (const { prefix } of Object.values(PAGES)) {
    await putKey(prefix + 'project_' + JOB, RECORD(JOB, 'North Field', embedded));
    await putKey(prefix + 'project_' + JOB2, RECORD(JOB2, 'South Field', false));
    await putKey(prefix + 'projects_index', { ids: [JOB, JOB2], _ts: 1000 });
    await putKey(prefix + 'lists', { equipment: [{ name: 'Loader 1', unit_cost: 85 }], employees: [{ name: 'Ann Example', non_prevailing_rate: 30, job_class: 'Laborer' }], suppliers: [] });
  }
  await putKey('fct_conschedule_' + JOB, SCHEDULE());
}

// ── The pages ────────────────────────────────────────────────────────────
let BASE = '';
const server = http.createServer((rq, res) => {
  const m = /^\/b(new|\d)\/(.*)$/.exec(decodeURIComponent(rq.url.split('?')[0]));
  let body = null;
  if (m && m[1] === 'new') {
    const f = path.join(ROOT, m[2]);
    if (f.startsWith(ROOT + path.sep) && fs.existsSync(f) && !fs.statSync(f).isDirectory()) body = fs.readFileSync(f);
  } else if (m && BUILDS[m[1]]) body = fileAt(BUILDS[m[1]], m[2]);
  if (!body) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': /\.js$/.test(m[2]) ? 'text/javascript' : /\.css$/.test(m[2]) ? 'text/css' : 'text/html' });
  res.end(body);
});

let chain = Promise.resolve();
function viaHandler(handler, route, query) {
  const rq = route.request();
  let body = {};
  try { body = rq.postData() ? JSON.parse(rq.postData()) : {}; } catch { body = {}; }
  const run = () => new Promise(resolve => {
    const vreq = { method: rq.method(), query, headers: rq.headers(), body };
    const vres = { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o, headers: this.headers }); return this; },
      end() { resolve({ status: this.statusCode, body: null, headers: this.headers }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message }, headers: {} }));
  });
  const p = rq.method() === 'GET' ? run() : (chain = chain.then(run, run));
  return p.then(({ status, body: out, headers }) => {
    route.fulfill({ status, contentType: 'application/json', headers: Object.assign({}, headers, { 'Content-Type': 'application/json' }), body: JSON.stringify(out) }).catch(() => {});
    return status;
  });
}

let browser = null;
async function openTab(build, who, page0) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const page = await ctx.newPage();
  const errors = [], log = [], consoleErrors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ t, user, division }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'mansio', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // A minute's timers are held, and run when the test says a minute has gone.
    const every = window.setInterval;
    window.__minute = [];
    window.setInterval = (fn, ms, ...rest) => {
      if (ms === 60000) { window.__minute.push(fn); return 0; }
      return ms > 60000 ? 0 : every(fn, ms, ...rest);
    };
  }, { t: U[who].token, user: U[who].user, division: page0.division });
  await page.route('**/api/**', async route => {
    const rq = route.request(), url = new URL(rq.url()), p = url.pathname, m = rq.method();
    const qy = Object.fromEntries(url.searchParams);
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    const note = (key, keys) => { const e = { m, key, keys: keys || [key] }; log.push(e); return e; };
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      const e = note(key, key === '_batch' ? String(qy.keys || '').split(',').filter(Boolean) : null);
      if (m !== 'GET') { try { e.body = rq.postData() ? JSON.parse(rq.postData()) : null; } catch { e.body = null; } }
      e.status = await viaHandler(H.data, route, { ...qy, key }); return;
    }
    if (p === '/api/bid-items') { const e = note('bid-items'); e.status = await viaHandler(H.bid, route, qy); return; }
    if (p === '/api/daily-rows') {
      const e = note('daily-rows');
      try { e.body = rq.postData() ? JSON.parse(rq.postData()) : null; } catch { e.body = null; }
      e.status = await viaHandler(H.rows, route, qy); return;
    }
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
  return { ctx, page, errors, log, consoleErrors };
}
async function quiet(log, ms = 1500) {
  let last = -1;
  await until(async () => {
    const n = log.length, open = log.some(e => e.status === undefined);
    const done = n === last && !open; last = n; if (!done) await sleep(ms); return done;
  }, 60000);
  await chain;
}
// A minute gone by: each of the page's minute timers runs once (its polls).
async function minute(tab) {
  const n0 = tab.log.length, e0 = tab.consoleErrors.length;
  await tab.page.evaluate(() => { for (const fn of window.__minute || []) { try { fn(); } catch (_) { /* its own */ } } });
  await sleep(300);
  await quiet(tab.log, 800);
  return { reqs: tab.log.slice(n0), errs: tab.consoleErrors.slice(e0) };
}
const crmAsked = reqs => reqs.filter(e => e.keys.some(k => CRM_RE.test(k)));
const crmKeysAsked = reqs => reqs.flatMap(e => e.keys.filter(k => CRM_RE.test(k)));
const crmWrites = log => log.filter(e => e.m !== 'GET' && e.keys.some(k => CRM_RE.test(k)));
// The CRM's pick lists filled (tracker.html _crmSeedLists): an op 'seed' on a division's lists.
const crmSeeds = log => log.filter(e => e.m === 'POST' && /^fct_(?:paving_|kiewit_|mansio_)?lists$/.test(e.key) && /"op":"seed"/.test(JSON.stringify(e.body || {})));
// The save banner, or the job saves' message list, where a refused or kept save is said.
const banner = pg => pg.evaluate(() => {
  const b = document.getElementById('save-error-banner'), m = document.getElementById('save-error-msg');
  const lines = [...document.querySelectorAll('#job-notices .job-notice .job-notice-msg')].map(el => el.textContent);
  if (lines.length) return { shown: true, text: lines.join(' | ') };
  return { shown: Boolean(b && b.style.display !== 'none'), text: m ? m.textContent : '' };
});
// The banner such a tab should show. A build 7 tab of a login that may change
// a list in its division (Turf level 2, Turf and Paving sales) is told it is
// out of date: the job index asks build 8 of them since the list update
// (api/data/[key].js, MIN_LIST_REV via list-entries.js mayWriteListsIn). Any
// other tab here shows no banner.
const STALE_FOR_LISTS = new Set(['t_l2', 't_sales', 'p_sales']);
function bannerAsExpected(label, build, who, b, after) {
  if (build === 7 && STALE_FOR_LISTS.has(who)) {
    assert(`${label}: ${after ? 'still ' : ''}the out-of-date line, as for any page before the list update (Reload)`,
      b.shown && /This page is out of date/.test(b.text) && /Reload the page/.test(b.text), J(b));
  } else {
    assert(`${label}: ${after ? 'still ' : ''}no error banner${after ? ' after each tab' : ''}`, !b.shown, J(b));
  }
}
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
    const shown = await tab.page.evaluate(t => {
      const panel = document.getElementById('tab-' + t);
      const r = panel ? panel.getBoundingClientRect() : null;
      return Boolean(panel && panel.classList.contains('active') && r.height > 0 && getComputedStyle(panel).display !== 'none');
    }, t);
    out.push({ t, opened, shown, errors: tab.errors.slice(before) });
  }
  return { tabs, out };
}
function checkTabs(label, r) {
  const bad = r.out.filter(x => !x.opened || !x.shown || x.errors.length);
  assert(`${label}: each tab it offers (${r.tabs.join(', ') || 'none'}) opens and shows, no error`, r.tabs.length > 0 && bad.length === 0, J(bad));
}
async function storedAsSeeded(label, { jobKeys = null, embedded = false } = {}) {
  const crm = [];
  for (const [k, v] of Object.entries(CRM)) if (J(await getKey(k)) !== J(v)) crm.push(k);
  assert(`${label}: every CRM and Lucius record as stored`, crm.length === 0, J(crm));
  for (const k of jobKeys || []) {
    const v = await getKey(k);
    const was = RECORD(JOB, 'North Field', embedded);
    const off = Object.keys(was).filter(n => n !== 'dailyRows' && J(v && v[n]) !== J(was[n]));
    assert(`${label}: ${k}: every value as stored (card, contract, invoices, bid)`, v && off.length === 0 && !('contractHidden' in v), J(off.map(n => [n, v && v[n]])));
  }
}

async function levelBelow(build, who, page0, { asks }) {
  const label = `build ${build}, ${page0.division} ${who}`;
  console.log(`\n[${label}]`);
  await seed();
  const tab = await openTab(build, who, page0);
  const boot = crmAsked(tab.log);
  const m1 = await minute(tab);
  const m2 = await minute(tab);
  if (!asks) {
    assert(`${label}: no request for a CRM or Lucius record as it loads`, boot.length === 0, J(boot));
    assert(`${label}: nor the CRM's pick lists filled`, crmSeeds(tab.log).length === 0, J(crmSeeds(tab.log)));
    assert(`${label}: nor through two minutes of polls`, crmAsked(m1.reqs).length === 0 && crmAsked(m2.reqs).length === 0, J(crmAsked(m1.reqs.concat(m2.reqs))));
    assert(`${label}: the polls still run (not vacuous)`, m1.reqs.length > 0 && m2.reqs.length > 0, J(m1.reqs));
  } else {
    // An older tab still asks, is refused, and asks no more than once a poll.
    const per = keys => { const c = {}; keys.forEach(k => { c[k] = (c[k] || 0) + 1; }); return Math.max(0, ...Object.values(c)); };
    const asked = boot.concat(crmAsked(m1.reqs));
    assert(`${label}: it asks (the old page) and is refused, each`, asked.length > 0 && asked.every(e => e.status === 403 || e.key === '_batch'), J(asked));
    assert(`${label}: no CRM or Lucius record asked for more than once a poll (no retry storm)`,
      per(crmKeysAsked(m1.reqs)) <= 1 && per(crmKeysAsked(m2.reqs)) <= 1 && crmKeysAsked(m2.reqs).length <= crmKeysAsked(m1.reqs).length,
      J({ m1: crmKeysAsked(m1.reqs), m2: crmKeysAsked(m2.reqs) }));
    assert(`${label}: the console's errors no more than one a refused read`, m2.errs.length <= Math.max(1, crmAsked(m2.reqs).length), J(m2.errs));
  }
  assert(`${label}: no CRM or Lucius write`, crmWrites(tab.log).length === 0, J(crmWrites(tab.log)));
  bannerAsExpected(label, build, who, await banner(tab.page), false);
  checkTabs(label, await eachTab(tab));
  assert(`${label}: no page error`, tab.errors.length === 0, J(tab.errors));
  bannerAsExpected(label, build, who, await banner(tab.page), true);
  await storedAsSeeded(label, { jobKeys: [page0.prefix + 'project_' + JOB] });
  await tab.ctx.close();
}

async function salesTab(build, who, page0) {
  const label = `build ${build}, ${page0.division} ${who}`;
  console.log(`\n[${label}: the job read without its card, its embedded row moved out]`);
  await seed({ embedded: true });
  const tab = await openTab(build, who, page0);
  const mem = await tab.page.evaluate(job => (typeof projectsList !== 'undefined' ? projectsList : []).find(p => p && p.id === job) || null, JOB);
  assert(`${label}: the tab holds the job by its name, and none of its card`, mem && mem['project-name'] === 'North Field' && CARD_KEYS.every(k => !(k in mem)),
    J(mem && CARD_KEYS.filter(k => k in mem)));
  const crmHeld = await tab.page.evaluate(() => (typeof crmPeople !== 'undefined' && Array.isArray(crmPeople) ? crmPeople.length : -1));
  assert(`${label}: the CRM read (control)`, crmHeld === 1, String(crmHeld));
  const saves = tab.log.filter(e => e.m === 'PUT' && e.key === page0.prefix + 'project_' + JOB);
  assert(`${label}: the record saved once as the row moves out, answered ok`, saves.length === 1 && saves[0].status === 200, J(saves));
  const row = (await q('SELECT employee, job_class, labor_hours::float8 AS h FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, 'emb1']))[0];
  assert(`${label}: the embedded row stored as a row, not lost: its employee, job class and hours from the record`,
    row && row.employee === 'Ann Example' && row.job_class === 'Laborer' && row.h === 8, J(row));
  // The page was sent the row without who worked (money-redact.js
  // salesJobShown): what it moved out names no one.
  const moved = tab.log.filter(e => e.key === 'daily-rows' && e.m !== 'GET' && e.body)
    .flatMap(e => [].concat(e.body.rows || [], e.body.row ? [e.body.row] : [])).filter(r => r && r.id === 'emb1');
  assert(`${label}: the row as the page moved it out: no employee, job class or hours`,
    moved.length >= 1 && moved.every(r => !('employee' in r) && !('job_class' in r) && !('labor_hours' in r)), J(moved));
  await minute(tab);
  checkTabs(label, await eachTab(tab));
  bannerAsExpected(label, build, who, await banner(tab.page), false);
  assert(`${label}: no page error`, tab.errors.length === 0, J(tab.errors));
  await storedAsSeeded(label, { jobKeys: [page0.prefix + 'project_' + JOB], embedded: true });
  await tab.ctx.close();
}

async function constructionSchedule(build) {
  const label = `build ${build}, Turf sales, Construction Schedule`;
  console.log(`\n[${label}]`);
  await seed();
  const tab = await openTab(build, 't_sales', PAGES.turf);
  await tab.page.evaluate(() => (document.getElementById('schedules-item-construction') || document.querySelector('.tab-btn[data-tab="construction"]')).click());
  await quiet(tab.log, 600);
  const ind = () => tab.page.evaluate(() => { const el = document.getElementById('cs-save-ind'); return el ? el.textContent : ''; });
  for (const [job, pm] of [[JOB, 'Dana Example'], [JOB2, '']]) {
    await tab.page.evaluate(job => _csLoadJob(job), job);
    const loaded = await until(() => tab.page.evaluate(() => Boolean(typeof _csData !== 'undefined' && _csData && _csData.rows)), 15000);
    const h = await tab.page.evaluate(() => (_csData && _csData.header) || null);
    assert(`${label}: ${job === JOB ? 'a job whose schedule names its PM' : 'a job with no schedule yet'} loads, no PM held`,
      loaded && h && !h.pm, J(h));
    const rowId = await tab.page.evaluate(() => (_csData.rows.find(r => r.kind === 'task') || {}).id);
    await tab.page.evaluate(id => _csEdit(id, 'description', 'Mobilize crew'), rowId);
    await tab.page.evaluate(() => _csSaveNow());
    const saved = await until(async () => /Saved/.test(await ind()), 15000);
    const v = await getKey('fct_conschedule_' + job);
    assert(`${label}: ${job}: a task edited saves ("Saved"), the change stored, the PM ${pm ? 'as saved' : 'none'}`,
      saved && v && v.header && (v.header.pm || '') === pm && (v.rows || []).some(r => r.description === 'Mobilize crew'), `${await ind()} ${J(v && v.header)}`);
    assert(`${label}: ${job}: no "Not saved"`, !/Not saved|⚠/.test(await ind()), await ind());
  }
  const b = await banner(tab.page);
  assert(`${label}: no error banner`, !b.shown, J(b));
  assert(`${label}: no page error`, tab.errors.length === 0, J(tab.errors));
  const job = await getKey('fct_project_' + JOB);
  assert(`${label}: the job's stored PM as it was`, job && job.pm === 'Dana Example', J(job && job.pm));
  await tab.ctx.close();
}

// Eight days of work on the job by a crew with hours: what the Schedule tab,
// the Daily PM report and the schedule PDF say of it.
async function scheduleWords(who, page0, sales) {
  const label = `build new, ${page0.division} ${who}, Schedule and Daily PM report`;
  console.log(`\n[${label}]`);
  await seed();
  for (let i = 1; i <= 8; i++) {
    for (const [emp, hrs, qty] of [['Ann Example', 8, 10 + i * 3], ['Bo Example', 6, 5 + i]]) {
      await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code, job_class,
                 rate, labor_hours, equipment, equip_unit_cost, equip_hours, quantity, num_laborers)
               VALUES ($1, $2, $3, $4, $5, 'Labor', $6, 'Sod', 'Install', 'Laborer', 30, $7, 'Loader 1', 85, 4, $8, 2)`,
        [`w_${i}_${emp[0]}`, JOB, CO, page0.division, day(i), emp, hrs, qty]);
    }
  }
  const tab = await openTab('new', who, page0);
  const loaded = await until(() => tab.page.evaluate(job => { const p = getProj(job); return Boolean(p && Array.isArray(p.dailyRows) && p.dailyRows.length >= 16); }, JOB), 20000);
  assert(`${label}: the job's sixteen daily rows read`, loaded);
  const got = await tab.page.evaluate(async job => {
    const t = el => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
    const p = getProj(job);
    const box = document.createElement('div');
    box.innerHTML = renderScheduleProjectDetail(p);
    const tds = [...((box.querySelector('tbody tr') || {}).children || [])];
    const pm = document.createElement('div');
    pm.innerHTML = _buildDailyPMReport(p, null);
    const det = {};
    pm.querySelectorAll('.det-row').forEach(r => { const l = r.querySelector('.det-lbl'); if (l) det[t(l)] = t(r).slice(t(l).length).trim(); });
    _pmrProjId = job;
    const printed = printDailyPMReport({ returnHtml: true });
    // What the Email button hands the email window.
    let button = null;
    const wasModal = window.openReportEmailModal;
    window.openReportEmailModal = o => { button = { type: o.reportType, html: o.getHTML() }; };
    try { emailDailyPMReport(); } finally { window.openReportEmailModal = wasModal; }
    // The report printed from the page (not the emailed build).
    let win = null;
    const wasTab = window.dwReportTab;
    window.dwReportTab = () => ({ fill: h => { win = h; } });
    try { printDailyPMReport(); } finally { window.dwReportTab = wasTab; }
    let pdf = null;
    const was = window.dwReportTab;
    window.dwReportTab = () => ({ fill: h => { pdf = h; } });
    const sel = document.getElementById('sched-proj-select');
    if (sel) { sel.innerHTML = `<option value="${job}">job</option>`; sel.value = job; }
    try { await printSchedulePDF(); } finally { window.dwReportTab = was; }
    const text = h => { const d = document.createElement('div'); d.innerHTML = h || ''; return t(d); };
    return { cols: tds.length, trend: t(tds[6]), hours: t(tds[8]), codeLines: tds[0] ? [...tds[0].querySelectorAll('div')].map(t) : null,
      det, pmText: t(pm), printed: text(printed && printed.html), win: text(win), pdf: text(pdf),
      button: button && { type: button.type, text: text(button.html) } };
  }, JOB);
  const NOT = 'Not shown at your level';
  if (sales) {
    assert(`${label}: Schedule tab: the hours left "${NOT}", never a dash`, got.hours === NOT, J(got));
    assert(`${label}: Schedule tab: the pace trend marked by the quantity a day`, /quantity\/day/.test(got.trend) && !/efficiency\/hr/.test(got.trend), got.trend);
    assert(`${label}: Schedule tab: under the cost code, no crew or machine, and no dash where the crew was`,
      Array.isArray(got.codeLines) && got.codeLines.every(x => x !== '—' && !/Ann Example|Bo Example|Loader 1/.test(x)), J(got.codeLines));
    assert(`${label}: Daily PM report: crew, equipment and hours left each "${NOT}"`,
      got.det.Crew === NOT && got.det.Equipment === NOT && got.det['Est. Hrs Remaining'] === NOT, J(got.det));
    assert(`${label}: Daily PM report: the trend marked by the quantity a day; no crew named`,
      /\(quantity\/day\)/.test(got.pmText) && !/Ann Example|Bo Example|Loader 1/.test(got.pmText), got.pmText.slice(0, 600));
    // Turf and Paving sales' emailed Daily PM report leaves the Crew and
    // Equipment lines out (the owner's "Use recommendations" of 2026-12-23
    // for Turf and 2026-12-25 for Paving); the report printed from the page
    // keeps them, "Not shown at your level".
    const emailed = !/\bCrew\b|\bEquipment\b/.test(got.printed) && !got.printed.includes('Crew ' + NOT);
    assert(`${label}: Daily PM report emailed: no Crew or Equipment line, the trend by the quantity a day, no crew named`,
      emailed && /\(quantity\/day\)/.test(got.printed) && !/Ann Example|Bo Example|Loader 1/.test(got.printed), got.printed.slice(0, 800));
    assert(`${label}: the Email button hands the email window the ${page0.division}_daily_pm report with no Crew or Equipment line, no "${NOT}", no crew named`,
      got.button && got.button.type === page0.division + '_daily_pm' && !/\bCrew\b|\bEquipment\b/.test(got.button.text) && !got.button.text.includes(NOT)
        && /\(quantity\/day\)/.test(got.button.text) && !/Ann Example|Bo Example|Loader 1/.test(got.button.text), J(got.button && { type: got.button.type, text: got.button.text.slice(0, 800) }));
    assert(`${label}: Daily PM report printed from the page: crew and equipment "${NOT}", no crew named`,
      new RegExp('Crew\\s*' + NOT).test(got.win) && new RegExp('Equipment\\s*' + NOT).test(got.win) && !/Ann Example|Bo Example|Loader 1/.test(got.win), String(got.win).slice(0, 800));
    assert(`${label}: schedule PDF: the hours left "${NOT}", the trend by the quantity a day`,
      got.pdf && got.pdf.includes(NOT) && /quantity\/day/.test(got.pdf) && !/~\d+ hrs?/.test(got.pdf), String(got.pdf).slice(0, 800));
  } else {
    assert(`${label}: Schedule tab: the hours left as a figure (control)`, /^\d+ hrs?$/.test(got.hours), J(got));
    assert(`${label}: Schedule tab: the trend by the hour, the crew named (control)`, /efficiency\/hr/.test(got.trend)
      && got.codeLines.some(x => /Ann Example/.test(x)), J({ trend: got.trend, codeLines: got.codeLines }));
    assert(`${label}: Daily PM report: the crew named, the hours left a figure (control)`, /Ann Example/.test(got.det.Crew || '')
      && /^~\d+ hrs?$/.test(got.det['Est. Hrs Remaining'] || '') && !got.pmText.includes(NOT), J(got.det));
    assert(`${label}: the Email button's report names the crew under Crew and Equipment (control)`,
      got.button && got.button.type === page0.division + '_daily_pm' && /Crew\s*(Ann Example|Bo Example)/.test(got.button.text) && /Equipment\s*Loader 1/.test(got.button.text),
      J(got.button && { type: got.button.type, text: got.button.text.slice(0, 800) }));
    assert(`${label}: schedule PDF: the hours left a figure (control)`, /~\d+ hrs?/.test(got.pdf || '') && !String(got.pdf).includes(NOT), String(got.pdf).slice(0, 800));
  }
  assert(`${label}: no page error`, tab.errors.length === 0, J(tab.errors));
  await tab.ctx.close();
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    await setup();
    // This checkout's pages: nothing asked below sales and level 3.
    for (const [who, d] of [['t_l1', 'turf'], ['t_l2', 'turf'], ['p_l1', 'paving'], ['p_l2', 'paving'], ['k_l1', 'kiewit'], ['k_l2', 'kiewit'],
                            ['m_l1', 'mansio'], ['m_l2', 'mansio'], ['mix', 'paving']]) {
      await levelBelow('new', who, PAGES[d], { asks: false });
    }
    // The control: Turf level 3 reads the CRM.
    {
      console.log('\n[build new, turf t_l3: the CRM read (control)]');
      await seed();
      const tab = await openTab('new', 't_l3', PAGES.turf);
      const asked = crmKeysAsked(tab.log);
      assert('build new, turf t_l3: the CRM asked for and read', asked.includes('fct_crm_people') && await tab.page.evaluate(() => crmPeople.length) === 1, J(asked));
      assert('build new, turf t_l3: the CRM\'s pick lists filled, once', crmSeeds(tab.log).length === 1 && crmSeeds(tab.log)[0].status === 200, J(crmSeeds(tab.log)));
      assert('build new, turf t_l3: no page error', tab.errors.length === 0, J(tab.errors));
      await tab.ctx.close();
    }
    // Older tabs, left open: refused quietly, nothing written.
    for (const build of [8, 7]) {
      for (const [who, d] of [['t_l1', 'turf'], ['t_l2', 'turf'], ['p_l1', 'paving'], ['p_l2', 'paving']]) {
        await levelBelow(build, who, PAGES[d], { asks: true });
      }
    }
    await levelBelow(8, 'k_l2', PAGES.kiewit, { asks: true });
    // Sales: the job without its card; its save keeps the card.
    for (const build of ['new', 8, 7]) {
      await salesTab(build, 't_sales', PAGES.turf);
      await salesTab(build, 'p_sales', PAGES.paving);
    }
    await salesTab('new', 'mix', PAGES.turf);
    // Turf sales' Construction Schedule.
    for (const build of ['new', 8]) await constructionSchedule(build);
    // What the Schedule tab and the Daily PM report say of hours sales is not sent.
    for (const [who, d, sales] of [['t_sales', 'turf', true], ['p_sales', 'paving', true], ['t_l1', 'turf', false], ['p_l1', 'paving', false]]) {
      await scheduleWords(who, PAGES[d], sales);
    }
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
