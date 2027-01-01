#!/usr/bin/env node
'use strict';
/**
 * Every deleted Daily Tracking row stays deleted, against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-daily-row-tombstones-sql.js
 *      (schema applied first: auth-schema.sql then neon-schema.sql)
 *
 * "Deleted stays deleted" in api/daily-rows.js: every delete of a cost row
 * writes a record_tombstones row (kind daily_row, scope the division) in the
 * statement that deletes it, whichever path deletes it — one row, a job's or
 * a code's rows, the job itself (api/projects.js), payroll taking its rows
 * back (api/timesheet-entries.js), an order's rows (api/lib/po-sync.js). A
 * later write of that id from a tab that still holds it is refused with the
 * 409 every build already handles, and what it sent is kept in the reject log.
 * Driven through the real handlers, with the neon driver swapped for a pool on
 * this database, and through the job page's own row-write functions (lifted
 * from tracker.html, build 8) over a fetch that calls those handlers:
 *
 *   1  a row deleted in one tab and saved from another: 409, still gone, kept
 *   2  the same write replayed from the write-ahead log
 *   3  a POST of a deleted id: skipped (removedIds), kept
 *   4  a delete landing between a PUT's read and its write
 *   5  a job's and a code's rows: one tombstone a row
 *   6  who may delete a job's or a code's rows; not outside the job divisions
 *   7  a job's delete: its rows tombstoned, only where the caller may delete
 *   8  payroll's un-approve, resplit and entry delete; not the approve's rollback
 *   9  the 90-day sweep of tombstones and of the reject log
 *  11  the schema, twice, and the concurrent index build
 *  12  a tombstone renewed by a second delete, and by the sweeps
 *  13  a reject stored as 'stale'
 *  14  a job's payroll row, deleted with the job's rows
 *  15  flows that delete a row and add one (guard: each new row lands)
 *  16  builds 2 to 8: a row added, changed and deleted (guard: never a 409)
 *  17  another company's rows (guard: never reached)
 *  18  what the reject log keeps: what was sent, as its sender may see it
 *  19  no delete without its tombstone
 *  25  a new row deleted before its POST landed: the page drops it and says
 *      so (build 8's drPost and drPostBulk), not "Saved"
 *  26  who may delete one row (DELETE ?id): level 2, level 3, admin and a
 *      platform admin, as the ✕'s own remove; sales and level 1 refused 403
 *      in its words, the row and its order left, no tombstone (also from
 *      the page's own drDelete, whose save line says "Delete failed"); a
 *      payroll row still 409 at level 2; no access still 403; each
 *      division's own level (Kiewit, Trucking)
 *  27  a purchase order's job changed on the job page's Purchase Orders tab
 *      (tracker.html _handlePOEvent) by level 1, sales or central purchasing
 *      (level 1 in the division): the old row's delete and the order's save
 *      are refused, and so is the new row on the new job (400, in its
 *      words, said on the tab), so one cost row is left, on the order's own
 *      job; level 2's move still lands, one row on the new job; a row on
 *      the order's own job, on one of its split jobs, or naming no order
 *      still lands below level 2, and so does a stored row's write
 *
 * (10, the adopt stamp, is in scripts/test-po-splits-sql.js, beside the race
 * that makes an adopted row.)
 *
 * Invented, round data only: companies TST and TSU, jobs job-a, job-b and
 * the like, "Test Worker One" and "Test Worker Two", 8 hours at $40, PO-0100.
 */

const path   = require('path');
const fs     = require('fs');
const vm     = require('vm');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'daily-row-tombstones-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
process.env.CRON_SECRET = 'daily-row-tombstones-cron';
const pool = new Pool({ connectionString: URL_, max: 8 });

// Runs before each statement when set: lands a second write at an exact
// point inside the first.
let sqlHook = null;
const makeSql = c => async (strings, ...values) => {
  // The driver's function form, sql(text, params): the daily-rows batch insert.
  if (typeof strings === 'string') {
    if (sqlHook) await sqlHook(strings, values[0] || []);
    return c.query(strings, values[0] || []).then(r => r.rows);
  }
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  if (sqlHook) await sqlHook(text, values);
  return c.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};

const jwt       = require('jsonwebtoken');
const poSync    = require(path.join(ROOT, 'api/lib/po-sync.js'));
const dailyRows = require(path.join(ROOT, 'api/daily-rows.js'));
const projects  = require(path.join(ROOT, 'api/projects.js'));
const timesheet = require(path.join(ROOT, 'api/timesheet-entries.js'));
const sweepCron = require(path.join(ROOT, 'api/cron/mathis-actions-sweep.js'));
const poApi     = require(path.join(ROOT, 'api/purchase-orders.js'));
const { requireFn } = require(path.join(ROOT, 'scripts/lib/fn-source.js'));
// scripts/run-schema.js applied the schema when it was required, before it
// exported prebuildIndexes: required only where it says it exports it.
const RUN_SCHEMA = path.join(ROOT, 'scripts/run-schema.js');
const runSchema = /module\.exports\s*=\s*\{[^}]*prebuildIndexes/.test(fs.readFileSync(RUN_SCHEMA, 'utf8')) ? require(RUN_SCHEMA) : null;
const SQL = makeSql(pool);

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 700) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const wait = ms => new Promise(r => setTimeout(r, ms));

const CO = 'TST', CO2 = 'TSU', GHOST = 'TSX';
const PAYROLL_WORDS = 'This row was removed when its timesheet entry was un-approved in payroll, so it can no longer be edited here.';
const REMOVED = 'This cost row was removed';
const BULK_LEVEL = "Deleting a job's or a code's rows takes level 3 or above in that division.";

// ── Who signs in ─────────────────────────────────────────────────────────
const ALL = { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin', trucking: 'admin',
  payroll: 'level3', timesheet: 'level1', purchase_orders: 'admin' };
const PEOPLE = {
  admin:     [CO, 'test.admin',  'admin',  ALL],
  t_sales:   [CO, 'test.sales',  'level1', { turf: 'sales' }],
  t_l1:      [CO, 'test.l1',     'level1', { turf: 'level1' }],
  t_l2:      [CO, 'test.l2',     'level2', { turf: 'level2' }],
  t_l3:      [CO, 'test.l3',     'level3', { turf: 'level3' }],
  k_l2:      [CO, 'test.kl2',    'level2', { kiewit: 'level2' }],
  k_l3_t_l1: [CO, 'test.kl3',    'level1', { kiewit: 'level3', turf: 'level1', paving: 'level1' }],
  t_l3_p_l2: [CO, 'test.tl3pl2', 'level3', { turf: 'level3', paving: 'level2' }],
  both_l3:   [CO, 'test.both',   'level3', { turf: 'level3', paving: 'level3' }],
  plat:      [CO, 'test.plat',   'admin',  null, true],
  field:     [CO, 'test.field',  'level1', { timesheet: 'level1' }],
  tr_l1:     [CO, 'test.trl1',   'level1', { trucking: 'level1' }],
  tr_l2:     [CO, 'test.trl2',   'level2', { trucking: 'level2' }],
  u_admin:   [CO2, 'test.other', 'admin',  { turf: 'admin', payroll: 'level3' }],
  // Central purchasing who is level 1 in Turf and Paving.
  po_t_l1:   [CO, 'test.pol1',   'level1', { purchase_orders: 'level3', turf: 'level1', paving: 'level1' }],
};
const TOKENS = {};

async function wipe() {
  for (const co of [CO, CO2, GHOST]) {
    await q('DELETE FROM daily_tracking WHERE company_code = $1', [co]);
    await q('DELETE FROM app_data WHERE key LIKE $1', [co + ':%']);
    await q('DELETE FROM timesheet_audit_log WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM timesheet_entries WHERE company_code = $1', [co]);
    await q('DELETE FROM record_tombstones WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM users WHERE company_code = $1', [co]);
    await q('DELETE FROM companies WHERE code = $1', [co]);
  }
}
const PREFIX = { turf: 'fct_project_', paving: 'fct_paving_project_', kiewit: 'fct_kiewit_project_', mansio: 'fct_mansio_project_' };
async function seedJob(division, id, extra = {}, co = CO) {
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [`${co}:${PREFIX[division]}${id}`, JSON.stringify({ id, 'project-name': 'Test ' + id, name: 'Test ' + id,
      status: 'In Progress', prevailing_wage: false, dailyRows: [], ...extra })]);
}
async function setUp() {
  await wipe();
  // A delete writes its tombstone, and a tombstone names its company.
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Co', $2), ($3, 'Test Co Two', '{turf,payroll,timesheet}')`,
    [CO, '{turf,paving,kiewit,mansio,trucking,payroll,timesheet,purchase_orders}', CO2]);
  for (const [key, [co, username, role, roles, platform]] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`,
      [username, co, role, roles ? JSON.stringify(roles) : null, Boolean(platform)]))[0].id;
    TOKENS[key] = jwt.sign({ userId: id, username, name: username, companyCode: co, role, divisionRoles: roles || undefined },
      process.env.JWT_SECRET);
  }
  for (const job of ['job-a', 'job-b', 'job-c', 'job-j', 'job-m', 'job-n', 'job-p', 'job-q', 'job-u']) {
    await seedJob('turf', job);
    await seedJob('paving', job);
  }
  await seedJob('kiewit', 'job-k');
  await seedJob('turf', 'job-u', {}, CO2);
  // What payroll prices a day from.
  const roster = JSON.stringify({ employees: [{ name: 'Test Worker One', job_class: 'Laborer', non_prevailing_rate: 40, prevailing_rate: 40 }], equipment: [] });
  for (const key of ['fct_lists', 'fct_paving_lists']) {
    await q(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [`${CO}:${key}`, roster]);
  }
}

// ── Requests ─────────────────────────────────────────────────────────────
function fakeRes() {
  return { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
}
async function call(h, method, url, body, opts = {}) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[opts.as || 'admin'], 'x-fct-page-rev': opts.rev || '8',
               referer: 'https://app.example.test/tracker.html', ...(opts.headers || {}) } };
  await h(req, res);
  return res;
}
const rows = (method, url, body, opts) => call(dailyRows, method, url, body, opts);
const ROW = (id, over = {}) => ({ id, date: '2026-12-01', field_type: '', employee: 'Test Worker One', cost_code: 'Labor',
  sub_code: 'Install', job_class: 'Laborer', labor_hours: '8', rate: '40', quantity: '10', ...over });
const addRow = (id, { job = 'job-a', division = 'turf', as = 'admin', over } = {}) =>
  rows('POST', `/api/daily-rows?division=${division}`, { projectId: job, row: ROW(id, over) }, { as });
const delRow = (id, { division = 'turf', as = 'admin' } = {}) => rows('DELETE', `/api/daily-rows?division=${division}&id=${encodeURIComponent(id)}`, null, { as });
const putRow = (id, row, { job = 'job-a', division = 'turf', as = 'admin' } = {}) =>
  rows('PUT', `/api/daily-rows?division=${division}&id=${encodeURIComponent(id)}`, { projectId: job, row }, { as });
// A row put straight into the table: one a raced write put back, or one
// another writer made.
const sqlRow = (id, { job = 'job-a', division = 'turf', co = CO, sub = 'Install', cost = 'Labor', po = null, qty = 10, type = null } = {}) => q(
  `INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code, job_class,
                               labor_hours, rate, quantity, po_num, updated_at)
   VALUES ($1, $2, $3, $4, '2026-12-01', $9, 'Test Worker One', $5, $6, 'Laborer', 8, 40, $7, $8, NOW())`,
  [id, job, co, division, cost, sub, qty, po, type]);
const rowById = async (id, co = CO) => (await q('SELECT * FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [co, String(id)]))[0] || null;
const rowsOnJob = (job, co = CO) => q('SELECT row_id, division FROM daily_tracking WHERE company_code = $1 AND project_id = $2 ORDER BY row_id', [co, job]);
async function tableExists(name) {
  return (await q('SELECT to_regclass($1) AS t', ['public.' + name]))[0].t !== null;
}
async function tombOf(scope, id, co = CO) {
  if (!(await tableExists('record_tombstones'))) return null;
  return (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND scope = $2 AND record_id = $3`,
    [co, scope, String(id)]))[0] || null;
}
async function tombsLike(pattern, co = CO) {
  if (!(await tableExists('record_tombstones'))) return [];
  return q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id LIKE $2 ORDER BY record_id`, [co, pattern]);
}
async function rejectsOf(id, co = CO) {
  if (!(await tableExists('record_tombstone_rejects'))) return [];
  return q(`SELECT * FROM record_tombstone_rejects WHERE company_code = $1 AND kind = 'daily_row' AND record_id = $2 ORDER BY id`, [co, String(id)]);
}
const at = v => (v ? new Date(v).getTime() : NaN);

// ── The job page's own row writes (tracker.html, build 8) ────────────────
const PAGE = 'tracker.html';
const PAGE_SRC = fs.readFileSync(path.join(ROOT, PAGE), 'utf8');
const PAGE_FNS = ['uid', '_drShowSave', '_drSaveStart', '_drSaveOk', '_drSaveFail', '_fetchRetry',
  '_walRead', '_walWrite', '_walAdd', '_walRemove', '_walReplay', '_drIsInjectedRow', '_drDropRowLocally', '_drOut',
  '_drTrackWrite', '_drWaitForWrites', '_drMarkDeleted', '_drForgetRow', '_drPoJobOf', 'drPost', 'drPostBulk', '_drPutNow',
  'drDelete', 'drDeleteBySubCode', '_poRowDelete', '_poNoteLinkChange', '_poSplits', '_poSplitById', '_poLineJob',
  '_lineAmt', '_lineTaxPct', '_lineTax', '_lineUnitCostWithTax', '_ensurePOLineRow'];
// One of the page's functions, `async` kept where the page has it.
function lift(n) {
  const body = requireFn(PAGE_SRC, n, PAGE);
  const i = PAGE_SRC.indexOf(body);
  return (PAGE_SRC.slice(Math.max(0, i - 6), i) === 'async ' ? 'async ' : '') + body;
}
// A page open as `who`, its requests answered by the handlers here.
function page(who, perm = { canSeeJobCost: true, canDeleteProject: true }) {
  const label = { textContent: '' };
  const indicator = { className: '', querySelector: () => label };
  indicator.classList = { contains: c => indicator.className.split(/\s+/).includes(c) };
  const store = new Map();
  const inflight = new Set();
  const answers = [];
  const handlers = { 'daily-rows': dailyRows };
  const fetch = (url, opts = {}) => {
    const u = new URL(url, 'http://x');
    const h = handlers[u.pathname.replace(/^\/api\//, '')];
    const p = (async () => {
      const res = await call(h, opts.method || 'GET', u.pathname + u.search, opts.body ? JSON.parse(opts.body) : null, { as: who });
      answers.push({ method: opts.method || 'GET', url: u.pathname + u.search, status: res.statusCode, body: res.body });
      return new Response(res.body == null ? null : JSON.stringify(res.body), { status: res.statusCode, headers: { 'content-type': 'application/json' } });
    })();
    inflight.add(p);
    p.finally(() => inflight.delete(p)).catch(() => {});
    return p;
  };
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, Promise, setTimeout, clearTimeout, JSON, Date, Math, Object, Array,
    String, Number, Set, Map, Boolean, Error, encodeURIComponent, parseFloat, isNaN, Response, fetch,
    document: { getElementById: id => (id === 'dr-save-indicator' ? indicator : null) },
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
  });
  vm.runInContext(`
    var API_BASE = '/api', DIVISION = 'turf', fctToken = 't';
    var _aggCacheRowCount = 0, _projSubAggCacheRowCount = 0, _poSaving = false, _poAfterSave = [];
    var _deletedRowIds = new Set(), _drRowWrites = {}, _drSaveTimers = {}, _drSavePending = {}, _drDeletesOwed = new Set();
    var _DR_WRITE_WAIT_MS = 2000;
    var _WAL_KEY = 'fct_dr_wal_turf@TST', _WAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000, _walCache = null, _walReplaying = false;
    var _drInflight = 0, _drSaveHideTimer = null;
    var projectsList = [], purchaseOrders = [], dailyViewProjId = null, perm = ${JSON.stringify(perm)};
    var _poLinkChanges = new Map();
    function _walAdoptLegacy() {} function _walAdoptPerUser() {} function _fctSetMakingRoom() { return false; }
    function _showSaveError() {} function saveProjectIndex() {} function renderDailyTable() {}
    function _drAdoptPO() {} function _drTakeKeptCodes() {}
    function getProj(id) { return projectsList.find(p => String(p.id) === String(id)) || null; }
    function defaultDailyRow() { return { date: '', field_type: '', employee: '', cost_code: '', sub_code: '', labor_hours: '', quantity: '' }; }
    function _localDateStr() { return '2026-12-01'; }
    function _poNum(v) { return parseFloat(String(v == null ? '' : v).replace(/[$,\\s]/g, '')); }
    function _poNum0(v) { const f = _poNum(v); return isNaN(f) ? 0 : f; }
    function _poLineFromDaily(l) { return Boolean(l && l.source === 'daily'); }
  `, ctx);
  for (const n of PAGE_FNS) vm.runInContext(lift(n), ctx);
  const run = code => vm.runInContext(code, ctx);
  return {
    ctx, run, answers, store, label: () => label.textContent, state: () => indicator.className,
    // Every request it sent answered, and every answer taken.
    async settle() {
      for (let i = 0; i < 400; i++) {
        await wait(5);
        if (!inflight.size && !Object.keys(run('_drRowWrites')).length) {
          await wait(15);
          if (!inflight.size) return;
        }
      }
    },
  };
}

// One scenario: a throw is a failure of that scenario, and the next one runs.
async function section(title, fn) {
  console.log('\n' + title);
  const p0 = passed, f0 = failed;
  try { await fn(); }
  catch (err) { failed++; console.log('  ✗ threw: ' + (err && err.stack || err)); }
  finally { sqlHook = null; if (dailyRows.hooks) dailyRows.hooks._beforeWrite = null; }
  console.log(`  (${passed - p0} passed, ${failed - f0} failed)`);
}

// ── Payroll ──────────────────────────────────────────────────────────────
const ts = (method, query, body, as) => call(timesheet, method, '/api/timesheet-entries?' + new URLSearchParams(query), body, { as });
const DAY = (job, date) => ({ entry_type: 'daily', work_date: date, division: 'turf', job_id: job, job_label: 'Test ' + job,
  start_time: '07:00', end_time: '15:00', lunch_break: false, operated_equipment: false,
  travel_to_site_hours: '0', travel_to_shop_hours: '0', supervisor_name: 'Test Supervisor', notes: '' });
const LEG = (hours, extra = {}) => ({ cost_code: 'Labor', sub_code: 'Install', quantity: 0, equipment: '', labor_hours: hours, equip_hours: 0, is_travel: false, ...extra });
// A day filed, sent in and approved with `split`: its id.
async function approvedDay(job, date, split) {
  const made = await ts('POST', {}, DAY(job, date), 'field');
  if (!made.body || !made.body.entry) throw new Error('could not file a day: ' + JSON.stringify(made.body));
  const id = made.body.entry.id;
  const sent = await ts('POST', { action: 'submit', id }, {}, 'field');
  if (sent.statusCode !== 200) throw new Error('could not send the day in: ' + JSON.stringify(sent.body));
  const appr = await ts('POST', { action: 'approve', id }, { split: split || [LEG(8)] }, 'admin');
  if (appr.statusCode !== 200) throw new Error('could not approve the day: ' + JSON.stringify(appr.body));
  return id;
}
const entryRows = id => q('SELECT row_id, division FROM daily_tracking WHERE company_code = $1 AND timesheet_entry_id = $2 ORDER BY row_id', [CO, id]);

(async () => {
  await setUp();
  console.log(`(record_tombstones ${(await tableExists('record_tombstones')) ? 'present' : 'NOT present'} in ${dbName})`);

  await section('[1] a row with no PO # deleted in one tab, saved from another (build 8\'s _drPutNow)', async () => {
    const id = 'dt-r1';
    const add = await addRow(id);
    ok('(the row added)', add.statusCode === 200 && Boolean(await rowById(id)), add.body);
    const del = await delRow(id, { as: 't_l2' });
    ok('a level 2 deletes one row, as before (200)', del.statusCode === 200 && !(await rowById(id)), del.body);
    const P = page('admin');
    P.ctx.projectsList.push({ id: 'job-a', dailyRows: [ROW(id, { _projectId: 'job-a', quantity: '12' })] });
    P.run(`_drPutNow(${JSON.stringify(id)}, projectsList[0].dailyRows[0])`);
    await P.settle();
    const put = P.answers.find(a => a.method === 'PUT');
    ok('the other tab\'s save is answered 409 "This cost row was removed"', put && put.status === 409 && put.body.error === REMOVED, P.answers);
    ok('  the row is still gone', !(await rowById(id)), await rowById(id));
    ok('  the page drops its copy and says so', P.run('projectsList[0].dailyRows.length') === 0 && P.label() === REMOVED,
      [P.label(), P.run('projectsList[0].dailyRows.length')]);
    const rj = await rejectsOf(id);
    ok('  and what it sent is kept: one reject (daily_row, via daily-put, the row as sent)',
      rj.length === 1 && rj[0].via === 'daily-put' && rj[0].answer === 'deleted' && rj[0].scope === 'turf'
        && rj[0].username === 'test.admin' && rj[0].payload && rj[0].payload.id === id && rj[0].payload.quantity === '12', rj);
  });

  await section('[2] the same write replayed from the write-ahead log (build 8\'s _walReplay)', async () => {
    const id = 'dt-r2';
    await addRow(id);
    await delRow(id);
    const P = page('t_l3');
    P.ctx.projectsList.push({ id: 'job-a', dailyRows: [ROW(id, { _projectId: 'job-a' })] });
    P.run(`_walWrite({ ['put_' + ${JSON.stringify(id)}]: { method: 'PUT', rowId: ${JSON.stringify(id)},
      row: ${JSON.stringify(ROW(id, { quantity: '13' }))}, projectId: 'job-a', _ts: Date.now() } })`);
    await P.run('_walReplay()');
    await P.settle();
    const put = P.answers.find(a => a.method === 'PUT');
    ok('the replay is answered 409', put && put.status === 409 && put.body.error === REMOVED, P.answers);
    ok('  the row is still gone', !(await rowById(id)));
    ok('  the entry leaves the log and the page drops its copy, no error shown',
      P.run('Object.keys(_walRead()).length') === 0 && P.run('projectsList[0].dailyRows.length') === 0 && P.state() !== 'save-indicator error',
      [P.run('JSON.stringify(_walRead())'), P.state(), P.label()]);
    const rj = await rejectsOf(id);
    ok('  what it sent is kept (via daily-put)', rj.length === 1 && rj[0].via === 'daily-put' && rj[0].payload && rj[0].payload.quantity === '13', rj);
  });

  await section('[3] a deleted row POSTed again', async () => {
    const id = 'dt-r3';
    await addRow(id);
    await delRow(id);
    const r = await addRow(id, { as: 't_l1', over: { quantity: '14' } });
    ok('the POST is answered with the id in removedIds, nothing inserted', r.statusCode === 200 && r.body.inserted === 0
      && Array.isArray(r.body.removedIds) && r.body.removedIds.includes(id), r.body);
    ok('  the row is still gone', !(await rowById(id)));
    const rj = await rejectsOf(id);
    ok('  what it sent is kept (via daily-post, by the sender)', rj.length === 1 && rj[0].via === 'daily-post' && rj[0].username === 'test.l1'
      && rj[0].payload && rj[0].payload.quantity === '14', rj);
  });

  await section('[4] a delete landing between a PUT\'s read and its write', async () => {
    const id = 'dt-r4';
    await addRow(id);
    let armed = false, fired = false, first = null;
    sqlHook = async text => {
      if (fired) return;
      if (/SELECT timesheet_entry_id, po_num FROM daily_tracking/.test(text)) { armed = true; return; }
      if (armed && /INSERT INTO daily_tracking/.test(text)) {
        fired = true;
        sqlHook = null;
        await delRow(id, { as: 't_l2' });
        const t = await tombOf('turf', id);
        first = t && t.deleted_at;
      }
    };
    const r = await putRow(id, ROW(id, { quantity: '15' }));
    sqlHook = null;
    ok('(the delete landed between the read and the write)', fired);
    ok('the PUT is answered 409 "This cost row was removed"', r.statusCode === 409 && r.body.error === REMOVED, r.body);
    ok('  the row is gone', !(await rowById(id)), await rowById(id));
    const t = await tombOf('turf', id);
    ok('  and its tombstone dated after the delete', Boolean(first) && Boolean(t) && at(t.deleted_at) > at(first), [first, t && t.deleted_at]);

    const id2 = 'dt-r4b';
    await addRow(id2);
    if (!dailyRows.hooks) { ok('the PUT\'s hook between read and write (hooks._beforeWrite) is there', false, 'api/daily-rows.js exports no hooks'); return; }
    let ran = false;
    dailyRows.hooks._beforeWrite = async w => {
      if (w.id !== id2 || ran) return;
      ran = true;
      await delRow(id2);
    };
    const r2 = await putRow(id2, ROW(id2, { quantity: '16' }));
    ok('through hooks._beforeWrite too: 409, the row gone', ran && r2.statusCode === 409 && r2.body.error === REMOVED && !(await rowById(id2)), r2.body);
  });

  await section('[5] a job\'s and a code\'s rows: one tombstone a row', async () => {
    await addRow('dt-b1', { job: 'job-b' });
    await addRow('dt-b2', { job: 'job-b', over: { sub_code: 'Infill' } });
    await addRow('dt-c1', { over: { cost_code: 'Edging', sub_code: 'Edge' } });
    await addRow('dt-s1', { over: { sub_code: 'Seeding' } });
    const a = await rows('DELETE', '/api/daily-rows?division=turf&projectId=job-b', null, {});
    const b = await rows('DELETE', '/api/daily-rows?division=turf&costCode=Edging&subCode=Edge', null, {});
    const c = await rows('DELETE', '/api/daily-rows?division=turf&subCode=Seeding', null, {});
    ok('(each answered 200, the rows gone)', a.statusCode === 200 && b.statusCode === 200 && c.statusCode === 200
      && !(await rowById('dt-b1')) && !(await rowById('dt-b2')) && !(await rowById('dt-c1')) && !(await rowById('dt-s1')), [a.body, b.body, c.body]);
    for (const [id, job, how] of [['dt-b1', 'job-b', 'by job'], ['dt-b2', 'job-b', 'by job'], ['dt-c1', 'job-a', 'by cost and sub code'], ['dt-s1', 'job-a', 'by sub code']]) {
      const t = await tombOf('turf', id);
      ok(`${how}: ${id} tombstoned (via daily-delete-bulk, by the login, its job readable)`,
        t && t.via === 'daily-delete-bulk' && t.reason === 'deleted' && t.deleted_by === 'test.admin'
          && t.snapshot && t.snapshot.project_id === job && t.division === 'turf', t);
    }
    const r = await putRow('dt-b1', ROW('dt-b1'), { job: 'job-b' });
    ok('a later save of one of them: 409, not back', r.statusCode === 409 && !(await rowById('dt-b1')), r.body);
  });

  await section('[6] who may delete a job\'s or a code\'s rows', async () => {
    await sqlRow('dt-l1', { job: 'job-c' });
    await sqlRow('dt-l2', { job: 'job-c', sub: 'Lowered' });
    for (const who of ['t_sales', 't_l1', 't_l2']) {
      const r = await rows('DELETE', '/api/daily-rows?division=turf&projectId=job-c', null, { as: who });
      ok(`Turf ${who.slice(2)}: refused (403), nothing deleted`, r.statusCode === 403 && r.body.error === BULK_LEVEL
        && (await rowsOnJob('job-c')).length === 2, [r.statusCode, r.body]);
    }
    const sub = await rows('DELETE', '/api/daily-rows?division=turf&subCode=Lowered', null, { as: 't_l2' });
    ok('  a level 2\'s delete of a sub code\'s rows too', sub.statusCode === 403 && Boolean(await rowById('dt-l2')), sub.body);
    await sqlRow('dt-k1', { job: 'job-k', division: 'kiewit' });
    const k = await rows('DELETE', '/api/daily-rows?division=kiewit&projectId=job-k', null, { as: 'k_l2' });
    ok('Kiewit level 2: refused (403), nothing deleted', k.statusCode === 403 && Boolean(await rowById('dt-k1')), k.body);

    // A login lowered from level 3 to level 2 with Cost Tracking still open
    // (its perm says level 3): the sub code's delete, as its dialog sends it.
    const P = page('t_l2');
    P.run(`drDeleteBySubCode('Lowered', ['dt-l2'])`);
    await P.settle();
    const sent = P.answers.find(a => a.method === 'DELETE');
    ok('a lowered login\'s open tab: the 403 reaches the page, which shows "Save failed"; the row stays on the server',
      sent && sent.status === 403 && P.label() === 'Save failed' && Boolean(await rowById('dt-l2')), [sent, P.label()]);

    const l3 = await rows('DELETE', '/api/daily-rows?division=turf&projectId=job-c', null, { as: 't_l3' });
    ok('Turf level 3 deletes them, each tombstoned', l3.statusCode === 200 && !(await rowsOnJob('job-c')).length
      && Boolean(await tombOf('turf', 'dt-l1')) && Boolean(await tombOf('turf', 'dt-l2')), l3.body);
    await sqlRow('dt-l3', { job: 'job-c' });
    const ad = await rows('DELETE', '/api/daily-rows?division=turf&projectId=job-c', null, { as: 'admin' });
    ok('  so does an admin', ad.statusCode === 200 && !(await rowById('dt-l3')), ad.body);
    await sqlRow('dt-l4', { job: 'job-c' });
    const pl = await rows('DELETE', '/api/daily-rows?division=turf&projectId=job-c', null, { as: 'plat' });
    ok('  and a platform admin', pl.statusCode === 200 && !(await rowById('dt-l4')), pl.body);
    const kAdmin = await rows('DELETE', '/api/daily-rows?division=kiewit&projectId=job-k', null, { as: 'admin' });
    ok('  and a Kiewit admin, Kiewit\'s', kAdmin.statusCode === 200 && !(await rowById('dt-k1')), kAdmin.body);

    await sqlRow('dt-tr1', { job: 'cust-1', division: 'trucking', sub: 'Haul' });
    const t1 = await rows('DELETE', '/api/daily-rows?division=trucking&projectId=cust-1', null, { as: 'admin' });
    const t2 = await rows('DELETE', '/api/daily-rows?division=trucking&subCode=Haul', null, { as: 'admin' });
    ok('outside the job divisions (Trucking), an admin\'s by job and by sub code: 400 "Not a job division", nothing deleted',
      t1.statusCode === 400 && t1.body.error === 'Not a job division' && t2.statusCode === 400 && t2.body.error === 'Not a job division'
        && Boolean(await rowById('dt-tr1')), [t1.statusCode, t1.body, t2.statusCode, t2.body]);
    // Below level 3 there too: the same answer, not the level's, since no
    // level deletes rows by job or code outside the job divisions.
    const t3 = await rows('DELETE', '/api/daily-rows?division=trucking&projectId=cust-1', null, { as: 'tr_l1' });
    const t4 = await rows('DELETE', '/api/daily-rows?division=trucking&subCode=Haul', null, { as: 'tr_l2' });
    ok('  a Trucking level 1\'s by job and a level 2\'s by sub code: 400 "Not a job division" too, nothing deleted',
      t3.statusCode === 400 && t3.body.error === 'Not a job division' && t4.statusCode === 400 && t4.body.error === 'Not a job division'
        && Boolean(await rowById('dt-tr1')), [t3.statusCode, t3.body, t4.statusCode, t4.body]);
    const one = await delRow('dt-tr1', { division: 'trucking' });
    ok('  one row there still goes, tombstoned', one.statusCode === 200 && !(await rowById('dt-tr1')) && Boolean(await tombOf('trucking', 'dt-tr1')), one.body);
  });

  await section('[7] a job\'s delete', async () => {
    const inj = 'ts900001-a-0-1';
    await sqlRow('dt-j1', { job: 'job-j' });
    await sqlRow('dt-j2', { job: 'job-j', division: 'paving' });
    await sqlRow(inj, { job: 'job-j' });
    const r = await call(projects, 'DELETE', '/api/projects?id=job-j', null, { as: 'both_l3' });
    ok('a login that is level 3 in Turf and Paving deletes the job (200), and its rows go', r.statusCode === 200 && !(await rowsOnJob('job-j')).length, [r.body, await rowsOnJob('job-j')]);
    for (const [id, scope] of [['dt-j1', 'turf'], ['dt-j2', 'paving'], [inj, 'turf']]) {
      const t = await tombOf(scope, id);
      ok(`  ${id} tombstoned in ${scope} (via job-delete, by the login)`, t && t.via === 'job-delete' && t.deleted_by === 'test.both' && t.division === scope, t);
    }
    const back = await putRow(inj, ROW(inj), { job: 'job-j' });
    ok('  a save of the payroll row is still answered with payroll\'s words', back.statusCode === 409 && back.body.error === PAYROLL_WORDS, back.body);

    await sqlRow('dt-n1', { job: 'job-n' });
    await sqlRow('dt-n2', { job: 'job-n', division: 'paving' });
    const k = await call(projects, 'DELETE', '/api/projects?id=job-n', null, { as: 'k_l3_t_l1' });
    ok('Kiewit level 3 and Turf level 1: 200, the Turf and Paving rows stay, no tombstone',
      k.statusCode === 200 && (await rowsOnJob('job-n')).length === 2 && !(await tombOf('turf', 'dt-n1')) && !(await tombOf('paving', 'dt-n2')),
      [k.body, await rowsOnJob('job-n')]);
    await sqlRow('dt-m1', { job: 'job-m' });
    await sqlRow('dt-m2', { job: 'job-m', division: 'paving' });
    const tp = await call(projects, 'DELETE', '/api/projects?id=job-m', null, { as: 't_l3_p_l2' });
    const left = (await rowsOnJob('job-m')).map(x => x.division).join(' ');
    ok('Turf level 3 and Paving level 2: the Turf rows go (tombstoned), the Paving rows stay',
      tp.statusCode === 200 && left === 'paving' && Boolean(await tombOf('turf', 'dt-m1')) && !(await tombOf('paving', 'dt-m2')), [tp.body, left]);

    // A database whose schema has no record_tombstones yet: the plain delete,
    // held to the same divisions.
    await sqlRow('dt-m3', { job: 'job-m' });
    let missed = 0;
    sqlHook = async text => {
      if (/INSERT INTO record_tombstones/.test(text) && /'job-delete'/.test(text)) {
        missed++;
        const e = new Error('relation "record_tombstones" does not exist');
        e.code = '42P01';
        throw e;
      }
    };
    const fb = await call(projects, 'DELETE', '/api/projects?id=job-m', null, { as: 't_l3_p_l2' });
    sqlHook = null;
    const left2 = (await rowsOnJob('job-m')).map(x => x.division).join(' ');
    ok('  without the tombstone table: the Turf rows still go, the Paving rows still stay',
      missed === 1 && fb.statusCode === 200 && left2 === 'paving' && !(await rowById('dt-m3')), [missed, fb.statusCode, fb.body, left2]);
  });

  let entryForOther = null;
  await section('[8] payroll takes its rows back', async () => {
    const id = await approvedDay('job-p', '2026-12-01', [LEG(6), LEG(2, { dest: { division: 'paving', job_id: 'job-p', job_label: 'Test job-p' } })]);
    const first = await entryRows(id);
    ok('(approved: a row in Turf and one sent to Paving)', first.length === 2 && first.map(x => x.division).sort().join(' ') === 'paving turf', first);
    const un = await ts('POST', { action: 'unapprove', id }, {}, 'admin');
    ok('(un-approved)', un.statusCode === 200 && !(await entryRows(id)).length, un.body);
    for (const r of first) {
      const t = await tombOf(r.division, r.row_id);
      ok(`un-approve: ${r.division} row tombstoned (unapproved, via payroll-unapprove, by the login)`,
        t && t.reason === 'unapproved' && t.via === 'payroll-unapprove' && t.deleted_by === 'test.admin', t);
    }
    const back = await putRow(first[0].row_id, ROW(first[0].row_id), { job: 'job-p', division: first[0].division });
    ok('  a save of a removed payroll row: payroll\'s words, as before (guard)', back.statusCode === 409 && back.body.error === PAYROLL_WORDS, back.body);

    const appr = await ts('POST', { action: 'approve', id }, { split: [LEG(8)] }, 'admin');
    const second = await entryRows(id);
    ok('(approved again: new rows, new ids)', appr.statusCode === 200 && second.length === 1 && !first.some(x => x.row_id === second[0].row_id), [appr.body, second]);
    const rs = await ts('POST', { action: 'resplit', id }, { split: [LEG(5), LEG(3, { sub_code: 'Seeding' })] }, 'admin');
    const third = await entryRows(id);
    const t2 = await tombOf('turf', second[0].row_id);
    ok('resplit: the old row tombstoned (resplit, via payroll-resplit)', rs.statusCode === 200 && t2 && t2.reason === 'resplit' && t2.via === 'payroll-resplit', [rs.body, t2]);
    ok('  the new rows there, read back, none tombstoned', third.length === 2 && !third.some(x => second.some(y => y.row_id === x.row_id))
      && (await Promise.all(third.map(x => tombOf(x.division, x.row_id)))).every(x => !x), third);
    const del = await ts('DELETE', { id }, {}, 'admin');
    ok('(the entry deleted)', del.statusCode === 200 && !(await entryRows(id)).length, del.body);
    for (const r of third) {
      const t = await tombOf(r.division, r.row_id);
      ok(`entry delete: ${r.row_id.replace(/-\d+$/, '')} tombstoned (entry-deleted, via payroll-entry-delete)`, t && t.reason === 'entry-deleted' && t.via === 'payroll-entry-delete', t);
    }

    // The approve's rollback: the rows that call just wrote go, untombstoned.
    const made = await ts('POST', {}, DAY('job-p', '2026-12-02'), 'field');
    const id2 = made.body.entry.id;
    await ts('POST', { action: 'submit', id: id2 }, {}, 'field');
    let n = 0;
    sqlHook = async text => {
      if (/INSERT INTO daily_tracking/.test(text) && /timesheet_entry_id/.test(text) && ++n === 2) throw new Error('test: the second row cannot be written');
    };
    const failedAppr = await ts('POST', { action: 'approve', id: id2 }, { split: [LEG(6), LEG(2)] }, 'admin');
    sqlHook = null;
    ok('(an approval whose second row fails is rolled back)', n >= 2 && failedAppr.statusCode >= 400 && !(await entryRows(id2)).length, [n, failedAppr.statusCode, failedAppr.body]);
    ok('  and the rollback writes no tombstone', !(await tombsLike(`ts${id2}-%`)).length, await tombsLike(`ts${id2}-%`));
    entryForOther = id2;
  });

  await section('[9] the 90-day sweep', async () => {
    if (!(await tableExists('record_tombstones'))) { ok('record_tombstones is there', false); return; }
    const tomb = (id, minutes, { po = null, job = 'job-a' } = {}) => q(
      `INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, po_number, snapshot, deleted_at, via)
       VALUES ($1, 'daily_row', 'turf', $2, 'turf', 'deleted', $3, $4::jsonb, NOW() - make_interval(mins => $5), 'daily-delete')
       ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET deleted_at = EXCLUDED.deleted_at`,
      [CO, id, po, JSON.stringify({ project_id: job }), minutes]);
    const DAYM = 24 * 60;
    await tomb('dt-sw1', 90 * DAYM + 1);
    await tomb('dt-sw2', 89 * DAYM);
    await tomb('dt-sw3', 200 * DAYM, { po: 'PO-0100' });
    await tomb('dt-sw4', 120 * DAYM);
    await tomb('1700000000000.5', 120 * DAYM);
    // Still in the job's stored record: the record's next re-post of its rows
    // would send them again.
    await seedJob('turf', 'job-a', { dailyRows: [ROW('dt-sw4'), Object.assign(ROW('x'), { id: 1700000000000.5 })] });
    const reject = (id, kind, minutes) => q(
      `INSERT INTO record_tombstone_rejects (company_code, kind, scope, record_id, division, answer, via, payload, created_at)
       VALUES ($1, $2, 'turf', $3, 'turf', 'deleted', 'daily-put', '{}'::jsonb, NOW() - make_interval(mins => $4))`, [CO, kind, id, minutes]);
    await reject('dt-rj91', 'daily_row', 91 * DAYM);
    await reject('dt-rj89', 'daily_row', 89 * DAYM);
    await reject('po-rj200', 'po', 200 * DAYM);
    const r = await call(sweepCron, 'GET', '/api/cron/mathis-actions-sweep', null, { headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } });
    ok('the sweep answers how many tombstones and rejects it took', r.statusCode === 200 && Number(r.body.dailyRowsSwept) >= 1 && Number(r.body.dailyRejectsSwept) >= 1, r.body);
    ok('a tombstone 90 days and a minute old, naming no PO: gone', !(await tombOf('turf', 'dt-sw1')));
    ok('  one 89 days old: kept', Boolean(await tombOf('turf', 'dt-sw2')));
    ok('  one naming a PO, 200 days old: kept', Boolean(await tombOf('turf', 'dt-sw3')));
    ok('  one whose id is still in its job\'s stored rows: kept', Boolean(await tombOf('turf', 'dt-sw4')));
    ok('  the same for an id stored there as a number (1700000000000.5): kept', Boolean(await tombOf('turf', '1700000000000.5')));
    const rp = await addRow('dt-sw4');
    ok('  and the record\'s re-post of that row is still skipped', rp.statusCode === 200 && rp.body.inserted === 0
      && (rp.body.removedIds || []).includes('dt-sw4') && !(await rowById('dt-sw4')), rp.body);
    const rj = async id => (await q('SELECT 1 FROM record_tombstone_rejects WHERE company_code = $1 AND record_id = $2', [CO, id])).length;
    ok('a reject 91 days old: gone; one 89 days old kept; a PO\'s 200 days old kept',
      (await rj('dt-rj91')) === 0 && (await rj('dt-rj89')) === 1 && (await rj('po-rj200')) === 1);
    await seedJob('turf', 'job-a');
  });

  await section('[11] the schema, twice, and the concurrent build of the daily_tracking index', async () => {
    const file = fs.readFileSync(path.join(ROOT, 'neon-schema.sql'), 'utf8');
    const stmts = file.split('\n').filter(l => !l.trim().startsWith('--')).join('\n').split(';').map(s => s.trim()).filter(Boolean);
    let err = null;
    for (const s of stmts) { try { await pool.query(s); } catch (e) { err = e.message + ' in ' + s.slice(0, 80); break; } }
    ok('neon-schema.sql applied again a statement at a time (as run-schema.js sends it): no error', !err, err);
    let err2 = null;
    try { await pool.query(file); } catch (e) { err2 = e.message; }
    ok('  and as one string: no error', !err2, err2);
    const ix = (await q(`SELECT indexname FROM pg_indexes WHERE indexname IN ('idx_dt_company_division_updated', 'idx_record_tombstones_kind_scope_at')`)).map(x => x.indexname).sort();
    ok('both indexes are there', ix.join(' ') === 'idx_dt_company_division_updated idx_record_tombstones_kind_scope_at', ix);
    if (!runSchema) { ok('scripts/run-schema.js exports prebuildIndexes', false); return; }
    const state = async () => (await q(`SELECT i.indisvalid AS valid, i.indisunique AS uniq FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
                                        WHERE c.relname = 'idx_dt_company_division_updated'`))[0] || null;
    const lines = [];
    const log = l => lines.push(String(l));
    await q('DROP INDEX IF EXISTS idx_dt_company_division_updated');
    let out = await runSchema.prebuildIndexes(SQL, log);
    let s = await state();
    ok('prebuildIndexes builds it where it is missing (valid)', out[0] && out[0].built && !out[0].dropped && s && s.valid === true, [out, s]);
    out = await runSchema.prebuildIndexes(SQL, log);
    ok('  and leaves a valid one as it is', out[0] && out[0].built && !out[0].dropped && /built/.test(JSON.stringify(out)), out);

    // An index left invalid by a concurrent build that failed.
    await q('DROP INDEX IF EXISTS idx_dt_company_division_updated');
    await sqlRow('dt-dup1');
    await sqlRow('dt-dup2');
    await q(`UPDATE daily_tracking SET updated_at = '2026-01-01T00:00:00Z' WHERE row_id IN ('dt-dup1', 'dt-dup2')`);
    let refused = null;
    try { await pool.query('CREATE UNIQUE INDEX CONCURRENTLY idx_dt_company_division_updated ON daily_tracking (company_code, division, updated_at)'); }
    catch (e) { refused = e.message; }
    s = await state();
    ok('(a failed concurrent build left the index invalid)', Boolean(refused) && s && s.valid === false, [refused, s]);
    await q(`DELETE FROM daily_tracking WHERE row_id = 'dt-dup2'`);
    out = await runSchema.prebuildIndexes(SQL, log);
    s = await state();
    ok('  prebuildIndexes drops it and builds it again, valid', out[0] && out[0].dropped && out[0].built && s && s.valid === true && s.uniq === false, [out, s]);
    await q(`DELETE FROM daily_tracking WHERE row_id = 'dt-dup1'`);

    // A database with no daily_tracking: nothing else is sent.
    const sent = [];
    const none = async (strings, ...values) => {
      sent.push(Array.isArray(strings) ? strings.join('?') : String(strings));
      return /to_regclass/.test(sent[sent.length - 1]) ? [{ present: false }] : [];
    };
    out = await runSchema.prebuildIndexes(none, log);
    ok('without daily_tracking it does nothing', out[0] && out[0].skipped && !out[0].built && sent.length === 1, [out, sent]);

    // Inside a transaction CONCURRENTLY is refused: logged, and the run goes on.
    await q('DROP INDEX IF EXISTS idx_dt_company_division_updated');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      lines.length = 0;
      out = await runSchema.prebuildIndexes(makeSql(c), log);
      await c.query('ROLLBACK');
    } finally { c.release(); }
    ok('inside a transaction: the refusal is logged and it returns', out[0] && !out[0].built && /transaction block/i.test(out[0].error || '')
      && lines.some(l => /not built concurrently/.test(l)), [out, lines]);
    out = await runSchema.prebuildIndexes(SQL, log);
    s = await state();
    ok('(the index built again)', s && s.valid === true, [out, s]);

    // A concurrent build cut off part-way (here a statement timeout, while it
    // waits out a reader's snapshot) leaves its index invalid; the schema's
    // plain line (IF NOT EXISTS) would take that one for built.
    const plainLine = (file.match(/CREATE INDEX IF NOT EXISTS idx_dt_company_division_updated[^;]*/) || [])[0];
    await q('DROP INDEX IF EXISTS idx_dt_company_division_updated');
    const reader = await pool.connect();
    const own = await pool.connect();
    let cut = null;
    try {
      await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await reader.query('SELECT count(*) FROM daily_tracking');
      const base = makeSql(own);
      const timed = async (strings, ...values) => {
        const text = Array.isArray(strings) ? strings.join('?') : String(strings);
        if (!/CREATE INDEX CONCURRENTLY/i.test(text)) return base(strings, ...values);
        await own.query("SET statement_timeout = '400ms'");
        try { return await base(strings, ...values); }
        catch (e) { cut = e.message; throw e; }
        finally { await own.query('RESET statement_timeout'); await reader.query('COMMIT'); }
      };
      lines.length = 0;
      out = await runSchema.prebuildIndexes(timed, log);
    } finally {
      await reader.query('ROLLBACK').catch(() => {});
      reader.release();
      own.release();
    }
    ok('(a concurrent build cut off part-way)', /statement timeout|cancel/i.test(cut || ''), [cut, out]);
    ok('  the unfinished index it left is dropped, and that is logged', out[0] && out[0].dropped && !out[0].built
      && lines.some(l => /unfinished index dropped/.test(l)), [out, lines]);
    if (plainLine) await pool.query(plainLine);
    s = await state();
    ok('  so the schema\'s own line builds it, valid', Boolean(plainLine) && s && s.valid === true, [plainLine, s]);

    // An invalid index that cannot be dropped either: logged, and left for the
    // next build (which drops it first: above).
    await q('DROP INDEX IF EXISTS idx_dt_company_division_updated');
    await sqlRow('dt-dup3');
    await sqlRow('dt-dup4');
    await q(`UPDATE daily_tracking SET updated_at = '2026-01-01T00:00:00Z' WHERE row_id IN ('dt-dup3', 'dt-dup4')`);
    try { await pool.query('CREATE UNIQUE INDEX CONCURRENTLY idx_dt_company_division_updated ON daily_tracking (company_code, division, updated_at)'); }
    catch (e) { /* left invalid */ }
    await q(`DELETE FROM daily_tracking WHERE row_id IN ('dt-dup3', 'dt-dup4')`);
    const noDrop = async (strings, ...values) => {
      const text = Array.isArray(strings) ? strings.join('?') : String(strings);
      if (/DROP INDEX CONCURRENTLY/i.test(text)) throw new Error('test: the drop cannot be done');
      return SQL(strings, ...values);
    };
    lines.length = 0;
    out = await runSchema.prebuildIndexes(noDrop, log);
    ok('  one that cannot be dropped: said so in the log', out[0] && out[0].leftInvalid && !out[0].built
      && lines.some(l => /could not be dropped/.test(l) && /next build/.test(l)), [out, lines]);
    out = await runSchema.prebuildIndexes(SQL, log);
    s = await state();
    ok('  and the next build drops it and builds it, valid', out[0] && out[0].dropped && out[0].built && s && s.valid === true && s.uniq === false, [out, s]);
  });

  await section('[12] a tombstone renewed by a second delete, and by the sweeps', async () => {
    const X = 'dt-x1';
    await addRow(X);
    await delRow(X, { as: 't_l3' });
    const t1 = await tombOf('turf', X);
    ok('(the first delete\'s tombstone: via daily-delete, by the login)', t1 && t1.via === 'daily-delete' && t1.deleted_by === 'test.l3', t1);
    // Put back by a write that raced the delete, as a delivery's row on PO-0100.
    await sqlRow(X, { qty: 15, po: 'PO-0100', type: 'Material' });
    const n = await poSync.deleteOrderRows(SQL, { companyCode: CO, division: 'turf', rowIds: [X], jobs: ['job-a'], poNums: ['PO-0100'],
      tomb: { by: 'test.po', via: 'po-delete', parentId: 'po-0100' } });
    const t2 = await tombOf('turf', X);
    ok('deleted again with its order: the tombstone is the second delete\'s (via, parent, by, PO #, snapshot, when)',
      n === 1 && t2 && t2.via === 'po-delete' && t2.parent_id === 'po-0100' && t2.deleted_by === 'test.po' && t2.reason === 'deleted'
        && t2.po_number === 'PO-0100' && t2.snapshot && Number(t2.snapshot.quantity) === 15 && at(t2.deleted_at) > at(t1 && t1.deleted_at), [n, t1, t2]);

    const Y = 'dt-y1';
    await addRow(Y, { over: { sub_code: 'Renew' } });
    await delRow(Y);
    const y1 = await tombOf('turf', Y);
    await sqlRow(Y, { sub: 'Renew' });
    const bulk = await rows('DELETE', '/api/daily-rows?division=turf&subCode=Renew', null, { as: 't_l3' });
    const y2 = await tombOf('turf', Y);
    ok('  the same when the second delete is a sub code\'s', bulk.statusCode === 200 && y2 && y2.via === 'daily-delete-bulk'
      && y2.deleted_by === 'test.l3' && at(y2.deleted_at) > at(y1 && y1.deleted_at), [y1, y2]);

    await sqlRow(X);
    const before = (await tombOf('turf', X)).deleted_at;
    const p = await putRow(X, ROW(X, { quantity: '17' }));
    const t3 = await tombOf('turf', X);
    ok('a row put back is deleted again by the next PUT of it (409), its tombstone dated now',
      p.statusCode === 409 && !(await rowById(X)) && at(t3.deleted_at) > at(before), [p.body, before, t3 && t3.deleted_at]);
    await sqlRow(X);
    const swept = await poSync.sweepTombstonedRows(SQL, CO, [X]);
    const t4 = await tombOf('turf', X);
    ok('  and by po-sync\'s sweep, its tombstone dated now', swept.has(X) && !(await rowById(X)) && at(t4.deleted_at) > at(t3.deleted_at), [t3.deleted_at, t4.deleted_at]);
  });

  await section('[13] a reject stored as stale', async () => {
    await poSync.logRejects(SQL, CO, [{ kind: 'daily_row', scope: 'turf', division: 'turf', record_id: 'dt-st1', answer: 'stale', via: 'test' }]);
    const rj = await rejectsOf('dt-st1');
    ok('logRejects keeps "stale"', rj.length === 1 && rj[0].answer === 'stale', rj);
  });

  await section('[14] a job\'s payroll row goes with the job\'s rows', async () => {
    const id = await approvedDay('job-q', '2026-12-03');
    const mine = await entryRows(id);
    await sqlRow('dt-q1', { job: 'job-q' });
    const r = await rows('DELETE', '/api/daily-rows?division=turf&projectId=job-q', null, {});
    ok('(the job\'s rows deleted, the payroll row with them)', r.statusCode === 200 && mine.length === 1 && !(await rowsOnJob('job-q')).length, [r.body, mine]);
    const t = mine.length ? await tombOf('turf', mine[0].row_id) : null;
    ok('the payroll row is tombstoned with the rest', t && t.via === 'daily-delete-bulk' && Boolean(await tombOf('turf', 'dt-q1')), t);
    const back = mine.length ? await putRow(mine[0].row_id, ROW(mine[0].row_id), { job: 'job-q' }) : null;
    ok('  a save of it is answered with payroll\'s words', back && back.statusCode === 409 && back.body.error === PAYROLL_WORDS, back && back.body);
  });

  await section('[15] flows that delete a row and add one: every new row lands (guard, build 8\'s functions)', async () => {
    const P = page('t_l2', { canSeeJobCost: false, canDeleteProject: false });
    P.run(`projectsList.push({ id: 'job-a', dailyRows: [] }, { id: 'job-b', dailyRows: [] })`);
    const fresh = over => P.run(`Object.assign(defaultDailyRow(), ${JSON.stringify({ date: '2026-12-01', employee: 'Test Worker Two', cost_code: 'Labor', sub_code: 'Install', labor_hours: '8', quantity: '10', ...over })}, { id: uid() })`);
    const land = async ids => (await Promise.all(ids.map(id => rowById(id)))).every(Boolean);
    const gone = async ids => (await Promise.all(ids.map(id => rowById(id)))).every(x => !x);

    // A ticket's (or an inventory entry's) job changed: its row deleted, a new one added on the new job.
    for (const what of ['a ticket\'s', 'an inventory entry\'s']) {
      const a = fresh({ field_type: what.includes('ticket') ? 'Trucking' : 'Material' });
      P.ctx.__row = a;
      P.run(`drPost('job-a', __row)`);
      await P.settle();
      const b = fresh({ field_type: a.field_type });
      P.ctx.__row = b;
      P.run(`drDelete(${JSON.stringify(a.id)}); drPost('job-b', __row)`);
      await P.settle();
      ok(`${what} job changed: the old row gone, the new one on the new job`, (await gone([a.id])) && (await rowById(b.id) || {}).project_id === 'job-b', P.answers.slice(-2));
    }

    // An order's job, then its split, changed: the delivery's row deleted and raised again.
    P.ctx.__po = { id: 'po-t15', po_number: 'PO-0100', title: 'Test Sand', supplier: 'Test Supply', project_id: 'job-a', cost_code: 'Mat', sub_code: 'Sand',
      splits: [{ id: 's1', project_id: 'job-b', cost_code: 'Mat', sub_code: 'Sand' }], lines: [{ id: 'l1', qty: '10', unit_cost: '5', date: '2026-12-01' }] };
    P.run(`_ensurePOLineRow(__po, __po.lines[0])`);
    await P.settle();
    const r0 = P.run('__po.lines[0].po_row_id');
    P.run(`__po.project_id = 'job-b'; _poRowDelete(__po.lines[0].po_row_id); __po.lines[0].po_row_id = null; _ensurePOLineRow(__po, __po.lines[0])`);
    await P.settle();
    const r1 = P.run('__po.lines[0].po_row_id');
    ok('an order\'s job changed: its row raised again on the new job, the old one gone',
      r0 && r1 && r0 !== r1 && (await gone([r0])) && (await rowById(r1) || {}).project_id === 'job-b', P.answers.slice(-3));
    P.run(`__po.project_id = 'job-a'; __po.lines[0].split = 's1'; _poRowDelete(__po.lines[0].po_row_id); __po.lines[0].po_row_id = null; _ensurePOLineRow(__po, __po.lines[0])`);
    await P.settle();
    const r2 = P.run('__po.lines[0].po_row_id');
    ok('  its split changed: the same', r2 && r2 !== r1 && (await gone([r1])) && (await rowById(r2) || {}).project_id === 'job-b', P.answers.slice(-3));

    // A copy of a row, a mass add, a Daily Entry submit.
    const src = fresh({});
    P.ctx.__row = src;
    P.run(`drPost('job-a', __row)`);
    await P.settle();
    const copy = fresh({});
    P.ctx.__row = copy;
    P.run(`drPost('job-a', __row)`);
    await P.settle();
    ok('a copy of a row lands beside it', await land([src.id, copy.id]));
    const mass = [fresh({}), fresh({}), fresh({})];
    P.ctx.__rows = mass;
    await P.run(`drPostBulk('job-a', __rows)`);
    await P.settle();
    ok('a mass add lands, every row', await land(mass.map(x => x.id)), P.answers.slice(-1));
    const entry = [fresh({ employee: 'Test Worker One' }), fresh({ employee: 'Test Worker Two' })];
    P.ctx.__rows = entry;
    await P.run(`drPostBulk('job-b', __rows)`);
    await P.settle();
    ok('a Daily Entry submit lands, every row', await land(entry.map(x => x.id)), P.answers.slice(-1));
    ok('no answer along the way was a 409', !P.answers.some(a => a.status === 409), P.answers.filter(a => a.status >= 400));
  });

  await section('[16] builds 2 to 8: a row added, changed and deleted (guard: never a 409)', async () => {
    const bad = [];
    for (const rv of ['2', '3', '4', '5', '6', '7', '8']) {
      const id = 'dt-g' + rv;
      const add = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-a', row: ROW(id) }, { as: 't_l3', rev: rv });
      const chg = await rows('PUT', `/api/daily-rows?division=turf&id=${id}`, { projectId: 'job-a', row: ROW(id, { quantity: '25' }) }, { as: 't_l3', rev: rv });
      const qty = await rowById(id);
      const del = await rows('DELETE', `/api/daily-rows?division=turf&id=${id}`, null, { as: 't_l3', rev: rv });
      const nid = 'dt-g' + rv + 'n';
      const again = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-a', row: ROW(nid) }, { as: 't_l3', rev: rv });
      if (!(add.statusCode === 200 && chg.statusCode === 200 && qty && Number(qty.quantity) === 25 && del.statusCode === 200 && !(await rowById(id))
        && again.statusCode === 200 && (await rowById(nid)))) {
        bad.push(`build ${rv}: ${add.statusCode} ${chg.statusCode} ${del.statusCode} ${again.statusCode}`);
      }
    }
    ok('each answered 200 from every build, and a new row after the delete lands', !bad.length, bad);
  });

  await section('[17] another company\'s rows', async () => {
    await sqlRow('dt-u1', { job: 'job-u', co: CO2 });
    await sqlRow('dt-u2', { job: 'job-u' });
    await delRow('dt-u1');
    ok('a TST delete of an id TSU holds: nothing deleted, no tombstone in either company',
      Boolean(await rowById('dt-u1', CO2)) && !(await tombOf('turf', 'dt-u1')) && !(await tombOf('turf', 'dt-u1', CO2)));
    const own = await putRow('dt-u1', ROW('dt-u1', { quantity: '30' }), { job: 'job-u', as: 'u_admin' });
    ok('  TSU\'s own save of it still lands (200)', own.statusCode === 200 && Number((await rowById('dt-u1', CO2)).quantity) === 30, own.body);
    await rows('DELETE', '/api/daily-rows?division=turf&projectId=job-u', null, {});
    await rows('DELETE', '/api/daily-rows?division=turf&subCode=Install', null, {});
    await call(projects, 'DELETE', '/api/projects?id=job-u', null, {});
    ok('  TST\'s deletes by job, by sub code and of the job: TST\'s row goes, TSU\'s stays',
      !(await rowById('dt-u2')) && Boolean(await rowById('dt-u1', CO2)) && !(await tombOf('turf', 'dt-u1', CO2)));
    const id = await approvedDay('job-u', '2026-12-04');
    await sqlRow(`ts${id}-tsu-0-1`, { job: 'job-u', co: CO2 });
    await ts('POST', { action: 'unapprove', id }, {}, 'admin');
    ok('  TST\'s un-approve never reaches a TSU row named like its own', !(await entryRows(id)).length
      && Boolean(await rowById(`ts${id}-tsu-0-1`, CO2)) && !(await tombsLike(`ts${id}-tsu%`, CO2)).length && !(await tombsLike(`ts${id}-tsu%`)).length);
  });

  await section('[18] what the reject log keeps: what was sent, as its sender may see it', async () => {
    const MONEY = ['rate', 'equip_unit_cost', 'unit_cost', 'material_cost', 'equip_total_override', 'total_cost', 'noPrice'];
    const PEOPLE_KEYS = ['employee', 'job_class', 'labor_hours', 'equipment', 'equip_hours', 'num_laborers'];
    const has = (o, keys) => keys.filter(k => o && Object.prototype.hasOwnProperty.call(o, k));
    await addRow('dt-p1', { over: { employee: 'Test Worker Two' } });
    if (dailyRows.hooks) {
      dailyRows.hooks._beforeWrite = async w => { if (w.id === 'dt-p1') { dailyRows.hooks._beforeWrite = null; await delRow('dt-p1'); } };
    }
    const sent = ROW('dt-p1', { quantity: '11', unit_cost: '5' });
    delete sent.employee;
    const r = await putRow('dt-p1', sent, { as: 't_l2' });
    const rj = (await rejectsOf('dt-p1')).filter(x => x.username === 'test.l2');
    ok('a level 2\'s save of a stored row, deleted between its read and its write: 409, kept as sent (no employee filled in, no money)',
      r.statusCode === 409 && rj.length === 1 && rj[0].payload && rj[0].payload.quantity === '11'
        && !has(rj[0].payload, ['employee']).length && !has(rj[0].payload, MONEY).length, [r.statusCode, rj]);

    await addRow('dt-p2');
    await delRow('dt-p2');
    const s = await putRow('dt-p2', ROW('dt-p2', { equipment: 'Test Loader', equip_hours: '2' }), { as: 't_sales' });
    const sj = (await rejectsOf('dt-p2')).filter(x => x.username === 'test.sales');
    ok('a sales save of a deleted row: kept without money and without who worked',
      s.statusCode === 409 && sj.length === 1 && sj[0].payload && sj[0].payload.id === 'dt-p2'
        && !has(sj[0].payload, MONEY).length && !has(sj[0].payload, PEOPLE_KEYS).length, [s.statusCode, sj]);

    await addRow('dt-p3');
    await delRow('dt-p3');
    const l1 = await addRow('dt-p3', { as: 't_l1' });
    const lj = (await rejectsOf('dt-p3')).filter(x => x.username === 'test.l1');
    ok('a level 1\'s POST of a deleted row: kept without money, with who worked',
      (l1.body.removedIds || []).includes('dt-p3') && lj.length === 1 && !has(lj[0].payload, MONEY).length && lj[0].payload.employee === 'Test Worker One', [l1.body, lj]);

    await addRow('dt-p4');
    await delRow('dt-p4');
    const l3 = await putRow('dt-p4', ROW('dt-p4'), { as: 't_l3' });
    const tj = (await rejectsOf('dt-p4')).filter(x => x.username === 'test.l3');
    ok('a level 3\'s: the money it sent kept', l3.statusCode === 409 && tj.length === 1 && tj[0].payload.rate === '40', [l3.statusCode, tj]);
  });

  await section('[19] no delete without its tombstone', async () => {
    // A company with no companies row: only a test can sign in as one. The
    // handler loaded again, its sign-in answering for that company.
    const file = require.resolve(path.join(ROOT, 'api/daily-rows.js'));
    const realAuth = require(path.join(ROOT, 'api/lib/auth.js'));
    const saved = require.cache[file];
    delete require.cache[file];
    const prev = Module._load;
    Module._load = function (request, parent) {
      if (request === './lib/auth' && parent && parent.filename === file) {
        return Object.assign({}, realAuth, {
          requireDivision: async req => ({ division: (req.query && req.query.division) || 'turf',
            payload: { userId: 999999, username: 'test.ghost', companyCode: GHOST, role: 'admin', divisionRoles: { turf: 'admin' } } }),
        });
      }
      return prev.apply(this, arguments);
    };
    let ghostRows;
    try { ghostRows = require(file); } finally { Module._load = prev; require.cache[file] = saved; }
    await sqlRow('dt-gh1', { co: GHOST });
    const quiet = console.error;
    console.error = () => {};
    let r;
    try { r = await call(ghostRows, 'DELETE', '/api/daily-rows?division=turf&id=dt-gh1', null, {}); }
    finally { console.error = quiet; }
    ok('its delete of a plain row answers 500, the row still there (the foreign key is not taken for a missing table)',
      r.statusCode === 500 && Boolean(await rowById('dt-gh1', GHOST)), [r.statusCode, r.body]);
  });

  await section('[20] the words for a row a person deleted: no order named, PO # or not', async () => {
    await sqlRow('dt-w1', { po: 'PO-0777', type: 'Material' });
    await delRow('dt-w1');
    const r1 = await putRow('dt-w1', ROW('dt-w1', { quantity: '12' }));
    ok('a row naming PO-0777, deleted on its own: 409 "This cost row was removed", no order named',
      r1.statusCode === 409 && r1.body.error === REMOVED && r1.body.removed === true && r1.body.removedWith === 'po', r1.body);
    await sqlRow('dt-w2', { job: 'job-w2', po: 'PO-0778' });
    await rows('DELETE', '/api/daily-rows?division=turf&projectId=job-w2', null, {});
    const r2 = await putRow('dt-w2', ROW('dt-w2'), { job: 'job-w2' });
    ok('  the same for one deleted with its job\'s rows', r2.statusCode === 409 && r2.body.error === REMOVED, r2.body);
    await sqlRow('dt-w3', { job: 'job-w3', po: 'PO-0779' });
    await call(projects, 'DELETE', '/api/projects?id=job-w3', null, { as: 't_l3' });
    const r3 = await putRow('dt-w3', ROW('dt-w3'), { job: 'job-w3' });
    ok('  and with its job', (await tombOf('turf', 'dt-w3') || {}).via === 'job-delete' && r3.statusCode === 409 && r3.body.error === REMOVED, r3.body);
    // An order's delete still names the order.
    await sqlRow('dt-w4', { po: 'PO-0780', type: 'Material' });
    await poSync.deleteOrderRows(SQL, { companyCode: CO, division: 'turf', rowIds: ['dt-w4'], jobs: ['job-a'], poNums: ['PO-0780'],
      tomb: { by: 'test.po', via: 'po-delete', parentId: 'po-0780' } });
    const r4 = await putRow('dt-w4', ROW('dt-w4'));
    ok('a row its order took: "removed with PO-0780", as before', r4.statusCode === 409 && r4.body.error === 'This cost row was removed with PO-0780', r4.body);
  });

  await section('[21] a delete between the read and the write of a save that sends no job', async () => {
    const id = 'dt-np1';
    await addRow(id);
    if (!dailyRows.hooks) { ok('the PUT\'s hook between read and write (hooks._beforeWrite) is there', false); return; }
    let ran = false;
    dailyRows.hooks._beforeWrite = async w => {
      if (w.id !== id || ran) return;
      ran = true;
      await delRow(id, { as: 't_l2' });
    };
    const r = await rows('PUT', `/api/daily-rows?division=turf&id=${id}`, { row: ROW(id, { quantity: '18' }) });
    dailyRows.hooks._beforeWrite = null;
    ok('(the delete landed between the read and the write)', ran);
    ok('the save is answered 409 "This cost row was removed", not 200', r.statusCode === 409 && r.body.error === REMOVED && r.body.removed === true, [r.statusCode, r.body]);
    ok('  the row stays gone', !(await rowById(id)));
    const rj = await rejectsOf(id);
    ok('  what it sent is in the reject log (daily-put)', rj.length === 1 && rj[0].via === 'daily-put' && rj[0].payload && rj[0].payload.quantity === '18', rj);
    // With no delete in between it changes the row, as always.
    await addRow('dt-np2');
    const r2 = await rows('PUT', '/api/daily-rows?division=turf&id=dt-np2', { row: ROW('dt-np2', { quantity: '19' }) });
    ok('without one: 200, the row changed (guard)', r2.statusCode === 200 && Number((await rowById('dt-np2') || {}).quantity) === 19, [r2.statusCode, r2.body]);
  });

  await section('[22] a stale save of a deleted row leaves its tombstone as it was', async () => {
    const id = 'dt-st2';
    await addRow(id);
    await delRow(id);
    await q(`UPDATE record_tombstones SET deleted_at = NOW() - interval '2 days' WHERE company_code = $1 AND kind = 'daily_row' AND record_id = $2`, [CO, id]);
    const before = (await tombOf('turf', id) || {}).deleted_at;
    const r = await putRow(id, ROW(id, { quantity: '21' }));
    const t = await tombOf('turf', id);
    ok('409, the row not written, its tombstone\'s date and author unchanged (not renewed by a save)',
      r.statusCode === 409 && !(await rowById(id)) && t && at(t.deleted_at) === at(before) && t.deleted_by === 'test.admin' && t.via === 'daily-delete',
      [r.statusCode, before, t && t.deleted_at, t && t.via]);
  });

  await section('[23] a tombstone renewed by a code\'s delete, a job\'s, and payroll\'s', async () => {
    // An older tombstone for the same id: a row put back since, by a write
    // that raced its delete. The next delete's tombstone replaces it.
    const old = id => q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via, deleted_at)
                         VALUES ($1, 'daily_row', 'turf', $2, 'turf', 'deleted', '{}'::jsonb, 'test.old', 'daily-delete', NOW() - interval '3 days')
                         ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET deleted_at = EXCLUDED.deleted_at,
                           deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via`, [CO, id]);
    const renewed = (t, via, by) => Boolean(t) && t.via === via && t.deleted_by === by && Date.now() - at(t.deleted_at) < 60 * 60 * 1000;
    await seedJob('turf', 'job-rn');
    await sqlRow('dt-rn1', { cost: 'Edging', sub: 'RenewCS' });
    await old('dt-rn1');
    const a = await rows('DELETE', '/api/daily-rows?division=turf&costCode=Edging&subCode=RenewCS', null, { as: 't_l3' });
    const ta = await tombOf('turf', 'dt-rn1');
    ok('by cost and sub code: renewed (via daily-delete-bulk, by the login, dated now)', a.statusCode === 200 && renewed(ta, 'daily-delete-bulk', 'test.l3'), ta);
    await sqlRow('dt-rn2', { job: 'job-rn' });
    await old('dt-rn2');
    const b = await call(projects, 'DELETE', '/api/projects?id=job-rn', null, { as: 't_l3' });
    const tb = await tombOf('turf', 'dt-rn2');
    ok('by the job\'s delete: renewed (via job-delete)', b.statusCode === 200 && renewed(tb, 'job-delete', 'test.l3'), tb);
    const id = await approvedDay('job-rn', '2026-12-04');
    const mine = await entryRows(id);
    if (mine.length) await old(mine[0].row_id);
    const un = await ts('POST', { action: 'unapprove', id }, {}, 'admin');
    const tc = mine.length ? await tombOf('turf', mine[0].row_id) : null;
    ok('by payroll\'s un-approve: renewed (via payroll-unapprove)', un.statusCode === 200 && mine.length === 1 && renewed(tc, 'payroll-unapprove', 'test.admin'), [un.body, tc]);
  });

  await section('[24] the 90-day sweep, with thousands of rows kept on a job', async () => {
    if (!(await tableExists('record_tombstones'))) { ok('record_tombstones is there', false); return; }
    // Four jobs of 3,000 rows each, every row's old tombstone still held by
    // its job's record: none goes, and the sweep reads each record once.
    const N = 3000, JOBS = 4;
    for (let j = 0; j < JOBS; j++) {
      await q(`INSERT INTO app_data (key, value, updated_at)
               SELECT $1, jsonb_build_object('id', $2::text, 'dailyRows', jsonb_agg(jsonb_build_object('id', 'big' || $3::text || '-' || g, 'date', '2026-01-01'))), NOW()
               FROM generate_series(1, $4::int) g
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [`${CO}:${PREFIX.turf}job-big${j}`, `job-big${j}`, String(j), N]);
      await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, via)
               SELECT $1, 'daily_row', 'turf', 'big' || $2::text || '-' || g, 'turf', 'deleted', jsonb_build_object('project_id', $3::text),
                      NOW() - interval '120 days', 'daily-delete'
               FROM generate_series(1, $4::int) g
               ON CONFLICT DO NOTHING`, [CO, String(j), `job-big${j}`, N]);
    }
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, via)
             VALUES ($1, 'daily_row', 'turf', 'big-gone', 'turf', 'deleted', '{"project_id":"job-big0"}'::jsonb, NOW() - interval '120 days', 'daily-delete')`, [CO]);
    const t0 = Date.now();
    const r = await call(sweepCron, 'GET', '/api/cron/mathis-actions-sweep', null, { headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } });
    const ms = Date.now() - t0;
    const kept = Number((await q(`SELECT count(*)::int AS n FROM record_tombstones WHERE company_code = $1 AND record_id LIKE 'big_-%'`, [CO]))[0].n);
    ok('the one whose row is in no record goes; the 12,000 still in their records stay', r.statusCode === 200 && !(await tombOf('turf', 'big-gone')) && kept === N * JOBS, [r.body, kept]);
    ok(`  in under 2 seconds (${ms} ms)`, ms < 2000, ms);
    await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND record_id LIKE 'big%'`, [CO]);
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${CO}:${PREFIX.turf}job-big%`]);
  });

  await section('[25] a new row deleted before its POST landed: the page drops it and says so (build 8\'s drPost, drPostBulk)', async () => {
    // Deleted in another tab, or taken with its ticket or inventory entry by
    // a whole save, before this tab's POST of it landed: the server skips it
    // and names it in removedIds ([3]). The tab must not show it as saved.
    const L2 = { canSeeJobCost: false, canDeleteProject: false };
    const ids = list => P => P.run('projectsList[0].dailyRows.map(r => r.id).join()') === list;
    const gone = ['dt-lt1', 'dt-lt3', 'dt-lt4', 'dt-lt6'];
    for (const id of gone) { await addRow(id); await delRow(id); }

    const P = page('t_l2', L2);
    P.ctx.projectsList.push({ id: 'job-a', dailyRows: [ROW('dt-lt0', { _projectId: 'job-a' }), ROW('dt-lt1', { _projectId: 'job-a', quantity: '15' })] });
    P.run(`drPost('job-a', projectsList[0].dailyRows[1])`);
    await P.settle();
    const post = P.answers.find(a => a.method === 'POST');
    ok('drPost of a deleted row: answered 200 with it in removedIds (as [3])', post && post.status === 200
      && (post.body.removedIds || []).includes('dt-lt1'), P.answers);
    ok('  the row is still gone', !(await rowById('dt-lt1')));
    ok('  the page drops its copy and says the row was removed, not "Saved"', P.label() === REMOVED && P.state() === 'save-indicator error'
      && ids('dt-lt0')(P), [P.state(), P.label(), P.run('projectsList[0].dailyRows.map(r => r.id).join()')]);
    ok('  nothing is left in the write-ahead log to send again', P.run('Object.keys(_walRead()).length') === 0, P.run('JSON.stringify(_walRead())'));

    // Control: a row nobody deleted is saved and kept.
    const P2 = page('t_l2', L2);
    P2.ctx.projectsList.push({ id: 'job-a', dailyRows: [ROW('dt-lt2', { _projectId: 'job-a' })] });
    P2.run(`drPost('job-a', projectsList[0].dailyRows[0])`);
    await P2.settle();
    ok('drPost of a new row (control): "Saved", kept on the page and on the job', P2.label() === 'Saved' && P2.state() === 'save-indicator saved'
      && ids('dt-lt2')(P2) && Boolean(await rowById('dt-lt2')) && P2.run('Object.keys(_walRead()).length') === 0, [P2.state(), P2.label(), P2.answers]);

    // drPostBulk (a mass add, a Daily Entry submit): two of three deleted.
    const P3 = page('t_l2', L2);
    P3.ctx.projectsList.push({ id: 'job-a', dailyRows: ['dt-lt3', 'dt-lt5', 'dt-lt4'].map(id => ROW(id, { _projectId: 'job-a' })) });
    await P3.run(`drPostBulk('job-a', projectsList[0].dailyRows.slice())`);
    await P3.settle();
    const bulk = P3.answers.find(a => a.method === 'POST');
    ok('drPostBulk with two deleted rows of three: answered 200 naming both', bulk && bulk.status === 200
      && [...(bulk.body.removedIds || [])].sort().join() === 'dt-lt3,dt-lt4', P3.answers);
    ok('  the page drops those two, keeps the new one, and says two rows were removed', ids('dt-lt5')(P3)
      && P3.label() === '2 cost rows were removed' && P3.state() === 'save-indicator error',
      [P3.state(), P3.label(), P3.run('projectsList[0].dailyRows.map(r => r.id).join()')]);
    ok('  the new one landed; the two are still gone; the log is empty', Boolean(await rowById('dt-lt5')) && !(await rowById('dt-lt3'))
      && !(await rowById('dt-lt4')) && P3.run('Object.keys(_walRead()).length') === 0);
    const P4 = page('t_l2', L2);
    P4.ctx.projectsList.push({ id: 'job-a', dailyRows: ['dt-lt6', 'dt-lt7'].map(id => ROW(id, { _projectId: 'job-a' })) });
    await P4.run(`drPostBulk('job-a', projectsList[0].dailyRows.slice())`);
    await P4.settle();
    ok('drPostBulk with one deleted row: the same, in the words for one row', ids('dt-lt7')(P4) && P4.label() === REMOVED
      && Boolean(await rowById('dt-lt7')), [P4.label(), P4.run('projectsList[0].dailyRows.map(r => r.id).join()')]);
    // Control: none deleted.
    const P5 = page('t_l2', L2);
    P5.ctx.projectsList.push({ id: 'job-a', dailyRows: ['dt-lt8', 'dt-lt9'].map(id => ROW(id, { _projectId: 'job-a' })) });
    await P5.run(`drPostBulk('job-a', projectsList[0].dailyRows.slice())`);
    await P5.settle();
    ok('drPostBulk with none deleted (control): "Saved", both kept and landed', ids('dt-lt8,dt-lt9')(P5) && P5.label() === 'Saved'
      && Boolean(await rowById('dt-lt8')) && Boolean(await rowById('dt-lt9')), [P5.label(), P5.answers]);
  });

  await section('[26] who may delete one row: level 2 and up, as the ✕\'s own remove (sales and level 1 refused)', async () => {
    const LEVEL_WORDS = 'Deleting or bringing back a daily entry takes level 2 or above in that division.';
    for (const as of ['t_sales', 't_l1']) {
      const id = `dt-lv-${as}`;
      await sqlRow(id, { po: 'PO-0100' });
      const del = await delRow(id, { as });
      ok(`${as}: 403 in the words of the ✕'s own remove`, del.statusCode === 403 && del.body && del.body.error === LEVEL_WORDS, [del.statusCode, del.body]);
      ok(`${as}: the row is still on its job, PO # and all, with no tombstone`, Boolean(await rowById(id)) && (await rowById(id)).po_num === 'PO-0100'
        && !(await tombOf('turf', id)), [await rowById(id), await tombOf('turf', id)]);
    }
    // The page's own delete (build 8's drDelete) from a level 1 tab: refused
    // once, said once in its save line, the row left.
    await sqlRow('dt-lv-page');
    const P = page('t_l1', { canSeeJobCost: false, canDeleteProject: false });
    P.run(`drDelete('dt-lv-page')`);
    await P.settle();
    const sent = P.answers.filter(a => a.method === 'DELETE');
    ok('a level 1 tab\'s own drDelete: one DELETE, refused 403; its save line says "Delete failed"', sent.length === 1 && sent[0].status === 403
      && P.label() === 'Delete failed' && P.state() === 'save-indicator error', [P.answers, P.label(), P.state()]);
    ok('  the row stays, no tombstone', Boolean(await rowById('dt-lv-page')) && !(await tombOf('turf', 'dt-lv-page')));
    // Level 2 and up: deleted with its tombstone, as before.
    for (const as of ['t_l2', 't_l3', 'admin', 'plat']) {
      const id = `dt-lv-${as}`;
      await sqlRow(id);
      const del = await delRow(id, { as });
      const t = await tombOf('turf', id);
      ok(`${as}: 200, the row gone with its tombstone (who: ${as})`, del.statusCode === 200 && !(await rowById(id)) && t && t.via === 'daily-delete',
        [del.statusCode, del.body, t]);
    }
    // A payroll row: still 409 at level 2, and refused on the level first below it.
    const day = await approvedDay('job-n', '2026-12-11');
    const [pr] = await entryRows(day);
    const pr2 = pr ? await delRow(pr.row_id, { as: 't_l2' }) : null;
    ok('a payroll row at level 2: still 409, the row kept', pr && pr2.statusCode === 409 && /payroll-approved timesheet/.test(pr2.body.error)
      && Boolean(await rowById(pr.row_id)), [pr, pr2 && pr2.body]);
    const pr1 = pr ? await delRow(pr.row_id, { as: 't_l1' }) : null;
    ok('…and at level 1: 403 on the level, the row kept', pr && pr1.statusCode === 403 && pr1.body.error === LEVEL_WORDS && Boolean(await rowById(pr.row_id)),
      [pr1 && pr1.body]);
    // No access to the division: refused as before.
    await sqlRow('dt-lv-none');
    const none = await delRow('dt-lv-none', { as: 'k_l2' });
    ok('a login with no access to the division: 403 as before, the row kept', none.statusCode === 403 && Boolean(await rowById('dt-lv-none')), none.body);
    // Each division's own level: level 3 in Kiewit and level 1 in Turf.
    await sqlRow('dt-lv-kt', { job: 'job-a' });
    await sqlRow('dt-lv-kk', { job: 'job-k', division: 'kiewit' });
    const kt = await delRow('dt-lv-kt', { as: 'k_l3_t_l1' });
    const kk = await delRow('dt-lv-kk', { division: 'kiewit', as: 'k_l3_t_l1' });
    ok('level 1 in Turf and level 3 in Kiewit: the Turf row refused (403), the Kiewit row deleted (200)',
      kt.statusCode === 403 && Boolean(await rowById('dt-lv-kt')) && kk.statusCode === 200 && !(await rowById('dt-lv-kk'))
        && Boolean(await tombOf('kiewit', 'dt-lv-kk')), [kt.statusCode, kk.statusCode, kk.body]);
    // Trucking's own daily rows: its level 1 refused, its level 2 deletes.
    await sqlRow('dt-lv-tr1', { job: 'job-a', division: 'trucking' });
    await sqlRow('dt-lv-tr2', { job: 'job-a', division: 'trucking' });
    const tr1 = await delRow('dt-lv-tr1', { division: 'trucking', as: 'tr_l1' });
    const tr2 = await delRow('dt-lv-tr2', { division: 'trucking', as: 'tr_l2' });
    ok('Trucking level 1 refused (403, row kept); Trucking level 2 deletes (200)', tr1.statusCode === 403 && Boolean(await rowById('dt-lv-tr1'))
      && tr2.statusCode === 200 && !(await rowById('dt-lv-tr2')), [tr1.statusCode, tr1.body, tr2.statusCode, tr2.body]);
  });

  await section('[27] a purchase order moved to another job on the job page below level 2: one cost row, on the order\'s own job', async () => {
    const WORDS = "Moving a purchase order's delivery to another job takes level 2 or above in that division.";
    const ORDER = (id, num, job, extra = {}) => ({ id, po_number: num, title: 'Test Stone', supplier: 'Sample Supplier A', status: 'approved',
      notes: '', date_created: '2026-12-01', project_id: job, cost_code: 'Materials', sub_code: 'Stone',
      lines: [{ id: id + '-l1', invoice_num: 'INV-1', date: '2026-12-01', qty: '5', unit_cost: '20', tax_pct: '', tax: '', employee: '' }], ...extra });
    const listOf = async division => {
      const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_purchase_orders:${division}`]);
      return r.length && Array.isArray(r[0].value) ? r[0].value : [];
    };
    const orderOf = async (id, division) => (await listOf(division)).find(p => p && p.id === id) || null;
    const rowsNaming = num => q('SELECT row_id, project_id, division FROM daily_tracking WHERE company_code = $1 AND po_num = $2 ORDER BY row_id', [CO, num]);
    const makeOrder = async (id, num, division, job, extra) => {
      const made = await call(poApi, 'POST', `/api/purchase-orders?division=${division}`,
        { purchaseOrder: ORDER(id, num, job, extra), editedFields: [], editedLineFields: {} }, { as: 'admin' });
      if (made.statusCode !== 200) throw new Error('could not raise the order: ' + JSON.stringify(made.body));
      const po = await orderOf(id, division);
      if (!po || !po.lines[0].po_row_id) throw new Error('the order raised no row: ' + JSON.stringify(po));
      return po;
    };
    // The tab's own move (tracker.html _handlePOEvent, project_id): the
    // delivery's row deleted (_poRowDelete), a new one posted on the new job
    // (_ensurePOLineRow), then the whole list saved with the order's job.
    async function moveOnPage(as, id, num, { division = 'turf', from = 'job-a', to = 'job-b' } = {}) {
      const po = await makeOrder(id, num, division, from);
      const oldRow = String(po.lines[0].po_row_id);
      const P = page(as, { canSeeJobCost: false, canDeleteProject: false });
      P.run(lift('_drSayRefused'));
      P.run(`var notices = []; function _jobNotice(k, t) { notices.push(t); } function _jobNameOf(id) { return 'Test ' + id; }`);
      P.run(`DIVISION = ${JSON.stringify(division)}; purchaseOrders = [${JSON.stringify(po)}];
        projectsList = [{ id: ${JSON.stringify(from)}, dailyRows: [{ id: ${JSON.stringify(oldRow)}, po_num: ${JSON.stringify(num)} }] }, { id: ${JSON.stringify(to)}, dailyRows: [] }];
        (function () {
          const po = purchaseOrders[0], line = po.lines[0], oldP = getProj(${JSON.stringify(from)});
          oldP.dailyRows = oldP.dailyRows.filter(r => String(r.id) !== String(line.po_row_id));
          _poRowDelete(line.po_row_id);
          line.po_row_id = null;
          po.project_id = ${JSON.stringify(to)}; po.cost_code = ''; po.sub_code = '';
          _ensurePOLineRow(po, line);
        })();`);
      await P.settle();
      const sent = P.run('JSON.stringify(purchaseOrders[0])');
      const newRow = String(JSON.parse(sent).lines[0].po_row_id);
      const tab = (await call(poApi, 'GET', `/api/purchase-orders?division=${division}`, null, { as: 'admin' })).body;
      const list = (await listOf(division)).map(p => (p && p.id === id ? JSON.parse(sent) : p));
      const save = await call(poApi, 'PUT', `/api/purchase-orders?division=${division}`, { purchaseOrders: list, baseUpdatedAt: tab.updatedAt,
        editedFields: { [id]: ['project_id', 'cost_code', 'sub_code'] }, editedLineFields: {}, deletedLineIds: {}, deletedOrderIds: [] }, { as });
      const del = P.answers.find(a => a.method === 'DELETE'), post = P.answers.find(a => a.method === 'POST');
      return { oldRow, newRow, del, post, save, notices: P.run('notices.slice()'), label: P.label() };
    }
    let n = 0;
    for (const [as, division] of [['t_l1', 'turf'], ['t_sales', 'turf'], ['po_t_l1', 'turf'], ['k_l3_t_l1', 'paving']]) {
      const id = `po-mv-${++n}`, num = `PO-09${10 + n}`;
      const m = await moveOnPage(as, id, num, { division });
      ok(`${as} (${division}): the row's delete refused (403) and the order's save refused (403), as before`,
        m.del && m.del.status === 403 && m.save.statusCode === 403, [m.del && m.del.status, m.save.statusCode, m.save.body]);
      ok(`  the new row on the new job refused too (400, in its words), nothing written`, m.post && m.post.status === 400
        && m.post.body && m.post.body.detail === WORDS && !(await rowById(m.newRow)), [m.post, await rowById(m.newRow)]);
      const left = await rowsNaming(num);
      ok(`  one cost row for the delivery, on the order's own job, the order still there and still linked to it`,
        left.length === 1 && left[0].row_id === m.oldRow && left[0].project_id === 'job-a' && left[0].division === division
          && (await orderOf(id, division)).project_id === 'job-a' && String((await orderOf(id, division)).lines[0].po_row_id) === m.oldRow
          && !(await tombOf(division, m.oldRow)), [left, await orderOf(id, division)]);
      ok(`  the tab says why: "A new daily entry on Test job-b was not saved: …"`,
        m.notices.some(t => t === `A new daily entry on Test job-b was not saved: ${WORDS}`), [m.notices, m.label]);
    }
    // Level 2 moves the order: the old row goes, the new one lands, the
    // order names the new job and its row.
    {
      const m = await moveOnPage('t_l2', 'po-mv-l2', 'PO-0990');
      const left = await rowsNaming('PO-0990'), po = await orderOf('po-mv-l2', 'turf');
      ok('level 2: delete, new row and the order\'s save all land (200)', m.del.status === 200 && m.post.status === 200 && m.save.statusCode === 200,
        [m.del.status, m.post.status, m.post.body, m.save.statusCode, m.save.body]);
      ok('  one cost row, on the new job, the order moved with it', left.length === 1 && left[0].row_id === m.newRow && left[0].project_id === 'job-b'
        && po.project_id === 'job-b' && String(po.lines[0].po_row_id) === m.newRow, [left, po]);
    }
    // Below level 2 what is not a move still lands: a row on the order's own
    // job, on one of its split jobs, or naming no order; and a stored row's
    // write (the rule is for a new row).
    const num = 'PO-0995';
    await makeOrder('po-own', num, 'turf', 'job-a', { splits: [{ id: 's-c', project_id: 'job-c', cost_code: 'Materials', sub_code: 'Stone' }] });
    const mat = over => ROW(over.id, { field_type: 'Material', material: 'Test Stone', supplier: 'Sample Supplier A', units_purchased: '1', unit_cost: '20',
      material_cost: '20', labor_hours: '', rate: '', job_class: '', employee: '', ...over });
    const own = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-a', row: mat({ id: 'po-own-a', po_num: num }) }, { as: 't_l1' });
    const split = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-c', row: mat({ id: 'po-own-c', po_num: ' po-0995 ' }) }, { as: 't_sales' });
    const none = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-b', row: mat({ id: 'po-none-b', po_num: 'PO-7777' }) }, { as: 't_l1' });
    ok('level 1 and sales: a row on the order\'s own job, on its split job, and one naming no order all land',
      own.statusCode === 200 && split.statusCode === 200 && none.statusCode === 200
        && Boolean(await rowById('po-own-a')) && Boolean(await rowById('po-own-c')) && Boolean(await rowById('po-none-b')),
      [own.statusCode, own.body, split.statusCode, split.body, none.statusCode, none.body]);
    const putNew = await putRow('po-own-b', mat({ id: 'po-own-b', po_num: num }), { job: 'job-b', as: 't_l1' });
    ok('level 1: a write (PUT) of a new row naming the order, on another job: 400 in the same words, nothing written',
      putNew.statusCode === 400 && putNew.body && putNew.body.detail === WORDS && !(await rowById('po-own-b')), [putNew.statusCode, putNew.body]);
    const typed = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-b', row: mat({ id: 'po-typed-b', po_num: ' po-0995 ' }) }, { as: 't_sales' });
    ok('  its PO # as typed (case, spaces round it): 400 as well', typed.statusCode === 400 && typed.body && typed.body.detail === WORDS
      && !(await rowById('po-typed-b')), [typed.statusCode, typed.body]);
    const batch = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-b', rows: [mat({ id: 'po-bt-1', po_num: '' }), mat({ id: 'po-bt-2', po_num: num })] }, { as: 't_l1' });
    ok('  and a batch holding such a row: 400, none of it written', batch.statusCode === 400 && batch.body && batch.body.detail === WORDS
      && !(await rowById('po-bt-1')) && !(await rowById('po-bt-2')), [batch.statusCode, batch.body]);
    await sqlRow('po-kept-b', { job: 'job-b', po: num });
    const putOld = await putRow('po-kept-b', mat({ id: 'po-kept-b', po_num: num, units_purchased: '2' }), { job: 'job-b', as: 't_l1' });
    ok('  a stored row\'s write still lands (the rule is for a new row)', putOld.statusCode === 200 && Boolean(await rowById('po-kept-b')), [putOld.statusCode, putOld.body]);
    const again = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-b', row: mat({ id: 'po-kept-b', po_num: num }) }, { as: 't_l1' });
    ok('  and so does a stored row sent again by POST (a replay: it adds nothing)', again.statusCode === 200 && Boolean(await rowById('po-kept-b')),
      [again.statusCode, again.body]);
    const l2 = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-b', row: mat({ id: 'po-l2-b', po_num: num }) }, { as: 't_l2' });
    ok('level 2: such a row lands (its move saves the order after it)', l2.statusCode === 200 && Boolean(await rowById('po-l2-b')), [l2.statusCode, l2.body]);
  });

  await wipe();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async e => { console.error(e); try { await wipe(); await pool.end(); } catch { /* */ } process.exit(1); });
