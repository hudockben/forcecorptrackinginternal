#!/usr/bin/env node
'use strict';
/**
 * Truck hauls by level, in a real browser, over the real handlers and a real
 * Postgres: trucking.html's Scheduler tab (both dispatch boards, saved whole
 * through /api/data) by the login's Truck Tracking level, and the crew
 * Scheduler's haul rows (scheduler.html, saved through /api/scheduler/trucking)
 * by its Scheduler level. Level 1 changes no haul; level 2 hauls dated the
 * office's day (New York) or later; level 3 and admin any haul.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-dispatch-levels-browser.js
 *      (Chromium at PW_CHROMIUM or /opt/pw-browsers/chromium; skips when
 *       playwright is missing). ONLY=<words> runs the sections whose names
 *       hold them.
 *
 *  1. trucking.html at levels 1, 2 and 3: every way to add, change, delete or
 *     hide a haul offered or not — the week's cells and "+", the day's
 *     "+ Add assignment", the timeline, the open-driver chips, the editor's
 *     Save and Delete, the driver picker — with the line at the office's day,
 *     in a browser whose own date is not New York's.
 *  2. scheduler.html at Scheduler levels 1, 2 and 3: a haul's drag, grip,
 *     right-click take-off, move, a new haul on a trucking job (placeOnJob),
 *     Copy week; the same line.
 *  3. trucking.html at level 2: a past edit the server does not take (forced
 *     past the page), then, within 300 ms of that answer, an edit it does:
 *     the second is stored, the first is not, the page shows the stored haul
 *     and says so, and ends saved.
 *  4. scheduler.html at level 2: Ctrl+Z puts back the hauls the level
 *     changes and leaves a past one as the board shows it; a login whose
 *     level dropped since the page opened is answered notSaved, said, and the
 *     board read again.
 *  5. trucking.html at level 1: a Manage Lists merge renames hauls on both
 *     sides of the office's day — the lists save answered before the boards
 *     save; no Undo offered, and the line says why.
 *  6. Old pages: the 956b1778 builds of trucking.html and scheduler.html
 *     against this server at levels 1 and 2 — a past edit is answered 200 and
 *     not stored, the page keeps working (a forward edit at level 2 lands),
 *     and the next read shows what is stored.
 *
 * Company DLVLTEST; invented drivers and jobs; every row it stores is deleted
 * at the end.
 */

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const fs     = require('fs');
const path   = require('path');
const http   = require('http');
const Module = require('module');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [process.env.PW_CHROMIUM, '/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome']
  .find(p => p && fs.existsSync(p));
if (!CHROME) { console.log('no Chrome/Chromium on this box — skipping'); process.exit(0); }

const { Pool, types } = require('pg');
types.setTypeParser(1082, v => v);
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = process.env.JWT_SECRET || 'dispatch-levels-browser-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
delete process.env.ANTHROPIC_API_KEY;

const pool = new Pool({ connectionString: URL_, max: 8 });
const makeSql = c => {
  const run = (text, values) => c.query(text, values).then(r => r.rows);
  const f = (strings, ...values) => {
    let text = '', vals = values;
    if (typeof strings === 'string') { text = strings; vals = values[0] || []; }
    else strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    let p = null; const go = () => (p = p || run(text, vals));
    return { text, values: vals, then(a, b) { return go().then(a, b); }, catch(b) { return go().catch(b); }, finally(x) { return go().finally(x); } };
  };
  f.transaction = async (arr) => {
    const list = typeof arr === 'function' ? arr(f) : arr;
    const cl = await c.connect();
    try { await cl.query('BEGIN'); const out = []; for (const x of list) out.push((await cl.query(x.text, x.values)).rows); await cl.query('COMMIT'); return out; }
    catch (e) { await cl.query('ROLLBACK').catch(() => {}); throw e; } finally { cl.release(); }
  };
  f.query = (text, values) => run(text, values);
  return f;
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
const HANDLERS = {
  '/api/scheduler/board':    require(path.join(ROOT, 'api/scheduler/board.js')),
  '/api/scheduler/trucking': require(path.join(ROOT, 'api/scheduler/trucking.js')),
  '/api/truck-division':     require(path.join(ROOT, 'api/truck-division.js')),
};
const DATA = require(path.join(ROOT, 'api/data/[key].js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 1200) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const J = v => JSON.stringify(v);
async function until(fn, ms = 10000, step = 100) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v || Date.now() > end) return v; await sleep(step); }
}
const ONLY = (process.env.ONLY || '').toLowerCase();
const wanted = name => !ONLY || ONLY.split(/\s+/).some(w => name.toLowerCase().includes(w));

// ── The days ────────────────────────────────────────────────────────────────
// The office's day, as the server holds the line on it (New York), and a
// browser whose own date is a different one: a page that took its own date
// for the line would draw it a day off.
const nyDay = (d = new Date()) => {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
  const g = t => p.find(x => x.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')}`;
};
const dayIn = tz => {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const g = t => p.find(x => x.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')}`;
};
const addDays = (ds, n) => { const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const T = nyDay(), P = addDays(T, -1), F = addDays(T, 2);
const TZ = ['Pacific/Kiritimati', 'Pacific/Pago_Pago'].find(z => dayIn(z) !== T) || 'Pacific/Kiritimati';

// ── The company ─────────────────────────────────────────────────────────────
const CO = 'DLVLTEST';
const BOARD = 'fct_trucking_schedule';
const PEOPLE = {
  t1: { roles: { trucking: 'level1' } },
  t2: { roles: { trucking: 'level2' } },
  t3: { roles: { trucking: 'level3' } },
  s1: { roles: { scheduler: 'level1' } },
  s2: { roles: { scheduler: 'level2' } },
  s3: { roles: { scheduler: 'level3' } },
};
const IDS = {}, TOKENS = {};
const haul = (id, driver, extra = {}) => Object.assign({ id, driver, division: 'trucking', project: 'Test Job 100',
  customer: 'Test Job 100', unit: 'T-10', start: '07:00', end: '15:00', notes: 'as set' }, extra);
const LISTS = () => ({
  drivers: ['Driver One', 'Driver Two', 'Driver Three', 'Driver Four', 'Driver Nine', 'Driver Ten'],
  customers: ['Test Job 100'], units: [{ name: 'T-10', number: '10', type: 'triaxle' }],
  locations: [], materials: [], removed: { drivers: [], customers: [], units: [], materials: [] },
});
const BOARD_VALUE = (extra = {}) => ({ version: 1, hidden: [], deleted: {}, assignments: Object.assign({
  [P]: [haul('hp', 'Driver One')],
  [T]: [haul('ht', 'Driver Two')],
  [F]: [haul('hf', 'Driver Three')],
}, extra) });

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1', [CO + ':%']).catch(() => {});
  for (const t of ['record_tombstones', 'record_tombstone_rejects', 'trucking_driver_reports', 'truck_division_entries',
                   'truck_division_units', 'dropdown_lists', 'employees', 'equipment_list']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 hour')
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [CO + ':' + key, J(value)]);
const getKey = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const storedHaul = async (id, key = BOARD) => {
  const v = await getKey(key);
  for (const [d, list] of Object.entries((v && v.assignments) || {})) {
    const h = (list || []).find(x => x && x.id === id);
    if (h) return Object.assign({ _date: d }, h);
  }
  return null;
};
async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Dispatch Levels Browser Co', '{trucking,scheduler}')", [CO]);
  for (const [name, p] of Object.entries(PEOPLE)) {
    const username = 'dlvl_' + name;
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', 'level1', $3, false) RETURNING id`, [username, CO, J(p.roles)]))[0].id;
    IDS[name] = id;
    TOKENS[name] = jwt.sign({ userId: id, username, companyCode: CO, role: 'level1', divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
}
async function seed(boardExtra, lists) {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]).catch(() => {});
  for (const t of ['truck_division_entries', 'truck_division_units', 'dropdown_lists']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  await putKey(BOARD, BOARD_VALUE(boardExtra));
  await putKey('fct_trucking_labor_schedule', { version: 1, hidden: [], deleted: {}, assignments: {} });
  // One Truck Tracking row: the division read serves the lists blob only
  // beside rows of its own.
  await putKey('fct_truck_division', [{ id: 'te1', date: P, driver: 'Driver One', customer: 'Test Job 100', unit: 'T-10', hours: '8' }]);
  await putKey('fct_truck_division_lists', lists || LISTS());
  await putKey('fct_scheduler_assignments', { version: 1, assignments: {}, siteTimes: {} });
  await putKey('fct_projects_index', { ids: [], _ts: 1 });
}
const setRoles = (name, roles) => q('UPDATE users SET division_roles = $1 WHERE id = $2', [J(roles), IDS[name]]);

// ── The server: this checkout's pages (and the 956b1778 builds under /old/),
//    the handlers in-process ─────────────────────────────────────────────────
const OLD_REV = '956b177859ad28035169230ea0eec1cdb3e12ced';
const OLD = {};
for (const f of ['trucking.html', 'scheduler.html']) {
  try { OLD[f] = execFileSync('git', ['show', OLD_REV + ':' + f], { cwd: ROOT, maxBuffer: 64 << 20 }).toString('utf8'); }
  catch { OLD[f] = null; }
}
const TYPES = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
function readBody(req) {
  return new Promise(resolve => {
    let s = '';
    req.on('data', d => { s += d; });
    req.on('end', () => resolve(s));
    req.on('error', () => resolve(s));
  });
}
// The drivers' sign-ins (username → driver name), as /api/driver/logins
// keeps them: a case sets them, the page reads and writes them.
let LOGINS = {};
const STUBS = {
  '/api/timesheet-jobs': () => ({ jobs: [{ id: 'Test Job 100', label: 'Test Job 100' }] }),
  '/api/trucking-driver-reports': () => ({ reports: [] }),
  '/api/driver/logins': (method, body) => {
    if (method === 'PUT' && body && body.map && typeof body.map === 'object') LOGINS = body.map;
    return { map: LOGINS, users: Object.keys(LOGINS).map(username => ({ username })) };
  },
};
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (p.startsWith('/api/')) {
    let body = {};
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const raw = await readBody(req);
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    }
    const query = Object.fromEntries(u.searchParams);
    if (STUBS[p]) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(J(STUBS[p](req.method, body))); }
    let h = HANDLERS[p];
    if (!h && p.startsWith('/api/data/')) { h = DATA; query.key = decodeURIComponent(p.slice('/api/data/'.length)); }
    if (!h) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(J({ ok: true })); }
    const vreq = { method: req.method, url: req.url, query, body, headers: req.headers };
    res.status = c => { res.statusCode = c; return res; };
    res.json = o => { if (!res.headersSent) res.setHeader('Content-Type', 'application/json'); res.end(J(o)); return res; };
    res.send = o => { res.end(typeof o === 'string' ? o : J(o)); return res; };
    const warn = console.warn;
    console.warn = () => {};   // the refusals the server logs are what these cases make
    try { await h(vreq, res); }
    catch (e) {
      console.log('    (handler threw)', p, e.message);
      if (!res.headersSent) { res.statusCode = 500; res.end('{"error":"threw"}'); }
    } finally { console.warn = warn; }
    if (!res.writableEnded) res.end();
    return;
  }
  let rel = decodeURIComponent(p === '/' ? '/index.html' : p);
  if (rel.startsWith('/old/')) {
    const name = rel.slice(5);
    if (OLD[name] != null) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(OLD[name]); }
    rel = '/' + name;
  }
  const f = path.join(ROOT, rel);
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

// ── Browser helpers ─────────────────────────────────────────────────────────
const EXPECTED = /Failed to load resource: the server responded with a status of (400|403|404|409|429|503)/;
let browser;
function userFor(name) {
  const p = PEOPLE[name];
  return { id: IDS[name], userId: IDS[name], username: 'dlvl_' + name, role: 'level1', companyCode: CO, companyName: 'Dispatch Levels Browser Co',
    divisionRoles: p.roles, allowedDivisions: Object.keys(p.roles), isPlatformAdmin: false };
}
// A page, its API requests logged; `hold(match, ms)` keeps the answers to the
// requests it picks back that long; `noWrites` sends no write at all. The
// crew Scheduler's board is read as of the day before the office's — a page
// open since yesterday, the one way it holds a haul dated before the office's
// day (the server serves no trucking day before that, whatever is asked).
async function open(name, file, { old = false, noWrites = false } = {}) {
  const ctx = await browser.newContext({ timezoneId: TZ, viewport: { width: 1500, height: 950 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const tab = { ctx, page, log: [], errors: [], holds: [], sendHolds: [], fails: [] };
  page.on('pageerror', e => tab.errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text()) && !(noWrites && /net::ERR_FAILED/.test(m.text()))) tab.errors.push('console: ' + m.text()); });
  page.on('dialog', d => d.accept().catch(() => {}));
  const division = file === 'trucking.html' ? 'trucking' : 'scheduler';
  await page.addInitScript(({ token, u, division }) => {
    localStorage.setItem('fct_token', token);
    localStorage.setItem('fct_user', JSON.stringify(u));
    localStorage.setItem('fct_division', division);
    localStorage.setItem('fct_mathis_scope_hint', 'done');
    ['trucking', 'scheduler', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // No minute-long polls in a test that lasts seconds.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { token: TOKENS[name], u: userFor(name), division });
  await page.route('**/api/**', async route => {
    const rq = route.request();
    const u = new URL(rq.url());
    const e = { m: rq.method(), path: decodeURIComponent(u.pathname), at: Date.now(), body: rq.postData() || '' };
    tab.log.push(e);
    if (noWrites && e.m !== 'GET') { e.status = 0; return route.abort().catch(() => {}); }
    // The day the page itself asks its board for, before the harness puts it
    // a day back.
    if (e.path === '/api/scheduler/board') e.today = u.searchParams.get('today');
    try {
      // Held before it reaches the server (`holdSend`), or answered 503
      // without reaching it (`fail`).
      const hs = tab.sendHolds.find(x => x.match(e));
      if (hs) await hs.promise;
      e.sentAt = Date.now();
      if (tab.fails.some(m => m(e))) {
        e.status = 503; e.answer = '{"error":"test: not taken"}'; e.answeredAt = Date.now();
        return await route.fulfill({ status: 503, contentType: 'application/json', body: e.answer });
      }
      const asked = new URL(rq.url());
      if (asked.pathname === '/api/scheduler/board') asked.searchParams.set('today', P);
      const resp = await route.fetch({ url: asked.toString() });
      e.status = resp.status();
      try { e.answer = await resp.text(); } catch { e.answer = ''; }
      const h = tab.holds.find(x => x.match(e));
      if (h) await h.promise;
      e.answeredAt = Date.now();
      await route.fulfill({ response: resp, body: e.answer });
    } catch (err) { e.status = 0; e.err = err.message; await route.abort().catch(() => {}); }
  });
  tab.hold = (match, ms) => { const h = { match }; h.promise = sleep(ms); tab.holds.push(h); };
  tab.holdSend = (match, ms) => { const h = { match }; h.promise = sleep(ms); tab.sendHolds.push(h); };
  tab.fail = match => tab.fails.push(match);
  await page.goto((await BASE) + (old ? '/old/' : '/') + file);
  return tab;
}
async function openTrucking(name, opts) {
  const tab = await open(name, 'trucking.html', opts);
  const { page } = tab;
  await page.waitForFunction(() => typeof schedS === 'function' && typeof _divEntriesLoaded !== 'undefined' && _divEntriesLoaded, null, { timeout: 30000 });
  await page.click('.tab-btn[data-tab="scheduler"]');
  await page.waitForFunction(() => schedS('trucking').loaded, null, { timeout: 15000 });
  return tab;
}
async function openScheduler(name, opts) {
  const tab = await open(name, 'scheduler.html', opts);
  await tab.page.waitForFunction(() => typeof state !== 'undefined' && state.board && Array.isArray(state.board.jobs), null, { timeout: 30000 });
  await tab.page.evaluate(day => { setBoardSpan('week'); state.weekAnchor = new Date(day + 'T12:00:00'); render(); }, P);
  await sleep(300);
  return tab;
}
const close = async tab => { try { await tab.ctx.close(); } catch { /* gone */ } };
const writes = (tab, re) => tab.log.filter(e => e.m !== 'GET' && re.test(e.path));

// ── 1. trucking.html: what each level is offered ───────────────────────────
// Everything read off the page as drawn; nothing is saved (noWrites).
async function truckingOffers(tab) {
  return tab.page.evaluate(({ P, T }) => {
    const st = schedS('trucking');
    const root = () => document.getElementById('sched-board-trucking');
    const out = {};
    const week = day => {
      st.anchor = day; st.view = 'week'; renderScheduler('trucking');
      const adds = [...root().querySelectorAll('.sch-add')].map(b => b.getAttribute('onclick') || '');
      const cells = [...root().querySelectorAll('td.sch-cell')].map(td => td.getAttribute('onclick') || '');
      return { plus: adds.some(s => s.includes(`'${day}'`)), cell: cells.some(s => s.includes(`'${day}'`)) };
    };
    const dayView = day => {
      st.anchor = day; st.view = 'day'; renderScheduler('trucking');
      return {
        add: [...root().querySelectorAll('button')].some(b => /\+ Add assignment/.test(b.textContent)),
        track: !!root().querySelector('.sch-tl-track[onclick]'),
        chip: !!root().querySelector('button.sch-open-chip'),
      };
    };
    const editor = (day, id) => {
      schedEditAssign(day, id);
      const body = document.getElementById('sched-modal-body');
      const open = document.getElementById('sched-backdrop').classList.contains('open');
      const r = {
        open,
        save: !!body.querySelector('button[onclick="schedSaveEditor()"]'),
        del: !!body.querySelector('button[onclick="schedDeleteEditor()"]'),
        typed: [...body.querySelectorAll('input, select, textarea')].some(el => !el.disabled),
      };
      schedCloseEditor();
      return r;
    };
    out.weekP = week(P); out.weekT = week(T);
    out.dayP = dayView(P); out.dayT = dayView(T);
    out.edP = editor(P, 'hp'); out.edT = editor(T, 'ht');
    schedAddAssign(P, -1);
    out.addP = document.getElementById('sched-backdrop').classList.contains('open'); schedCloseEditor();
    schedAddAssign(T, -1);
    out.addT = document.getElementById('sched-backdrop').classList.contains('open'); schedCloseEditor();
    schedOpenPicker();
    const pick = document.getElementById('sched-pick-body');
    out.pickToggle = [...pick.querySelectorAll('input[type=checkbox]')].some(cb => !cb.disabled);
    out.pickBulk = !!pick.querySelector('button[onclick^="schedPickAll"]');
    schedClosePicker();
    return out;
  }, { P, T });
}
async function sectionTruckingOffers() {
  console.log(`\n[1. trucking.html's Scheduler tab by Truck Tracking level — office's day ${T}, the browser's own ${dayIn(TZ)} (${TZ})]`);
  await seed();
  for (const name of ['t1', 't2', 't3']) {
    const tab = await openTrucking(name, { noWrites: true });
    const o = await truckingOffers(tab);
    const lv = name.slice(1);
    const any = lv === '3', from = lv === '2';
    const all = (cond, label, got) => ok(`level ${lv}: ${label}`, cond, J(got));
    all(o.weekP.plus === any && o.weekP.cell === any, `the week's cell and "+" on ${P} (the day before the office's) ${any ? 'offered' : 'not offered'}`, o.weekP);
    all(o.weekT.plus === (any || from) && o.weekT.cell === (any || from), `the week's cell and "+" on ${T} (the office's day) ${any || from ? 'offered' : 'not offered'}`, o.weekT);
    all(o.dayP.add === any && o.dayP.track === any && o.dayP.chip === any, `${P}'s "+ Add assignment", timeline and open-driver chips ${any ? 'offered' : 'not offered'}`, o.dayP);
    all(o.dayT.add === (any || from) && o.dayT.track === (any || from) && o.dayT.chip === (any || from), `${T}'s "+ Add assignment", timeline and open-driver chips ${any || from ? 'offered' : 'not offered'}`, o.dayT);
    all(o.edP.open && o.edP.save === any && o.edP.del === any && o.edP.typed === any, `the haul on ${P} opens ${any ? 'with Save and Delete' : 'to be read: no Save, no Delete, nothing to type into'}`, o.edP);
    all(o.edT.open && o.edT.save === (any || from) && o.edT.del === (any || from) && o.edT.typed === (any || from), `the haul on ${T} opens ${any || from ? 'with Save and Delete' : 'to be read only'}`, o.edT);
    all(o.addP === any && o.addT === (any || from), `a new haul's editor opens on ${P}: ${any}, on ${T}: ${any || from}`, { addP: o.addP, addT: o.addT });
    all(o.pickToggle === (any || from) && o.pickBulk === (any || from), `the driver picker's hide and show ${any || from ? 'offered' : 'shown, not offered'}`, { toggle: o.pickToggle, bulk: o.pickBulk });
    ok(`level ${lv}: no page error`, !tab.errors.length, tab.errors);
    await close(tab);
  }
}

// ── 2. scheduler.html: what each level is offered on a haul ────────────────
const HK = id => 'tk\u00a6' + BOARD + '\u00a6' + id;
async function schedulerOffers(tab) {
  return tab.page.evaluate(({ P, T, F, hp, ht }) => {
    const out = {};
    const snap = JSON.stringify(state.assignments), anchor = state.weekAnchor;
    const reset = () => { state.assignments = JSON.parse(snap); state.weekAnchor = anchor; clearTimeout(_saveTimer); _dirtyAssign = false; render(); };
    const chip = id => document.querySelector(`.asn[data-aid="${CSS.escape(id)}"]`);
    const has = (date, id) => (state.assignments[date] || []).some(a => a.id === id);
    out.dragP = chip(hp) && chip(hp).getAttribute('draggable') === 'true';
    out.dragT = chip(ht) && chip(ht).getAttribute('draggable') === 'true';
    out.gripP = !!(chip(hp) && chip(hp).querySelector('[data-pfill]'));
    // A drag begun on it: taken up or not.
    const dragFrom = id => { _drag = null; chip(id).dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() })); const r = !!_drag; _drag = null; _clearDragging(); return r; };
    out.dragStartP = dragFrom(hp); out.dragStartT = dragFrom(ht);
    // Right-click take-off.
    chip(hp).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    out.ctxP = !has(P, hp); reset();
    chip(ht).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    out.ctxT = !has(T, ht); reset();
    // A move to two days on, on the same trucking job.
    const jobId = state.assignments[P].find(a => a.id === hp).jobId;
    dropOnJobCell(P, hp, { kind: 'job', date: F, division: 'trucking', jobId, costCode: '' }, false);
    out.moveP = !has(P, hp); reset();
    dropOnJobCell(T, ht, { kind: 'job', date: F, division: 'trucking', jobId, costCode: '' }, false);
    out.moveT = !has(T, ht); reset();
    // A crew member and the machine he runs, dragged off their own job onto
    // the trucking job (a new haul there): neither leaves his job where the
    // haul is not made.
    const crewDrop = date => {
      const w = { id: 'w1', resource: 'Worker Ten', kind: 'emp', division: 'turf', jobId: 'tj1', jobName: 'Test Job 200', costCode: '' };
      const m = { id: 'm1', resource: 'Machine 10', kind: 'equip', op: 'Worker Ten', division: 'turf', jobId: 'tj1', jobName: 'Test Job 200', costCode: '' };
      (state.assignments[date] = state.assignments[date] || []).push(w, m);
      dropOnJobCell(date, 'w1', { kind: 'job', date, division: 'trucking', jobId, costCode: '' }, false);
      const left = ['w1', 'm1'].filter(id => (state.assignments[date] || []).some(a => a.id === id && a.jobId === 'tj1'));
      reset();
      return left.length;
    };
    out.crewStayP = crewDrop(P);
    // A new haul: a driver put on the trucking job.
    const job = jobById('trucking', jobId);
    out.placeP = placeOnJob(P, job, '', { resource: 'Driver Four', kind: 'emp' }); reset();
    out.placeT = placeOnJob(T, job, '', { resource: 'Driver Four', kind: 'emp' }); reset();
    // Copy week: the hauls of the week from the day before the office's.
    const before = Object.keys(state.assignments).filter(d => d > F).reduce((n, d) => n + state.assignments[d].filter(a => isForeign(a)).length, 0);
    copyWeekForward();
    out.copied = Object.keys(state.assignments).filter(d => d > F).reduce((n, d) => n + state.assignments[d].filter(a => isForeign(a)).length, 0) - before;
    reset();
    return out;
  }, { P, T, F, hp: HK('hp'), ht: HK('ht') });
}
async function sectionSchedulerOffers() {
  console.log(`\n[2. scheduler.html's haul rows by Scheduler level — office's day ${T}, the browser's own ${dayIn(TZ)}]`);
  await seed();
  for (const name of ['s1', 's2', 's3']) {
    const tab = await openScheduler(name, { noWrites: true });
    const o = await schedulerOffers(tab);
    const lv = name.slice(1);
    const any = lv === '3', from = lv === '2';
    ok(`level ${lv}: the haul on ${P} draggable: ${any}; on ${T}: ${any || from}`, o.dragP === any && o.dragT === (any || from) && o.dragStartP === any && o.dragStartT === (any || from), J(o));
    ok(`level ${lv}: the haul's grip (copy across days) ${lv === '1' ? 'not offered' : 'offered'}`, o.gripP === (lv !== '1'), J(o));
    ok(`level ${lv}: right-click takes the haul on ${P} off: ${any}; on ${T}: ${any || from}`, o.ctxP === any && o.ctxT === (any || from), J(o));
    ok(`level ${lv}: a move from ${P}: ${any}; from ${T}: ${any || from}`, o.moveP === any && o.moveT === (any || from), J(o));
    ok(`level ${lv}: a new haul on the trucking job on ${P} ${any ? 'added' : 'refused'}, on ${T} ${any || from ? 'added' : 'refused'}`,
      o.placeP === (any ? 'added' : 'haul') && o.placeT === (any || from ? 'added' : 'haul'), J(o));
    ok(`level ${lv}: a man and his machine dropped onto the trucking job on ${P}: ${any ? 'both moved' : 'both stay on their own job'}`, o.crewStayP === (any ? 0 : 2), J(o));
    ok(`level ${lv}: Copy week ${lv === '1' ? 'copies no haul' : 'copies the hauls into next week'}`, lv === '1' ? o.copied === 0 : o.copied >= 2, J(o));
    ok(`level ${lv}: no page error`, !tab.errors.length, tab.errors);
    await close(tab);
  }
}

// ── 3. trucking.html: refused, then within 300 ms allowed ──────────────────
async function sectionRefusedThenAllowed() {
  console.log('\n[3. trucking.html at level 2: a past edit not taken, a forward edit within 300 ms of that answer taken]');
  await seed();
  const tab = await openTrucking('t2');
  const { page } = tab;
  // Past the page: what an old page, or a level lowered since the page
  // opened, would send.
  await page.evaluate(day => {
    const st = schedS('trucking');
    st.assignments[day].find(a => a.id === 'hp').notes = 'past edit';
    schedMarkDirty('trucking');
  }, P);
  const first = await until(() => writes(tab, /fct_trucking_schedule/).find(e => e.answeredAt), 8000, 20);
  ok('the save is answered 200, naming the past haul in notSaved', first && first.status === 200 && /"notSaved":\["hp"\]/.test(first.answer || ''), first && first.answer);
  const gap = await page.evaluate(day => {
    const t0 = Date.now();
    schedEditAssign(day, 'hf');
    document.getElementById('sched-f-notes').value = 'forward edit';
    schedSaveEditor();
    return Date.now() - t0;
  }, F);
  ok('the forward edit made within 300 ms of that answer', first && (Date.now() - first.answeredAt) < 1500 && gap < 300, `${first && Date.now() - first.answeredAt} ms`);
  const settled = await until(async () => {
    const h = await storedHaul('hf');
    const clean = await page.evaluate(() => !schedS('trucking').dirty && schedS('trucking').out === 0);
    return h && h.notes === 'forward edit' && clean;
  }, 10000, 100);
  ok('the forward edit is stored, and the page ends saved', settled, J(await storedHaul('hf')));
  const hp = await storedHaul('hp');
  ok('the past haul is stored as it was', hp && hp.notes === 'as set' && hp._date === P, J(hp));
  const shown = await page.evaluate(day => (schedS('trucking').assignments[day] || []).find(a => a.id === 'hp'), P);
  ok('the page shows the past haul as stored, without a reload', shown && shown.notes === 'as set', J(shown));
  const note = await page.evaluate(() => { renderScheduler('trucking'); const el = document.getElementById('sched-note'); return el ? el.textContent : ''; });
  ok('and says so: "Not saved: your level changes hauls dated today or later."', note === 'Not saved: your level changes hauls dated today or later.', note);
  const banner = await page.evaluate(() => document.getElementById('save-error-banner').style.display !== 'none');
  ok('no save-error banner', !banner);
  ok('no page error', !tab.errors.length, tab.errors);
  await close(tab);
}

async function sectionTruckingDemoted() {
  console.log('\n[3b. trucking.html opened at level 2, the login lowered to level 1 since]');
  await seed();
  const tab = await openTrucking('t2');
  const { page } = tab;
  await setRoles('t2', { trucking: 'level1' });
  try {
    await page.evaluate(day => {
      schedEditAssign(day, 'hf');
      document.getElementById('sched-f-notes').value = 'forward edit';
      schedSaveEditor();
    }, F);
    const first = await until(() => writes(tab, /fct_trucking_schedule/).find(e => e.answeredAt), 8000, 20);
    ok('the forward edit is answered 200, in notSaved, with the level\'s reach', first && first.status === 200 && /"notSaved":\["hf"\]/.test(first.answer || '')
      && /"reach":"none"/.test(first.answer || ''), first && first.answer);
    const hf = await storedHaul('hf');
    ok('and not stored', hf && hf.notes === 'as set', J(hf));
    await until(() => page.evaluate(() => schedS('trucking').out === 0 && !schedS('trucking').dirty), 8000);
    const note = await page.evaluate(() => { renderScheduler('trucking'); const el = document.getElementById('sched-note'); return el ? el.textContent : ''; });
    ok('the line says what the level does now: "Not saved: your level views hauls."', note === 'Not saved: your level views hauls.', note);
    ok('no page error', !tab.errors.length, tab.errors);
  } finally { await setRoles('t2', PEOPLE.t2.roles); }
  await close(tab);
}

// ── 4. scheduler.html: Ctrl+Z, and a level lowered since the page opened ───
async function sectionSchedulerUndoAndNotSaved() {
  console.log('\n[4. scheduler.html at level 2: Ctrl+Z and the hauls past the line; a level lowered since the page opened]');
  await seed();
  {
    const tab = await openScheduler('s2');
    const { page } = tab;
    await page.evaluate(() => pushUndo());
    // A level 3 dispatcher changes both hauls on the server; this board reads them.
    const v = await getKey(BOARD);
    v.assignments[P][0].driver = 'Driver Four';
    v.assignments[T][0].driver = 'Driver Four';
    await putKey(BOARD, v);
    await page.evaluate(() => refreshData());
    await page.waitForFunction(({ P, T }) => (state.assignments[P] || []).some(a => a.resource === 'Driver Four') && (state.assignments[T] || []).some(a => a.resource === 'Driver Four'), { P, T });
    await page.evaluate(() => undo());
    const onPage = await page.evaluate(({ P, T, hp, ht }) => ({
      hp: ((state.assignments[P] || []).find(a => a.id === hp) || {}).resource,
      ht: ((state.assignments[T] || []).find(a => a.id === ht) || {}).resource,
    }), { P, T, hp: HK('hp'), ht: HK('ht') });
    ok(`Ctrl+Z: the haul on ${T} goes back; the one on ${P} keeps what the board shows`, onPage.hp === 'Driver Four' && onPage.ht === 'Driver Two', J(onPage));
    const stored = await until(async () => { const h = await storedHaul('ht'); return h && h.driver === 'Driver Two' ? h : null; }, 8000);
    ok('the undo of the forward haul is stored', !!stored, J(await storedHaul('ht')));
    const hp = await storedHaul('hp');
    ok('the past haul stays as the level 3 dispatcher left it', hp && hp.driver === 'Driver Four', J(hp));
    const calls = writes(tab, /\/api\/scheduler\/trucking/);
    ok('nothing sent was refused', calls.length > 0 && calls.every(e => e.status === 200 && !/notSaved/.test(e.answer || '')), J(calls.map(e => e.answer)));
    const asks = tab.log.filter(e => e.path === '/api/scheduler/board');
    ok(`the page asks for its board with the office's day (${T}), not the browser's (${dayIn(TZ)})`, asks.length > 0 && asks.every(e => e.today === T),
      J(asks.map(e => e.today)));
    ok('no page error', !tab.errors.length, tab.errors);
    await close(tab);
  }
  await seed();
  {
    const tab = await openScheduler('s2');
    const { page } = tab;
    await setRoles('s2', { scheduler: 'level1' });
    try {
      await page.evaluate(({ T, F, ht }) => {
        const a = state.assignments[T].find(x => x.id === ht);
        dropOnJobCell(T, ht, { kind: 'job', date: F, division: 'trucking', jobId: a.jobId, costCode: '' }, false);
      }, { T, F, ht: HK('ht') });
      const call = await until(() => writes(tab, /\/api\/scheduler\/trucking/).find(e => e.answeredAt), 8000, 50);
      ok('the move is answered 200, the haul in notSaved (ids only, no date)', call && call.status === 200 && /"notSaved":\["ht"\]/.test(call.answer || '') && !call.answer.includes(P), call && call.answer);
      const back = await until(() => page.evaluate(({ T, ht }) => (state.assignments[T] || []).some(a => a.id === ht), { T, ht: HK('ht') }), 8000);
      ok('the board is read again: the haul back on its day', back);
      const toastText = await until(() => page.evaluate(() => { const t = document.getElementById('toast'); return /^Not saved: /.test(t.textContent) ? t.textContent : ''; }), 5000, 50);
      ok('and the line says why, for the level the server holds now: "Not saved: your level views hauls."', toastText === 'Not saved: your level views hauls.', toastText);
      const ht = await storedHaul('ht');
      ok('the haul is stored where it was', ht && ht._date === T, J(ht));
      ok('no page error', !tab.errors.length, tab.errors);
    } finally { await setRoles('s2', PEOPLE.s2.roles); }
    await close(tab);
  }
}

// ── 5. trucking.html: a level 1 merge ──────────────────────────────────────
// From the Manage Lists panel, open, as the office runs it, once it has read
// the drivers' sign-ins.
async function mergeNine(page) {
  await page.evaluate(() => openManageLists());
  await page.waitForFunction(() => _driverLoginsLoaded && driverLoginMap.dlvl_drv === 'Driver Nine', null, { timeout: 8000 });
  await page.evaluate(() => mergeIntoName('drivers', 'Driver Nine', 'Driver Ten'));
}
async function sectionLevel1Merge() {
  console.log('\n[5. trucking.html at level 1: a Manage Lists merge across the office\'s day]');
  await seed({ [P]: [haul('hp', 'Driver Nine')], [F]: [haul('hf', 'Driver Nine')] });
  LOGINS = { dlvl_drv: 'Driver Nine' };          // a driver's sign-in on the old name
  const tab = await openTrucking('t1');
  const { page } = tab;
  // The lists save held a moment: the boards must wait for its answer.
  tab.hold(e => e.m === 'PUT' && e.path === '/api/truck-division', 1500);
  await mergeNine(page);
  const done = await until(async () => {
    const a = await storedHaul('hp'), b = await storedHaul('hf');
    return a && b && a.driver === 'Driver Ten' && b.driver === 'Driver Ten';
  }, 12000, 100);
  ok('both hauls are renamed on the server, the past one too', done, J([await storedHaul('hp'), await storedHaul('hf')]));
  const lists = writes(tab, /^\/api\/truck-division$/)[0];
  const board = writes(tab, /fct_trucking_schedule$/)[0];
  ok('the lists save is answered before the board save goes', lists && board && lists.answeredAt <= board.at,
    J({ lists: lists && lists.answeredAt, board: board && board.at }));
  ok('the board save is not refused', board && board.status === 200 && !/notSaved/.test(board.answer || ''), board && board.answer);
  const stored = await getKey('fct_truck_division_lists');
  ok('the lists stored say "Driver Nine" went into "Driver Ten" (what lets the server take the past haul)',
    stored && stored.renamed && stored.renamed.drivers && stored.renamed.drivers['Driver Nine'] === 'Driver Ten', J(stored && stored.renamed));
  const login = await until(() => writes(tab, /^\/api\/driver\/logins$/)[0], 5000, 50);
  ok('the driver\'s sign-in moves to the new name only once the lists save is answered', login && lists && login.at >= lists.answeredAt
    && JSON.parse(login.body).map.dlvl_drv === 'Driver Ten', J({ login: login && login.at, lists: lists && lists.answeredAt, body: login && login.body }));
  const panel = await page.evaluate(() => { renderListsPanel(); const b = document.getElementById('lists-panel-body'); return b ? b.innerHTML : ''; });
  ok('no Undo offered', /Merged <strong>Driver Nine<\/strong>/.test(panel) && !/undoListChange\(\)/.test(panel),
    (panel.match(/<div class="lists-undo">[\s\S]*?<\/div>/) || ['no note'])[0]);
  ok('and the line says why', /Undo needs a level 3 login: some of these hauls are outside what your level changes\./.test(panel));
  ok('no page error', !tab.errors.length, tab.errors);
  await close(tab);
}

// ── 5b. trucking.html at level 2: the lists save not taken ────────────────
async function sectionMergeListsFail() {
  console.log('\n[5b. trucking.html at level 2: a merge whose lists save the server does not take]');
  await seed({ [P]: [haul('hp', 'Driver Nine')], [F]: [haul('hf', 'Driver Nine')] });
  LOGINS = { dlvl_drv: 'Driver Nine' };
  const tab = await openTrucking('t2');
  const { page } = tab;
  tab.fail(e => e.m === 'PUT' && e.path === '/api/truck-division');
  await mergeNine(page);
  const note = await until(() => page.evaluate(() => /^Not renamed on the boards/.test(_listsNote) ? _listsNote : ''), 8000, 50);
  ok('the panel says the hauls and the sign-in keep the old name', note === 'Not renamed on the boards: the lists did not save, so the hauls and sign-ins keep Driver Nine. Try again once the lists save.', note);
  await sleep(1500);
  const onPage = await page.evaluate(({ P, F }) => [P, F].map(d => ((schedS('trucking').assignments[d] || [])[0] || {}).driver), { P, F });
  ok('the page\'s hauls are back on the old name', onPage.every(d => d === 'Driver Nine'), J(onPage));
  const renamedSent = writes(tab, /fct_trucking_schedule$/).filter(e => /Driver Ten/.test(e.body));
  ok('no board save carries the new name', renamedSent.length === 0, J(renamedSent.map(e => e.body.slice(0, 300))));
  const [hp, hf] = [await storedHaul('hp'), await storedHaul('hf')];
  ok('both hauls are stored on the old name (the driver\'s phone still finds them)', hp && hf && hp.driver === 'Driver Nine' && hf.driver === 'Driver Nine', J([hp, hf]));
  ok('no sign-in sent', writes(tab, /^\/api\/driver\/logins$/).length === 0, J(writes(tab, /^\/api\/driver\/logins$/)));
  const map = await page.evaluate(() => driverLoginMap);
  ok('and the page\'s sign-in back on the old name', map.dlvl_drv === 'Driver Nine', J(map));
  ok('no page error', !tab.errors.length, tab.errors);
  await close(tab);
}

// ── 5c. trucking.html at level 3: nothing waits on the lists ───────────────
async function sectionMergeLevel3() {
  console.log('\n[5c. trucking.html at level 3: a merge\'s boards and sign-ins go without waiting on the lists save]');
  await seed({ [P]: [haul('hp', 'Driver Nine')], [F]: [haul('hf', 'Driver Nine')] });
  LOGINS = { dlvl_drv: 'Driver Nine' };
  const tab = await openTrucking('t3');
  const { page } = tab;
  tab.hold(e => e.m === 'PUT' && e.path === '/api/truck-division', 6000);
  await mergeNine(page);
  const done = await until(async () => {
    const a = await storedHaul('hp'), b = await storedHaul('hf');
    return a && b && a.driver === 'Driver Ten' && b.driver === 'Driver Ten';
  }, 5000, 100);
  const lists = writes(tab, /^\/api\/truck-division$/)[0];
  ok('both hauls renamed on the server before the lists save is answered (a close then keeps them)', done && lists && !lists.answeredAt,
    J({ hauls: [await storedHaul('hp'), await storedHaul('hf')], listsAnswered: lists && lists.answeredAt }));
  const login = writes(tab, /^\/api\/driver\/logins$/)[0];
  ok('and the sign-in sent at once, as before levels', login && JSON.parse(login.body).map.dlvl_drv === 'Driver Ten' && (!lists.answeredAt || login.at < lists.answeredAt),
    J(login && login.body));
  ok('no page error', !tab.errors.length, tab.errors);
  await close(tab);
}

// ── 5d. trucking.html at level 2: the page left while the lists save is out ─
async function sectionMergeClose() {
  console.log('\n[5d. trucking.html at level 2: the board saved on the way out while a merge\'s lists save is still out]');
  const G = addDays(T, 3);
  await seed({ [P]: [haul('hp', 'Driver Nine')], [F]: [haul('hf', 'Driver Nine')], [G]: [haul('hg', 'Driver Two')] });
  LOGINS = { dlvl_drv: 'Driver Nine' };
  const tab = await openTrucking('t2');
  const { page } = tab;
  // The lists save reaches the server only after the board's keepalive.
  tab.holdSend(e => e.m === 'PUT' && e.path === '/api/truck-division', 3000);
  await mergeNine(page);
  // An edit of the board's own, then the page hidden: the keepalive goes.
  await page.evaluate(day => {
    schedEditAssign(day, 'hg');
    document.getElementById('sched-f-notes').value = 'edited on the way out';
    schedSaveEditor();
    schedFlushKeepalive({ type: 'beforeunload' });
  }, G);
  const out = await until(() => writes(tab, /fct_trucking_schedule$/).find(e => e.answeredAt), 2500, 20);
  const lists = writes(tab, /^\/api\/truck-division$/)[0];
  ok('the board goes while the lists save is still out', out && lists && (!lists.sentAt || out.sentAt < lists.sentAt), J({ out: out && out.sentAt, lists: lists && lists.sentAt }));
  let body = {};
  try { body = JSON.parse((out && out.body) || '{}').value || {}; } catch { body = {}; }
  const sentDriver = (d, id) => (((body.assignments || {})[d] || []).find(x => x.id === id) || {}).driver;
  const sentNotes = (((body.assignments || {})[G] || []).find(x => x.id === 'hg') || {}).notes;
  ok('it carries the board\'s own edit, and the merged hauls on the old name', sentNotes === 'edited on the way out'
    && sentDriver(P, 'hp') === 'Driver Nine' && sentDriver(F, 'hf') === 'Driver Nine', J(body.assignments));
  const [hp, hf, hg] = [await storedHaul('hp'), await storedHaul('hf'), await storedHaul('hg')];
  ok('stored then: the edit landed, both merged hauls still on the old name (the phone finds them)', hg && hg.notes === 'edited on the way out'
    && hp && hp.driver === 'Driver Nine' && hf && hf.driver === 'Driver Nine', J([hp, hf, hg]));
  ok('no sign-in sent while the lists save is out', writes(tab, /^\/api\/driver\/logins$/).every(e => lists && lists.answeredAt && e.at >= lists.answeredAt),
    J(writes(tab, /^\/api\/driver\/logins$/).map(e => e.at)));
  // The page stayed: once the lists save lands, the rename follows.
  const done = await until(async () => {
    const a = await storedHaul('hp'), b = await storedHaul('hf');
    return a && b && a.driver === 'Driver Ten' && b.driver === 'Driver Ten';
  }, 12000, 100);
  ok('once the lists save is answered, both hauls are renamed on the server, the past one too', done, J([await storedHaul('hp'), await storedHaul('hf')]));
  const login = await until(() => writes(tab, /^\/api\/driver\/logins$/)[0], 5000, 50);
  const listsNow = writes(tab, /^\/api\/truck-division$/)[0];
  ok('and the sign-in sent after it', login && listsNow.answeredAt && login.at >= listsNow.answeredAt && JSON.parse(login.body).map.dlvl_drv === 'Driver Ten', J(login && login.body));
  ok('no page error', !tab.errors.length, tab.errors);
  await close(tab);
}

// ── 6. Old pages against this server ───────────────────────────────────────
async function sectionOldPages() {
  console.log(`\n[6. the ${OLD_REV.slice(0, 8)} builds of trucking.html and scheduler.html, against this server]`);
  if (!OLD['trucking.html'] || !OLD['scheduler.html']) { ok('the old builds are in this checkout\'s history', false, 'git show failed'); return; }
  for (const name of ['t1', 't2']) {
    await seed();
    const tab = await openTrucking(name, { old: true });
    const { page } = tab;
    const lv = name.slice(1);
    const edit = (day, id, notes) => page.evaluate(({ day, id, notes }) => {
      schedEditAssign(day, id);
      document.getElementById('sched-f-notes').value = notes;
      schedSaveEditor();
    }, { day, id, notes });
    await edit(P, 'hp', 'old page past edit');
    const first = await until(() => writes(tab, /fct_trucking_schedule$/).find(e => e.answeredAt), 8000, 50);
    ok(`old trucking.html, level ${lv}: the past edit is answered 200`, first && first.status === 200, first && first.answer);
    const hp = await storedHaul('hp');
    ok(`old trucking.html, level ${lv}: and not stored`, hp && hp.notes === 'as set', J(hp));
    await sleep(300);
    const n0 = writes(tab, /fct_trucking_schedule$/).length;
    await edit(F, 'hf', 'old page forward edit');
    await until(() => writes(tab, /fct_trucking_schedule$/).slice(n0).find(e => e.answeredAt), 8000, 50);
    const okSaved = await until(() => page.evaluate(() => !schedS('trucking').dirty && schedS('trucking').status === 'saved'), 8000);
    ok(`old trucking.html, level ${lv}: the page keeps working (its saves answered, it ends saved)`, okSaved && writes(tab, /fct_trucking_schedule$/).every(e => e.status === 200), J(writes(tab, /fct_trucking_schedule$/).map(e => e.status)));
    const hf = await storedHaul('hf');
    ok(`old trucking.html, level ${lv}: the forward edit ${lv === '2' ? 'lands' : 'is not stored either'}`, hf && hf.notes === (lv === '2' ? 'old page forward edit' : 'as set'), J(hf));
    await page.reload();
    await page.waitForFunction(() => typeof schedS === 'function' && typeof _divEntriesLoaded !== 'undefined' && _divEntriesLoaded, null, { timeout: 30000 });
    await page.click('.tab-btn[data-tab="scheduler"]');
    await page.waitForFunction(() => schedS('trucking').loaded);
    const read = await page.evaluate(day => (schedS('trucking').assignments[day] || []).find(a => a.id === 'hp'), P);
    ok(`old trucking.html, level ${lv}: its next read shows the past haul as stored`, read && read.notes === 'as set', J(read));
    ok(`old trucking.html, level ${lv}: no page error`, !tab.errors.length, tab.errors);
    await close(tab);
  }
  for (const name of ['s1', 's2']) {
    await seed();
    const tab = await openScheduler(name, { old: true });
    const { page } = tab;
    const lv = name.slice(1);
    const handOver = (day, id) => page.evaluate(({ day, id }) => dropOnResCell(day, id, { kind: 'res', date: day, resource: 'Driver Four', rkind: 'emp' }, false), { day, id });
    await handOver(P, HK('hp'));
    const first = await until(() => writes(tab, /\/api\/scheduler\/trucking/).find(e => e.answeredAt), 8000, 50);
    ok(`old scheduler.html, level ${lv}: the past haul handed over is answered 200`, first && first.status === 200, first && first.answer);
    const hp = await storedHaul('hp');
    ok(`old scheduler.html, level ${lv}: and not stored`, hp && hp.driver === 'Driver One', J(hp));
    await sleep(300);
    const n0 = writes(tab, /\/api\/scheduler\/trucking/).length;
    await handOver(T, HK('ht'));
    await until(() => writes(tab, /\/api\/scheduler\/trucking/).slice(n0).find(e => e.answeredAt), 8000, 50);
    const saved = await until(() => page.evaluate(() => _saveState === 'saved'), 8000);
    ok(`old scheduler.html, level ${lv}: the page keeps working (its saves answered, it ends saved)`, saved && writes(tab, /\/api\/scheduler\/trucking/).every(e => e.status === 200),
      J(writes(tab, /\/api\/scheduler\/trucking/).map(e => e.status)));
    const ht = await storedHaul('ht');
    ok(`old scheduler.html, level ${lv}: the haul on the office's day ${lv === '2' ? 'lands' : 'is not stored either'}`, ht && ht.driver === (lv === '2' ? 'Driver Four' : 'Driver Two'), J(ht));
    await page.evaluate(() => refreshData());
    const read = await until(() => page.evaluate(({ P, hp }) => {
      const a = (state.assignments[P] || []).find(x => x.id === hp);
      return a && a.resource === 'Driver One' ? a.resource : '';
    }, { P, hp: HK('hp') }), 8000);
    ok(`old scheduler.html, level ${lv}: its next read shows the past haul as stored`, read === 'Driver One', read);
    ok(`old scheduler.html, level ${lv}: no page error`, !tab.errors.length, tab.errors);
    await close(tab);
  }
}

(async () => {
  console.log(`office's day ${T}; the day before ${P}; two days on ${F}`);
  try {
    await setUp();
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    const sections = [
      ['offers trucking', sectionTruckingOffers],
      ['offers scheduler', sectionSchedulerOffers],
      ['refused allowed', sectionRefusedThenAllowed],
      ['demoted trucking', sectionTruckingDemoted],
      ['undo notsaved scheduler', sectionSchedulerUndoAndNotSaved],
      ['merge level1', sectionLevel1Merge],
      ['merge listsfail', sectionMergeListsFail],
      ['merge level3', sectionMergeLevel3],
      ['merge close', sectionMergeClose],
      ['old pages', sectionOldPages],
    ];
    for (const [name, fn] of sections) {
      if (!wanted(name)) continue;
      try { await fn(); }
      catch (e) { ok(`${name}: ran to the end`, false, e.stack || e.message); }
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await cleanUp().catch(() => {});
    server.close();
    await pool.end().catch(() => {});
  }
  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
