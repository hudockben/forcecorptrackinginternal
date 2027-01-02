#!/usr/bin/env node
'use strict';
/**
 * A split day's overtime is on the same job everywhere, over a real
 * PostgreSQL (the owner's yes, 2027-01-01).
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-split-day-overtime-sql.js
 *      (defaults to postgres://fct_test_user:test@localhost/fct_test)
 *
 * Set the database up first: auth-schema.sql, then neon-schema.sql.
 *
 * DESTRUCTIVE for its own company only (SDO): it deletes that company's
 * timesheet entries, cost rows, job records and logins. It refuses to run
 * against a database whose name does not look like a test database.
 *
 * Payroll's split can send part of a day to another job. Reports ▸ Projects
 * (payroll.html) puts each part's share of that day's overtime on the job it
 * went to. The OT Hours column on the job pages' Financials tab
 * (api/job-overtime.js) and Mathis's job overtime (the jobs dataset's
 * ot_hours, read through the same endpoint's reader) kept all of it on the
 * job the day was filed on, so on a split day past forty hours the places
 * disagreed about the same job. Now all three give the same overtime per job.
 *
 * Every day here is filed, submitted and approved with its split through the
 * real handler (api/timesheet-entries.js). Then:
 *   - Reports ▸ Projects is the page's own report, lifted from payroll.html,
 *     over the list the Payroll page reads (GET, the whole company);
 *   - the OT Hours column is the real handler, signed in for real (the
 *     account behind the token is read from the database);
 *   - Mathis's job overtime is the real query_data engine (jobs, ot_hours).
 * The days: split days past forty across two or three jobs, standard and
 * prevailing wage, in two divisions; a crossing day whose overtime is only
 * part of it; a drive stamped Travel sent to another job; an off-site haul
 * sent to another prevailing-wage job; hours sent to Truck Tracking; a day
 * that sent every hour away; a split day whose rows no longer add up to it
 * (Projects posts it whole, and so must the rest); a week running across the
 * new year; two workers who never filed a day in Paving whose splits sent
 * hours to a Paving job, one of them through a cost row that has since lost
 * its link to the day (it keeps the day's row id, "ts<id>-…"); and a worker
 * whose days nobody split, whose overtime is where it always was.
 *
 * What must not move: how many hours are overtime (each worker's weeks, as
 * payroll measures them), prevailing hours, pay figures and the cost rows —
 * the reads change nothing stored. Who sees it must not move either: the
 * column is level 3 and admin's, as Financials is; Mathis gives ot_hours
 * where it always did, and refuses it to level 1, level 2 and sales.
 *
 * And what it reads: those days are a company's whole history, so the jobs
 * they touched are read for their flag, name and number, never their whole
 * record (bid items, invoices, old rows).
 *
 * Invented data only: Sample Company A, Sample Field Job A, B, C, E, Sample
 * Customer A, Test Worker, Test Worker Two, Test Worker Three, Test Foreman
 * One.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const { Client } = require('pg');

const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'split-day-overtime-secret';
delete process.env.ANTHROPIC_API_KEY;

const client = new Client({ connectionString: URL_ });
// While READS is a list, every statement and the rows it brought back go on it.
let READS = null;
function makeSql(c) {
  const keep = (text, rows) => { if (READS) READS.push({ text: text.replace(/\s+/g, ' '), rows }); return rows; };
  return (strings, ...values) => {
    if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => keep(strings, r.rows));
    let text = '';
    strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    return c.query(text, values).then(r => keep(text, r.rows));
  };
}

// The time-entry handler signs in through a stand-in (AUTH), as
// test-split-day-prevailing-sql does; everything else here, the job overtime
// handler included, signs in for real against the users table.
let AUTH = null;
const ROOT = path.resolve(__dirname, '..');
const realAuthPath = path.join(ROOT, 'api', 'lib', 'auth.js');
const origLoad = Module._load;
Module._load = function (request, parent) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(client) };
  if (request === './lib/auth' && parent && /timesheet-entries\.js$/.test(parent.filename || '')) {
    const real = origLoad.call(this, realAuthPath, parent);
    return Object.assign({}, real, { requireAuth: () => AUTH });
  }
  return origLoad.apply(this, arguments);
};

const handler  = require(path.join(ROOT, 'api', 'timesheet-entries.js'));
const overtime = require(path.join(ROOT, 'api', 'job-overtime.js'));
const data     = require(path.join(ROOT, 'api', 'lib', 'mathis-data'));
const mctx     = require(path.join(ROOT, 'api', 'lib', 'mathis-context.js'));
const auth     = require(realAuthPath);
const { payrollMetrics } = require(path.join(ROOT, 'api', 'lib', 'payroll-metrics.js'));
const jwt = require('jsonwebtoken');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 1500) : ''}`); }
}
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 0.005;
const J = v => JSON.stringify(v);

const CO = 'SDO';
const WORKERS = {
  W1: { companyCode: CO, userId: 7901, username: 'testworker',      divisionRoles: { timesheet: 'level1' } },
  W2: { companyCode: CO, userId: 7902, username: 'testworkertwo',   divisionRoles: { timesheet: 'level1' } },
  W3: { companyCode: CO, userId: 7903, username: 'testworkerthree', divisionRoles: { timesheet: 'level1' } },
};
const OFFICE = { companyCode: CO, userId: 7904, username: 'testoffice', divisionRoles: { timesheet: 'level1', payroll: 'level3' } };
// Job-page logins, signed in for real: each login's level is read from its
// users row on every request.
const LOGINS = {
  turfAdmin:  { id: 7910, username: 'testturfadmin',   roles: { turf: 'admin' } },
  turfL3:     { id: 7911, username: 'testturflevel3',  roles: { turf: 'level3' } },
  turfL2:     { id: 7912, username: 'testturflevel2',  roles: { turf: 'level2' } },
  turfL1:     { id: 7913, username: 'testturflevel1',  roles: { turf: 'level1' } },
  turfSales:  { id: 7914, username: 'testturfsales',   roles: { turf: 'sales' } },
  pavingL3:   { id: 7915, username: 'testpavinglevel3', roles: { paving: 'level3' } },
  bothAdmin:  { id: 7916, username: 'testbothadmin',   roles: { turf: 'admin', paving: 'admin' } },
};

const q = (t, v) => client.query(t, v).then(r => r.rows);
const put = (key, value) => q(
  `INSERT INTO app_data (key, value) VALUES ($1, $2)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, J(value)]);

const LIST = { employees: [
  { name: 'Test Worker', job_class: 'Laborer', non_prevailing_rate: 20, prevailing_rate: 40 },
  { name: 'Test Worker Two', job_class: 'Laborer', non_prevailing_rate: 20, prevailing_rate: 40 },
  { name: 'Test Worker Three', job_class: 'Laborer', non_prevailing_rate: 20, prevailing_rate: 40 },
], equipment: [] };
const job = (id, name, number, pw) => ({ id, name, 'project-name': name, 'job-number': number, status: 'In Progress', prevailing_wage: pw, bidItems: [] });

async function clean() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM timesheet_audit_log WHERE company_code = $1`, [CO]).catch(() => {});
  await q(`DELETE FROM timesheet_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1 OR id BETWEEN 7901 AND 7916`, [CO]);
}
async function seed() {
  await clean();
  await q(`INSERT INTO companies (code, name) VALUES ($1, 'Sample Company A') ON CONFLICT (code) DO NOTHING`, [CO]);
  for (const w of Object.values(WORKERS)) {
    await q(`INSERT INTO users (id, company_code, username, password_hash, role) VALUES ($1, $2, $3, 'x', 'level1')`, [w.userId, CO, w.username]);
  }
  await q(`INSERT INTO users (id, company_code, username, password_hash, role) VALUES ($1, $2, $3, 'x', 'admin')`, [OFFICE.userId, CO, OFFICE.username]);
  for (const u of Object.values(LOGINS)) {
    await q(`INSERT INTO users (id, company_code, username, password_hash, role, division_roles) VALUES ($1, $2, $3, 'x', 'level1', $4)`,
      [u.id, CO, u.username, J(u.roles)]);
  }
  for (const k of ['fct_lists', 'fct_paving_lists']) await put(`${CO}:${k}`, LIST);
  // Turf: STD1 standard; PW1 and PW2 prevailing wage. Paving: V9 prevailing wage.
  await put(`${CO}:fct_project_STD1`, job('STD1', 'Sample Field Job A', '9101', false));
  await put(`${CO}:fct_project_PW1`,  job('PW1',  'Sample Field Job B', '9102', true));
  await put(`${CO}:fct_project_PW2`,  job('PW2',  'Sample Field Job E', '9105', true));
  await put(`${CO}:fct_projects_index`, { ids: ['STD1', 'PW1', 'PW2'] });
  await put(`${CO}:fct_paving_project_V9`, job('V9', 'Sample Field Job C', '9203', true));
  await put(`${CO}:fct_paving_projects_index`, { ids: ['V9'] });
}

async function call(method, query, body, who, headers) {
  AUTH = who;
  const res = {
    statusCode: 200, body: null,
    setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; },
  };
  await handler({ method, query: query || {}, body: body || {}, headers: headers || {} }, res);
  return res;
}
// The OT Hours column, as a job page reads it: GET /api/job-overtime, signed in.
async function column(division, who) {
  const u = LOGINS[who];
  const token = jwt.sign({ userId: u.id, username: u.username, companyCode: CO }, process.env.JWT_SECRET);
  const res = await new Promise(resolve => {
    const r = {
      statusCode: 200,
      setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(b) { resolve({ status: this.statusCode, body: b }); return this; }, end() { resolve({ status: this.statusCode }); return this; },
    };
    overtime({ method: 'GET', query: { division }, headers: { authorization: `Bearer ${token}` } }, r);
  });
  return res;
}
// Mathis's job overtime: the query_data engine's jobs dataset, ot_hours, for a login.
function mathis(who, input) {
  const u = LOGINS[who];
  const authz = mctx.authzFrom({ userId: u.id, username: u.username, companyCode: CO,
    ...auth.accessFromRow({ division_roles: u.roles, role: 'level1', is_platform_admin: false }) });
  const was = console.error;
  console.error = () => {};
  return data.runQuery({ sql: makeSql(client), companyCode: CO, authz, division: null }, input)
    .finally(() => { console.error = was; });
}
const rowsOf = r => (r && r.digest ? r.digest.rows : []);

// Days. full: 07:00–16:30 with lunch and half an hour each way: 9 work + 1
// travel = 10 hours. short: 07:00–12:00, no lunch, no travel: 5. four:
// 07:00–11:00, no lunch, no travel: 4.
const SHAPE = {
  full:  { start_time: '07:00', end_time: '16:30', lunch_break: true,  travel_to_site_hours: '0.5', travel_to_shop_hours: '0.5' },
  short: { start_time: '07:00', end_time: '12:00', lunch_break: false, travel_to_site_hours: '0',   travel_to_shop_hours: '0' },
  four:  { start_time: '07:00', end_time: '11:00', lunch_break: false, travel_to_site_hours: '0',   travel_to_shop_hours: '0' },
};
const day = (date, jobId, shape = 'full') => Object.assign({
  entry_type: 'daily', work_date: date, division: 'turf', job_id: jobId, job_label: jobId,
  operated_equipment: false, supervisor_id: 3, supervisor_name: 'Test Foreman One', notes: '',
}, SHAPE[shape]);
const work = (hours, dest) => Object.assign(
  { cost_code: '02-100', sub_code: 'A', quantity: 0, equipment: '', labor_hours: hours, equip_hours: 0, is_travel: false },
  dest ? { dest } : null);
const travel = (hours, dest) => Object.assign(
  { cost_code: '02-900', sub_code: '', quantity: 0, equipment: '', labor_hours: hours, equip_hours: 0, is_travel: true },
  dest ? { dest } : null);
const TO_STD1 = { division: 'turf',   job_id: 'STD1', job_label: 'Sample Field Job A' };
const TO_PW1  = { division: 'turf',   job_id: 'PW1',  job_label: 'Sample Field Job B' };
const TO_PW2  = { division: 'turf',   job_id: 'PW2',  job_label: 'Sample Field Job E' };
const TO_V9   = { division: 'paving', job_id: 'V9',   job_label: 'Sample Field Job C' };
// Truck Tracking keeps its rows in its own list, not in the cost rows.
const TO_TRUCKS = { division: 'trucking', job_id: 'Sample Customer A', job_label: 'Sample Customer A' };

async function filedDay(entry, who) {
  const created = await call('POST', {}, entry, who);
  const id = created.body && created.body.entry && created.body.entry.id;
  if (!id) throw new Error(`could not file ${entry.work_date}: ${J(created.body)}`);
  const sub = await call('POST', { action: 'submit', id }, {}, who);
  if (sub.statusCode !== 200) throw new Error(`could not submit ${id}: ${J(sub.body)}`);
  return String(id);
}
async function approvedDay(entry, split, who, extra = null) {
  const id = await filedDay(entry, who);
  const appr = await call('POST', { action: 'approve', id }, Object.assign({ split }, extra || {}), OFFICE);
  if (!(appr.statusCode === 200 && appr.body.entry && appr.body.entry.status === 'approved')) {
    throw new Error(`could not approve ${id} (${entry.work_date}): ${appr.statusCode} ${J(appr.body)}`);
  }
  return id;
}

// Reports ▸ Projects over `entries`, the page's own functions lifted from
// payroll.html (scripts/lib/fn-source.js), as test-split-day-prevailing-sql
// does.
function pageProjects(entries, from, to) {
  const { requireFn } = require(path.join(ROOT, 'scripts', 'lib', 'fn-source.js'));
  const { JSDOM } = require(path.join(ROOT, 'node_modules', 'jsdom'));
  const PAGE = fs.readFileSync(path.join(ROOT, 'payroll.html'), 'utf8');
  const slice = (a0, b0) => { const a = PAGE.indexOf(a0); const b = PAGE.indexOf(b0, a + 1); return PAGE.slice(a, b + b0.length); };
  const line = re => PAGE.match(re)[0];
  const FNS = ['escapeHtml', 'prettyDiv', 'isOffSiteHaul', 'offSiteHaulWork', 'prevailingWorkHours', 'haulWorkHours',
    'weekStartOf', 'weekEndOf', 'stampKey', 'compareIds', 'byEntryOrder', 'timeOffPayHours', 'leaveHoursOf',
    'weeklyOvertime', 'buildReportModel', 'projectKeyOf', 'splitPartsOf', 'buildProjectsModel'];
  const CONSTS = [line(/const OT_WEEKLY_THRESHOLD = \d+;/), line(/const PAID_LEAVE_HOURS = \d+;/), line(/const MAX_LEAVE_HOURS = \d+;/),
    slice('    const PROJ_NUM_KEYS = [', '];')].join('\n');
  const dom = new JSDOM(`<!doctype html><body><input id="flt-from" value="${from}"><input id="flt-to" value="${to}">
    <select id="flt-division"><option value="" selected></option></select><input id="flt-user" value="">
    <input id="flt-supervisor" value=""></body>`);
  const api = new Function('document', 'filtered', 'user', 'expandedReportUsers', 'loadedScope', 'allEntries',
    `${CONSTS}\n${FNS.map(n => requireFn(PAGE, n, 'payroll.html')).join('\n')}\nreturn { ${FNS.join(', ')} };`)(
    dom.window.document, entries, { companyName: 'Sample Company A', companyCode: CO }, new Set(), { from, to, division: '' }, entries);
  return api.buildProjectsModel();
}

// What is stored, to show the reads change none of it.
const stored = () => q(`
  SELECT (SELECT COUNT(*) FROM timesheet_entries WHERE company_code = $1)::int AS entries,
         (SELECT MAX(updated_at)::text FROM timesheet_entries WHERE company_code = $1) AS entries_at,
         (SELECT COUNT(*) FROM daily_tracking WHERE company_code = $1)::int AS rows,
         (SELECT COALESCE(SUM(labor_hours), 0)::float FROM daily_tracking WHERE company_code = $1) AS hours,
         (SELECT COALESCE(SUM(labor_hours * rate), 0)::float FROM daily_tracking WHERE company_code = $1) AS cost,
         (SELECT MAX(updated_at)::text FROM daily_tracking WHERE company_code = $1) AS rows_at`, [CO]).then(r => r[0]);

const FROM = '2026-11-02', TO = '2027-01-03';
const r2 = v => Math.round(v * 100) / 100;

async function run() {
  await client.connect();
  await seed();
  const { W1, W2, W3 } = WORKERS;

  // ── Test Worker, the week of 2 November: 40 hours Monday to Thursday, then
  // Friday on standard Job A with 4 h sent to prevailing-wage Job B and 3 h
  // to prevailing-wage Paving Job C. All of Friday is overtime: Job A keeps
  // its 2 h of work and the 1 h drive (3), Job B 4, Job C 3.
  // Test Worker never files a day in Paving, and these 3 h are their only
  // hours there: the cost row the split wrote on Job C later loses its link
  // to the day (below), as rows a job page put back before the August 2026
  // guard did, and keeps the day's row id.
  for (const d of ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05']) await approvedDay(day(d, 'STD1'), [work(9), travel(1)], W1);
  const lostLink = await approvedDay(day('2026-11-06', 'STD1'), [work(2), work(4, TO_PW1), work(3, TO_V9), travel(1)], W1);

  // The week of 9 November: 35 hours to Thursday, so only half of Friday is
  // overtime. Friday on prevailing-wage Job B: 4 h kept, the drive stamped
  // Travel sent to Job A, 5 h sent to prevailing-wage Job E. Half of each:
  // Job A 0.5, Job E 2.5, Job B 2. Saturday, 4 h on Job A with 3 sent to
  // Truck Tracking, all overtime: Job A 1, Truck Tracking 3 (on no job's
  // column).
  // Monday is split too (4 h sent to Job A), but has no overtime in it.
  const quiet = await approvedDay(day('2026-11-09', 'PW1'), [work(5), work(4, TO_STD1), travel(1)], W1);
  for (const d of ['2026-11-10', '2026-11-11']) await approvedDay(day(d, 'PW1'), [work(9), travel(1)], W1);
  await approvedDay(day('2026-11-12', 'STD1', 'short'), [work(5)], W1);
  const crossing = await approvedDay(day('2026-11-13', 'PW1'), [work(4), travel(1, TO_STD1), work(5, TO_PW2)], W1);
  await approvedDay(day('2026-11-14', 'STD1', 'four'), [work(1), work(3, TO_TRUCKS)], W1);

  // The week of 16 November: 40 hours to Thursday. Friday on Job A sent
  // every hour to Job B, the drive too: all 10 h of overtime on Job B, none
  // on Job A. Saturday, 4 h on Job A all sent to Job E — then its cost row is
  // made 4.018 h by hand, more than the day: Projects cannot break it out and
  // posts it whole to Job A, so the column and Mathis must too.
  for (const d of ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19']) await approvedDay(day(d, 'STD1'), [work(9), travel(1)], W1);
  await approvedDay(day('2026-11-20', 'STD1'), [work(9, TO_PW1), travel(1, TO_PW1)], W1);
  const over = await approvedDay(day('2026-11-21', 'STD1', 'four'), [work(4, TO_PW2)], W1);
  await q(`UPDATE daily_tracking SET labor_hours = 4.018 WHERE company_code = $1 AND timesheet_entry_id = $2`, [CO, over]);

  // ── Test Worker Two, the week of 28 December 2026 to 3 January 2027: 40
  // hours by New Year's Eve. New Year's Day, on prevailing-wage Job B, a 4 h
  // off-site haul (the truck priced on it) sent to Job E and 6 h kept: all
  // overtime, because the week began in 2026. Job B 6, Job E 4. Saturday, 4 h
  // on Job A with 2 sent to Paving Job C: Job A 2, Job C 2.
  for (const d of ['2026-12-28', '2026-12-29', '2026-12-30']) await approvedDay(day(d, 'PW1'), [work(9), travel(1)], W2);
  await approvedDay(day('2026-12-31', 'STD1'), [work(9), travel(1)], W2);
  const haul = Object.assign(work(4, TO_PW2), { is_haul: true, haul_type: 'off_site', equipment: 'Sample Triaxle', equip_hours: 4 });
  const newYear = await approvedDay(day('2027-01-01', 'PW1'), [Object.assign(work(6), { is_haul: false }), haul], W2, { haul_type: 'off_site' });
  await approvedDay(day('2027-01-02', 'STD1', 'four'), [work(2), work(2, TO_V9)], W2);

  // Test Worker's Friday row on Paving Job C loses its link to the day.
  const unlinked = await q(`UPDATE daily_tracking SET timesheet_entry_id = NULL
                             WHERE company_code = $1 AND timesheet_entry_id = $2 AND division = 'paving'
                         RETURNING row_id, labor_hours::float AS labor_hours`, [CO, lostLink]);

  // ── Test Worker Three, whose days nobody split: five 10 h days on Job E (10
  // h of overtime on Friday), and a Saturday on Job A still waiting for
  // approval (4 h of overtime, submitted days count).
  for (const d of ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06']) await approvedDay(day(d, 'PW2'), [work(9), travel(1)], W3);
  await filedDay(day('2026-11-07', 'STD1', 'four'), W3);

  // By hand.
  const WANT = {
    turf:   { STD1: 3 + 0.5 + 1 + 4 + 2 + 4, PW1: 4 + 2 + 10 + 6, PW2: 2.5 + 4 + 10 },
    paving: { V9: 3 + 2 },
  };
  const TRUCKS_OT = 3;
  const WORKER_OT = { testworker: 10 + 9 + 14, testworkertwo: 14, testworkerthree: 14 };

  const list = await call('GET', { scope: 'all', status: 'submitted_approved', from: FROM, to: TO }, {}, OFFICE);
  if (list.statusCode !== 200) throw new Error(`list: ${list.statusCode} ${J(list.body)}`);
  const entries = list.body.entries;
  const before = await stored();
  const payBefore = payrollMetrics({ entries, periodStart: FROM, periodEnd: TO });

  console.log('\n[the days are what they should be]');
  {
    const byId = new Map(entries.map(e => [String(e.id), e]));
    const c = byId.get(crossing), o = byId.get(over), n = byId.get(newYear);
    assert('the crossing day is a split day: 1 h (the drive) to Job A, 5 h to Job E',
      c && Array.isArray(c.split_parts) && c.split_parts.length === 2
        && c.split_parts.some(p => p.job_id === 'STD1' && near(p.hours, 1) && near(p.travel, 1))
        && c.split_parts.some(p => p.job_id === 'PW2' && near(p.hours, 5) && near(p.pw, 5)), c && c.split_parts);
    assert('the day made longer than it was by hand still comes with its parts (within the cent), which Projects cannot fit',
      o && Array.isArray(o.split_parts) && o.split_parts.length === 1 && near(o.split_parts[0].hours, 4.02), o && o.split_parts);
    assert('New Year\'s Day sent its 4 h haul to Job E, in the truck and not prevailing',
      n && Array.isArray(n.split_parts) && n.split_parts.some(p => p.job_id === 'PW2' && near(p.hours, 4) && near(p.truck, 4) && near(p.pw, 0)), n && n.split_parts);
    const paving = await q(`SELECT te.username, dt.timesheet_entry_id::text AS linked, dt.row_id
                              FROM daily_tracking dt
                              JOIN timesheet_entries te ON te.company_code = dt.company_code
                               AND te.id = COALESCE(dt.timesheet_entry_id, substring(dt.row_id from '^ts([0-9]+)-')::bigint)
                             WHERE dt.company_code = $1 AND dt.division = 'paving' AND dt.labor_hours > 0 ORDER BY te.username`, [CO]);
    assert('Test Worker\'s 3 h on Paving Job C are on a cost row that lost its link to the day and keeps its row id, their only hours in Paving; Test Worker Two\'s 2 h there are on a linked row',
      unlinked.length === 1 && unlinked[0].row_id.startsWith(`ts${lostLink}-`) && near(unlinked[0].labor_hours, 3)
        && J(paving.map(r => [r.username, r.linked != null])) === J([['testworker', false], ['testworkertwo', true]]), { unlinked, paving });
    const f = byId.get(lostLink);
    assert('  and the Payroll list still finds that row by its row id: Friday\'s part on Job C is 3 h',
      f && Array.isArray(f.split_parts) && f.split_parts.some(p => p.division === 'paving' && p.job_id === 'V9' && near(p.hours, 3)), f && f.split_parts);
  }

  // ── The three places ──────────────────────────────────────────────────────
  const model = pageProjects(entries, FROM, TO);
  const projects = {};
  for (const p of model.projects) projects[p.key] = p.otHours;
  READS = [];
  const col = {
    turf:   await column('turf', 'turfAdmin'),
    paving: await column('paving', 'pavingL3'),
  };
  const columnReads = READS;
  READS = null;
  const mt = {
    turf:   await mathis('turfL3', { dataset: 'jobs', columns: ['division', 'job', 'job_number', 'ot_hours'], limit: 100 }),
    paving: await mathis('pavingL3', { dataset: 'jobs', columns: ['division', 'job', 'job_number', 'ot_hours'], limit: 100 }),
  };
  const mathisOt = (d, id) => {
    const r = rowsOf(mt[d]).find(x => x.job_number === { STD1: '9101', PW1: '9102', PW2: '9105', V9: '9203' }[id]);
    return r ? r.ot_hours : undefined;
  };
  const colOt = (d, id) => {
    const j = col[d].body && col[d].body.jobs && col[d].body.jobs[id];
    return j ? j.otHours : 0;
  };

  console.log('\n[Reports ▸ Projects puts each part\'s overtime on the job it went to]');
  assert('Projects, by hand: Job A 14.5, Job B 22, Job E 16.5, Paving Job C 5, Truck Tracking 3',
    near(projects['turf :: STD1'], WANT.turf.STD1) && near(projects['turf :: PW1'], WANT.turf.PW1) && near(projects['turf :: PW2'], WANT.turf.PW2)
      && near(projects['paving :: V9'], WANT.paving.V9) && near(projects['trucking :: Sample Customer A'], TRUCKS_OT), projects);
  assert('  seven days split, and the one whose rows are more than the day posted whole', model.splitDays === 7 && model.wholeSplitDays === 1,
    { split: model.splitDays, whole: model.wholeSplitDays });

  console.log('\n[the OT Hours column gives the same overtime per job]');
  assert('the column reads for a Turf admin and a Paving level 3', col.turf.status === 200 && col.paving.status === 200, [col.turf, col.paving]);
  for (const [d, jobs] of Object.entries(WANT)) {
    for (const [id, want] of Object.entries(jobs)) {
      assert(`${d} ${id}: the column ${colOt(d, id)} = Projects ${r2(projects[`${d} :: ${id}`] || 0)} = ${want} by hand`,
        near(colOt(d, id), want) && near(colOt(d, id), projects[`${d} :: ${id}`] || 0), { col: colOt(d, id), projects: projects[`${d} :: ${id}`], want });
    }
  }
  assert('  and no other job: each division\'s column lists exactly these jobs',
    J(Object.keys(col.turf.body.jobs || {}).sort()) === J(['PW1', 'PW2', 'STD1']) && J(Object.keys(col.paving.body.jobs || {})) === J(['V9']),
    [col.turf.body.jobs, col.paving.body.jobs]);
  assert('  Paving Job C has its 5 h though no day was ever filed in Paving: the workers whose split sent hours there are read, through a linked cost row (Test Worker Two\'s 2) and through one that lost its link (Test Worker\'s 3)',
    near(colOt('paving', 'V9'), 5) && !entries.some(e => e.division === 'paving'), col.paving.body);
  {
    // The jobs' records, as the column read them for the split days' flags and names.
    const ALLOWED = ['job-number', 'job_number', 'name', 'prevailing_wage', 'project-name'];
    const recs = columnReads.filter(r => /FROM app_data WHERE key = ANY/.test(r.text)).flatMap(r => r.rows);
    const extra = recs.filter(r => !r.value || typeof r.value !== 'object' || Object.keys(r.value).some(k => !ALLOWED.includes(k)));
    assert('  the column reads the jobs those days touched for their flag, name and number only, never the whole record (no bid items, no status)',
      recs.length >= 4 && !extra.length && recs.some(r => r.key === `${CO}:fct_paving_project_V9` && r.value.prevailing_wage === true && r.value['project-name'] === 'Sample Field Job C'),
      { recs: recs.length, extra: extra.map(r => [r.key, Object.keys(r.value || {})]) });
  }
  assert('  the week across the new year: Job E\'s latest week is the one that began 28 December 2026, with the 4 h of New Year\'s Day',
    col.turf.body.jobs.PW2 && col.turf.body.jobs.PW2.lastWeek === '2026-12-28' && near(col.turf.body.jobs.PW2.lastWeekOt, 4)
      && col.turf.body.jobs.PW2.weeks === 3, col.turf.body.jobs.PW2);
  assert('  and Paving Job C\'s: 2 h of it, over 2 weeks', col.paving.body.jobs.V9 && col.paving.body.jobs.V9.lastWeek === '2026-12-28'
    && near(col.paving.body.jobs.V9.lastWeekOt, 2) && col.paving.body.jobs.V9.weeks === 2, col.paving.body.jobs.V9);

  console.log('\n[Mathis gives the same overtime per job]');
  assert('Mathis reads ot_hours for Turf level 3 and Paving level 3', !mt.turf.error && !mt.paving.error, [mt.turf.error, mt.paving.error]);
  for (const [d, jobs] of Object.entries(WANT)) {
    for (const [id, want] of Object.entries(jobs)) {
      assert(`${d} ${id}: Mathis ${mathisOt(d, id)} = the column ${colOt(d, id)} = ${want}`,
        near(mathisOt(d, id), want) && near(mathisOt(d, id), colOt(d, id)), { mathis: mathisOt(d, id), col: colOt(d, id), want });
    }
  }
  {
    const both = await mathis('bothAdmin', { dataset: 'jobs', columns: ['division', 'job_number', 'ot_hours'], limit: 100 });
    const total = rowsOf(both).reduce((t, r) => t + (r.ot_hours || 0), 0);
    assert('  an admin of both divisions: 58 h across the four jobs, the 3 h sent to Truck Tracking on none of them',
      !both.error && near(total, 58), both.error || rowsOf(both));
  }

  console.log('\n[what does not move]');
  {
    const pay = payrollMetrics({ entries, periodStart: FROM, periodEnd: TO });
    const byWorker = Object.fromEntries(pay.employees.map(e => [e.username, e.otHours]));
    assert('payroll\'s overtime per worker, by hand: 33, 14 and 14 — the split moves where it sits, never how much there is',
      Object.entries(WORKER_OT).every(([u, h]) => near(byWorker[u], h)), byWorker);
    const onJobs = Object.values(WANT.turf).concat(Object.values(WANT.paving)).reduce((t, h) => t + h, 0);
    assert('  every job\'s overtime, with Truck Tracking\'s, adds up to it: 58 + 3 = 61',
      near(Object.values(col.turf.body.jobs).concat(Object.values(col.paving.body.jobs)).reduce((t, j) => t + j.otHours, 0) + TRUCKS_OT, pay.totals.otHours)
        && near(onJobs + TRUCKS_OT, 61) && near(pay.totals.otHours, 61), { jobs: onJobs, pay: pay.totals.otHours });
    const again = await call('GET', { scope: 'all', status: 'submitted_approved', from: FROM, to: TO }, {}, OFFICE);
    const payAfter = payrollMetrics({ entries: again.body.entries, periodStart: FROM, periodEnd: TO });
    assert('  the pay figures after these reads are the ones before: hours, prevailing, standard, overtime, prevailing overtime',
      ['totalHours', 'workHours', 'travelHours', 'pwHours', 'stdHours', 'otHours', 'otPwHours', 'haulHours', 'truckHours']
        .every(k => near(payAfter.totals[k], payBefore.totals[k])), { before: payBefore.totals, after: payAfter.totals });
    assert('  and so are the split figures the Payroll page is sent, day by day',
      J(again.body.entries.map(e => [e.id, e.split_pw_hours, e.split_pw_haul_hours, e.split_parts]))
        === J(entries.map(e => [e.id, e.split_pw_hours, e.split_pw_haul_hours, e.split_parts])));
    const after = await stored();
    assert('  nothing stored changed: the time entries and the cost rows, their hours and their cost', J(after) === J(before), { before, after });
  }
  {
    // A worker whose days nobody split: exactly where the old rule put it.
    const all = await overtime.readOvertimeEntries(makeSql(client), CO, 'turf');
    const three = overtime.jobOvertime(all.filter(e => e.username === 'testworkerthree'), 'turf');
    assert('a worker whose days nobody split: 10 h on Job E and 4 h on Job A (the submitted Saturday), as before this change',
      J(Object.keys(three).sort()) === J(['PW2', 'STD1']) && near(three.PW2.otHours, 10) && near(three.STD1.otHours, 4), three);
    const q9 = all.find(e => String(e.id) === quiet), l9 = entries.find(e => String(e.id) === quiet);
    assert('  a split day with no overtime on it is not read for its parts: it has none to send anywhere',
      q9 && q9.split_parts === undefined && q9.prevailing_wage === undefined && l9 && Array.isArray(l9.split_parts) && l9.split_parts.length === 1,
      { read: q9 && q9.split_parts, listed: l9 && l9.split_parts });
  }

  console.log('\n[who sees it]');
  {
    const l3 = await column('turf', 'turfL3');
    assert('the column: Turf level 3 reads the same as the admin', l3.status === 200 && J(l3.body) === J(col.turf.body), l3);
    for (const who of ['turfL2', 'turfL1', 'turfSales']) {
      const r = await column('turf', who);
      assert(`  ${LOGINS[who].roles.turf} is refused, as Financials is`, r.status === 403 && !r.body.jobs, r);
    }
    const cross = await column('paving', 'turfL3');
    assert('  a Turf level 3 is refused Paving\'s', cross.status === 403 && !cross.body.jobs, cross);
    const none = await column('paving', 'turfAdmin');
    assert('  and a Turf admin too', none.status === 403, none);
    for (const who of ['turfL1', 'turfL2']) {
      const r = await mathis(who, { dataset: 'jobs', columns: ['job', 'ot_hours'], limit: 100 });
      assert(`Mathis: ot_hours refused to ${LOGINS[who].roles.turf}, with the tab reason and no figure`,
        !!r.error && /on the Cost Tracking and Financials tabs, none of which level [12] opens in/.test(r.error) && !rowsOf(r).some(x => 'ot_hours' in x),
        r.error || rowsOf(r));
      const plain = await mathis(who, { dataset: 'jobs', columns: ['job', 'job_number'], limit: 100 });
      assert(`  ${LOGINS[who].roles.turf} still reads the jobs themselves, with no overtime on them`,
        !plain.error && rowsOf(plain).length === 3 && !rowsOf(plain).some(x => 'ot_hours' in x), plain.error || rowsOf(plain));
    }
    const s = await mathis('turfSales', { dataset: 'jobs', columns: ['job', 'ot_hours'], limit: 100 });
    assert('  and to the sales level', !!s.error && !rowsOf(s).some(x => 'ot_hours' in x), s.error || rowsOf(s));
  }

  await clean();
  console.log(`\n${passed} passed, ${failed} failed`);
  await client.end();
  process.exit(failed ? 1 : 0);
}

run().catch(async err => {
  console.error(err);
  try { await clean(); await client.end(); } catch { /* closing */ }
  process.exit(1);
});
