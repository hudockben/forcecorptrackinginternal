#!/usr/bin/env node
'use strict';
/**
 * Turf level 2 and the construction schedule (owner's call, 2026-12-23:
 * "match the pages"), in a real browser at 1280x800 over the real handlers
 * and a real Postgres, signed in with real tokens.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-turf-l2-schedule-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser)
 *
 * The server now takes no change to a Turf schedule from Turf level 2, whose
 * page shows no Construction tab. Many people keep a job page open for days,
 * so each check runs on this checkout's Turf page (build 8) and on the first
 * build 8 page (abb0f50a), the oldest such page the server still takes job
 * saves from:
 *
 *   Turf level 2, left open: the page offers no Construction tab (nor its
 *   menu item); as it loads, through two minutes of polls and as each tab it
 *   offers is opened, it sends no write of any construction schedule or
 *   template, still reads the job's schedule (the bid's completion badges)
 *   and is answered 200, shows no error banner and has no page error; the
 *   schedule and its version as stored;
 *   Turf level 2, the hidden tab reached by hand (not something the page
 *   offers): a task edited is sent once and refused (403), the tab says "Not
 *   saved: Your level in this division cannot change a construction
 *   schedule.", the job notice says the change was not saved, it is not
 *   sent again through two minutes (no retry), the edit stays on the screen,
 *   nothing stored, no page error *;
 *   Kiewit Pinetree and Kiewit Mansio level 2 (this checkout's pages, and
 *   Kiewit Pinetree's of build 8): the Construction tab offered, a task
 *   edited saves ("Saved"), stored (guard);
 *   Turf sales and level 3 (control): the tab offered, a task edited saves;
 *   the sales save keeps the stored PM.
 *
 * The starred checks fail on the code before (0cfb1082): the save landed.
 * The pages are read from git: a clone missing abb0f50a prints SKIP and
 * exits non-zero (a skip is not a pass; `git fetch --deepen=300`). Only this
 * test's company (TL2SCHBR) is written, and it is taken off.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'turf-l2-schedule-browser-secret';
process.env.DATABASE_URL = URL_;
delete process.env.ANTHROPIC_API_KEY;
const CO = 'TL2SCHBR';

// ── The builds ───────────────────────────────────────────────────────────
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
function commitOf(ref) { try { return git('rev-parse', '--verify', '--quiet', ref + '^{commit}').trim(); } catch { return ''; } }
const BUILDS = { 8: commitOf('abb0f50a') };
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
const JV = require(path.join(ROOT, 'api/lib/job-version.js'));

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
  t_l2: { turf: 'level2' }, t_l3: { turf: 'level3' }, t_sales: { turf: 'sales' },
  k_l2: { kiewit: 'level2' }, m_l2: { mansio: 'level2' },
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
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Schedule Levels Browser Test', $2)`, [CO, ['turf', 'kiewit', 'mansio']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const username = 'tl2schbr_' + name;
    const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'level1', $3::jsonb) RETURNING id`,
      [username, CO, JSON.stringify(roles)]);
    U[name] = {
      token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }),
      // What sign-in hands the page (login.js), for its own idea of the level.
      user: { id: row.id, username, name: username, companyCode: CO, role: Object.values(roles)[0], divisionRoles: roles,
              allowedDivisions: Object.keys(roles), isPlatformAdmin: false },
    };
  }
}
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 minute')
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW() - interval '1 minute'`, [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const versionOf = async key => { const r = await q(`SELECT ${JV.VERSION_SQL} AS v FROM app_data WHERE key = $1`, [CO + ':' + key]); return r.length ? r[0].v : null; };
const snap = async key => J({ value: await getKey(key), v: await versionOf(key) });

// ── What is stored ───────────────────────────────────────────────────────
const JOB = 'tl2bjob';
const PM = 'Robin Example';
const day = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const RECORD = () => ({
  id: JOB, 'project-name': 'East Field', 'job-number': '26-901', status: 'In Progress', client: 'Example Park District',
  pm: PM, 'start-date': day(30), 'end-date': day(-90),
  bidItems: [{ id: 'b1', cost_code: 'Sod', sub_code: 'Install', unit: 'SY', quantity: '1000', unit_cost: '20', change_orders: [] }],
});
const SCHEDULE = () => ({
  v: 1, workWeek: 5,
  header: { heading: 'Example Park District', projectTitle: 'East Field', pm: PM, company: 'Example Co', date: '2027-01-04' },
  rows: [{ id: 'cst1', kind: 'task', status: 'Not Yet Started', priority: 'High', start: '', end: '', duration: '5', sched: 'seq', offField: false,
           code: 'Sod', subcode: 'Install', description: 'Mobilize', deliverable: '', pct: 0, deps: [] }],
});
const PAGES = {
  turf:   { file: 'tracker.html', division: 'turf', prefix: 'fct_' },
  kiewit: { file: 'kiewit-pinetree.html', division: 'kiewit', prefix: 'fct_kiewit_' },
  mansio: { file: 'kiewit-mansio.html', division: 'mansio', prefix: 'fct_mansio_' },
};
const schedKey = page0 => page0.prefix + 'conschedule_' + JOB;
async function seed() {
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM trucking_entries WHERE company_code = $1', [CO]);
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  for (const page0 of Object.values(PAGES)) {
    await putKey(page0.prefix + 'project_' + JOB, RECORD());
    await putKey(page0.prefix + 'projects_index', { ids: [JOB], _ts: 1000 });
    await putKey(page0.prefix + 'lists', { equipment: [{ name: 'Loader 1', unit_cost: 85 }], employees: [{ name: 'Ann Example', non_prevailing_rate: 30, job_class: 'Laborer' }], suppliers: [] });
    await putKey(schedKey(page0), SCHEDULE());
  }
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

// Each write is handed to its handler in the order the page sent it, one at
// a time: what reaches the server first is answered first.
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
  const errors = [], log = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ t, user, division }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'kiewit', 'mansio', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // A minute's timers are held, and run when the test says a minute has
    // gone; the shorter ones (the presence list, Home's feeds, Procurement)
    // run as they do.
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
// No request for a while, and none still being answered.
async function quiet(log, ms = 1500) {
  let last = -1;
  await until(async () => {
    const n = log.length, open = log.some(e => e.status === undefined);
    const done = n === last && !open; last = n; if (!done) await sleep(ms); return done;
  }, 60000);
  await chain;
}
// A minute gone by: each of the page's minute timers runs once (the jobs
// poll and the rest, the retry of a parked save, the lists' poll).
async function minute(tab) {
  const n0 = tab.log.length;
  await tab.page.evaluate(() => { for (const fn of window.__minute || []) { try { fn(); } catch (_) { /* its own */ } } });
  await sleep(300);
  await quiet(tab.log, 800);
  return tab.log.slice(n0);
}
const SCHED_RE = /conschedule_/;
const schedWrites = log => log.filter(e => e.m !== 'GET' && e.keys.some(k => SCHED_RE.test(k)));
const schedReads = (log, key) => log.filter(e => e.m === 'GET' && e.keys.includes(key));
const banner = pg => pg.evaluate(() => {
  const b = document.getElementById('save-error-banner'), m = document.getElementById('save-error-msg');
  const lines = [...document.querySelectorAll('#job-notices .job-notice .job-notice-msg')].map(el => el.textContent);
  if (lines.length) return { shown: true, text: lines.join(' | ') };
  return { shown: Boolean(b && b.style.display !== 'none'), text: m ? m.textContent : '' };
});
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
// What the page offers of the Construction tab: in its tabs, and its menu item shown.
const offered = pg => pg.evaluate(() => {
  const item = document.getElementById('schedules-item-construction');
  return { inTabs: Boolean(perm.visibleTabs && perm.visibleTabs.has('construction')) || !perm.visibleTabs,
           item: Boolean(item && getComputedStyle(item).display !== 'none') };
});
const ind = pg => pg.evaluate(() => { const el = document.getElementById('cs-save-ind'); return el ? el.textContent : ''; });
// The job opened in the Construction tab, its first task's description edited, and saved.
async function editTask(tab, words) {
  await tab.page.evaluate(job => _csLoadJob(job), JOB);
  const loaded = await until(() => tab.page.evaluate(() => Boolean(typeof _csData !== 'undefined' && _csData && _csData.rows)), 15000);
  const rowId = await tab.page.evaluate(() => (_csData.rows.find(r => r.kind === 'task') || {}).id);
  await tab.page.evaluate(({ id, words }) => { _csEdit(id, 'description', words); _csSaveNow(); }, { id: rowId, words });
  return { loaded, rowId };
}

const REFUSED = 'Your level in this division cannot change a construction schedule.';

async function turfLevel2Open(build) {
  const label = `build ${build}, Turf level 2, left open`;
  console.log(`\n[${label}]`);
  await seed();
  const key = schedKey(PAGES.turf);
  const before = await snap(key);
  const tab = await openTab(build, 't_l2', PAGES.turf);
  const off = await offered(tab.page);
  assert(`${label}: no Construction tab offered, nor its menu item`, !off.inTabs && !off.item, J(off));
  const reads = schedReads(tab.log, key);
  assert(`${label}: it reads the job's schedule as it loads (the bid's completion badges), answered 200`,
    reads.length > 0 && reads.every(e => e.status === 200), J(reads));
  const m1 = await minute(tab);
  const m2 = await minute(tab);
  assert(`${label}: the polls run (not vacuous)`, m1.length > 0 && m2.length > 0, J(m1));
  const r = await eachTab(tab);
  const bad = r.out.filter(x => !x.opened || !x.shown || x.errors.length);
  assert(`${label}: each tab it offers (${r.tabs.join(', ')}) opens and shows, no error`, r.tabs.length > 0 && bad.length === 0, J(bad));
  await minute(tab);
  assert(`${label}: no write of any construction schedule or template, as it loads, through two minutes of polls or as its tabs open`,
    schedWrites(tab.log).length === 0, J(schedWrites(tab.log)));
  const b = await banner(tab.page);
  assert(`${label}: no error banner`, !b.shown, J(b));
  assert(`${label}: no page error`, tab.errors.length === 0, J(tab.errors));
  assert(`${label}: the schedule and its version as stored`, (await snap(key)) === before, await snap(key));
  await tab.ctx.close();
}

async function turfLevel2ByHand(build) {
  const label = `build ${build}, Turf level 2, the hidden Construction tab reached by hand`;
  console.log(`\n[${label}]`);
  await seed();
  const key = schedKey(PAGES.turf);
  const before = await snap(key);
  const tab = await openTab(build, 't_l2', PAGES.turf);
  // Not something the page offers: its menu item is hidden.
  await tab.page.evaluate(() => schedulesSwitchTab('construction'));
  await quiet(tab.log, 600);
  const n0 = tab.log.length;
  const { loaded } = await editTask(tab, 'Mobilize by level 2');
  const said = await until(async () => /Not saved/.test(await ind(tab.page)), 15000);
  await quiet(tab.log, 800);
  const sent = schedWrites(tab.log.slice(n0));
  assert(`${label}: the job's schedule loads`, loaded, '');
  assert(`* ${label}: a task edited is sent once and refused (403)`, sent.length === 1 && sent[0].m === 'PUT' && sent[0].key === key && sent[0].status === 403, J(sent));
  assert(`* ${label}: the tab says "Not saved: ${REFUSED}"`, said && (await ind(tab.page)) === '⚠ Not saved: ' + REFUSED, await ind(tab.page));
  const b = await banner(tab.page);
  assert(`* ${label}: the job notice says the change was not saved, and why`, b.shown && /was not saved/.test(b.text) && b.text.includes(REFUSED), J(b));
  await minute(tab);
  await minute(tab);
  assert(`${label}: not sent again through two minutes (no retry)`, schedWrites(tab.log.slice(n0)).length === 1, J(schedWrites(tab.log.slice(n0))));
  const held = await tab.page.evaluate(() => ({ desc: _csData && _csData.rows[0] && _csData.rows[0].description, dirty: _csIsDirty() }));
  assert(`${label}: the edit stays on the screen, not counted as a change still to save`, held.desc === 'Mobilize by level 2' && held.dirty === false, J(held));
  assert(`* ${label}: nothing stored, the version as it was`, (await snap(key)) === before, await snap(key));
  assert(`${label}: no page error`, tab.errors.length === 0, J(tab.errors));
  await tab.ctx.close();
}

async function saves(build, who, page0, { keepsPm = false } = {}) {
  const label = `build ${build}, ${page0.division} ${who}, Construction Schedule`;
  console.log(`\n[${label}]`);
  await seed();
  const key = schedKey(page0);
  const tab = await openTab(build, who, page0);
  const off = await offered(tab.page);
  assert(`${label}: the Construction tab offered`, off.inTabs && off.item, J(off));
  await tab.page.evaluate(() => document.getElementById('schedules-item-construction').click());
  await quiet(tab.log, 600);
  const n0 = tab.log.length;
  const words = 'Mobilize by ' + who;
  const { loaded } = await editTask(tab, words);
  const saved = await until(async () => /Saved/.test(await ind(tab.page)), 15000);
  await quiet(tab.log, 800);
  const v = await getKey(key);
  const sent = schedWrites(tab.log.slice(n0));
  assert(`${label}: a task edited saves ("Saved"), answered 200, stored`, loaded && saved && sent.length >= 1 && sent.every(e => e.status === 200)
    && v && v.rows && v.rows[0].description === words, `${await ind(tab.page)} ${J(sent)} ${J(v && v.rows)}`);
  if (keepsPm) assert(`${label}: the stored PM kept`, v && v.header && v.header.pm === PM, J(v && v.header));
  assert(`${label}: no "Not saved"`, !/Not saved|⚠/.test(await ind(tab.page)), await ind(tab.page));
  assert(`${label}: no page error`, tab.errors.length === 0, J(tab.errors));
  await tab.ctx.close();
}

(async () => {
  BASE = await new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    await setup();
    for (const build of ['new', 8]) {
      await turfLevel2Open(build);
      await turfLevel2ByHand(build);
    }
    for (const build of ['new', 8]) await saves(build, 'k_l2', PAGES.kiewit);
    await saves('new', 'm_l2', PAGES.mansio);
    await saves('new', 't_l3', PAGES.turf);
    await saves('new', 't_sales', PAGES.turf, { keepsPm: true });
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
