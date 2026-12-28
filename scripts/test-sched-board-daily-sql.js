#!/usr/bin/env node
'use strict';
/**
 * The Scheduler board, and Mathis's scheduler summary built on it, read the
 * jobs' daily entries where the job pages keep them.
 *
 * Run: PG_TEST_URL=postgres://user:pass@localhost/<name>_test node scripts/test-sched-board-daily-sql.js
 *
 * Set the database up first: auth-schema.sql THEN neon-schema.sql, as for the
 * other *-sql.js suites.
 *
 * THE BUG. The job pages moved their daily rows out of each job's record into
 * the daily_tracking table on 2026-03-16; a record saved since carries none.
 * The board (api/scheduler/board.js) went on adding up the record's rows, so
 * every job entered since read Running Qty 0, 0% complete and a pace of 0,
 * had no crew or machines in its history, and was called at risk or behind.
 * Mathis's scheduler summary runs the same builder, so it said the same.
 *
 * WHAT IS CHECKED, on the real handlers (api/scheduler/board.js,
 * api/daily-rows.js), real auth, a real Postgres and invented data:
 *   - rows saved the current way (POST /api/daily-rows, as the pages save
 *     them) on a Turf, Paving, Kiewit Pinetree and Kiewit Mansio job: the
 *     board's quantity, % complete, days worked, pace, crew, machines and
 *     crew productivity, and its status, against figures worked out by hand;
 *   - the same sums as each job page's own Schedule tab, run on the rows the
 *     page reads (the page's _schedPaceForProject, taken from each page);
 *   - only the job's own rows in its own division and company; nothing read
 *     for a job off the board (not active, or kept off the Scheduler);
 *   - a record that still carries rows: each counted once, a moved one not
 *     again, a deleted one not at all, payroll's not at all, one with no id
 *     only while the job has no rows of its own in the table;
 *   - every row of a job, however long ago (no date window), a day with
 *     hours and no quantity counted as a day worked, a job listed twice in an
 *     index read and drawn once, and the same job id on two divisions kept
 *     apart (review C: T1-T4, P1);
 *   - one statement for the whole board, one row per sub code (two more with
 *     records still carrying rows), however many jobs and days (E1);
 *   - random rows on all four pages, names with spaces round them, days with
 *     no quantity, codes with no hours: the board's figures are the page's;
 *   - a read that fails, or is too big: the page still draws, the board says
 *     what it could not read, and Mathis calls the counts unknown;
 *   - access as it was: Scheduler grant only, and no dollars or new fields in
 *     what the page is sent.
 */

const path   = require('path');
const fs     = require('fs');
const vm     = require('vm');
const { fnSource } = require('./lib/fn-source.js');
const Module = require('module');
const { Pool } = require('pg');

const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.DATABASE_URL = URL_;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const ROOT = path.resolve(__dirname, '..');

const pool = new Pool({ connectionString: URL_, max: 4 });
// Every statement the code under test runs, for counting.
let seen = [];
let breakDaily = false;
function shim() {
  const run = (text, vals) => {
    const entry = { text, values: vals, rows: null };
    seen.push(entry);
    if (breakDaily && /FROM daily_tracking/.test(text) && /array_agg/.test(text)) return Promise.reject(new Error('daily entries down'));
    return pool.query(text, vals).then(r => { entry.rows = r.rows.length; return r.rows; });
  };
  const f = (strings, ...vals) => {
    if (typeof strings === 'string') return run(strings, vals[0] || []);
    const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
    return run(text, vals);
  };
  f.query = (t, v) => run(t, v || []);
  return f;
}
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: () => shim() };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return origLoad.apply(this, arguments);
};

const jwt     = require('jsonwebtoken');
const board   = require(path.join(ROOT, 'api/scheduler/board.js'));
const rowsApi = require(path.join(ROOT, 'api/daily-rows.js'));
const digests = require(path.join(ROOT, 'api/lib/mathis-digests.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 400) : ''}`); }
}
const eq = (label, got, want) => assert(label, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

const CO = 'QCBRD', CO2 = 'QCTWO', OTHER = 'QCOTH', CO3 = 'QCRND';
const TODAY = '2026-12-21';
const F1 = 'Test Foreman One', L2 = 'Test Laborer Two', L3 = 'Test Laborer Three';
const PRE = { turf: 'fct_project_', paving: 'fct_paving_project_', kiewit: 'fct_kiewit_project_', mansio: 'fct_mansio_project_' };
const IDX = { turf: 'fct_projects_index', paving: 'fct_paving_projects_index', kiewit: 'fct_kiewit_projects_index', mansio: 'fct_mansio_projects_index' };
const PAGE = { turf: 'tracker.html', paving: 'paving.html', kiewit: 'kiewit-pinetree.html', mansio: 'kiewit-mansio.html' };

const T = {};
async function user(co, username, roles) {
  const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
    VALUES ($1, $2, 'x', 'level1', $3::jsonb) RETURNING id`, [username, co, JSON.stringify(roles)]);
  return jwt.sign({ userId: row.id, username, companyCode: co, role: 'level1' }, process.env.JWT_SECRET, { expiresIn: '1h' });
}
async function call(handler, method, query, body, token) {
  return new Promise(resolve => {
    const req = { method, query: query || {}, body: body || {}, headers: token ? { authorization: 'Bearer ' + token } : {} };
    const res = {
      statusCode: 200, setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: o }); return this; },
      end() { resolve({ status: this.statusCode, body: null }); return this; },
    };
    Promise.resolve(handler(req, res)).catch(err => resolve({ status: 500, body: { error: err.message } }));
  });
}
const putKey = (co, key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [co + ':' + key, JSON.stringify(value)]);
const line = (cost_code, sub_code, unit, quantity, unit_cost, extra) =>
  Object.assign({ id: 'bi-' + cost_code + '-' + sub_code, cost_code, sub_code, description: cost_code + ' ' + sub_code, unit, quantity: String(quantity), unit_cost: String(unit_cost), change_orders: [] }, extra || {});
const job = (id, name, bidItems, extra) => Object.assign({ id, 'project-name': name, 'job-number': 'QC-' + id, status: 'In Progress',
  'contract-amount': '9000', 'start-date': '2026-12-01', 'end-date': '2027-01-29', bidItems }, extra || {});
let rid = 1766000000000;
const row = (date, employee, cost_code, sub_code, labor_hours, quantity, extra) =>
  Object.assign({ id: rid++ + 0.25, date, employee, cost_code, sub_code, job_class: employee ? 'Laborer' : '', rate: employee ? '30' : '',
    labor_hours: String(labor_hours), equipment: '', equip_unit_cost: '', equip_hours: '', material: '', supplier: '', po_num: '',
    units_purchased: '', unit_cost: '', material_cost: '', quantity: String(quantity), field_type: '' }, extra || {});
async function post(division, projectId, rows) {
  const r = await call(rowsApi, 'POST', { division }, { projectId, rows }, T[division]);
  if (r.status !== 200) throw new Error(`POST ${division} ${projectId}: ${r.status} ${JSON.stringify(r.body)}`);
  return r;
}
const rawRow = (co, division, projectId, rowId, date, employee, cost_code, sub_code, hours, qty) => q(
  `INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, labor_hours, quantity)
   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [rowId, projectId, co, division, date, employee, cost_code, sub_code, hours, qty]);

async function cleanUp() {
  for (const co of [CO, CO2, OTHER, CO3]) {
    await q('DELETE FROM daily_tracking WHERE company_code = $1', [co]);
    await q('DELETE FROM record_tombstones WHERE company_code = $1', [co]);
    await q('DELETE FROM app_data WHERE key LIKE $1', [co + ':%']);
    await q('DELETE FROM users WHERE company_code = $1', [co]);
    await q('DELETE FROM companies WHERE code = $1', [co]);
  }
}

// Each job page's own Schedule-tab sums (_schedPaceForProject), run on the
// rows the page reads. All four pages carry the same function.
function pageAgg(division) {
  const html = fs.readFileSync(path.join(ROOT, PAGE[division]), 'utf8');
  const start = html.indexOf('const _schedPaceCache = new WeakMap()');
  const end = html.indexOf('function _schedStatus(', start);
  if (start < 0 || end < 0) throw new Error('no _schedPaceForProject on ' + PAGE[division]);
  const ctx = { dailyRowCost: () => 0, WeakMap, Set, parseFloat, Object };
  vm.createContext(ctx);
  vm.runInContext(html.slice(start, end) + '\nthis._agg = _schedPaceForProject;', ctx);
  return rows => ctx._agg({ dailyRows: rows });
}
// The page's own productivity (_ppProd), for the random rows below.
function pageProd(division) {
  const html = fs.readFileSync(path.join(ROOT, PAGE[division]), 'utf8');
  const src = fnSource(html, '_ppProd');
  if (!src) throw new Error('no _ppProd on ' + PAGE[division]);
  const ctx = { Set };
  vm.createContext(ctx);
  vm.runInContext(src + '\nthis._prod = _ppProd;', ctx);
  return ctx._prod;
}
const set = s => [...s].sort();
const round2 = n => Math.round(n * 100) / 100;

(async () => {
  await cleanUp();
  for (const co of [CO, CO2, OTHER, CO3]) {
    await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Board daily test', $2)`, [co, ['turf', 'paving', 'kiewit', 'mansio', 'scheduler']]);
  }
  T.sched  = await user(CO, 'qc_sched', { scheduler: 'level3' });
  T.turf   = await user(CO, 'qc_turf3', { turf: 'level3' });
  T.paving = await user(CO, 'qc_pav3', { paving: 'level3' });
  T.kiewit = await user(CO, 'qc_kie3', { kiewit: 'level3' });
  T.mansio = await user(CO, 'qc_man3', { mansio: 'level3' });

  // ── The jobs ────────────────────────────────────────────────────────────
  const A = job('qcta', 'Sample Field Job A', [
    line('Site', 'Grade', 'SY', 1000, 5),
    line('Site', 'Fine', 'SY', 200, 2),
    line('Site', 'Edge', 'LF', 300, 1, { start_date: '2026-12-01', target_date: '2026-12-31' }),
  ]);
  const Z = job('qctz', 'Sample Field Job Done', [line('Site', 'Grade', 'SY', 100, 5)], { status: 'Complete' });
  const X = job('qcte', 'Sample Field Job Kept Off', [line('Site', 'Grade', 'SY', 100, 5)], { 'exclude-from-scheduler': true });
  // A record that still carries rows, some moved, one deleted since, one of
  // payroll's, one with no id, one listed twice.
  const oldRows = [
    { id: 'qcold1', date: '2026-11-02', employee: F1, cost_code: 'Site', sub_code: 'Grade', labor_hours: '8', quantity: '40' },
    { id: 'qcold2', date: '2026-11-03', employee: F1, cost_code: 'Site', sub_code: 'Grade', labor_hours: '8', quantity: '25' },
    { id: 'ts9001-1', timesheet_entry_id: '9001', date: '2026-11-04', employee: L2, cost_code: 'Site', sub_code: 'Grade', labor_hours: '8', quantity: '500' },
    { id: 'qcold4', date: '2026-11-05', employee: F1, cost_code: 'Site', sub_code: 'Grade', labor_hours: '8', quantity: '60' },
    { date: '2026-11-06', employee: L3, cost_code: 'Site', sub_code: 'Grade', labor_hours: '8', quantity: '7' },
    { id: 'qcold2', date: '2026-11-03', employee: F1, cost_code: 'Site', sub_code: 'Grade', labor_hours: '8', quantity: '25' },
  ];
  const E = job('qctb', 'Sample Field Job E', [line('Site', 'Grade', 'SY', 400, 5)], { dailyRows: oldRows });
  // A record no page has opened since the move: its rows have no ids, and the
  // table has none of its rows.
  const Fj = job('qctc', 'Sample Field Job F', [line('Site', 'Grade', 'SY', 100, 5)], { dailyRows: [
    { date: '2026-12-01', employee: F1, cost_code: 'Site', sub_code: 'Grade', labor_hours: '8', quantity: '30' },
    { date: '2026-12-02', employee: F1, cost_code: 'Site', sub_code: 'Grade', labor_hours: '8', quantity: '20' },
  ] });
  // A Turf job with the Paving job's id (each division numbers its own jobs).
  const G = job('qcpa', 'Sample Field Job G', [line('Site', 'Grade', 'SY', 200, 5)]);
  for (const j of [A, Z, X, E, Fj, G]) await putKey(CO, PRE.turf + j.id, j);
  // Job A listed twice, as an index written by two pages at once can.
  await putKey(CO, IDX.turf, { ids: ['qcta', 'qctz', 'qcte', 'qctb', 'qctc', 'qcpa', 'qcta'] });
  const P = job('qcpa', 'Sample Paving Job B', [line('Base', 'Stone', 'TN', 500, 30)]);
  // Started well over a year ago: its first days count as much as today's.
  const K = job('qcka', 'Sample Kiewit Job C', [line('Dirt', 'Cut', 'CY', 2000, 4)], { 'start-date': '2025-09-01' });
  const M = job('qcma', 'Sample Mansio Job D', [line('Dirt', 'Fill', 'CY', 1000, 4)]);
  await putKey(CO, PRE.paving + P.id, P); await putKey(CO, IDX.paving, { ids: ['qcpa'] });
  await putKey(CO, PRE.kiewit + K.id, K); await putKey(CO, IDX.kiewit, { ids: ['qcka'] });
  await putKey(CO, PRE.mansio + M.id, M); await putKey(CO, IDX.mansio, { ids: ['qcma'] });

  // ── Rows saved the current way, as the pages save them ────────────────
  // Job A: a crew of three; the day's quantity on one row (the desktop grid).
  await post('turf', 'qcta', [
    row('2026-12-14', F1, 'Site', 'Grade', 8, 100), row('2026-12-14', L2, 'Site', 'Grade', 8, 0), row('2026-12-14', L3, 'Site', 'Grade', 8, 0),
    row('2026-12-14', '', 'Site', 'Grade', 0, 0, { equipment: 'Test Roller 1', equip_hours: '8', equip_unit_cost: '50' }),
    row('2026-12-14', F1, 'Site', 'Edge', 1, 10),
    row('2026-12-15', F1, 'Site', 'Grade', 8, 80), row('2026-12-15', L2, 'Site', 'Grade', 8, 0),
    row('2026-12-16', F1, 'Site', 'Grade', 8, 120), row('2026-12-16', L2, 'Site', 'Grade', 8, 0), row('2026-12-16', ' ' + L3 + ' ', 'Site', 'Grade', 8, 0),
    row('2026-12-16', F1, 'Site', 'Fine', 2, 50),
  ]);
  // Paving: a prep day with hours and no quantity, which is a day worked.
  await post('paving', 'qcpa', [row('2026-12-14', F1, 'Base', 'Stone', 8, 60), row('2026-12-15', F1, 'Base', 'Stone', 8, 40),
    row('2026-12-16', F1, 'Base', 'Stone', 8, 0)]);
  await post('turf', 'qcpa', [row('2026-12-14', F1, 'Site', 'Grade', 8, 40)]);
  await post('kiewit', 'qcka', [row('2025-09-08', L2, 'Dirt', 'Cut', 10, 100), row('2026-06-15', L2, 'Dirt', 'Cut', 10, 500),
    row('2026-06-16', L2, 'Dirt', 'Cut', 10, 400), row('2026-12-14', L2, 'Dirt', 'Cut', 10, 300)]);
  await post('mansio', 'qcma', [row('2026-12-14', L3, 'Dirt', 'Fill', 10, 250)]);
  // Off-board jobs with rows of their own.
  await post('turf', 'qctz', [row('2026-12-14', F1, 'Site', 'Grade', 8, 55)]);
  await post('turf', 'qcte', [row('2026-12-14', F1, 'Site', 'Grade', 8, 66)]);
  // Job E: one carried row moved already, one moved and then deleted, and
  // three that live only in the table: one from May, a day with hours and no
  // quantity, and one this week.
  await post('turf', 'qctb', [oldRows[0], oldRows[3], row('2026-12-14', F1, 'Site', 'Grade', 8, 10),
    row('2026-05-04', F1, 'Site', 'Grade', 8, 5), row('2026-12-15', F1, 'Site', 'Grade', 8, 0)]);
  const del = await call(rowsApi, 'DELETE', { division: 'turf', id: 'qcold4' }, {}, T.turf);
  assert('setup: the carried row deleted through the page\'s path leaves a tombstone',
    del.status === 200 && (await q(`SELECT 1 FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = 'qcold4'`, [CO])).length === 1,
    JSON.stringify(del));
  // Someone else's rows on the same job ids: another division, another company.
  await rawRow(CO, 'paving', 'qcta', 'qcnoise1', '2026-12-14', F1, 'Site', 'Grade', 8, 999);
  await rawRow(OTHER, 'turf', 'qcta', 'qcnoise2', '2026-12-14', F1, 'Site', 'Grade', 8, 777);

  console.log('Scheduler board: the jobs\' daily entries, where the pages keep them\n');

  // ── The board, as the Scheduler page reads it ─────────────────────────
  console.log('[the board, through its handler]');
  const res = await call(board, 'GET', { today: TODAY }, {}, T.sched);
  assert('the board answers a Scheduler login', res.status === 200, JSON.stringify(res.body).slice(0, 200));
  const jobsOut = (res.body && res.body.jobs) || [];
  const jobOf = (division, id) => jobsOut.find(j => j.division === division && j.id === id);
  const codeOf = (division, id, cc, sc) => ((jobOf(division, id) || {}).subCodes || []).find(c => c.costCode === cc && c.subCode === sc) || {};
  const g = codeOf('turf', 'qcta', 'Site', 'Grade');
  const pick = c => ({ runningQty: c.runningQty, pctComplete: c.pctComplete, daysWorked: c.daysWorked, currentPace: c.currentPace, recentPace: c.recentPace, prod: c.prod, status: c.status });
  eq('Turf, Site / Grade: 300 SY done of 1,000 (30%), 3 days at 100 a day, 37.5 a laborer-day (300 SY over 64 h), on track',
    pick(g), { runningQty: 300, pctComplete: 30, daysWorked: 3, currentPace: 100, recentPace: 100, prod: 37.5, status: 'on-track' });
  eq('  its crew and machines are the ones on its rows (a name with spaces round it is the same person)', { crew: set(g.crew || []), equipment: set(g.equipment || []) },
    { crew: [F1, L3, L2].sort(), equipment: ['Test Roller 1'] });
  eq('  Site / Fine: 50 of 200 (25%), one day', pick(codeOf('turf', 'qcta', 'Site', 'Fine')),
    { runningQty: 50, pctComplete: 25, daysWorked: 1, currentPace: 50, recentPace: 50, prod: 200, status: 'on-track' });
  const edge = codeOf('turf', 'qcta', 'Site', 'Edge');
  assert('  Site / Edge, 10 of 300 LF due 2026-12-31, is behind and needs one more laborer',
    edge.runningQty === 10 && edge.status === 'behind' && edge.addlLaborersNeeded === 1 && edge.prod === 80, JSON.stringify(pick(edge)) + ' addl ' + edge.addlLaborersNeeded);
  eq('Paving: 100 TN of 500 (20%), three days (the prep day with no quantity is a day worked), 33.33 a day',
    pick(codeOf('paving', 'qcpa', 'Base', 'Stone')),
    { runningQty: 100, pctComplete: 20, daysWorked: 3, currentPace: 33.33, recentPace: 33.33, prod: 33.33, status: 'on-track' });
  eq('Kiewit Pinetree: 1,300 CY of 2,000 (65%) over 4 days, the first in September 2025 (no date window), 325 a day',
    pick(codeOf('kiewit', 'qcka', 'Dirt', 'Cut')),
    { runningQty: 1300, pctComplete: 65, daysWorked: 4, currentPace: 325, recentPace: 325, prod: 260, status: 'on-track' });
  eq('Kiewit Mansio: 250 CY of 1,000 (25%)', pick(codeOf('mansio', 'qcma', 'Dirt', 'Fill')),
    { runningQty: 250, pctComplete: 25, daysWorked: 1, currentPace: 250, recentPace: 250, prod: 200, status: 'on-track' });
  assert('the other division\'s and the other company\'s rows on the same job id are not counted (999 and 777 are nowhere)',
    !/"runningQty":(999|777|1299|1077)\b/.test(JSON.stringify(jobsOut)) && g.runningQty === 300);
  assert('a job that is not active, and one kept off the Scheduler, are not on the board',
    !jobOf('turf', 'qctz') && !jobOf('turf', 'qcte') && res.body.excludedJobs === 1);
  eq('a job listed twice in the index is drawn once', jobsOut.filter(j => j.division === 'turf' && j.id === 'qcta').length, 1);
  eq('the same job id on Turf and Paving: each keeps its own rows (40 SY on Turf, 100 TN on Paving)',
    { turf: codeOf('turf', 'qcpa', 'Site', 'Grade').runningQty, turfDays: codeOf('turf', 'qcpa', 'Site', 'Grade').daysWorked,
      paving: codeOf('paving', 'qcpa', 'Base', 'Stone').runningQty, turfHasPavingCode: !!(jobOf('turf', 'qcpa') || {}).subCodes.find(c => c.costCode === 'Base') },
    { turf: 40, turfDays: 1, paving: 100, turfHasPavingCode: false });

  console.log('\n[a record that still carries rows]');
  eq('Job E: the moved row once, the carried row once, the table\'s own rows (May\'s and the day with no quantity too): 80 SY over 5 days; not payroll\'s, not the deleted one, not the one with no id',
    { q: codeOf('turf', 'qctb', 'Site', 'Grade').runningQty, d: codeOf('turf', 'qctb', 'Site', 'Grade').daysWorked, crew: codeOf('turf', 'qctb', 'Site', 'Grade').crew },
    { q: 80, d: 5, crew: [F1] });
  eq('Job F, opened by no page since the move: its record\'s rows, 50 SY over 2 days', pick(codeOf('turf', 'qctc', 'Site', 'Grade')),
    { runningQty: 50, pctComplete: 50, daysWorked: 2, currentPace: 25, recentPace: 25, prod: 25, status: 'on-track' });

  // ── The same sums as each job page's Schedule tab ─────────────────────
  console.log('\n[the same sums as the job pages]');
  for (const [division, id, cc, sc] of [['turf', 'qcta', 'Site', 'Grade'], ['turf', 'qcta', 'Site', 'Fine'], ['turf', 'qcta', 'Site', 'Edge'],
    ['turf', 'qcpa', 'Site', 'Grade'], ['paving', 'qcpa', 'Base', 'Stone'], ['kiewit', 'qcka', 'Dirt', 'Cut'], ['mansio', 'qcma', 'Dirt', 'Fill']]) {
    const read = await call(rowsApi, 'GET', { division, projectId: id }, {}, T[division]);
    const a = pageAgg(division)((read.body && read.body.rows) || [])[cc + '||' + sc];
    const c = codeOf(division, id, cc, sc);
    const days = a ? a.dates.size : 0;
    const want = a ? { runningQty: a.running_qty, daysWorked: days, currentPace: round2(days ? a.running_qty / days : 0),
      crew: set(a.employees), equipment: set(a.equipment) } : null;
    eq(`${PAGE[division]} ${cc} / ${sc}: the board's quantity, days, pace, crew and machines are the page's own`,
      { runningQty: c.runningQty, daysWorked: c.daysWorked, currentPace: c.currentPace, crew: set(c.crew || []), equipment: set(c.equipment || []) }, want);
  }

  // ── One statement for the whole board ─────────────────────────────────
  console.log('\n[one read for the whole board]');
  seen = [];
  const built = await board.buildBoard(shim(), CO, TODAY);
  const dailyReads = seen.filter(s => /daily_tracking/.test(s.text));
  const groupRead = dailyReads.find(s => /last_qty/.test(s.text));
  const dayRead = dailyReads.find(s => /to_char\(d\.date/.test(s.text));
  assert('the daily entries are read in one statement; the jobs whose records still carry rows day by day in one more, and those rows checked in a third',
    dailyReads.length === 3 && groupRead && dayRead && dailyReads.some(s => /record_tombstones/.test(s.text)), dailyReads.length + ' reads');
  const asked = groupRead ? JSON.stringify(groupRead.values) : '';
  assert('  for the jobs on the board only (not the finished job, not the one kept off)',
    /qcta/.test(asked) && /qcpa/.test(asked) && /qcka/.test(asked) && /qcma/.test(asked) && !/qctz/.test(asked) && !/qcte/.test(asked), asked);
  const askedDays = dayRead ? JSON.stringify(dayRead.values) : '';
  assert('  and day by day only for the two jobs whose records still carry rows',
    /qctb/.test(askedDays) && /qctc/.test(askedDays) && !/qcta|qcpa|qcka|qcma/.test(askedDays) && !/qctb|qctc/.test(asked), askedDays);
  eq('  the board is sent one row per sub code (7 on the jobs with no rows in their records), not one per day',
    groupRead && groupRead.rows, 7);
  eq('  and buildBoard (what Mathis runs) has the same figures as the page\'s answer', pick(((built.jobs.find(j => j.id === 'qcta') || {}).subCodes || [])[0] || {}), pick(g));
  // Another company: a dozen jobs, rows in the table only.
  const ids2 = [];
  for (let i = 0; i < 12; i++) {
    const id = 'qcm' + i;
    ids2.push(id);
    await putKey(CO2, PRE.turf + id, job(id, 'Sample Field Job M' + i, [line('Site', 'Grade', 'SY', 100, 5)]));
    await rawRow(CO2, 'turf', id, 'qcm-row-' + i, '2026-12-14', F1, 'Site', 'Grade', 8, i + 1);
  }
  // One of them worked every day of November as well.
  for (let d = 1; d <= 30; d++) await rawRow(CO2, 'turf', 'qcm0', 'qcm-nov-' + d, '2026-11-' + String(d).padStart(2, '0'), F1, 'Site', 'Grade', 8, 2);
  await putKey(CO2, IDX.turf, { ids: ids2 });
  seen = [];
  const b2 = await board.buildBoard(shim(), CO2, TODAY);
  const reads2 = seen.filter(s => /daily_tracking|record_tombstones/.test(s.text));
  eq('  twelve jobs with no rows in their records: one statement, not one per job',
    reads2.length, 1);
  eq('  answered with one row per sub code (12), however many days (42)', reads2[0] && reads2[0].rows, 12);
  eq('  and each job has its own quantity', ids2.map(id => ((b2.jobs.find(j => j.id === id) || {}).subCodes || [{}])[0].runningQty), ids2.map((_, i) => i ? i + 1 : 61));
  eq('  the one that worked all November: 31 days, a recent pace from its last seven (2, 2, 2, 2, 2, 2 and 1)',
    (() => { const c = ((b2.jobs.find(j => j.id === 'qcm0') || {}).subCodes || [{}])[0]; return { d: c.daysWorked, p: c.currentPace, r: c.recentPace }; })(),
    { d: 31, p: round2(61 / 31), r: round2(13 / 7) });

  // ── Each job once, each division its own (asked of the read itself) ───
  console.log('\n[each job read once, each division its own rows]');
  {
    const total = (m, key, code) => { const a = m.get(key); return a && a[code] ? a[code].running_qty : null; };
    // Asked for twice over (the board itself now asks once; the read must not
    // count a job's rows twice whoever asks): a job with no rows in its record,
    // and one whose record still carries rows.
    const twice = await board.readDailyAgg(shim(), CO, [
      { division: 'turf', id: 'qcta', proj: A }, { division: 'turf', id: 'qcta', proj: A },
      { division: 'turf', id: 'qctb', proj: E }, { division: 'turf', id: 'qctb', proj: E },
    ], []);
    eq('a job asked for twice is read once: Job A 300 SY, Job E 80 SY (its carried row once)',
      { a: total(twice, 'turf\u0001qcta', 'Site||Grade'), e: total(twice, 'turf\u0001qctb', 'Site||Grade'),
        eDays: (twice.get('turf\u0001qctb') || {})['Site||Grade'] && twice.get('turf\u0001qctb')['Site||Grade'].days },
      { a: 300, e: 80, eDays: 5 });
    // The same id on two divisions, read together: each its own rows, once.
    await rawRow(CO, 'turf', 'qcsame', 'qcs1', '2026-12-14', F1, 'Site', 'Grade', 8, 100);
    await rawRow(CO, 'paving', 'qcsame', 'qcs2', '2026-12-14', F1, 'Base', 'Stone', 8, 40);
    const same = await board.readDailyAgg(shim(), CO, [{ division: 'turf', id: 'qcsame', proj: {} }, { division: 'paving', id: 'qcsame', proj: {} }], []);
    eq('the same job id on Turf and Paving, read together: Turf 100, Paving 40, neither the other\'s',
      { t: total(same, 'turf\u0001qcsame', 'Site||Grade'), p: total(same, 'paving\u0001qcsame', 'Base||Stone'),
        tp: total(same, 'turf\u0001qcsame', 'Base||Stone'), pt: total(same, 'paving\u0001qcsame', 'Site||Grade') },
      { t: 100, p: 40, tp: null, pt: null });
    // And for two records that still carry rows (their rows read day by day).
    const carry = id => ({ dailyRows: [{ id, date: '2026-12-14', employee: F1, labor_hours: '8', quantity: '1' }] });
    const sameOld = await board.readDailyAgg(shim(), CO, [{ division: 'turf', id: 'qcsame', proj: carry('qcs1') }, { division: 'paving', id: 'qcsame', proj: carry('qcs2') }], []);
    eq('  and the same for two records still carrying rows (those rows moved already, so not counted again)',
      { t: total(sameOld, 'turf\u0001qcsame', 'Site||Grade'), p: total(sameOld, 'paving\u0001qcsame', 'Base||Stone') },
      { t: 100, p: 40 });
  }

  // ── Random rows: the board's figures are the page's ───────────────────
  console.log('\n[random rows on all four pages: the board\'s figures are the page\'s own]');
  {
    // A small fixed-seed generator, so a failure can be run again as it was.
    const SEED = 20261228;
    let st = SEED >>> 0;
    const rnd = () => { st = (st + 0x6D2B79F5) >>> 0; let t = st; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const pickOne = list => list[Math.floor(rnd() * list.length)];
    // The same person written with spaces round, or a hard space after: the
    // page counts one person, one crew-day.
    const PEOPLE = [F1, ' ' + F1, L2, L2 + '\u00a0', L3, '\t' + L3 + ' ', '', '  '];
    const MACHINES = ['', '', 'Test Roller 1', ' Test Roller 1 ', 'Test Loader 2'];
    const day0 = Date.UTC(2025, 0, 6);
    const dayStr = n => new Date(day0 + n * 86400000).toISOString().slice(0, 10);
    const rjobs = [['turf', 'qcr1'], ['paving', 'qcr2'], ['kiewit', 'qcr3'], ['mansio', 'qcr4']];
    const CODES = [['Site', 'Grade'], ['Site', 'Fine'], ['Base', ''], ['Dirt', 'Haul']];
    let n = 0;
    for (const [division, id] of rjobs) {
      const lines = CODES.map(([cc, sc]) => line(cc, sc, 'SY', 5000, 2));
      await putKey(CO3, PRE[division] + id, job(id, 'Sample Random Job ' + id, lines, { 'start-date': '2025-01-06' }));
      await putKey(CO3, IDX[division], { ids: [id] });
      const vals = [], args = [];
      for (const [ci, [cc, sc]] of CODES.entries()) {
        const days = new Set();
        const nDays = 5 + Math.floor(rnd() * 40);
        while (days.size < nDays) days.add(Math.floor(rnd() * 710));
        for (const dn of days) {
          const perDay = 1 + Math.floor(rnd() * 4);
          for (let k = 0; k < perDay; k++) {
            // The last code is worked with no labor hours logged (machines
            // only, say): its productivity comes from the crew-days.
            const hours = ci === 3 ? 0 : Math.round(rnd() * 1000) / 100;
            const qty = rnd() < 0.3 ? 0 : Math.floor(rnd() * 1e6) / 1e4;
            args.push('qcr-' + (n++), id, CO3, division, dayStr(dn), pickOne(PEOPLE), cc, sc, hours, qty, pickOne(MACHINES));
            const b = args.length - 11;
            vals.push('(' + Array.from({ length: 11 }, (_, i) => '$' + (b + i + 1)).join(', ') + ')');
          }
        }
      }
      await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, cost_code, sub_code, labor_hours, quantity, equipment)
        VALUES ${vals.join(', ')}`, args);
    }
    T.rnd = await user(CO3, 'qc_rnd_sched', { scheduler: 'level3', turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3' });
    seen = [];
    const rb = await board.buildBoard(shim(), CO3, TODAY);
    const rReads = seen.filter(x => /daily_tracking/.test(x.text));
    eq(`(seed ${SEED}) ${n} random rows over two years: one statement, one row per sub code`, rReads.map(x => x.rows), [rjobs.length * CODES.length]);
    const diffs = [];
    for (const [division, id] of rjobs) {
      const read = await call(rowsApi, 'GET', { division, projectId: id }, {}, T.rnd);
      const pageRows = (read.body && read.body.rows) || [];
      const agg = pageAgg(division)(pageRows);
      const prodOf = pageProd(division);
      for (const [cc, sc] of CODES) {
        const a = agg[cc + '||' + sc];
        const c = ((rb.jobs.find(j => j.division === division && j.id === id) || {}).subCodes || []).find(x => x.costCode === cc && x.subCode === sc) || {};
        const days = a.dates.size;
        const byDay = Object.entries(a.dailyByDate).sort(([x], [y]) => x.localeCompare(y)).slice(-7).map(([, v]) => v);
        const cur = days ? a.running_qty / days : 0;
        const recent = byDay.length >= 3 ? byDay.reduce((t, v) => t + v, 0) / byDay.length : cur;
        const prod = prodOf(a);
        const want = { qty: a.running_qty, days, cur: round2(cur), recent: round2(recent), prod: prod === null ? null : round2(prod),
          crew: set(a.employees), equipment: set(a.equipment), pct: Math.round((a.running_qty / 5000) * 100 * 10) / 10 };
        const got = { qty: c.runningQty, days: c.daysWorked, cur: c.currentPace, recent: c.recentPace, prod: c.prod,
          crew: set(c.crew || []), equipment: set(c.equipment || []), pct: c.pctComplete };
        const same = Math.abs((got.qty || 0) - want.qty) < 1e-6 && got.days === want.days && got.cur === want.cur && got.recent === want.recent
          && got.prod === want.prod && JSON.stringify(got.crew) === JSON.stringify(want.crew)
          && JSON.stringify(got.equipment) === JSON.stringify(want.equipment) && got.pct === want.pct;
        if (!same) diffs.push({ division, id, code: cc + '/' + sc, got, want });
      }
    }
    assert(`  all ${rjobs.length * CODES.length} sub codes: quantity, %, days, pace, recent pace, productivity, crew and machines are the page's`,
      diffs.length === 0, JSON.stringify(diffs[0]));
    assert('  (the data has what it is there for: names with spaces round them, days with no quantity, a code with no hours, days over a year ago)',
      PEOPLE.some(p => p !== p.trim() && p.trim()) && (await q(`SELECT count(*)::int AS n FROM (SELECT 1 FROM daily_tracking WHERE company_code = $1
        GROUP BY project_id, cost_code, sub_code, date HAVING SUM(quantity) = 0) z`, [CO3]))[0].n > 0
        && (await q(`SELECT min(date)::text AS d FROM daily_tracking WHERE company_code = $1`, [CO3]))[0].d < '2025-12-01'
        && (await q(`SELECT count(*)::int AS n FROM (SELECT 1 FROM daily_tracking WHERE company_code = $1 AND cost_code = 'Dirt'
          GROUP BY project_id HAVING SUM(labor_hours) = 0 AND SUM(quantity) > 0) z`, [CO3]))[0].n === rjobs.length);
  }

  // ── Mathis's scheduler summary ────────────────────────────────────────
  console.log('\n[Mathis\'s scheduler summary]');
  const c = { sql: shim(), companyCode: CO, authz: { divisionRoles: { scheduler: 'level3' }, isPlatformAdmin: false } };
  const d = await digests.schedulerDigest(c, { today: TODAY });
  eq('it counts the sub codes from the real rows: one behind, the rest on track (Job A once, though its index lists it twice)', d.subCodes, { behind: 1, atRisk: 0, onTrack: 8, complete: 0, noData: 0 });
  const prob = (d.problems && d.problems.rows) || [];
  assert('  and names the one that is behind, with how far along it is',
    prob.length === 1 && prob[0].job === 'Sample Field Job A' && prob[0].costCode === 'Site' && prob[0].subCode === 'Edge'
      && prob[0].pctComplete === 3.3 && prob[0].addlLaborersNeeded === 1 && d.addlLaborersNeeded === 1 && d.unstaffedAtRisk === 0, JSON.stringify(prob));

  // ── A read that fails, or is too big ──────────────────────────────────
  console.log('\n[a read that fails, or is too big]');
  breakDaily = true;
  const quiet = console.warn; console.warn = () => {};
  let broken, bd;
  try {
    broken = await board.buildBoard(shim(), CO, TODAY);
    bd = await digests.schedulerDigest({ ...c, sql: shim() }, { today: TODAY });
  } finally { breakDaily = false; console.warn = quiet; }
  assert('the board still draws its jobs, and names the daily entries as unread',
    broken.unreadable.includes('daily entries') && broken.jobs.some(j => j.id === 'qcta'), JSON.stringify(broken.unreadable));
  assert('  and Mathis calls the counts unknown, not a board of jobs falling behind',
    bd.subCodes === null && bd.addlLaborersNeeded === null && bd.unstaffedAtRisk === null && bd.problems === null
      && typeof bd.activeJobs === 'number' && bd.unavailableParts.includes('daily entries') && !bd.error, JSON.stringify({ s: bd.subCodes, p: bd.problems, u: bd.unavailableParts }));
  assert('  and is told what that means', bd.limits.some(l => /"daily entries" or "part of the daily entries"/.test(l) && /unknown/.test(l)));
  const unread = [];
  const wanted = [['turf', 'qcta'], ['paving', 'qcpa'], ['kiewit', 'qcka'], ['mansio', 'qcma']].map(([division, id]) => ({ division, id, proj: {} }));
  const capped = await board.readDailyAgg(shim(), CO, wanted, unread, 3);
  const qtyOf = key => { const a = capped.get(key); return a ? Object.values(a).reduce((t, x) => t + x.running_qty, 0) : null; };
  eq('over the cap, the jobs read in full keep their figures and the rest get none, named as part unread',
    { k: qtyOf('kiewit\u0001qcka'), m: qtyOf('mansio\u0001qcma'), p: qtyOf('paving\u0001qcpa'), t: qtyOf('turf\u0001qcta'), u: unread },
    { k: 1300, m: 250, p: null, t: null, u: ['part of the daily entries'] });

  // ── Access as it was ──────────────────────────────────────────────────
  console.log('\n[access as it was]');
  const refused = await call(board, 'GET', { today: TODAY }, {}, T.turf);
  eq('a login without the Scheduler grant is refused, as before', refused.status, 403);
  const aOut = jobOf('turf', 'qcta') || {};
  assert('the page is sent each job\'s bid as shares, not dollars',
    aOut.bidValue === 1 && Math.abs((aOut.subCodes || []).reduce((t, s) => t + s.bidValue, 0) - 1) < 1e-9, JSON.stringify(aOut.bidValue));
  eq('and a sub code carries the fields it always did, no more (no rate, cost or hours)', Object.keys(g).sort(), [
    'addlLaborersNeeded', 'bidQty', 'bidValue', 'calendarWorkingDaysLeft', 'costCode', 'crew', 'currentPace', 'daysWorked',
    'description', 'effectiveDaysLeft', 'equipment', 'gap', 'isComplete', 'isLumpSum', 'key', 'notStartedYet',
    'pctComplete', 'ppPlannedDaysRemaining', 'prod', 'recentPace', 'requiredPace', 'runningQty', 'startDate', 'status',
    'subCode', 'targetDate', 'unit', 'unitsLeft', 'usingPPDays'].sort());

  await cleanUp();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async err => {
  console.error('FATAL', err && err.stack || err);
  try { await cleanUp(); await pool.end(); } catch { /* gone */ }
  process.exit(1);
});
