#!/usr/bin/env node
'use strict';
/**
 * Open job pages learn of other writers' Daily Tracking rows, and the ✕ on a
 * row deletes it in one call (PR 6 G3, build 9), in a real browser: two (or
 * more) tabs of each job page, each in its own browser context, over the real
 * daily-row, job, purchase-order and trucking handlers, the real sign-in
 * (levels read from users at every request) and a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-daily-feed-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser;
 *      DAILY_FEED_PAGES=turf,paving runs only those pages; DAILY_FEED_ONLY=T4,T11
 *      only those sections; DAILY_FEED_RESULTS=<file> writes each check's
 *      result there as JSON)
 *
 * The minute's timers (setInterval of a minute or more) are held: a "tick"
 * runs the page's _pollAll as its timer would — the change feed, and the jobs
 * read again when the job index changed (every row write saves it) — then
 * waits for the jobs' older rows to land, as a person would see it a moment
 * after the minute.
 *
 * Spec section 3, G3, T list (items marked R are regressions: they fail on
 * the build 8 pages and pass on build 9):
 *   T1  R  a row added in tab B (and one written by another writer) shows in
 *           tab A at its next minute poll, no reload, no focus change
 *   T2  R  B changes a row's hours: A shows them (level 3 with its money,
 *           level 2 without money); and another writer's change
 *   T3  R  B deletes a row: A removes it; and another writer's delete
 *   T4     A's edit still owed keeps its value — through the feed's read and
 *           through the minute poll as the page runs it (the jobs read again
 *           too); its PUT lands and wins; A's other rows take the feed's copies
 *   T5  R  a feed answer (and a Reload's answer) read before A's own PUT
 *           landed: A keeps its copy, and its next edit sends its own value
 *   T6     a row deleted elsewhere while A owes a PUT: kept (through the feed's
 *           read and the minute poll) until the PUT is answered 409, then gone
 *           with "This cost row was removed"
 *   T7  R  A deletes a row: a read sent before the delete landed does not put
 *           it back; a read after an Undo shows it again, un-marked, editable
 *   T8  R  (P, K1, K2) a job's Reload keeps a typed value whose PUT is owed;
 *           drops a row deleted elsewhere, shows one added elsewhere
 *   T9     the cursor: a reload of the jobs does not move it (a row deleted
 *           elsewhere before it is still taken off at the next feed read);
 *           tooMany reads every row again, nothing owed lost
 *   T10    a job still waiting for its older rows takes the feed's rows once
 *           they land, and a row the feed says was deleted stays deleted
 *   T11    the merge waits for a box's focusout and for the tab to show; a
 *           'daily' records message reads at once; a 'job' message (the jobs
 *           read again, spec 2.8) keeps every held row: while the feed's merge
 *           waits, and with a PUT owed (that row and its typed value at once)
 *   T12 R  the ✕ on a row linked from a ticket, an inventory entry (Turf) and
 *           an order: one POST action=remove, no whole save of any list; the
 *           server let go of all of them
 *   T13    the ✕ behind an order save out waits for it; the order ends
 *           without the delivery, no reject; a refused remove puts the row
 *           back with the server's words, and a later edit of it is sent
 *   T14    the remove's answer lost: sent again with the same rid, replayed
 *   T15    fallbacks: remove answered 400 → DELETE ?id and the whole saves;
 *           a feed answer with no asOf → one read, then no more
 *   T17    guard: the POST, PUT and write-ahead log bodies as build 8 sends
 *   X-A R  a Turf (Paving, Kiewit) login lowered to level 2 with the tab
 *           open: Cost Tracking's sub-code delete saves nothing before the
 *           server refuses it; the order and the rows end as before
 *   X-B R  the write-ahead log replayed over a row deleted meanwhile: only
 *           the row saved is counted; the deleted one is said plainly
 * T16 (the block word for word) is test-daily-feed-identity.js.
 *
 * The review's findings, each failing on the pages before their fix:
 *   B1     a refused ✕ puts its row back while the cursor is in the box
 *           below it: what is typed there is saved on that box's row
 *   B2     the jobs read again while a write is owed: the box with the
 *           cursor keeps its row (nothing lands on the row below)
 *   B3     a row deleted elsewhere while it is typed in: nothing lands on
 *           the row after it
 *   B4     a value typed and left while the jobs are read again is saved
 *   M1     a delivery edited on its order: a feed answer read before the
 *           order's save does not put the old figures back, and the row's
 *           next edit keeps the order's
 *   M2     this tab's edit out when the jobs are read again: the row stays
 *   M3     a late feed answer after the jobs are read again does not put a
 *           row deleted elsewhere back
 *   M4     (Turf) tooMany over two pages: a deletion among the changes
 *           leaves at that poll
 *   M5     a 'daily' message while a feed read is out is read after it
 *   F1     the minute's read of the orders while a ✕ is out; the next
 *           order save sends nothing back and blames no one
 *   F2     a refused sub-code delete keeps an edit waiting in the log
 *   F3     a refused ✕ with a ticket save asked for meanwhile
 *   F4     a refused ✕ with an order save asked for meanwhile; the next
 *           order save keeps the row and its delivery
 *   F4b    a ✕ whose answer is lost, an order save, then the ✕ refused:
 *           the delivery that save took off is not put back by the page,
 *           and the person is told what became of it (and _poReread: a
 *           read held back once still reads the next time)
 *   F5     a sub-code delete whose answer is lost: the page lets go of the
 *           links as the server did
 *
 * Invented, round data only: company TSTFEEDB, jobs "Test Job A"/"Test Job
 * B", "Test Worker One" at $40, PO-0100 and up, "Test Supplier".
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

process.env.JWT_SECRET = 'daily-feed-browser-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
const pool = new Pool({ connectionString: URL_, max: 8 });
const makeSql = () => (strings, ...values) => {
  if (typeof strings === 'string') return pool.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return pool.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: makeSql };
  return origLoad.apply(this, arguments);
};
const jwt    = require('jsonwebtoken');
const poSync = require(path.join(ROOT, 'api/lib/po-sync.js'));
const H = {
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
  data:     require(path.join(ROOT, 'api/data/[key].js')),
  po:       require(path.join(ROOT, 'api/purchase-orders.js')),
  trucking: require(path.join(ROOT, 'api/trucking.js')),
  projects: require(path.join(ROOT, 'api/projects.js')),
};
const SQL = makeSql();

// The pages. full: every scenario; Mansio (built from Kiewit's page) runs
// those marked core.
const PAGES = {
  turf:   { file: 'tracker.html',         div: 'turf',   pre: 'fct_',        inv: true,  full: true },
  paving: { file: 'paving.html',          div: 'paving', pre: 'fct_paving_', inv: false, full: true },
  kiewit: { file: 'kiewit-pinetree.html', div: 'kiewit', pre: 'fct_kiewit_', inv: false, full: true },
  mansio: { file: 'kiewit-mansio.html',   div: 'mansio', pre: 'fct_mansio_', inv: false, full: false },
};
const WANT = (process.env.DAILY_FEED_PAGES || 'turf,paving,kiewit,mansio').split(',').map(s => s.trim()).filter(s => PAGES[s]);
let PG = PAGES.turf;

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const results = [];
let CUR = '';
const ok = (l, c, d) => {
  const label = `[${PG.div}] ${l}`;
  results.push({ page: PG.div, section: CUR, label: l, pass: Boolean(c) });
  if (c) { passed++; console.log('  ✓ ' + label); }
  else   { failed++; console.log('  ✗ ' + label + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 700) : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (await cond()) return true; await sleep(60); } return false; }
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

const CO = 'TSTFEEDB';
const REMOVED = 'This cost row was removed';
const BULK_LEVEL = "Deleting a job's or a code's rows takes level 3 or above in that division.";
const DELETE_LEVEL = 'Deleting or bringing back a daily entry takes level 2 or above in that division.';
const day = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const OLD = '2025-06-16';   // older than the load's 90-day read

// ── Who signs in ─────────────────────────────────────────────────────────
const PEOPLE = { a: ['feed.a', 'level3'], b: ['feed.b', 'level3'], c: ['feed.c', 'level3'], l2: ['feed.l2', 'level2'] };
const USERS = {};
async function setLevel(who, level) {
  await q('UPDATE users SET division_roles = $1::jsonb WHERE company_code = $2 AND username = $3',
    [JSON.stringify({ [PG.div]: level }), CO, PEOPLE[who][0]]);
}

async function wipe() {
  for (const t of ['daily_tracking', 'po_deliveries', 'purchase_orders', 'trucking_entries', 'record_tombstones',
    'record_tombstone_rejects', 'mathis_action_receipts']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
const putKey = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')`,
  [CO + ':' + key, JSON.stringify(value)]);
const getKey = async key => ((await q('SELECT value FROM app_data WHERE key = $1', [CO + ':' + key]))[0] || {}).value;

async function sqlRow(id, over = {}) {
  const o = Object.assign({ job: 'job-a', date: day(3), type: null, employee: 'Test Worker One', cost: 'Labor', sub: 'Install', cls: 'Laborer',
    hours: 8, rate: 40, qty: 10, po: null, material: null, supplier: null, units: 0, unitCost: 0, matCost: 0 }, over);
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code, job_class,
             labor_hours, rate, quantity, po_num, material, supplier, units_purchased, unit_cost, material_cost, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, NOW() - interval '1 hour', NOW() - interval '1 hour')`,
    [id, o.job, CO, PG.div, o.date, o.type, o.employee, o.cost, o.sub, o.cls, o.hours, o.rate, o.qty, o.po, o.material, o.supplier, o.units, o.unitCost, o.matCost]);
}
const rowById = async id => (await q('SELECT * FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, String(id)]))[0] || null;
const POKEY = () => `${CO}:fct_purchase_orders:${PG.div}`;
async function orderOf(id) { const { list } = await poSync.readPOBlob(SQL, POKEY()); return list.find(p => p && p.id === id) || null; }
const lineOf = (order, lid) => (order && (order.lines || []).find(l => l && String(l.id) === String(lid))) || null;
async function makeOrder(id, number, lines, over = {}) {
  const po = Object.assign({ id, po_number: number, project_id: 'job-a', cost_code: 'Materials', sub_code: 'Sod', title: 'Test Sod',
    supplier: 'Test Supplier', status: 'ordered', date_created: day(5), lines }, over);
  const out = await poSync.upsertPO(SQL, { companyCode: CO, division: PG.div, po, username: 'feed.a', userId: USERS.a.userId, via: 'po-save' });
  if (!out || !out.ok) throw new Error('could not save order ' + id + ': ' + JSON.stringify(out));
  return orderOf(id);
}
const TRUCK = () => `${CO}:fct_trucking:${PG.div}`;
const INV = `${CO}:fct_inventory`;
const listOf = async key => ((await q('SELECT value FROM app_data WHERE key = $1', [key]))[0] || {}).value || [];
async function addTicket(id, rowId) {
  const list = (await listOf(TRUCK())).filter(e => e.id !== id);
  list.push({ id, project_id: 'job-a', tr_row_id: rowId, rate: '100', driver: 'Test Driver', truck_type: 'Test Truck', date: day(3), status: 'Open' });
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [TRUCK(), JSON.stringify(list)]);
  await q(`INSERT INTO trucking_entries (id, company_code, project_id, rate, tr_row_id, division, date)
           VALUES ($1, $2, 'job-a', 100, $3, $4, $5) ON CONFLICT (id) DO UPDATE SET tr_row_id = EXCLUDED.tr_row_id`, [id, CO, rowId, PG.div, day(3)]);
}
async function addInventory(id, rowId) {
  const list = (await listOf(INV)).filter(e => e.id !== id);
  list.push({ id, project_id: 'job-a', inv_row_id: rowId, rubber_type: 'Test Rubber', bags_produced: 10, date: day(3) });
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [INV, JSON.stringify(list)]);
}
const ticketOf = async id => (await listOf(TRUCK())).find(e => e.id === id) || null;
const inventoryOf = async id => (await listOf(INV)).find(e => e.id === id) || null;

// Another writer (a Mathis card, payroll, an old tab, a phone's Daily Entry):
// straight to the server as feed.b, with no job page of its own.
function fakeRes() {
  return { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
}
async function call(method, url, body, who = 'b') {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  await H.rows({ method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + USERS[who].token, 'x-fct-page-rev': '9', referer: 'https://app.example.test/' + PG.file } }, res);
  return res;
}
const ROW = (id, over = {}) => Object.assign({ id, date: day(3), field_type: '', employee: 'Test Worker One', cost_code: 'Labor', sub_code: 'Install',
  job_class: 'Laborer', labor_hours: '8', rate: '40', quantity: '10' }, over);
const other = {
  add: (id, over = {}, job = 'job-a') => call('POST', `/api/daily-rows?division=${PG.div}`, { projectId: job, row: ROW(id, over) }),
  put: (id, over = {}, job = 'job-a') => call('PUT', `/api/daily-rows?division=${PG.div}&id=${id}`, { projectId: job, row: ROW(id, over) }),
  del: id => call('DELETE', `/api/daily-rows?division=${PG.div}&id=${id}`),
};

// ── The tabs ─────────────────────────────────────────────────────────────
function runHandler(handler, req, query) {
  let body = {};
  try { body = req.postData() ? JSON.parse(req.postData()) : {}; } catch { body = {}; }
  return new Promise(resolve => {
    const vreq = { method: req.method(), query, headers: req.headers(), body };
    const vres = { statusCode: 200, setHeader() {},
      status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; },
      end() { resolve({ status: this.statusCode, body: null }); return this; } };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  });
}
// A request matched by method and a pattern over its path and query.
const matches = (r, m, re) => r.m === m && re.test(r.url);
async function openTab(browser, who, opts = {}) {
  const ctx = await browser.newContext({ locale: 'en-US', viewport: { width: 1600, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  // rules: { m, re, n, mode, status, body } — mode 'fake' answers without the
  // server; 'abort' fails the request without it (offline); 'drop' runs the
  // server and loses its answer; 'late' runs the server at once and holds
  // its answer until go(); 'hold' holds the request until go().
  const ctl = { reqs: [], resps: [], rules: [], out: 0 };
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  const u = USERS[who];
  await page.addInitScript(({ t, user, div }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', div);
    ['turf', 'paving', 'kiewit', 'mansio', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    // The minute's timers held: the test runs them (a tick) when it says.
    window.__slow = [];
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? (window.__slow.push({ fn, ms }), 0) : every(fn, ms, ...rest));
  }, { t: u.token, user: u.page, div: PG.div });
  (opts.rules || []).forEach(r => ctl.rules.push(r));
  await page.route('**/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname, m = req.method();
    const full = p + url.search;
    let body = null;
    try { body = req.postData() ? JSON.parse(req.postData()) : null; } catch { body = null; }
    const rec = { m, url: full, body, at: Date.now() };
    ctl.reqs.push(rec);
    ctl.out++;
    const done = () => { ctl.out--; };
    const rule = ctl.rules.find(x => x.n > 0 && matches(rec, x.m, x.re));
    if (rule) rule.n--;
    if (rule && rule.mode === 'hold') { rule.arrived(); await rule.wait; }
    if (rule && rule.mode === 'fake') {
      ctl.resps.push({ m, url: full, status: rule.status, body: rule.body });
      await route.fulfill({ status: rule.status, contentType: 'application/json', body: JSON.stringify(rule.body) }).catch(() => {});
      return done();
    }
    if (rule && rule.mode === 'abort') { ctl.resps.push({ m, url: full, status: 0 }); await route.abort('failed').catch(() => {}); return done(); }
    const q2 = Object.fromEntries(url.searchParams);
    let handler = null, query = q2;
    if (p.startsWith('/api/data/')) { handler = H.data; query = { ...q2, key: decodeURIComponent(p.slice('/api/data/'.length)) }; }
    else if (p === '/api/daily-rows') handler = H.rows;
    else if (p === '/api/purchase-orders') handler = H.po;
    else if (p === '/api/trucking') handler = H.trucking;
    else if (p === '/api/projects') handler = H.projects;
    if (!handler) {
      const b = p === '/api/deadlines' ? (m === 'GET' ? { deadlines: [] } : { ok: true }) : p === '/api/job-overtime' ? { jobs: {} } : {};
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
      return done();
    }
    const out = await runHandler(handler, req, query);
    if (rule && rule.mode === 'late') { rule.arrived(); await rule.wait; }
    if (rule && rule.mode === 'drop') { ctl.resps.push({ m, url: full, status: 0, ran: out.status, body: out.body }); await route.abort('failed').catch(() => {}); return done(); }
    ctl.resps.push({ m, url: full, status: out.status, body: out.body, at: Date.now() });
    await route.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.body) }).catch(() => {});
    done();
  });
  await page.goto((await BASE) + '/' + PG.file);
  await page.waitForFunction(() => typeof _projectsLoaded !== 'undefined' && _projectsLoaded && typeof getProj === 'function'
    && getProj('job-a') && Array.isArray(getProj('job-a').dailyRows) && getProj('job-a').dailyRows.length > 0, null, { timeout: 40000 });
  const tab = { who, ctx, page, errors, ctl };
  await settle(tab, 400);
  if (!opts.noHistoryWait) await historyIn(tab, 10000);
  await page.evaluate(() => openDailyView('job-a'));
  await settle(tab, 200);
  // Nothing left with the cursor in it (a level 2 page opens its Daily Entry form).
  await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
  return tab;
}
function rule(tab, m, re, mode, extra = {}) {
  const r = Object.assign({ m, re, n: 1, mode }, extra);
  r.wait = new Promise(res => { r.go = res; });
  r.came = new Promise(res => { r.arrived = res; });
  tab.ctl.rules.push(r);
  return r;
}
const sent = (tab, m, re) => tab.ctl.reqs.filter(r => matches(r, m, re));
const answered = (tab, m, re) => tab.ctl.resps.filter(r => matches(r, m, re));
const RE = s => new RegExp(s.replace(/[.?*+^$()[\]{}|\\]/g, '\\$&'));
const DR = '/api/daily-rows';
// Every request of the tab answered, and nothing of its rows still to send.
async function settle(tab, extra = 150, ms = 15000) {
  await until(async () => tab.ctl.out === 0 && await tab.page.evaluate(() => !Object.keys(_drSavePending || {}).length
    && !Object.keys(typeof _drRowWrites !== 'undefined' ? _drRowWrites : {}).length).catch(() => false), ms);
  await sleep(extra);
}
// The minute's poll, as its timer runs it.
// A read of the jobs (_pollProjects, when the job index changed) hands back
// jobs that wait for their older rows (_drHistoryWaiting) a moment on; the
// feed's rows for them are merged when those land (T10). The tick waits for
// that, as a person would see it a moment after the minute.
const historyIn = (tab, ms = 8000) => until(() => tab.page.evaluate(() => typeof _drHistoryWaiting === 'undefined'
  || !projectsList.some(p => _drHistoryWaiting.has(p))).catch(() => true), ms).catch(() => {});
const tick = async (tab, { history = true } = {}) => {
  const n = await tab.page.evaluate(async () => {
    const t = (window.__slow || []).filter(x => x.fn && x.fn.name === '_pollAll');
    for (const x of t) await x.fn();
    return t.length;
  });
  if (history) await historyIn(tab);
  return n;
};
// Whether a tab read the jobs again (its job index changed: every row write
// of a job page saves it) among its requests from `from` on.
const jobsRead = (tab, from) => tab.ctl.reqs.slice(from).some(r => /\/api\/data\/_batch|\/api\/data\/_keys|\/api\/daily-rows\?since=/.test(r.url));
// B saves a row, and with it the job index (every row write of a job page
// does): A's next minute poll reads the jobs again.
let bumps = 0;
async function bumpIndex(tab) {
  await type(tab, 't1-keep', 'quantity', String(20 + (++bumps)));
  await settle(tab);
}
// The change feed's read alone (build 9), where a scenario needs it on its own.
const feedRead = tab => tab.page.evaluate(async () => {
  if (typeof _pollDailyRows !== 'function') return false;
  await _pollDailyRows();
  return true;
});
const ids = (tab, job = 'job-a') => tab.page.evaluate(j => ((getProj(j) || {}).dailyRows || []).map(r => String(r.id)), job);
const rowOf = (tab, id, job = 'job-a') => tab.page.evaluate(([j, i]) => {
  const r = ((getProj(j) || {}).dailyRows || []).find(x => String(x.id) === i);
  return r ? JSON.parse(JSON.stringify(r)) : null;
}, [job, String(id)]);
// What the open Daily Tracking table shows in a row's box (null: not drawn).
const shown = (tab, id, f, job = 'job-a') => tab.page.evaluate(([j, i, field]) => {
  const at = ((getProj(j) || {}).dailyRows || []).findIndex(x => String(x.id) === i);
  if (at < 0) return null;
  const el = document.querySelector(`[data-tab="daily"][data-proj="${j}"][data-i="${at}"][data-f="${field}"]`);
  return el ? el.value : null;
}, [job, String(id), f]);
const drawnIds = (tab, job = 'job-a') => tab.page.evaluate(j => {
  const rows = (getProj(j) || {}).dailyRows || [];
  return [...document.querySelectorAll(`[data-tab="daily"][data-proj="${j}"][data-f="date"]`)].map(el => {
    const r = rows[Number(el.dataset.i)];
    return r ? String(r.id) : null;
  });
}, job);
// A box of a row typed into, as a person does (its input event), then left.
async function type(tab, id, f, value, { leave = true, job = 'job-a' } = {}) {
  const at = await tab.page.evaluate(([j, i]) => ((getProj(j) || {}).dailyRows || []).findIndex(x => String(x.id) === i), [job, String(id)]);
  if (at < 0) throw new Error(`row ${id} not on ${tab.who}'s page`);
  const sel = `input[data-tab="daily"][data-proj="${job}"][data-i="${at}"][data-f="${f}"]`;
  await tab.page.fill(sel, String(value));
  if (leave) await tab.page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
}
// The ✕ on a row, and Yes.
async function cross(tab, id, job = 'job-a') {
  const at = await tab.page.evaluate(([j, i]) => ((getProj(j) || {}).dailyRows || []).findIndex(x => String(x.id) === i), [job, String(id)]);
  if (at < 0) throw new Error(`row ${id} not on ${tab.who}'s page`);
  await tab.page.click(`.del-btn[data-tab="daily"][data-proj="${job}"][data-i="${at}"]`);
  await tab.page.waitForSelector('.del-confirm .dc-yes', { timeout: 5000 });
  await tab.page.click('.del-confirm .dc-yes');
}
// The cursor put in a row's box and a value typed there, as a person does;
// it stays in the box. `at`: the row's place on the page when it was drawn.
async function keyIn(tab, id, f, value, { job = 'job-a', at = null } = {}) {
  const i = at != null ? at : await placeOf(tab, id, job);
  if (i < 0) throw new Error(`row ${id} not on ${tab.who}'s page`);
  await tab.page.click(`input[data-tab="daily"][data-proj="${job}"][data-i="${i}"][data-f="${f}"]`);
  await tab.page.keyboard.press('Control+A');
  await tab.page.keyboard.type(String(value));
}
const placeOf = (tab, id, job = 'job-a') => tab.page.evaluate(([j, i]) => ((getProj(j) || {}).dailyRows || []).findIndex(x => String(x.id) === i), [job, String(id)]);
const leaveBox = tab => tab.page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
const hours = async id => { const r = await rowById(id); return r ? Number(r.labor_hours) : null; };
const linesOnPage = (tab, oid) => tab.page.evaluate(o => {
  const po = (purchaseOrders || []).find(x => x && x.id === o);
  return po ? (po.lines || []).map(l => `${l.id}:${l.po_row_id == null ? '-' : l.po_row_id}`).sort().join(' ') : null;
}, oid);
const linesOnServer = async oid => { const o = await orderOf(oid); return o ? (o.lines || []).map(l => `${l.id}:${l.po_row_id == null ? '-' : l.po_row_id}`).sort().join(' ') : null; };
const editTitle = (tab, oid, title) => tab.page.evaluate(([o, t]) => { const x = purchaseOrders.find(p => p.id === o); x.title = t;
  if (typeof _poNoteEdit === 'function') _poNoteEdit(o, 'title'); savePurchaseOrders(); }, [oid, title]);
const saveErrors = tab => tab.page.evaluate(() => [...document.querySelectorAll('.save-error, #save-error, .save-error-banner, [id*="save-err"]')]
  .map(e => (e.innerText || '').trim()).filter(Boolean));
// Job A archived (or back) by someone else: the server refuses its rows' deletes.
async function archiveA(on) {
  const k = PG.pre + 'project_job-a';
  const pj = await getKey(k);
  pj.archived = Boolean(on);
  await putKey(k, pj);
}
const pageTicket = (tab, id) => tab.page.evaluate(i => { const t = (truckingEntries || []).find(x => x.id === i); return t ? (t.tr_row_id == null ? null : String(t.tr_row_id)) : 'none'; }, id);
const label = tab => tab.page.evaluate(() => { const el = document.querySelector('#dr-save-indicator .si-label'); return el ? el.textContent : ''; });
const notices = tab => tab.page.evaluate(() => [...document.querySelectorAll('#job-notices .job-notice')].map(el => ({
  key: el.dataset.key || '', text: ((el.querySelector('.job-notice-msg') || el).innerText || '').trim() })));
const marked = (tab, id) => tab.page.evaluate(i => _deletedRowIds.has(i), String(id));
const hide = (tab, hidden) => tab.page.evaluate(h => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);
const say = (tab, kind) => tab.page.evaluate(([k, d]) => new BroadcastChannel('fct-records').postMessage({ kind: k, division: d, ids: [] }), [kind, PG.div]);
// The version the database's clock gives a moment `secs` ago.
const versionAgo = async secs => (await q(`SELECT to_char((NOW() - make_interval(secs => $1::float8)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v`, [secs]))[0].v;
const ONLY = (process.env.DAILY_FEED_ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
async function section(title, fn) {
  if (ONLY.length && !ONLY.includes(title.split(' ')[0])) return;
  CUR = title.split(' ')[0];
  console.log(`\n── ${PG.div}: ${title}`);
  try { await fn(); }
  catch (err) { failed++; results.push({ page: PG.div, section: CUR, label: 'threw: ' + String(err && err.message || err).slice(0, 200), pass: false }); console.log('  ✗ threw: ' + (err && err.stack || err).toString().slice(0, 1500)); }
}

// ── The company, its jobs and rows ───────────────────────────────────────
async function seed() {
  await wipe();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Co', $2)`, [CO, `{${PG.div}}`]);
  for (const [k, [username, level]] of Object.entries(PEOPLE)) {
    const roles = { [PG.div]: level };
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', $3, $4) RETURNING id`,
      [username, CO, level, JSON.stringify(roles)]))[0].id;
    const claims = { userId: id, username, name: 'Test ' + k.toUpperCase(), companyCode: CO, role: level, divisionRoles: roles };
    USERS[k] = { userId: id, token: jwt.sign(claims, process.env.JWT_SECRET),
      page: Object.assign({ id, allowedDivisions: [PG.div], isPlatformAdmin: false }, claims) };
  }
  for (const [id, name, num] of [['job-a', 'Test Job A', '9001'], ['job-b', 'Test Job B', '9002']]) {
    await putKey(PG.pre + 'project_' + id, { id, 'project-name': name, name, 'job-number': num, status: 'In Progress', client: 'Test Client',
      'start-date': day(60), 'end-date': day(-60), bidItems: [] });
  }
  await putKey(PG.pre + 'projects_index', { ids: ['job-a', 'job-b'], _ts: 1000 });
  await putKey(PG.pre + 'lists', { employees: [{ name: 'Test Worker One', job_class: 'Laborer', non_prevailing_rate: 40, prevailing_rate: 60 }],
    equipment: [], suppliers: [{ name: 'Test Supplier' }] });
  const labour = ['t1-keep', 't2-r', 't3-r', 't3-s', 't4-r', 't4-s', 't5-r', 't5-q', 't6-r', 't7-r', 't7-s', 't7-q', 't7-u', 't8-r', 't8-d',
    't9-r', 't11-k', 't13-b', 't14-r', 't15-r', 'lab3', 'lab4'];
  for (const [i, id] of labour.entries()) await sqlRow(id, { date: day(2 + (i % 20)) });
  await sqlRow('t9-old', { date: OLD });
  await sqlRow('t9-old2', { date: OLD });
  await sqlRow('t10-old', { date: OLD, job: 'job-b' });
  // T12: an order's typed delivery (its row raised by the order), a ticket and (Turf) an inventory entry on it.
  const o12 = await makeOrder('po-120', 'PO-0120', [{ id: 'ln-12', date: day(4), qty: 2, unit_cost: 20, invoice_num: 'INV-12' }]);
  const R12 = String(lineOf(o12, 'ln-12').po_row_id);
  await addTicket('tr-12', R12);
  if (PG.inv) await addInventory('inv-12', R12);
  // T13: another order's typed delivery.
  const o13 = await makeOrder('po-130', 'PO-0130', [{ id: 'ln-13', date: day(4), qty: 3, unit_cost: 20, invoice_num: 'INV-13' }]);
  const R13 = String(lineOf(o13, 'ln-13').po_row_id);
  // T15: a row a ticket names.
  await addTicket('tr-15', 't15-r');
  // X-A: PO-0100 (02-200 Stone): l1 typed on the order (10 @ $20) raised mat1;
  // mat2 names PO-0100 from Daily Tracking (5 @ $20).
  const o100 = await makeOrder('po-100', 'PO-0100', [{ id: 'l1', date: day(4), qty: 10, unit_cost: 20, invoice_num: 'INV-1' }],
    { cost_code: '02-200', sub_code: 'Stone', title: 'Test Stone' });
  const MAT1 = String(lineOf(o100, 'l1').po_row_id);
  const p2 = await call('POST', `/api/daily-rows?division=${PG.div}`, { projectId: 'job-a', row: ROW('mat2', { date: day(4), field_type: 'Material',
    employee: '', job_class: '', labor_hours: '', rate: '', cost_code: '02-200', sub_code: 'Stone', material: 'Test Stone', supplier: 'Test Supplier',
    po_num: 'PO-0100', units_purchased: '5', unit_cost: '20', material_cost: '100', quantity: '5' }) }, 'a');
  if (p2.statusCode !== 200) throw new Error('mat2 not posted: ' + JSON.stringify(p2.body));
  // The review's fixes. B1–B4, M2: rows next to each other on the page, on
  // dates of their own (the page holds them in the read's order: date, then
  // when each was made).
  for (const [id, d] of [['b1-a', 30], ['b1-b', 30], ['b2-x', 31], ['b2-y', 31], ['b2-z', 31], ['b3-x', 32], ['b3-y', 32],
    ['b4-r', 33], ['m2-r', 34]]) await sqlRow(id, { date: day(d) });
  // F1, F3, F4: an order's typed delivery each (its row raised by the order);
  // F3's with a ticket on it.
  const fx = {};
  for (const [oid, num, lid] of [['po-240', 'PO-0240', 'ln24'], ['po-220', 'PO-0220', 'ln22'], ['po-320', 'PO-0320', 'ln32'],
    ['po-350', 'PO-0350', 'ln35']]) {
    const o = await makeOrder(oid, num, [{ id: lid, date: day(4), qty: 2, unit_cost: 20, invoice_num: 'INV-' + lid }]);
    fx[lid] = String(lineOf(o, lid).po_row_id);
  }
  await addTicket('tr-22', fx.ln22);
  // F5: PO-0330 (02-600 Loam): l33 typed raised its row; a ticket on a Loam row lm1.
  const o330 = await makeOrder('po-330', 'PO-0330', [{ id: 'l33', date: day(4), qty: 2, unit_cost: 20, invoice_num: 'INV-l33' }],
    { cost_code: '02-600', sub_code: 'Loam', title: 'Test Loam' });
  fx.l33 = String(lineOf(o330, 'l33').po_row_id);
  await sqlRow('lm1', { date: day(3), cost: '02-600', sub: 'Loam' });
  await addTicket('tr-34', 'lm1');
  // F2: the one row in sub code Gravel.
  await sqlRow('gr1', { date: day(3), cost: '02-400', sub: 'Gravel' });
  return { R12, R13, MAT1, R24: fx.ln24, R22: fx.ln22, R32: fx.ln32, R33: fx.l33, R35: fx.ln35 };
}
// What an order delivers, against the rows that name it.
async function orderSums(orderId, number) {
  const o = await orderOf(orderId);
  const delivered = (o && o.lines || []).reduce((s, l) => s + Number(l.qty || 0) * Number(l.unit_cost || 0), 0);
  const rows = (await q('SELECT COALESCE(SUM(material_cost), 0) AS m FROM daily_tracking WHERE company_code = $1 AND po_num = $2', [CO, number]))[0].m;
  return { delivered, rows: Number(rows), lines: (o && o.lines || []).map(l => `${l.id}:${l.po_row_id == null ? '-' : l.po_row_id}`).sort().join(' ') };
}

// ── One page ─────────────────────────────────────────────────────────────
async function runPage(browser) {
  const S = await seed();
  const full = PG.full;
  const A = await openTab(browser, 'a');
  const B = await openTab(browser, 'b');
  const tabs = [A, B];
  const hasFeed = await A.page.evaluate(() => typeof _drApplyFeed === 'function');
  console.log(`(${PG.file}: ${hasFeed ? 'build 9, with the feed' : 'no feed (build 8)'})`);

  await section('T1 a row added elsewhere shows at the next minute poll', async () => {
    const reloads0 = sent(A, 'GET', /\/api\/daily-rows\?.*projectId=/).length;
    // B adds a row on its page, as its + Add Row does, and saves it.
    await B.page.evaluate(d => {
      const p = getProj('job-a');
      const r = Object.assign(defaultDailyRow(), { id: 't1-new', _projectId: 'job-a', date: d, employee: 'Test Worker One',
        cost_code: 'Labor', sub_code: 'Install', job_class: 'Laborer', labor_hours: '7', rate: '40', quantity: '12' });
      p.dailyRows.push(r);
      drPost('job-a', r);
      renderDailyTable('job-a');
    }, day(1));
    await settle(B);
    ok('(B\'s row is stored)', Boolean(await rowById('t1-new')));
    await tick(A);
    await settle(A);
    // B's save changed the job index, so this poll read the jobs again too
    // (build 8 did as well).
    ok('A shows B\'s new row at its next minute poll (no reload, no focus or visibility change)',
      (await ids(A)).includes('t1-new') && (await drawnIds(A)).includes('t1-new'), (await ids(A)).join(' '));
    // Another writer (a Mathis card, payroll, a phone's Daily Entry): a row
    // straight to the server, the job index as it was.
    await other.add('t1-other', { date: day(1), labor_hours: '5' });
    ok('(the other writer\'s row is stored)', Boolean(await rowById('t1-other')));
    const n1 = A.ctl.reqs.length;
    await tick(A);
    await settle(A);
    ok('(the job index did not change: A read no jobs at this poll)', !jobsRead(A, n1), A.ctl.reqs.slice(n1).filter(r => /daily-rows|_batch|_keys/.test(r.url)).map(r => r.url));
    const now = await ids(A);
    ok('R: A shows the other writer\'s row at its next minute poll (no reload, no focus or visibility change)',
      now.includes('t1-other') && (await drawnIds(A)).includes('t1-other'), now.join(' '));
    ok('  read by the change feed (changedSince), not a job Reload', A.ctl.reqs.slice(n1).some(r => /changedSince=/.test(r.url))
      && sent(A, 'GET', /\/api\/daily-rows\?.*projectId=/).length === reloads0, A.ctl.reqs.filter(r => /daily-rows/.test(r.url)).map(r => r.m + ' ' + r.url).slice(-6));
    ok('  the rows on A carry no version, and A sent nothing of them back', !('version' in ((await rowOf(A, 't1-new')) || {})) && !('version' in ((await rowOf(A, 't1-other')) || {}))
      && !sent(A, 'PUT', /id=t1-(new|other)$/).length && !sent(A, 'POST', /\/api\/daily-rows\?division=[a-z]+$/).filter(r => r.body && r.body.row && /^t1-/.test(r.body.row.id)).length);
  });

  await section('T2 a row changed elsewhere shows at the next minute poll', async () => {
    await type(B, 't2-r', 'labor_hours', '6');
    await settle(B);
    ok('(B\'s change is stored)', Number((await rowById('t2-r')).labor_hours) === 6);
    await tick(A);
    await settle(A);
    ok('R: A shows B\'s hours in the row\'s box at its next minute poll', Number((await rowOf(A, 't2-r')).labor_hours) === 6 && Number(await shown(A, 't2-r', 'labor_hours')) === 6,
      [await rowOf(A, 't2-r'), await shown(A, 't2-r', 'labor_hours')]);
    ok('  level 3: the row keeps its rate (money the feed sends at that level)', Number((await rowOf(A, 't2-r')).rate) === 40, await rowOf(A, 't2-r'));
    // Another writer's change, the job index as it was.
    await other.put('t3-s', { labor_hours: '3' });
    const n2 = A.ctl.reqs.length;
    await tick(A);
    await settle(A);
    ok('(the job index did not change: A read no jobs at this poll)', !jobsRead(A, n2), A.ctl.reqs.slice(n2).filter(r => /daily-rows|_batch|_keys/.test(r.url)).map(r => r.url));
    ok('R: A shows the other writer\'s change at its next minute poll', Number((await rowOf(A, 't3-s')).labor_hours) === 3 && Number(await shown(A, 't3-s', 'labor_hours')) === 3,
      [await rowOf(A, 't3-s'), await shown(A, 't3-s', 'labor_hours')]);
    if (!full) return;
    // A level 2 tab on the same job: the feed's rows carry no money.
    const L = await openTab(browser, 'l2');
    tabs.push(L);
    await other.put('t2-r', { labor_hours: '5', rate: '45' }, 'job-a');
    await tick(L);
    await settle(L);
    const lr = await rowOf(L, 't2-r');
    ok('R: a level 2 tab shows the change too', lr && Number(lr.labor_hours) === 5, lr);
    ok('  without money: no rate, cost or total on its copy, no rate box drawn', lr && !['rate', 'unit_cost', 'material_cost', 'total_cost', 'equip_unit_cost'].some(k => k in lr && lr[k] !== '' && lr[k] != null)
      && await L.page.evaluate(() => !document.querySelector('[data-tab="daily"][data-f="rate"]')), lr);
    ok('  and it saves no money back', !sent(L, 'PUT', /daily-rows/).some(r => r.body && r.body.row && ('rate' in r.body.row)));
    await tick(A);
    await settle(A);
    ok('  level 3 (A) takes the new rate', Number((await rowOf(A, 't2-r')).rate) === 45, await rowOf(A, 't2-r'));
  });

  await section('T3 a row deleted elsewhere leaves at the next minute poll', async () => {
    await cross(B, 't3-r');
    await settle(B);
    ok('(B deleted it on the server)', !(await rowById('t3-r')));
    await tick(A);
    await settle(A);
    // B's delete changed the job index, so this poll read the jobs again too
    // (build 8 did as well).
    ok('A no longer shows B\'s deleted row at its next minute poll', !(await ids(A)).includes('t3-r') && !(await drawnIds(A)).includes('t3-r'), (await ids(A)).join(' '));
    // Another writer's delete, the job index as it was.
    await other.del('t3-s');
    const n3 = A.ctl.reqs.length;
    await tick(A);
    await settle(A);
    ok('(the job index did not change: A read no jobs at this poll)', !jobsRead(A, n3), A.ctl.reqs.slice(n3).filter(r => /daily-rows|_batch|_keys/.test(r.url)).map(r => r.url));
    const now = await ids(A);
    ok('R: A no longer shows the row another writer deleted, at its next minute poll', !now.includes('t3-s') && !(await drawnIds(A)).includes('t3-s'), now.join(' '));
  });

  await section('T4 an edit still owed here keeps its value; the later save wins', async () => {
    // A types 77; its PUT held (out).
    const held = rule(A, 'PUT', /daily-rows\?.*id=t4-r$/, 'hold');
    await type(A, 't4-r', 'quantity', '77');
    await held.came;
    await other.put('t4-r', { quantity: '55' });
    await other.put('t4-s', { quantity: '33' });
    // The change feed's read: A keeps what it owes, takes the rest.
    await feedRead(A);
    await sleep(200);
    ok('A keeps its own value for the row it owes a write of', String((await rowOf(A, 't4-r')).quantity) === '77' && await shown(A, 't4-r', 'quantity') === '77',
      [await rowOf(A, 't4-r'), await shown(A, 't4-r', 'quantity')]);
    ok('  and takes the feed\'s copy of its other rows', Number(((await rowOf(A, 't4-s')) || {}).quantity) === 33, await rowOf(A, 't4-s'));
    // The minute poll as the page runs it: the feed, and the jobs read again
    // (the job index changed: B saved a row meanwhile, as A's own edit did).
    await other.put('t4-r', { quantity: '56' });
    await bumpIndex(B);
    const n4 = A.ctl.reqs.length;
    await tick(A);
    await sleep(300);
    ok('(the job index changed: A read the jobs again at this poll)', jobsRead(A, n4));
    ok('the minute poll (feed and jobs read again): the row A owes a write of stays, with A\'s value',
      String(((await rowOf(A, 't4-r')) || {}).quantity) === '77' && await shown(A, 't4-r', 'quantity') === '77',
      [await rowOf(A, 't4-r'), await shown(A, 't4-r', 'quantity')]);
    held.go();
    await settle(A);
    ok('  its PUT lands: the stored row is A\'s (the later save wins)', Number((await rowById('t4-r')).quantity) === 77, (await rowById('t4-r')).quantity);
    await tick(A);
    await settle(A);
    ok('  and the next poll keeps it', Number((await rowOf(A, 't4-r')).quantity) === 77);
  });

  await section('T5 a read answered after this tab\'s own PUT landed keeps this tab\'s copy', async () => {
    // The feed: its answer read before A's PUT, delivered after.
    await other.put('t5-r', { quantity: '11' });
    const late = rule(A, 'GET', /changedSince=/, 'late');
    const reading = feedRead(A);
    const came = await Promise.race([late.came.then(() => true), sleep(4000).then(() => false)]);
    await type(A, 't5-r', 'quantity', '22');
    await settle(A, 100);
    ok('(A\'s own PUT landed while the read was out)', Number((await rowById('t5-r')).quantity) === 22);
    late.go();
    await reading;
    await sleep(150);
    ok('R: the feed\'s late answer does not replace A\'s copy', came && String((await rowOf(A, 't5-r')).quantity) === '22', [came, await rowOf(A, 't5-r')]);
    await type(A, 't5-r', 'labor_hours', '5');
    await settle(A);
    const s = await rowById('t5-r');
    ok('R:   A\'s next edit of another box sends A\'s landed value, not the late answer\'s', came && Number(s.quantity) === 22 && Number(s.labor_hours) === 5,
      { quantity: s.quantity, hours: s.labor_hours });
    // The job's Reload: the same, through its read of the job.
    await other.put('t5-q', { quantity: '11' });
    const lateR = rule(A, 'GET', /daily-rows\?.*projectId=job-a/, 'late');
    const reloading = A.page.evaluate(() => reloadDailyRows('job-a'));
    await lateR.came;
    await type(A, 't5-q', 'quantity', '22');
    await settle(A, 100);
    lateR.go();
    await reloading;
    await sleep(150);
    ok('R: a Reload\'s answer read before A\'s PUT landed does not replace A\'s copy', String((await rowOf(A, 't5-q')).quantity) === '22', await rowOf(A, 't5-q'));
    await type(A, 't5-q', 'labor_hours', '5');
    await settle(A);
    const s2 = await rowById('t5-q');
    ok('R:   and A\'s next edit keeps A\'s value on the server', Number(s2.quantity) === 22 && Number(s2.labor_hours) === 5, { quantity: s2.quantity, hours: s2.labor_hours });
  });

  await section('T6 a row deleted elsewhere while this tab owes a PUT of it', async () => {
    const held = rule(A, 'PUT', /daily-rows\?.*id=t6-r$/, 'hold');
    await type(A, 't6-r', 'quantity', '9');
    await held.came;
    await other.del('t6-r');
    await feedRead(A);
    await sleep(200);
    ok('the feed\'s read: it stays on A while its PUT is owed', (await ids(A)).includes('t6-r'));
    await bumpIndex(B);
    const n6 = A.ctl.reqs.length;
    await tick(A);
    await sleep(300);
    ok('(the job index changed: A read the jobs again at this poll)', jobsRead(A, n6));
    ok('  and through the minute poll (feed and jobs read again)', (await ids(A)).includes('t6-r'));
    held.go();
    await settle(A);
    const put = answered(A, 'PUT', /id=t6-r$/).pop();
    ok('  its PUT is answered 409, and the row goes with "This cost row was removed"', put && put.status === 409 && !(await ids(A)).includes('t6-r')
      && (await label(A)).includes(REMOVED), [put && put.status, await label(A)]);
    ok('  and it is not put back on the server', !(await rowById('t6-r')));
  });

  await section('T7 a row deleted here is not taken back from a read sent before its delete landed', async () => {
    // Through the feed.
    await other.put('t7-r', { quantity: '12' });
    const late = rule(A, 'GET', /changedSince=/, 'late');
    const reading = feedRead(A);
    const came = await Promise.race([late.came.then(() => true), sleep(4000).then(() => false)]);
    await cross(A, 't7-r');
    await settle(A, 100);
    ok('(A\'s delete landed)', !(await rowById('t7-r')));
    late.go();
    await reading;
    await sleep(150);
    ok('R: the feed\'s answer sent before the delete landed does not put the row back', came && !(await ids(A)).includes('t7-r') && await marked(A, 't7-r'),
      [came, (await ids(A)).includes('t7-r')]);
    // Through a Reload.
    const lateR = rule(A, 'GET', /daily-rows\?.*projectId=job-a/, 'late');
    const reloading = A.page.evaluate(() => reloadDailyRows('job-a'));
    await lateR.came;
    await cross(A, 't7-q');
    await settle(A, 100);
    lateR.go();
    await reloading;
    await sleep(150);
    ok('R: a Reload read before the delete landed does not put it back either', !(await rowById('t7-q')) && !(await ids(A)).includes('t7-q'), (await ids(A)).join(' '));
    // Put back since (the remover's Undo, as Mathis offers it, or the row
    // written again): a read sent after the delete landed shows it again.
    for (const [id, how] of [['t7-s', 'feed'], ['t7-u', 'reload']]) {
      await cross(A, id);
      await settle(A, 100);
      const rem = sent(A, 'POST', /action=remove/).filter(r => r.body && r.body.id === id).pop();
      let back = null;
      if (rem) back = await call('POST', `/api/daily-rows?division=${PG.div}&action=restore`, { rid: 'test-undo-' + id, id, of: rem.body.rid }, 'a');
      if (!back || back.statusCode !== 200) {
        await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = $2`, [CO, id]);
        await sqlRow(id, { qty: 14 });
      }
      ok(`(${id} is back on the server)`, Boolean(await rowById(id)));
      if (how === 'feed') { await tick(A); } else { await A.page.evaluate(() => reloadDailyRows('job-a')); }
      await settle(A);
      ok(`R: a ${how === 'feed' ? 'feed read' : 'Reload'} sent after the delete landed shows it again, un-marked`,
        (await ids(A)).includes(id) && !(await marked(A, id)), [(await ids(A)).includes(id), await marked(A, id)]);
      if ((await ids(A)).includes(id)) {
        await type(A, id, 'quantity', '15');
        await settle(A);
      }
      ok(`R:   and A's next edit of it is sent and stored`, sent(A, 'PUT', new RegExp(`id=${id}$`)).length >= 1 && Number(((await rowById(id)) || {}).quantity) === 15,
        ((await rowById(id)) || {}).quantity);
    }
  });

  await section('T8 a job\'s Reload merges: a value typed with its PUT owed is kept', async () => {
    const held = rule(A, 'PUT', /daily-rows\?.*id=t8-r$/, 'hold');
    await type(A, 't8-r', 'quantity', '41');
    await held.came;
    await other.put('t8-r', { quantity: '50' });
    await other.del('t8-d');
    await other.add('t8-n', { date: day(2) });
    await A.page.evaluate(() => { const b = document.getElementById('daily-fs-reload'); if (b && !b.disabled) b.click(); else return reloadDailyRows('job-a'); });
    await sleep(300);
    await until(async () => (await ids(A)).includes('t8-n'), 5000);
    // A regression on P, K1 and K2 (their Reload replaced the rows wholesale);
    // Turf's merged them already.
    const R8 = PG.div === 'turf' ? '' : 'R: ';
    ok(R8 + 'the typed value stays on the page and in its box', String((await rowOf(A, 't8-r')).quantity) === '41' && await shown(A, 't8-r', 'quantity') === '41',
      [await rowOf(A, 't8-r'), await shown(A, 't8-r', 'quantity')]);
    ok('  a row deleted elsewhere leaves, one added elsewhere shows', !(await ids(A)).includes('t8-d') && (await ids(A)).includes('t8-n'), (await ids(A)).join(' '));
    held.go();
    await settle(A);
    await type(A, 't8-r', 'labor_hours', '4');
    await settle(A);
    const s = await rowById('t8-r');
    ok(R8 + '  its PUT lands, and the next edit of another box keeps it', Number(s.quantity) === 41 && Number(s.labor_hours) === 4, { quantity: s.quantity, hours: s.labor_hours });
  });

  if (full) await section('T9 the cursor: only a feed answer moves it; tooMany reads every row again', async () => {
    const c0 = await A.page.evaluate(() => (typeof _drFeedCursor === 'string' ? _drFeedCursor : null));
    ok('the load set the cursor from its first read', /^\d{4}-\d\d-\d\dT/.test(c0 || ''), c0);
    // As if A were opened ten minutes ago: its cursor then.
    const ten = await versionAgo(600);
    await A.page.evaluate(v => { if (typeof _drFeedCursor !== 'undefined') _drFeedCursor = v; }, ten);
    ok('(A holds the old row t9-old, read by its backfill)', (await ids(A)).includes('t9-old'));
    // Deleted elsewhere five minutes ago (before a reload of the jobs).
    await other.del('t9-old');
    await q(`UPDATE record_tombstones SET deleted_at = NOW() - interval '5 minutes' WHERE company_code = $1 AND kind = 'daily_row' AND record_id = 't9-old'`, [CO]);
    // A reload of the jobs (a colleague saved the job list): its read is not the feed's.
    await A.page.evaluate(() => loadProjects());
    await settle(A, 300);
    await historyIn(A);
    ok('a reload of the jobs leaves the cursor where it was', await A.page.evaluate(() => (typeof _drFeedCursor === 'string' ? _drFeedCursor : null)) === ten);
    await feedRead(A);
    await settle(A);
    ok('  so the next feed read still takes off the old row deleted before that reload', !(await ids(A)).includes('t9-old'), (await ids(A)).filter(x => /^t9/.test(x)));
    // tooMany: every row read again with no date filter.
    await other.put('t9-old2', { date: OLD, quantity: '6' });
    const held = rule(A, 'PUT', /daily-rows\?.*id=t9-r$/, 'hold');
    await type(A, 't9-r', 'quantity', '31');
    await held.came;
    await other.put('t9-r', { quantity: '30' });
    const asOf = await versionAgo(0);
    rule(A, 'GET', /changedSince=/, 'fake', { status: 200, body: { tooMany: true, asOf } });
    await feedRead(A);
    await sleep(300);
    const every = sent(A, 'GET', new RegExp(`^/api/daily-rows\\?division=${PG.div}&asOf=1$`));
    ok('tooMany: every row is read again, with no date filter (asOf=1)', every.length === 1, A.ctl.reqs.slice(-4).map(r => r.url));
    ok('  a row older than 90 days changed elsewhere is taken', Number((await rowOf(A, 't9-old2')).quantity) === 6, await rowOf(A, 't9-old2'));
    ok('  the row with a PUT owed keeps its typed value', String((await rowOf(A, 't9-r')).quantity) === '31', await rowOf(A, 't9-r'));
    held.go();
    await settle(A);
    ok('  which lands (nothing owed lost)', Number((await rowById('t9-r')).quantity) === 31);
    const reread = answered(A, 'GET', new RegExp(`^/api/daily-rows\\?division=${PG.div}&asOf=1$`)).pop();
    ok('  and the cursor moved on to that read\'s time', reread && reread.body && typeof reread.body.asOf === 'string'
      && await A.page.evaluate(() => (typeof _drFeedCursor === 'string' ? _drFeedCursor : null)) === reread.body.asOf && reread.body.asOf > ten,
      [reread && reread.body && reread.body.asOf, await A.page.evaluate(() => (typeof _drFeedCursor === 'string' ? _drFeedCursor : null))]);
  });

  if (full) await section('T10 a job still waiting for its older rows takes the feed\'s rows when they land', async () => {
    // A fresh tab whose read of the older rows is answered late: read now (it
    // carries job-b's old row t10-old), its answer held. Job B's Daily
    // Tracking is not open there, so job B waits for that read.
    const fresh = { rules: [] };
    const backfill = { m: 'GET', re: new RegExp(`^/api/daily-rows\\?division=${PG.div}$`), n: 2, mode: 'late' };
    backfill.wait = new Promise(res => { backfill.go = res; });
    backfill.came = new Promise(res => { backfill.arrived = res; });
    fresh.rules.push(backfill);
    const D = await openTab(browser, 'a', Object.assign(fresh, { noHistoryWait: true }));
    tabs.push(D);
    await backfill.came;
    ok('(job B still waits for its older rows on the fresh tab)', await D.page.evaluate(() => typeof _drHistoryWaiting === 'undefined' || _drHistoryWaiting.has(getProj('job-b'))));
    await other.add('t10-new', { date: day(1) }, 'job-b');
    await other.del('t10-old');
    const read = await feedRead(D);
    await sleep(200);
    ok('a feed row for a job still waiting is not merged before its older rows land', read && !(await ids(D, 'job-b')).includes('t10-new'),
      [read, (await ids(D, 'job-b')).filter(x => /^t10/.test(x))]);
    backfill.go();
    await until(async () => D.page.evaluate(() => typeof _drHistoryWaiting !== 'undefined' && !_drHistoryWaiting.has(getProj('job-b'))), 8000);
    await sleep(300);
    const now = await ids(D, 'job-b');
    ok('  merged once they land: the new row shows', now.includes('t10-new'), now.filter(x => /^t10/.test(x)));
    ok('  and the old row the feed said was deleted does not come back with them', !now.includes('t10-old'), now.filter(x => /^t10/.test(x)));
  });

  if (full) await section('T11 the merge waits for a box\'s focusout and for the tab to show; the records messages', async () => {
    // A box focused (A is typing in t11-k's material box).
    const at = await A.page.evaluate(() => getProj('job-a').dailyRows.findIndex(r => String(r.id) === 't11-k'));
    await A.page.focus(`input[data-tab="daily"][data-proj="job-a"][data-i="${at}"][data-f="material"]`);
    await other.add('t11-f', { date: day(1) });
    await tick(A);
    await sleep(200);
    ok('with a box focused, the feed\'s row waits', !(await ids(A)).includes('t11-f'));
    await A.page.evaluate(() => document.activeElement.blur());
    await until(async () => (await ids(A)).includes('t11-f'), 3000);
    ok('  and is merged and drawn once the box is left', (await ids(A)).includes('t11-f') && (await drawnIds(A)).includes('t11-f'));
    // The tab hidden while a read is out.
    await other.add('t11-h', { date: day(1) });
    const late = rule(A, 'GET', /changedSince=/, 'late');
    const reading = feedRead(A);
    const came = await Promise.race([late.came.then(() => true), sleep(3000).then(() => false)]);
    await hide(A, true);
    late.go();
    await reading;
    await sleep(200);
    ok('with the tab hidden, it waits', came && !(await ids(A)).includes('t11-h'));
    await hide(A, false);
    await until(async () => (await ids(A)).includes('t11-h'), 4000);
    ok('  and is merged once the tab shows', (await ids(A)).includes('t11-h'));
    await settle(A);
    // A 'daily' records message: read at once.
    await other.add('t11-m', { date: day(1) });
    const feeds0 = sent(A, 'GET', /changedSince=/).length;
    await say(A, 'daily');
    await until(async () => (await ids(A)).includes('t11-m'), 4000);
    ok('a \'daily\' records message reads the feed at once (no poll)', (await ids(A)).includes('t11-m') && sent(A, 'GET', /changedSince=/).length === feeds0 + 1,
      [sent(A, 'GET', /changedSince=/).length - feeds0]);
    // A 'job' message (PR 4) while the feed's merge waits for a box's focusout.
    await settle(A);
    await historyIn(A);
    await other.add('t11-j', { date: day(1) });
    const atK = await A.page.evaluate(() => getProj('job-a').dailyRows.findIndex(r => String(r.id) === 't11-k'));
    await A.page.focus(`input[data-tab="daily"][data-proj="job-a"][data-i="${atK}"][data-f="material"]`);
    const c1 = await A.page.evaluate(() => (typeof _drFeedCursor === 'string' ? _drFeedCursor : null));
    await tick(A, { history: false });
    await sleep(200);
    const held1 = (await ids(A)).sort();
    const batch0 = sent(A, 'GET', /\/api\/data\/_batch/).length;
    await say(A, 'job');
    await sleep(300);
    await A.page.evaluate(() => document.activeElement.blur());
    await until(async () => sent(A, 'GET', /\/api\/data\/_batch/).length > batch0, 5000);
    await settle(A);
    await historyIn(A);
    await settle(A);
    const now1 = await ids(A);
    ok('a \'job\' message while the feed\'s merge waits: once the box is left, every row held is there, and the feed\'s new row',
      held1.every(x => now1.includes(x)) && now1.includes('t11-j'),
      { lost: held1.filter(x => !now1.includes(x)), feedRow: now1.includes('t11-j'), jobRead: sent(A, 'GET', /\/api\/data\/_batch/).length > batch0 });
    const feedAns = answered(A, 'GET', /changedSince=/).pop();
    ok('  the cursor is the feed answer\'s time: the jobs\' read did not move it', c1 && feedAns && feedAns.body && feedAns.body.asOf
      && await A.page.evaluate(() => (typeof _drFeedCursor === 'string' ? _drFeedCursor : null)) === feedAns.body.asOf,
      [c1, feedAns && feedAns.body && feedAns.body.asOf, await A.page.evaluate(() => (typeof _drFeedCursor === 'string' ? _drFeedCursor : null))]);
    // A 'job' message with a PUT owed: the jobs read again, every held row kept.
    const held = rule(A, 'PUT', /daily-rows\?.*id=t11-k$/, 'hold');
    await type(A, 't11-k', 'quantity', '61');
    await held.came;
    const before = (await ids(A)).sort();
    const jobReads0 = sent(A, 'GET', /\/api\/data\/_batch/).length;
    await say(A, 'job');
    await until(async () => sent(A, 'GET', /\/api\/data\/_batch/).length > jobReads0, 5000);
    await sleep(800);
    ok('a \'job\' read with a PUT owed keeps that row on the page, with its typed value',
      (await ids(A)).includes('t11-k') && String(((await rowOf(A, 't11-k')) || {}).quantity) === '61',
      [sent(A, 'GET', /\/api\/data\/_batch/).length > jobReads0, await rowOf(A, 't11-k')]);
    await historyIn(A);
    await sleep(200);
    const afterJob = await ids(A);
    ok('  and every other row held (the older ones once the jobs\' older rows are read)', before.filter(x => x !== 't11-k').every(x => afterJob.includes(x)),
      { lost: before.filter(x => !afterJob.includes(x)) });
    held.go();
    await settle(A);
    ok('  its PUT lands, and the stored row is A\'s', Number(((await rowById('t11-k')) || {}).quantity) === 61, ((await rowById('t11-k')) || {}).quantity);
  });

  await section('T12 the ✕ on a row linked from a ticket, an inventory entry and an order: one call', async () => {
    await tick(A);
    await settle(A);
    const R12 = S.R12;
    ok('(A holds the row, the ticket and the order line linked to it)', (await ids(A)).includes(R12)
      && await A.page.evaluate(r => (truckingEntries || []).some(t => t.id === 'tr-12' && String(t.tr_row_id) === r)
        && (purchaseOrders || []).some(o => (o.lines || []).some(l => l.id === 'ln-12' && String(l.po_row_id) === r)), R12));
    const n0 = A.ctl.reqs.length;
    await cross(A, R12);
    await settle(A, 400);
    const after = A.ctl.reqs.slice(n0);
    const removes = after.filter(r => r.m === 'POST' && /daily-rows\?.*action=remove/.test(r.url));
    const saves = after.filter(r => r.m !== 'GET' && (/\/api\/trucking/.test(r.url) || /\/api\/purchase-orders/.test(r.url) || /\/api\/data\/fct_inventory/.test(r.url)));
    ok('R: one POST action=remove, with a request id', removes.length === 1 && removes[0].body && String(removes[0].body.id) === R12 && typeof removes[0].body.rid === 'string'
      && removes[0].body.rid.length > 4, after.map(r => r.m + ' ' + r.url));
    ok('R:   no DELETE ?id, and no whole save of the ticket, inventory or order lists', !after.some(r => r.m === 'DELETE') && saves.length === 0,
      after.filter(r => r.m !== 'GET').map(r => r.m + ' ' + r.url));
    ok('  the server let go of all of it: the row, the delivery on PO-0120, the ticket' + (PG.inv ? ', the inventory entry' : ''),
      !(await rowById(R12)) && !lineOf(await orderOf('po-120'), 'ln-12') && (await ticketOf('tr-12')).tr_row_id == null
        && (!PG.inv || (await inventoryOf('inv-12')).inv_row_id == null), [Boolean(await rowById(R12)), (await orderOf('po-120')).lines, await ticketOf('tr-12')]);
    ok('  A\'s own copies let go of it too (ticket unlinked, the line off its order)', await A.page.evaluate(r => (truckingEntries || []).every(t => t.id !== 'tr-12' || t.tr_row_id == null)
      && (purchaseOrders || []).every(o => !(o.lines || []).some(l => l.id === 'ln-12')), R12) && !(await ids(A)).includes(R12));
  });

  if (full) await section('T13 the ✕ behind an order save still out; a refused remove', async () => {
    const R13 = S.R13;
    // An order save out from A: the order's title changed, its PUT held.
    const held = rule(A, 'PUT', /\/api\/purchase-orders/, 'hold');
    await A.page.evaluate(() => { const o = purchaseOrders.find(x => x.id === 'po-130'); o.title = 'Test Sod Renamed';
      if (typeof _poNoteEdit === 'function') _poNoteEdit('po-130', 'title'); savePurchaseOrders(); });
    await held.came;
    await cross(A, R13);
    await sleep(600);
    ok('while the order save is out, the delete waits', !sent(A, 'POST', /action=remove/).some(r => r.body && String(r.body.id) === R13)
      && !sent(A, 'DELETE', new RegExp('id=' + R13)).length && !(await ids(A)).includes(R13));
    held.go();
    await settle(A, 500);
    const o = await orderOf('po-130');
    ok('  then it goes: the row is gone, the order ends without the delivery, with its new title',
      !(await rowById(R13)) && !lineOf(o, 'ln-13') && o.title === 'Test Sod Renamed', [Boolean(await rowById(R13)), o && o.lines, o && o.title]);
    const rejects = (await q(`SELECT * FROM record_tombstone_rejects WHERE company_code = $1`, [CO]).catch(() => []))
      .filter(r => [R13, 'ln-13', 'po-130', 'po-130:ln-13'].includes(String(r.record_id)) || /po/.test(String(r.kind)));
    ok('  and nothing was refused on the way (no reject of the order or its line)', rejects.length === 0, rejects.map(r => r.kind + ' ' + r.record_id));
    ok('  sent as one remove', sent(A, 'POST', /action=remove/).filter(r => r.body && String(r.body.id) === R13).length === 1);
    // Refused: tab C's login is lowered to level 1 with the tab open.
    const C = await openTab(browser, 'c');
    tabs.push(C);
    await setLevel('c', 'level1');
    const before = (await ids(C)).join(' ');
    await cross(C, 't13-b');
    await settle(C, 300);
    const ans = answered(C, 'POST', /action=remove/).pop();
    const n = (await notices(C)).find(x => /t13-b/.test(x.key) || /not deleted/.test(x.text));
    ok('a refused remove: the row is back on the page where it was, un-marked', ans && ans.status === 403 && (await ids(C)).join(' ') === before
      && !(await marked(C, 't13-b')), [ans && ans.status, (await ids(C)).join(' ') === before]);
    ok('  with the server\'s words, and that a change typed on it must be typed again', n && n.text.includes(DELETE_LEVEL) && /type it again/.test(n.text), await notices(C));
    await type(C, 't13-b', 'labor_hours', '2');
    await settle(C);
    ok('  a later edit of it is sent, and lands', answered(C, 'PUT', /id=t13-b$/).some(r => r.status === 200) && Number((await rowById('t13-b')).labor_hours) === 2);
    await setLevel('c', 'level3');
    S.C = C;
  });

  if (full) await section('T14 the remove\'s answer lost: sent again with the same request id', async () => {
    rule(A, 'POST', /action=remove/, 'drop');
    await cross(A, 't14-r');
    // Sent again (its retry, or the resend 30 seconds on): wait for its answer.
    await until(async () => answered(A, 'POST', /action=remove/).filter(r => r.status === 200 && /t14-r/.test(JSON.stringify(r.body || {}))).length >= 1, 40000);
    await settle(A, 300);
    const reqs = sent(A, 'POST', /action=remove/).filter(r => r.body && r.body.id === 't14-r');
    const last = answered(A, 'POST', /action=remove/).pop();
    ok('sent again under the same request id, and answered as done already (replayed)', reqs.length === 2 && reqs[0].body.rid === reqs[1].body.rid
      && last && last.status === 200 && last.body && last.body.replayed === true, [reqs.map(r => r.body.rid), last && last.body]);
    ok('  the row stays off the page, gone on the server', !(await ids(A)).includes('t14-r') && !(await rowById('t14-r')));
    ok('  the request id is never kept in the browser', reqs.length > 0 && !(await A.page.evaluate(rid => Object.keys(localStorage).some(k => String(localStorage.getItem(k)).includes(rid))
      || Object.keys(sessionStorage).some(k => String(sessionStorage.getItem(k)).includes(rid)), reqs[0].body.rid)));
  });

  if (full) await section('T15 fallbacks: a server without the remove, a feed answer with no time', async () => {
    rule(A, 'POST', /action=remove/, 'fake', { status: 400, body: { error: 'Unknown action' } });
    const n0 = A.ctl.reqs.length;
    await cross(A, 't15-r');
    await settle(A, 600);
    const after = A.ctl.reqs.slice(n0);
    ok('remove answered 400: the page tried it once, then sent DELETE ?id and the ticket list whole',
      after.filter(r => r.m === 'POST' && /action=remove/.test(r.url) && r.body && r.body.id === 't15-r').length === 1 && after.some(r => r.m === 'DELETE' && /id=t15-r/.test(r.url))
        && after.some(r => r.m === 'PUT' && /\/api\/trucking/.test(r.url)), after.filter(r => r.m !== 'GET').map(r => r.m + ' ' + r.url));
    ok('  the row and its link are gone', !(await rowById('t15-r')) && (await ticketOf('tr-15')).tr_row_id == null);
    rule(A, 'GET', /changedSince=/, 'fake', { n: 5, status: 200, body: { rows: [], hasMore: false } });
    const f0 = sent(A, 'GET', /changedSince=/).length;
    await tick(A); await tick(A); await settle(A);
    ok('a feed answer with no time: one read, then the feed stops (no loop)', sent(A, 'GET', /changedSince=/).length === f0 + 1, sent(A, 'GET', /changedSince=/).length - f0);
    await other.add('t15-n', { date: day(1) });
    await A.page.evaluate(() => reloadDailyRows('job-a'));
    await settle(A);
    ok('  a job\'s Reload still reads its rows', (await ids(A)).includes('t15-n'));
  });

  await section('T17 guard: the row POST, PUT and write-ahead log as build 8 sends them', async () => {
    await B.page.evaluate(d => {
      const r = Object.assign(defaultDailyRow(), { id: 't17-n', _projectId: 'job-a', date: d, employee: 'Test Worker One', cost_code: 'Labor',
        sub_code: 'Install', job_class: 'Laborer', labor_hours: '8', rate: '40', quantity: '1' });
      getProj('job-a').dailyRows.push(r); drPost('job-a', r); renderDailyTable('job-a');
    }, day(1));
    await settle(B);
    const post = sent(B, 'POST', new RegExp(`^/api/daily-rows\\?division=${PG.div}$`)).filter(r => r.body && r.body.row && r.body.row.id === 't17-n').pop();
    ok('a new row: POST { projectId, row }, the row with no version or request id', post && Object.keys(post.body).sort().join() === 'projectId,row'
      && !('version' in post.body.row) && !('rid' in post.body.row) && post.body.projectId === 'job-a', post && post.body);
    await type(B, 't17-n', 'quantity', '2');
    await settle(B);
    const put = sent(B, 'PUT', /id=t17-n$/).pop();
    ok('an edit: PUT ?id= with { row, projectId }, the whole row', put && ['projectId', 'row'].every(k => k in put.body) && put.body.row.id === 't17-n'
      && String(put.body.row.quantity) === '2' && !('version' in put.body.row), put && put.body);
    // Offline: every PUT of it fails (the page's tries, and its log's own
    // replays every 30 seconds), until it is back.
    const offline = rule(B, 'PUT', /id=t17-n$/, 'abort', { n: 1000 });
    const puts0 = sent(B, 'PUT', /id=t17-n$/).length;
    await type(B, 't17-n', 'quantity', '3');
    await until(async () => sent(B, 'PUT', /id=t17-n$/).length >= puts0 + 4 && B.ctl.out === 0, 30000);
    await sleep(500);
    const wal = await B.page.evaluate(() => _walRead());
    const e = wal['put_t17-n'];
    ok('offline: the write waits in the log as { method: PUT, rowId, row, projectId }', e && e.method === 'PUT' && e.rowId === 't17-n' && e.projectId === 'job-a'
      && String(e.row.quantity) === '3', e);
    offline.n = 0;
    await B.page.evaluate(() => _walReplay());
    // A replay already under way (the log's own, every 30 seconds) may be
    // waiting out a try's back-off: its answer, and the log empty.
    await until(async () => answered(B, 'PUT', /id=t17-n$/).some(r => r.status === 200 && r.body && !r.body.error)
      && B.ctl.out === 0 && await B.page.evaluate(() => !Object.keys(_walRead()).length), 30000);
    await settle(B, 300);
    ok('  replayed when back: stored, the log empty', Number((await rowById('t17-n')).quantity) === 3 && await B.page.evaluate(() => !Object.keys(_walRead()).length));
  });

  await section('X-B the write-ahead log replayed over a row deleted meanwhile', async () => {
    // B, offline, edits lab3 and lab4: both wait in its log.
    // Offline until it is back: every PUT of them fails, the log's own
    // replays every 30 seconds included.
    const off3 = rule(B, 'PUT', /id=lab3$/, 'abort', { n: 1000 });
    const off4 = rule(B, 'PUT', /id=lab4$/, 'abort', { n: 1000 });
    await type(B, 'lab3', 'labor_hours', '6');
    await type(B, 'lab4', 'labor_hours', '7');
    // Every try of each PUT failed (four apiece): both wait in the log.
    await until(async () => sent(B, 'PUT', /id=lab3$/).length >= 4 && sent(B, 'PUT', /id=lab4$/).length >= 4 && B.ctl.out === 0, 30000);
    await sleep(500);
    ok('(B\'s log holds both edits)', await B.page.evaluate(() => { const w = _walRead(); return Boolean(w.put_lab3 && w.put_lab4); }));
    // A (level 3) deletes lab3.
    await cross(A, 'lab3');
    await settle(A);
    ok('(A deleted lab3)', !(await rowById('lab3')));
    // B back online.
    off3.n = 0; off4.n = 0;
    await B.page.evaluate(() => _walReplay());
    // A replay already under way (the log's own, every 30 seconds) may be
    // waiting out a try's back-off: both answered, and nothing out.
    await until(async () => answered(B, 'PUT', /id=lab3$/).some(r => r.status) && answered(B, 'PUT', /id=lab4$/).some(r => r.status) && B.ctl.out === 0, 30000);
    await settle(B, 500);
    const puts = answered(B, 'PUT', /id=lab[34]$/).filter(r => r.status).map(r => r.url.replace(/.*id=/, '') + ' ' + r.status).sort();
    ok('(B back online: PUT lab3 409, PUT lab4 200)', JSON.stringify(puts) === JSON.stringify(['lab3 409', 'lab4 200']), puts);
    const text = await label(B);
    ok('R: only the row saved is counted as recovered', /^Recovered 1 row\b/.test(text) && !/Recovered 2/.test(text), text);
    ok('R:   and the deleted one is said plainly: its change was not saved', /1 row had been deleted, so its change was not saved/.test(text), text);
    ok('  lab4\'s edit is stored; lab3 stays deleted and off B\'s page; the log is empty', Number((await rowById('lab4')).labor_hours) === 7 && !(await rowById('lab3'))
      && !(await ids(B)).includes('lab3') && await B.page.evaluate(() => !Object.keys(_walRead()).length));
  });

  if (full) await section('X-A Cost Tracking\'s sub-code delete by a login lowered to level 2 with the tab open', async () => {
    const C = S.C || await openTab(browser, 'c');
    if (!S.C) tabs.push(C);
    await C.page.evaluate(() => { if (typeof _drFeedCursor !== 'undefined') {} });
    await tick(C);
    await settle(C);
    const MAT1 = S.MAT1;
    const sums0 = await orderSums('po-100', 'PO-0100');
    ok('(PO-0100 delivers what its rows cost: l1 raised mat1, mat2 named it from Daily Tracking)', sums0.delivered === 300 && sums0.rows === 300
      && (await ids(C)).includes(MAT1) && (await ids(C)).includes('mat2'), sums0);
    const pageOrder0 = await C.page.evaluate(() => JSON.stringify((purchaseOrders.find(o => o.id === 'po-100') || {}).lines));
    await setLevel('c', 'level2');
    const n0 = C.ctl.reqs.length;
    await C.page.evaluate(() => deleteDailyRowsBySubCode('02-200', 'Stone'));
    await C.page.fill('#dsc-input', 'Stone');
    await C.page.click('#dsc-confirm');
    await until(() => answered(C, 'DELETE', /subCode=Stone/).length > 0, 15000);
    await settle(C, 800);
    // Every write it sent, but the presence heartbeat (who is on the page).
    const after = C.ctl.reqs.slice(n0).filter(r => r.m !== 'GET' && !/\/api\/data\/fct_presence/.test(r.url));
    const del = answered(C, 'DELETE', /subCode=Stone/).pop();
    ok('(the server refuses the sub-code delete: 403)', del && del.status === 403 && del.body && (del.body.error === BULK_LEVEL || del.body.detail === BULK_LEVEL), del && del.body);
    ok('R: nothing is saved before it: no order, ticket, inventory or job save', !after.some(r => /\/api\/purchase-orders|\/api\/trucking|\/api\/data\//.test(r.url)),
      after.map(r => r.m + ' ' + r.url));
    const sums1 = await orderSums('po-100', 'PO-0100');
    ok('R: the order ends exactly as before (no delivery counted twice)', sums1.delivered === sums0.delivered && sums1.rows === sums0.rows && sums1.lines === sums0.lines,
      { before: sums0, after: sums1 });
    ok('R:   and so does the page\'s copy of it', await C.page.evaluate(() => JSON.stringify((purchaseOrders.find(o => o.id === 'po-100') || {}).lines)) === pageOrder0);
    ok('  the rows stay, on the page and on the server, not marked deleted', (await ids(C)).includes(MAT1) && (await ids(C)).includes('mat2')
      && Boolean(await rowById(MAT1)) && Boolean(await rowById('mat2')) && !(await marked(C, 'mat2')) && !(await marked(C, MAT1)));
    const n = (await notices(C)).find(x => /Stone/.test(x.text));
    ok('R: and it says so plainly, in the server\'s words', n && n.text.includes(BULK_LEVEL) && /Nothing was changed/.test(n.text), await notices(C));
    await setLevel('c', 'level3');
  });

  // The review's findings, each failing on the pages before its fix: on a
  // tab of their own (T15 stopped A's feed and its one-call remove, on
  // purpose; these need both).
  if (full && (!ONLY.length || ONLY.some(x => FINDINGS.includes(x)))) await runFindings(browser, S, A, B, tabs);

  const errs = tabs.flatMap(t => t.errors);
  CUR = 'end';
  ok('no page errors', errs.length === 0, errs.slice(0, 5).join(' | '));
  for (const t of tabs) await t.ctx.close().catch(() => {});
}

// A held or late request's arrival, or the section fails (not hangs).
const came = (r, ms = 15000) => new Promise((done, fail) => {
  const t = setTimeout(() => fail(new Error('the request held never came')), ms);
  r.came.then(v => { clearTimeout(t); done(v); });
});
const FINDINGS = ['B1', 'B2', 'B3', 'B4', 'M1', 'M2', 'M3', 'M4', 'M5', 'F1', 'F2', 'F3', 'F4', 'F4b', 'F5'];
async function runFindings(browser, S, A0, B, tabs) {
  await A0.ctx.close().catch(() => {});
  const A = await openTab(browser, 'a');
  tabs.push(A);
  await section('B1 a refused ✕ puts its row back while the cursor is in the box below it', async () => {
    // b1-b sits right after b1-a. The ✕ on b1-a; its answer slow; meanwhile
    // the person types in b1-b's hours, which the ✕ moved up into b1-a's place.
    await setLevel('a', 'level1');
    const hold = rule(A, 'POST', /action=remove/, 'hold');
    await cross(A, 'b1-a');
    await came(hold);
    await keyIn(A, 'b1-b', 'labor_hours', '7');
    hold.go();
    // Refused (level 1): b1-a is back where it was, the box still has the cursor.
    await until(async () => (await ids(A)).includes('b1-a'), 10000);
    await sleep(300);
    await A.page.keyboard.type('1');
    await sleep(200);
    await leaveBox(A);
    await setLevel('a', 'level3');
    await settle(A, 600);
    ok('(the remove was refused and b1-a is back on the page)', (await ids(A)).includes('b1-a') && Boolean(await rowById('b1-a')));
    ok('R: what was typed in b1-b\'s box is saved on b1-b (71), not on the row put back above it', await hours('b1-b') === 71 && await hours('b1-a') === 8,
      { b1a: await hours('b1-a'), b1b: await hours('b1-b'), puts: sent(A, 'PUT', /id=b1-/).map(r => r.url.replace(/.*id=/, '') + ' ' + (r.body && r.body.row && r.body.row.labor_hours)) });
    ok('  b1-a was not written at all', !sent(A, 'PUT', /id=b1-a$/).length);
  });

  await section('B2 the jobs read again while this tab owes a write: the box with the cursor keeps its row', async () => {
    const holdPut = rule(A, 'PUT', /id=b2-x$/, 'hold');
    await type(A, 'b2-x', 'labor_hours', '3');
    await came(holdPut);
    const at = await placeOf(A, 'b2-y');
    const holdRead = rule(A, 'GET', /\/api\/daily-rows\?(.*&)?since=/, 'hold');
    await bumpIndex(B);
    const tp = tick(A, { history: false });
    await came(holdRead);
    // b2-y's hours, typed while the jobs' rows are read again.
    await keyIn(A, 'b2-y', 'labor_hours', '7', { at });
    holdRead.go();
    await tp;
    await sleep(500);
    await A.page.keyboard.type('1');
    await sleep(200);
    await leaveBox(A);
    holdPut.go();
    await settle(A, 600);
    await historyIn(A);
    ok('R: what was typed in b2-y\'s box is saved on b2-y (71), not on the row below it', await hours('b2-y') === 71 && await hours('b2-z') === 8 && await hours('b2-x') === 3,
      { x: await hours('b2-x'), y: await hours('b2-y'), z: await hours('b2-z') });
    ok('  b2-x, its write out meanwhile, stays on the page', (await ids(A)).includes('b2-x') && (await drawnIds(A)).includes('b2-x'));
  });

  await section('B3 a row deleted elsewhere while this tab types in it', async () => {
    await keyIn(A, 'b3-x', 'labor_hours', '2');
    await until(async () => answered(A, 'PUT', /id=b3-x$/).some(r => r.status === 200), 10000);
    await other.del('b3-x');
    await A.page.keyboard.type('5');
    await until(async () => answered(A, 'PUT', /id=b3-x$/).some(r => r.status === 409), 10000);
    await sleep(300);
    await leaveBox(A);
    await settle(A, 600);
    ok('R: nothing typed in the deleted row\'s box is saved on the row after it', await hours('b3-y') === 8 && !sent(A, 'PUT', /id=b3-y$/).length,
      { b3y: await hours('b3-y'), puts: sent(A, 'PUT', /id=b3-/).map(r => r.url.replace(/.*id=/, '') + ' ' + (r.body && r.body.row && r.body.row.labor_hours)) });
    ok('  the deleted row leaves the page', !(await ids(A)).includes('b3-x'));
  });

  await section('B4 a value typed and left while the jobs are read again is saved', async () => {
    const at = await placeOf(A, 'b4-r');
    const holdRead = rule(A, 'GET', /\/api\/daily-rows\?(.*&)?since=/, 'hold');
    await bumpIndex(B);
    const tp = tick(A, { history: false });
    await came(holdRead);
    await keyIn(A, 'b4-r', 'labor_hours', '4.5', { at });
    await leaveBox(A);
    const mid = await A.page.evaluate(() => ((getProj('job-a') || {}).dailyRows || []).length);
    await sleep(1200);
    holdRead.go();
    await tp;
    await settle(A, 600);
    await historyIn(A);
    ok('R: the value is saved (4.5) and shown', await hours('b4-r') === 4.5 && Number(await shown(A, 'b4-r', 'labor_hours')) === 4.5,
      { stored: await hours('b4-r'), shown: await shown(A, 'b4-r', 'labor_hours'), rowsHeldMeanwhile: mid });
  });

  await section('M2 this tab\'s edit still out when the jobs are read again: the row stays', async () => {
    const hold = rule(A, 'PUT', /id=m2-r$/, 'hold');
    await type(A, 'm2-r', 'labor_hours', '6');
    await came(hold);
    await bumpIndex(B);
    const n0 = A.ctl.reqs.length;
    await tick(A);
    ok('(A read the jobs again)', jobsRead(A, n0));
    const mid = await rowOf(A, 'm2-r');
    ok('R: the row stays on the page, with the 6 typed, while its write is out', mid && Number(mid.labor_hours) === 6 && (await drawnIds(A)).includes('m2-r'), mid);
    hold.go();
    await settle(A);
    await type(A, 'm2-r', 'quantity', '14');
    await settle(A);
    const srv = await rowById('m2-r');
    ok('  its next edit keeps the 6 (server 6 hours, 14)', Number(srv.labor_hours) === 6 && Number(srv.quantity) === 14, { labor_hours: srv.labor_hours, quantity: srv.quantity });
  });

  await section('M1 a delivery edit on the order with a feed answer waiting on a box', async () => {
    const MAT1 = S.MAT1;
    const commit = qty => A.page.evaluate(q => {
      const po = purchaseOrders.find(o => o.id === 'po-100');
      const line = po.lines.find(l => l.id === 'l1');
      // What the PO tab's line box does on commit (its change handler).
      line.qty = q;
      _poNoteLineEdit(po.id, line.id, 'qty');
      _recalcLineTax(line);
      if (line.qty || line.unit_cost) _ensurePOLineRow(po, line);
      _syncPOLineToRow(po, line, 'qty').catch(() => {});
      savePurchaseOrders();
    }, String(qty));
    await tick(A); await settle(A);
    await commit(11);
    await settle(A, 400);
    const s1 = await rowById(MAT1);
    ok('(first edit saved: the raised row 11 / $220)', Number(s1.units_purchased) === 11 && Number(s1.material_cost) === 220, [s1.units_purchased, s1.material_cost]);
    await A.page.evaluate(() => { const i = document.createElement('input'); i.id = 'fx-box'; document.body.appendChild(i); i.focus(); });
    await feedRead(A);                     // answered while the box has the cursor: it waits
    await commit(12);
    await A.page.evaluate(() => document.getElementById('fx-box').blur());
    await settle(A, 600);
    const s2 = await rowById(MAT1);
    ok('(the order\'s save wrote 12 / $240 on the server)', Number(s2.units_purchased) === 12 && Number(s2.material_cost) === 240, [s2.units_purchased, s2.material_cost]);
    const p2 = await rowOf(A, MAT1);
    ok('R: Daily Tracking shows the row as the order\'s save left it (12 / $240)', p2 && Number(p2.units_purchased) === 12 && Number(p2.material_cost) === 240,
      p2 && [p2.units_purchased, p2.material_cost]);
    await type(A, MAT1, 'quantity', '9');
    await settle(A, 600);
    const s3 = await rowById(MAT1);
    const o = await orderOf('po-100');
    ok('R: the row\'s next edit keeps its delivery (12 / $240), and so does the order', Number(s3.units_purchased) === 12 && Number(s3.material_cost) === 240
      && Number((lineOf(o, 'l1') || {}).qty) === 12, { row: [s3.units_purchased, s3.material_cost], l1: (lineOf(o, 'l1') || {}).qty });
    await A.page.evaluate(() => { const i = document.getElementById('fx-box'); if (i) i.remove(); });
  });

  await section('M3 a late feed answer after the jobs are read again does not put a deleted row back', async () => {
    await other.add('m3-x', { date: day(2), labor_hours: '4' });
    await tick(A); await settle(A);
    ok('(A shows m3-x)', (await ids(A)).includes('m3-x'));
    await other.put('m3-x', { date: day(2), labor_hours: '3' });
    const late = rule(A, 'GET', /changedSince=/, 'late');
    const pr = feedRead(A);
    await came(late);                       // the server read it: m3-x there
    await other.del('m3-x');               // deleted elsewhere
    await bumpIndex(B);
    const n0 = A.ctl.reqs.length;
    await tick(A);                         // the jobs read again
    await until(async () => !(await ids(A)).includes('m3-x'), 8000);
    ok('(A read the jobs again; m3-x is off the page)', jobsRead(A, n0) && !(await ids(A)).includes('m3-x'));
    late.go();
    await pr;
    await sleep(500);
    await historyIn(A);
    ok('R: the answer read before the delete does not put m3-x back', !(await ids(A)).includes('m3-x'), (await ids(A)).filter(x => /m3/.test(x)));
  });

  await section('M5 a records message while a feed read is out is read after it', async () => {
    const late = rule(A, 'GET', /changedSince=/, 'late');
    const pr = feedRead(A);
    await came(late);
    await other.add('m5-n', { date: day(2) });
    await say(A, 'daily');
    await sleep(400);
    late.go();
    await pr;
    await until(async () => (await ids(A)).includes('m5-n'), 3000);
    ok('R: the change the message announced shows without waiting for the next minute poll', (await ids(A)).includes('m5-n'));
  });

  await section('F1 the minute\'s read of the orders while a ✕ is out; an order save after', async () => {
    const R = S.R24;
    const h = rule(A, 'POST', /action=remove/, 'hold');
    await cross(A, R);
    await came(h);
    await tick(A, { history: false });
    const mid = await linesOnPage(A, 'po-240');
    h.go();
    await settle(A, 800);
    const pageAfter = await linesOnPage(A, 'po-240'), serverAfter = await linesOnServer('po-240');
    ok('R: once the ✕ is answered, the page\'s order is the server\'s (no delivery)', pageAfter === serverAfter && !/ln24/.test(pageAfter || ''),
      { midPoll: mid, page: pageAfter, server: serverAfter });
    await editTitle(A, 'po-240', 'Test Sod 240 Renamed');
    await settle(A, 800);
    const o = await orderOf('po-240');
    ok('R: the next order save sends no delivery back and blames no one', o.title === 'Test Sod 240 Renamed' && !lineOf(o, 'ln24')
      && !(await saveErrors(A)).some(t => /deleted/.test(t)), { errors: await saveErrors(A), lines: await linesOnServer('po-240') });
  });

  await section('F3 a refused ✕ with a ticket save asked for meanwhile', async () => {
    const R = S.R22;
    const n0 = answered(A, 'POST', /action=remove/).length;
    const h = rule(A, 'POST', /action=remove/, 'hold');
    await cross(A, R);
    await came(h);
    await A.page.evaluate(() => { const t = truckingEntries.find(x => x.id === 'tr-22'); t.driver = 'Test Driver Two'; saveTruckingEntries(); });
    await sleep(600);
    await archiveA(true);                   // the remove is refused: the job is archived
    h.go();
    await until(async () => answered(A, 'POST', /action=remove/).slice(n0).some(r => r.body && /archived/i.test(JSON.stringify(r.body))), 10000);
    await settle(A, 1000);
    await archiveA(false);
    const srv = await ticketOf('tr-22');
    const page = await pageTicket(A, 'tr-22');
    ok('(the remove was refused; the row stays)', Boolean(await rowById(R)) && (await ids(A)).includes(R));
    ok('R: the page\'s ticket link is the server\'s: both still name the row', page === R && String(srv.tr_row_id) === R, { page, server: srv.tr_row_id });
    ok('  the ticket save asked for meanwhile went, after the answer', srv.driver === 'Test Driver Two', srv.driver);
  });

  await section('F4 a refused ✕ with an order save asked for meanwhile; the next order save', async () => {
    const R = S.R32;
    await archiveA(true);
    const n0 = answered(A, 'POST', /action=remove/).length;
    const h = rule(A, 'POST', /action=remove/, 'hold');
    await cross(A, R);
    await came(h);
    await editTitle(A, 'po-320', 'Test Renamed 320');
    await sleep(600);
    h.go();
    await until(async () => answered(A, 'POST', /action=remove/).slice(n0).some(r => r.body && /archived/i.test(JSON.stringify(r.body))), 10000);
    await settle(A, 1000);
    await archiveA(false);
    await editTitle(A, 'po-320', 'Test Renamed 320 Again');
    await settle(A, 1000);
    const o = await orderOf('po-320');
    const sums = await orderSums('po-320', 'PO-0320');
    ok('R: the row whose delete was refused is still there, its delivery as typed, the order delivering what its rows cost',
      Boolean(await rowById(R)) && (o.lines || []).some(l => l.invoice_num === 'INV-ln32' && String(l.po_row_id) === R) && sums.delivered === sums.rows && sums.rows === 40,
      { sums, title: o.title });
    ok('  the page\'s order is the server\'s, and no save was refused or blamed', await linesOnPage(A, 'po-320') === await linesOnServer('po-320')
      && o.title === 'Test Renamed 320 Again' && !(await saveErrors(A)).some(t => /deleted/.test(t)), await saveErrors(A));
  });

  await section('F4b a ✕ whose answer is lost, an order save, then the ✕ refused: the person is told', async () => {
    // The answer lost (every try): the saves held for it go meanwhile, and
    // this one takes the delivery off its order (the server records the
    // row's material again, as a delivery of its own without the invoice #).
    // Sent again, the ✕ is refused, and the orders are read again.
    const g0 = sent(A, 'GET', /purchase-orders/).length;
    const rr = await A.page.evaluate(async () => {
      // Held back by an edit of the orders not saved yet (none, after).
      _poEditedFields['fx-held'] = new Map();
      const held = await _poReread();
      delete _poEditedFields['fx-held'];
      const next = await _poReread();
      return [held, next];
    });
    ok('R: a read of the orders held back once still reads the next time', rr[0] === false && rr[1] === true
      && sent(A, 'GET', /purchase-orders/).length === g0 + 1, { answers: rr, reads: sent(A, 'GET', /purchase-orders/).length - g0 });
    const R = S.R35;
    await archiveA(true);
    const n0 = answered(A, 'POST', /action=remove/).length;
    rule(A, 'POST', /action=remove/, 'drop', { n: 4 });
    await cross(A, R);
    await until(() => answered(A, 'POST', /action=remove/).length >= n0 + 4, 20000);
    await sleep(500);
    await editTitle(A, 'po-350', 'Test Renamed 350');
    await settle(A, 800);
    ok('(the order save went while the answer was lost; the server took the delivery off)', !lineOf(await orderOf('po-350'), 'ln35'));
    await A.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await until(async () => (await notices(A)).some(n => /not deleted/.test(n.text) && /PO-0350/.test(n.text)), 15000).catch(() => {});
    await archiveA(false);
    await settle(A, 600);
    const n = (await notices(A)).find(x => /not deleted/.test(x.text) && /PO-0350/.test(x.text));
    const o = await orderOf('po-350'), sums = await orderSums('po-350', 'PO-0350');
    ok('(refused: the row stays, and the order delivers what it costs)', Boolean(await rowById(R)) && (await ids(A)).includes(R)
      && (o.lines || []).some(l => String(l.po_row_id) === R) && sums.delivered === sums.rows && sums.rows === 40, sums);
    ok('R: the page\'s order is the server\'s, and the notice says what became of the delivery on PO-0350', n
      && /recorded again from the entry without its invoice #/.test(n.text) && await linesOnPage(A, 'po-350') === await linesOnServer('po-350'),
      { notice: n && n.text, page: await linesOnPage(A, 'po-350'), server: await linesOnServer('po-350') });
  });

  await section('F2 a sub-code delete refused while an edit of one of its rows waits in the log', async () => {
    const off = rule(A, 'PUT', /id=gr1$/, 'abort', { n: 1000 });
    await type(A, 'gr1', 'labor_hours', '5');
    await until(async () => sent(A, 'PUT', /id=gr1$/).length >= 4 && A.ctl.out === 0, 30000);
    await sleep(400);
    ok('(the edit waits in the log)', await A.page.evaluate(() => Boolean(_walRead().put_gr1)));
    await setLevel('a', 'level2');
    await A.page.evaluate(() => deleteDailyRowsBySubCode('02-400', 'Gravel'));
    await A.page.fill('#dsc-input', 'Gravel');
    await A.page.click('#dsc-confirm');
    await until(() => answered(A, 'DELETE', /subCode=Gravel/).length > 0, 15000);
    await sleep(800);
    await setLevel('a', 'level3');
    ok('(the delete was refused: 403)', answered(A, 'DELETE', /subCode=Gravel/).pop().status === 403);
    const kept = await A.page.evaluate(() => Boolean(_walRead().put_gr1));
    off.n = 0;
    await A.page.evaluate(() => _walReplay());
    await until(async () => await hours('gr1') === 5, 40000);
    ok('R: the edit typed before it is kept, and saved once the server can be reached (5)', await hours('gr1') === 5, { keptInLog: kept, stored: await hours('gr1') });
    const n = (await notices(A)).find(x => /Gravel/.test(x.text));
    ok('  the notice says nothing was changed, and nothing was', n && /Nothing was changed/.test(n.text) && Boolean(await rowById('gr1')), n);
  });

  await section('F5 a sub-code delete whose answer is lost (the server made it)', async () => {
    rule(A, 'DELETE', /subCode=Loam/, 'drop', { n: 4 });
    await A.page.evaluate(() => deleteDailyRowsBySubCode('02-600', 'Loam'));
    await A.page.fill('#dsc-input', 'Loam');
    await A.page.click('#dsc-confirm');
    await until(async () => (await notices(A)).some(n => /Loam/.test(n.text)), 30000);
    ok('(the server deleted the rows; the page was not told)', !(await rowById('lm1')) && !(await rowById(S.R33)));
    await until(async () => await pageTicket(A, 'tr-34') === null && /l33:-/.test(await linesOnPage(A, 'po-330') || ''), 15000);
    ok('R: the page lets go of the links as the server did, before the lists\' next read', await pageTicket(A, 'tr-34') === null
      && await linesOnPage(A, 'po-330') === await linesOnServer('po-330') && String((await ticketOf('tr-34')).tr_row_id) === 'null',
      { page: [await pageTicket(A, 'tr-34'), await linesOnPage(A, 'po-330')], server: [(await ticketOf('tr-34')).tr_row_id, await linesOnServer('po-330')] });
    ok('  the rows leave the page', !(await ids(A)).includes('lm1'));
  });

  // M4 last (Turf): the division over one page of rows.
  if (PG.div === 'turf') await section('M4 tooMany over two pages: a deletion among the changes leaves at that poll', async () => {
    await other.add('m4-del', { date: day(2) });
    await tick(A); await settle(A);
    ok('(A shows m4-del)', (await ids(A)).includes('m4-del'));
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, labor_hours, created_at, updated_at)
             SELECT 'm4-old-' || g, 'job-z', $1, $2, DATE '2024-01-01' + (g % 300), 'Test Worker One', 'Labor', 'Install', 1, NOW() - interval '1 day', NOW() - interval '1 day'
             FROM generate_series(1, 10100) g`, [CO, PG.div]);
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, labor_hours, created_at, updated_at)
             SELECT 'm4-imp-' || g, 'job-z', $1, $2, CURRENT_DATE - 5, 'Test Worker One', 'Labor', 'Install', 1, NOW(), NOW()
             FROM generate_series(1, 2100) g`, [CO, PG.div]);
    const d = await other.del('m4-del');
    ok('(m4-del deleted on the server)', d.statusCode === 200 && !(await rowById('m4-del')));
    await tick(A); await settle(A, 400, 60000);
    const last = answered(A, 'GET', /changedSince=/).slice(-1)[0];
    ok('(the feed answered tooMany)', Boolean(last && last.body && last.body.tooMany));
    ok('R: m4-del leaves the page at that poll', !(await ids(A)).includes('m4-del'), (await ids(A)).filter(x => /m4/.test(x)));
    await q(`DELETE FROM daily_tracking WHERE company_code = $1 AND row_id LIKE 'm4-%'`, [CO]);
  });
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    for (const name of WANT) {
      PG = PAGES[name];
      console.log(`\n══════════ ${PG.file} (${PG.div}) ══════════`);
      try { await runPage(browser); }
      catch (err) { failed++; results.push({ page: PG.div, section: 'run', label: 'the page\'s run threw', pass: false }); console.log(`  ✗ [${PG.div}] the page's run threw: ${err && err.stack || err}`); }
    }
  } finally {
    await browser.close().catch(() => {});
    server.close();
    await wipe().catch(() => {});
    await pool.end().catch(() => {});
  }
  if (process.env.DAILY_FEED_RESULTS) fs.writeFileSync(process.env.DAILY_FEED_RESULTS, JSON.stringify(results, null, 1));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
