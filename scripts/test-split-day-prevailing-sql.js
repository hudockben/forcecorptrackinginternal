#!/usr/bin/env node
'use strict';
/**
 * A split day's prevailing-wage hours follow the job each part went to, over
 * a real PostgreSQL (the owner's rule, 2026-12-29).
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-split-day-prevailing-sql.js
 *      (defaults to postgres://fct_test_user:test@localhost/fct_test)
 *
 * Set the database up first: auth-schema.sql, then neon-schema.sql.
 *
 * DESTRUCTIVE for its own company only (SFA): it deletes that company's
 * timesheet entries, cost rows, job records and logins. It refuses to run
 * against a database whose name does not look like a test database.
 *
 * Payroll's split can send part of a day to another job. The job cost tab
 * prices each part by the job it went to; payroll read the day's own job for
 * the whole day. So a standard day with four hours sent to a prevailing-wage
 * job paid the worker no prevailing hours, while the job cost tab charged those
 * four at the prevailing rate; and a prevailing day with hours sent to a
 * standard job paid the premium on hours the job cost tab priced at standard.
 *
 * Every figure here goes through the real handler: the day is filed,
 * submitted and approved with its split, then read back the way the Payroll
 * page reads it (GET) and the way Mathis's payroll digest reads it
 * (api/executive/report.js attachPrevailingWage), and summed by the same
 * payroll-metrics both use.
 *
 * A job page may re-code a payroll row's cost and sub code (api/daily-rows.js,
 * through the real sign-in check), and any login with a role in the row's
 * division may: that must never move a worker's pay hours. A cost row that
 * lost its link to the day still counts, as un-approve still finds it, and a
 * row of another company never does. Such a row is a manual row to the job
 * pages, as it always was: a change to its hours, or its removal, leaves the
 * day reading by its own job; and a new approval sweeps one left from an
 * earlier one. So is a row whose worker's login was deleted.
 *
 * The Payroll page's Projects report, lifted from the page, posts each part to
 * the job it went to however the split booked the drive; an off-site haul sent
 * to another prevailing-wage job comes off the day's prevailing hours, as on a
 * day nobody split; a cost row with no labour on another job makes no split;
 * a day whose rows no longer add up to it reads by its own job; an hour
 * stamped Travel past the travel filed is work, so a prevailing-wage day split
 * between two prevailing-wage jobs reads as it does unsplit, on the pill, the
 * Hours Report, the Excel export, Projects and its workbook, and in Mathis's
 * digest; and a Payroll tab of an older build is told to reload rather than
 * read the list, but for its refetch of one worker's day before an approval.
 *
 * Invented data only: Sample Company A, Sample Field Job A to E, Test Worker.
 */

const path   = require('path');
const Module = require('module');
const { Client } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'split-prevailing-secret';

const client = new Client({ connectionString: URL });
function makeSql(c) {
  return (strings, ...values) => {
    let text = '';
    strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    return c.query(text, values).then(r => r.rows);
  };
}

// The real api/lib/auth.js with only requireAuth replaced.
let AUTH = null;
const realAuthPath = path.resolve(__dirname, '..', 'api', 'lib', 'auth.js');
const origLoad = Module._load;
Module._load = function (request, parent) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(client) };
  if (request === './lib/auth' && parent && /timesheet-entries\.js$/.test(parent.filename || '')) {
    const real = origLoad.call(this, realAuthPath, parent);
    return Object.assign({}, real, { requireAuth: () => AUTH });
  }
  return origLoad.apply(this, arguments);
};

const ROOT = path.resolve(__dirname, '..');
const handler = require(path.join(ROOT, 'api', 'timesheet-entries.js'));
const dailyRows = require(path.join(ROOT, 'api', 'daily-rows.js'));
const jwt = require('jsonwebtoken');
const report  = require(path.join(ROOT, 'api', 'executive', 'report.js'));
const { payrollMetrics, weeklyOvertime } = require(path.join(ROOT, 'api', 'lib', 'payroll-metrics.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); }
}
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 0.001;

const CO = 'SFA';
const WORKER = { companyCode: CO, userId: 7701, username: 'testworker', divisionRoles: { timesheet: 'level1' } };
const OFFICE = { companyCode: CO, userId: 7702, username: 'testoffice', divisionRoles: { timesheet: 'level1', payroll: 'level3' } };
// A second worker, whose login is deleted part way through.
const WORKER_TWO = { companyCode: CO, userId: 7705, username: 'testworkertwo', divisionRoles: { timesheet: 'level1' } };

// Job-page logins, signed in for real: the daily-rows handler reads the account
// behind the token (division_roles) on every request.
const JOB_PAGE = {
  turfL2:   { id: 7703, username: 'testturflevel2',  role: 'level2', roles: { turf: 'level2' } },
  pavingL1: { id: 7704, username: 'testpavinglevel1', role: 'level1', roles: { paving: 'level1' } },
};
async function rowCall(method, query, body, who) {
  const u = JOB_PAGE[who];
  const token = jwt.sign({ userId: u.id, username: u.username, companyCode: CO, role: u.role, divisionRoles: u.roles }, process.env.JWT_SECRET);
  const res = {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; },
  };
  await dailyRows({ method, query: query || {}, body: body || {},
    headers: { authorization: `Bearer ${token}`, 'x-fct-page-rev': '11', referer: 'https://app.example.test/tracker.html' } }, res);
  return res;
}

async function call(method, query, body, auth, headers) {
  AUTH = auth;
  const res = {
    statusCode: 200, body: null,
    setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; },
  };
  await handler({ method, query: query || {}, body: body || {}, headers: headers || {} }, res);
  return res;
}
const q = (t, v) => client.query(t, v).then(r => r.rows);
const put = (key, value) => q(
  `INSERT INTO app_data (key, value) VALUES ($1, $2)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, JSON.stringify(value)]);

// Standard 20, prevailing 40 on every list, so a row's rate says which it is.
const LIST = { employees: [{ name: 'Test Worker', job_class: 'Laborer', non_prevailing_rate: 20, prevailing_rate: 40 }], equipment: [] };

async function seed() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM timesheet_audit_log WHERE company_code = $1`, [CO]).catch(() => {});
  await q(`DELETE FROM timesheet_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM daily_tracking WHERE company_code = 'SFB'`);
  await q(`DELETE FROM users WHERE company_code = $1 OR id IN (7701, 7702, 7703, 7704, 7705)`, [CO]);
  await q(`INSERT INTO companies (code, name) VALUES ($1, 'Sample Company A') ON CONFLICT (code) DO NOTHING`, [CO]);
  await q(`INSERT INTO companies (code, name) VALUES ('SFB', 'Sample Company B') ON CONFLICT (code) DO NOTHING`);
  await q(`INSERT INTO users (id, company_code, username, password_hash, role)
           VALUES (7701, $1, 'testworker', 'x', 'level1'), (7702, $1, 'testoffice', 'x', 'admin'),
                  (7705, $1, 'testworkertwo', 'x', 'level1')`, [CO]);
  for (const u of Object.values(JOB_PAGE)) {
    await q(`INSERT INTO users (id, company_code, username, password_hash, role, division_roles) VALUES ($1, $2, $3, 'x', $4, $5)`,
      [u.id, CO, u.username, u.role, JSON.stringify(u.roles)]);
  }
  for (const k of ['fct_lists', 'fct_paving_lists']) await put(`${CO}:${k}`, LIST);
  // Turf: STD1 standard, PW1 prevailing wage.
  await put(`${CO}:fct_project_STD1`, { name: 'Sample Field Job A', prevailing_wage: false });
  await put(`${CO}:fct_project_PW1`,  { name: 'Sample Field Job B', prevailing_wage: true });
  await put(`${CO}:fct_project_PW2`,  { name: 'Sample Field Job E', prevailing_wage: true });
  // Paving: V9 prevailing wage; and a paving PW1 that is STANDARD, so a row is
  // only right when its flag is read under the division it was sent to.
  await put(`${CO}:fct_paving_project_V9`,  { name: 'Sample Field Job C', prevailing_wage: true });
  await put(`${CO}:fct_paving_project_PW1`, { name: 'Sample Field Job D', prevailing_wage: false });
}

// 07:00–16:30 with lunch: 9.00 work + 1.00 travel = 10 hours to split.
const day = (date, jobId) => ({
  entry_type: 'daily', work_date: date, division: 'turf', job_id: jobId, job_label: jobId,
  start_time: '07:00', end_time: '16:30', lunch_break: true, operated_equipment: false,
  travel_to_site_hours: '0.5', travel_to_shop_hours: '0.5',
  supervisor_id: 3, supervisor_name: 'Test Foreman One', notes: '',
});
const work = (hours, dest) => Object.assign(
  { cost_code: '02-100', sub_code: 'A', quantity: 0, equipment: '', labor_hours: hours, equip_hours: 0, is_travel: false },
  dest ? { dest } : null);
const travel = hours => ({ cost_code: '02-900', sub_code: '', quantity: 0, equipment: '', labor_hours: hours, equip_hours: 0, is_travel: true });
const TO_PW1  = { division: 'turf',   job_id: 'PW1',  job_label: 'Sample Field Job B' };
const TO_STD1 = { division: 'turf',   job_id: 'STD1', job_label: 'Sample Field Job A' };
const TO_V9   = { division: 'paving', job_id: 'V9',   job_label: 'Sample Field Job C' };
const TO_PPW1 = { division: 'paving', job_id: 'PW1',  job_label: 'Sample Field Job D' };
const TO_PW2  = { division: 'turf',   job_id: 'PW2',  job_label: 'Sample Field Job E' };
// Truck Tracking keeps its rows in its own list, not in the cost rows.
const TO_TRUCKS = { division: 'trucking', job_id: 'Sample Customer A', job_label: 'Sample Customer A' };

async function approvedDay(entry, split, who = WORKER, extra = null) {
  const created = await call('POST', {}, entry, who);
  const id = created.body && created.body.entry && created.body.entry.id;
  if (!id) throw new Error(`could not file ${entry.work_date}: ${JSON.stringify(created.body)}`);
  const sub = await call('POST', { action: 'submit', id }, {}, who);
  if (sub.statusCode !== 200) throw new Error(`could not submit ${id}: ${JSON.stringify(sub.body)}`);
  const appr = await call('POST', { action: 'approve', id }, Object.assign(split ? { split } : {}, extra || {}), OFFICE);
  if (!(appr.statusCode === 200 && appr.body.entry && appr.body.entry.status === 'approved')) {
    throw new Error(`could not approve ${id}: ${appr.statusCode} ${JSON.stringify(appr.body)}`);
  }
  return { id: String(id), answer: appr.body.entry };
}

// The Payroll page's read of the fortnight.
async function listed() {
  const res = await call('GET', { scope: 'all', from: '2026-11-01', to: '2026-11-30' }, {}, OFFICE);
  if (res.statusCode !== 200) throw new Error(`list: ${res.statusCode} ${JSON.stringify(res.body)}`);
  return new Map(res.body.entries.map(e => [String(e.id), e]));
}
// Mathis's payroll digest's read of the same entries (its SELECT, then the flags).
async function digestRead() {
  const rows = await q(`SELECT id, username, entry_type, status, division, job_id, work_date::text AS work_date,
                               computed_hours::float AS computed_hours, travel_hours::float AS travel_hours,
                               haul_type, haul_hours::float AS haul_hours, haul_off_site_hours::float AS haul_off_site_hours,
                               created_at::text AS created_at
                          FROM timesheet_entries WHERE company_code = $1`, [CO]);
  await report.attachPrevailingWage(makeSql(client), CO, rows);
  return new Map(rows.map(e => [String(e.id), e]));
}
const split = e => {
  const t = payrollMetrics({ entries: [e], periodStart: '2026-11-01', periodEnd: '2026-11-30' }).totals;
  return { pw: t.pwHours, std: t.stdHours };
};
// The Payroll page's Reports ▸ Projects model over `entries`, lifted from the
// page as test-split-day-payroll-page does: each job's hours, prevailing hours
// and drive, and how many split days it could not break out.
const fs = require('fs');
function pageProjects(entries, from, to) {
  const { requireFn } = require(path.join(ROOT, 'scripts', 'lib', 'fn-source.js'));
  const { JSDOM } = require(path.join(ROOT, 'node_modules', 'jsdom'));
  const PAGE = fs.readFileSync(path.join(ROOT, 'payroll.html'), 'utf8');
  const slice = (a0, b0) => { const a = PAGE.indexOf(a0); const b = PAGE.indexOf(b0, a + 1); return PAGE.slice(a, b + b0.length); };
  const line = re => PAGE.match(re)[0];
  const FNS = ['escapeHtml', 'prettyDate', 'prettyDateShort', 'prettyDiv', 'prettyOff', 'dayFlagHtml', 'equipUsedPieces', 'equipUsedNames',
    'isOffSiteHaul', 'offSiteHaulWork', 'prevailingWorkHours', 'haulWorkHours', 'weekStartOf', 'weekEndOf', 'stampKey', 'compareIds', 'byEntryOrder',
    'timeOffPayHours', 'leaveHoursOf', 'offDayTitle', 'timeOffCell', 'lunchHolders', 'lunchNoTitle', 'weeklyOvertime',
    'detailColumnsRowHtml', 'weekBandHtml', 'reportDetailHtml', 'buildReportModel', 'renderReport',
    'projectKeyOf', 'splitPartsOf', 'buildProjectsModel',
    'colLetter', 'excelDateSerial', 'xmlEsc', 'xlsxRow', 'xlsxSheetXml', 'reportDetailSheetXml', 'projectSummarySheetXml',
    'prevailingWageHtml'];
  const CONSTS = [slice('    const XS = {', "const cNum = (v, s) => ({ t: 'n', v, s });"),
    line(/const OT_WEEKLY_THRESHOLD = \d+;/), line(/const PAID_LEAVE_HOURS = \d+;/), line(/const MAX_LEAVE_HOURS = \d+;/),
    slice('    const PROJ_NUM_KEYS = [', '];'), slice('    const PROJ_COLUMNS = [', '];'),
    slice("    const FULL = '", ';'), slice('    const DETAIL_COLUMNS = [', '];')].join('\n');
  const dom = new JSDOM(`<!doctype html><body><input id="flt-from" value="${from}"><input id="flt-to" value="${to}">
    <select id="flt-division"><option value="" selected></option></select><input id="flt-user" value="">
    <input id="flt-supervisor" value=""><div id="reportWrap"></div></body>`);
  const api = new Function('document', 'filtered', 'user', 'expandedReportUsers', 'loadedScope', 'allEntries',
    `${CONSTS}\n${FNS.map(n => requireFn(PAGE, n, 'payroll.html')).join('\n')}\nreturn { ${FNS.join(', ')} };`)(
    dom.window.document, entries, { companyName: 'Sample Company A', companyCode: CO }, new Set(), { from, to, division: '' }, entries);
  const m = api.buildProjectsModel();
  return { m, by: Object.fromEntries(m.projects.map(x => [x.name, x])), api };
}
// The cells of one of the page's workbook sheets, as test-split-day-payroll-page reads them.
function sheetCells(xml) {
  const out = new Map();
  for (const m of xml.matchAll(/<c r="([A-Z]+)(\d+)"(?: s="(\d+)")?(?: t="inlineStr")?\s*(?:\/>|>(.*?)<\/c>)/g)) {
    const inner = m[4] || '';
    const n = inner.match(/<v>(.*?)<\/v>/), t = inner.match(/<t[^>]*>(.*?)<\/t>/);
    out.set(m[1] + m[2], { col: m[1], row: Number(m[2]), v: n ? Number(n[1]) : (t ? t[1] : null) });
  }
  return out;
}
// A sheet's "Prevailing Hrs (work only)" column, down from its head.
function pwColumn(xml, n) {
  const c = sheetCells(xml);
  const head = [...c.values()].find(x => x.v === 'Prevailing Hrs (work only)');
  if (!head) return null;
  return Array.from({ length: n }, (_, i) => (c.get(head.col + (head.row + 1 + i)) || {}).v);
}
// The Projects workbook's prevailing hours of the job named `name`.
function projectSheetPw(xml, name) {
  const c = sheetCells(xml);
  const head = [...c.values()].find(x => x.v === 'Prevailing Hrs (work only)');
  const row = [...c.values()].find(x => x.v === name);
  return head && row ? (c.get(head.col + row.row) || {}).v : null;
}
const rowsOf = id => q(`SELECT division, project_id, labor_hours::float AS labor_hours, rate::float AS rate, field_type
                          FROM daily_tracking WHERE timesheet_entry_id = $1 ORDER BY row_id`, [id]);

async function run() {
  await client.connect();
  await seed();

  const A = await approvedDay(day('2026-11-02', 'STD1'), [work(5), work(4, TO_PW1), travel(1)]);
  const B = await approvedDay(day('2026-11-03', 'PW1'),  [work(5), work(4, TO_STD1), travel(1)]);
  const C = await approvedDay(day('2026-11-04', 'PW1'),  [work(9), travel(1)]);
  const D = await approvedDay(day('2026-11-05', 'STD1'), [work(9), travel(1)]);
  const E = await approvedDay(day('2026-11-06', 'STD1'), [work(6), work(3, TO_V9), travel(1)]);
  const F = await approvedDay(day('2026-11-09', 'PW1'),  [work(6), work(3, TO_PPW1), travel(1)]);
  const G = await approvedDay(day('2026-11-10', 'PW1'),  [work(6), work(3, TO_TRUCKS), travel(1)]);
  // For the job-page re-codes and the cost rows that lost their link.
  const R1 = await approvedDay(day('2026-11-16', 'STD1'), [work(5), work(4, TO_PW1), travel(1)]);
  const R2 = await approvedDay(day('2026-11-17', 'STD1'), [work(6), work(3, TO_V9), travel(1)]);
  const H  = await approvedDay(day('2026-11-18', 'STD1'), [work(5), work(4, TO_PW1), travel(1)]);

  const page = await listed();
  const mathis = await digestRead();

  console.log('\n[a standard day with hours sent to a prevailing-wage job]');
  {
    const p = split(page.get(A.id)), m = split(mathis.get(A.id));
    assert('payroll counts the four hours sent to prevailing-wage Sample Field Job B as prevailing (4 of 10)',
      near(p.pw, 4) && near(p.std, 6), p);
    assert('  and so does Mathis\'s payroll digest', near(m.pw, 4) && near(m.std, 6), m);
    assert('  the day itself still reads as a standard-wage job', page.get(A.id).prevailing_wage === false);
  }

  console.log('\n[a prevailing-wage day with hours sent to a standard job]');
  {
    const p = split(page.get(B.id)), m = split(mathis.get(B.id));
    assert('payroll does not count the four hours sent to standard Sample Field Job A (5 of 10 prevailing)',
      near(p.pw, 5) && near(p.std, 5), p);
    assert('  and neither does Mathis', near(m.pw, 5) && near(m.std, 5), m);
  }

  console.log('\n[a day nobody split reads by its own job, as before]');
  {
    const c = split(page.get(C.id)), d = split(page.get(D.id));
    assert('a whole prevailing-wage day: its 9 work hours, travel standard', near(c.pw, 9) && near(c.std, 1), c);
    assert('a whole standard day: none', near(d.pw, 0) && near(d.std, 10), d);
    assert('  and neither carries split figures', page.get(C.id).split_pw_hours === undefined
      && page.get(D.id).split_pw_hours === undefined, [page.get(C.id).split_pw_hours, page.get(D.id).split_pw_hours]);
  }

  console.log('\n[hours sent to another division read that division\'s job]');
  {
    const e = split(page.get(E.id)), f = split(page.get(F.id));
    assert('three hours sent to prevailing-wage paving job V9 are prevailing', near(e.pw, 3) && near(e.std, 7), e);
    assert('three hours sent to paving\'s standard PW1 are not, though turf\'s PW1 is prevailing wage',
      near(f.pw, 6) && near(f.std, 4), f);
  }

  console.log('\n[hours sent to Truck Tracking, which has no prevailing wage]');
  {
    const g = split(page.get(G.id)), m = split(mathis.get(G.id));
    const stored = await q(`SELECT split_destinations FROM timesheet_entries WHERE id = $1`, [G.id]);
    assert('the split did send them there (recorded for Edit Split)',
      Array.isArray(stored[0].split_destinations) && stored[0].split_destinations.length === 1, stored[0]);
    assert('a prevailing-wage day with three hours sent to Truck Tracking: those three are standard (6 of 10 prevailing)',
      near(g.pw, 6) && near(g.std, 4), g);
    assert('  and Mathis agrees', near(m.pw, 6) && near(m.std, 4), m);
  }

  console.log('\n[payroll and job cost agree]');
  for (const [name, d] of [['A', A], ['B', B], ['C', C], ['D', D], ['E', E], ['F', F], ['G', G]]) {
    const rows = await rowsOf(d.id);
    const atPrevailing = rows.filter(r => r.rate === 40).reduce((s, r) => s + r.labor_hours, 0);
    const p = split(page.get(d.id));
    assert(`day ${name}: the hours job cost priced at the prevailing rate are payroll's prevailing hours (${atPrevailing})`,
      near(p.pw, atPrevailing), { payroll: p.pw, rows });
  }

  console.log('\n[the approval\'s own answer carries it]');
  assert('the approve answer for the standard day says 4 prevailing hours (the page splices it in)',
    near(split(A.answer).pw, 4) && near(Number(A.answer.split_pw_hours), 4), A.answer.split_pw_hours);

  console.log('\n[each part that went to another job, for the Projects report]');
  {
    const a = page.get(A.id).split_parts, g = page.get(G.id).split_parts;
    assert('the standard day\'s part on prevailing-wage Sample Field Job B: 4 h, all prevailing, named as the job picker names it',
      Array.isArray(a) && a.length === 1 && a[0].division === 'turf' && a[0].job_id === 'PW1' && a[0].job_label === 'Sample Field Job B'
        && near(a[0].hours, 4) && near(a[0].pw, 4) && near(a[0].travel, 0), a);
    assert('the hours sent to Truck Tracking: a part by the customer named, never prevailing',
      Array.isArray(g) && g.length === 1 && g[0].division === 'trucking' && g[0].job_label === 'Sample Customer A'
        && near(g[0].hours, 3) && near(g[0].pw, 0), g);
    assert('a day nobody split has no parts', page.get(C.id).split_parts === undefined && page.get(D.id).split_parts === undefined);
  }

  console.log('\n[a job page re-coding a payroll row does not move pay hours]');
  {
    const before = await listed();
    const r1 = split(before.get(R1.id)), r2 = split(before.get(R2.id));
    assert('as approved: 4 prevailing on the day sent to Sample Field Job B, 3 on the day sent to paving\'s Sample Field Job C',
      near(r1.pw, 4) && near(r2.pw, 3), { r1, r2 });
    const rowOn = async (id, division, job) => (await q(
      `SELECT row_id, project_id, cost_code, sub_code, job_class, quantity::float AS quantity, labor_hours::float AS labor_hours, rate::float AS rate
         FROM daily_tracking WHERE company_code = $1 AND timesheet_entry_id = $2 AND division = $3 AND project_id = $4
          AND COALESCE(field_type, '') <> 'Travel'`, [CO, id, division, job]))[0];
    const pwRow = await rowOn(R1.id, 'turf', 'PW1');
    let r = await rowCall('PUT', { division: 'turf', id: pwRow.row_id },
      { projectId: 'PW1', row: { id: pwRow.row_id, cost_code: pwRow.cost_code, sub_code: 'Travel Time', job_class: pwRow.job_class, quantity: pwRow.quantity } },
      'turfL2');
    let now = await rowOn(R1.id, 'turf', 'PW1');
    assert('a Turf level 2 re-codes the payroll row on Sample Field Job B to a travel sub code (the job page allows it)',
      r.statusCode === 200 && now.sub_code === 'Travel Time', [r.statusCode, r.body, now]);
    let after = await listed();
    assert('  and the worker\'s prevailing hours stay as payroll approved them (4), with the row still priced at the prevailing rate',
      near(split(after.get(R1.id)).pw, 4) && near(Number(after.get(R1.id).split_pw_hours), 4) && now.rate === 40,
      { split: after.get(R1.id).split_pw_hours, rate: now.rate });

    r = await rowCall('PATCH', { division: 'turf', id: pwRow.row_id },
      { rid: 'f25-recode-1', fields: { sub_code: 'A', cost_code: '02-900 Travel' } }, 'turfL2');
    now = await rowOn(R1.id, 'turf', 'PW1');
    after = await listed();
    assert('the one-row edit (a job page\'s field edit) re-coding its cost code to travel: taken, and the hours stay prevailing',
      r.statusCode === 200 && now.cost_code === '02-900 Travel' && near(Number(after.get(R1.id).split_pw_hours), 4),
      [r.statusCode, r.body && (r.body.error || r.body.detail), now.cost_code, after.get(R1.id).split_pw_hours]);

    const pavingRow = await rowOn(R2.id, 'paving', 'V9');
    r = await rowCall('PUT', { division: 'paving', id: pavingRow.row_id },
      { projectId: 'V9', row: { id: pavingRow.row_id, cost_code: pavingRow.cost_code, sub_code: 'Travel', job_class: pavingRow.job_class, quantity: pavingRow.quantity } },
      'pavingL1');
    now = await rowOn(R2.id, 'paving', 'V9');
    after = await listed();
    assert('a Paving-only level 1 (no Turf, no payroll) re-codes the paving row of a Turf worker\'s day: taken, and the 3 hours stay prevailing',
      r.statusCode === 200 && now.sub_code === 'Travel' && near(Number(after.get(R2.id).split_pw_hours), 3),
      [r.statusCode, r.body && (r.body.error || r.body.detail), now.sub_code, after.get(R2.id).split_pw_hours]);
  }

  console.log('\n[a cost row that lost its link still counts; another company\'s never does]');
  {
    await q(`UPDATE daily_tracking SET timesheet_entry_id = NULL WHERE company_code = $1 AND timesheet_entry_id = $2 AND project_id = 'PW1'`, [CO, H.id]);
    const lost = await q(`SELECT row_id FROM daily_tracking WHERE company_code = $1 AND timesheet_entry_id IS NULL AND row_id LIKE $2`, [CO, `ts${H.id}-%`]);
    // A row of another company carrying the same day's link and row id: entry
    // ids are counted across companies, so only the company check keeps it out.
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, labor_hours, timesheet_entry_id)
             VALUES ($1, 'PW1', 'SFB', 'turf', '2026-11-05', 4, $2), ($3, 'PW1', 'SFB', 'turf', '2026-11-05', 4, NULL)`,
      [`sfb-${D.id}-1`, D.id, `ts${D.id}-sfb-2`]);
    const now = await listed();
    const h = now.get(H.id), d = now.get(D.id);
    assert('the day whose Sample Field Job B row lost its link (as before the guard on put-back rows) still reads 4 prevailing',
      lost.length === 1 && near(split(h).pw, 4) && near(Number(h.split_pw_hours), 4)
        && Array.isArray(h.split_parts) && h.split_parts.some(p => p.job_id === 'PW1' && near(p.hours, 4)),
      { lost: lost.length, split: h.split_pw_hours, parts: h.split_parts });
    const m = (await digestRead()).get(H.id);
    assert('  and so does Mathis\'s payroll digest', near(split(m).pw, 4), m && m.split_pw_hours);
    assert('another company\'s rows naming the same day do not make it a split day (still 0 prevailing on its standard job)',
      d.split_pw_hours === undefined && near(split(d).pw, 0), d);
  }

  console.log('\n[the weekly overtime splits the same way]');
  {
    const week = weeklyOvertime([...page.values()].filter(e => e.work_date >= '2026-11-02' && e.work_date <= '2026-11-08'),
      { from: '2026-11-02', to: '2026-11-08' }).weeks[0];
    const byId = new Map(week.rows.map(r => [String(r.entry.id), r]));
    assert('each day\'s row in the week has the prevailing hours above (4, 5, 9, 0, 3)',
      near(byId.get(A.id).pwHours, 4) && near(byId.get(B.id).pwHours, 5) && near(byId.get(C.id).pwHours, 9)
      && near(byId.get(D.id).pwHours, 0) && near(byId.get(E.id).pwHours, 3),
      week.rows.map(r => [r.entry.id, r.pwHours]));
    // 50 hours: the last 10 (day E, all of it) are overtime, 3 of them prevailing.
    assert('  and the overtime on the day past the fortieth hour is split by its own parts (3 of 10 prevailing)',
      near(week.otHours, 10) && near(week.otPwHours, 3) && near(week.otStdHours, 7), week);
  }

  console.log('\n[un-approved, the day goes back to its own job]');
  {
    const un = await call('POST', { action: 'unapprove', id: A.id }, {}, OFFICE);
    assert('un-approve ran', un.statusCode === 200, un.body);
    const back = (await listed()).get(A.id);
    assert('no split figures once its cost rows are gone, and no prevailing hours on its standard job',
      back && back.split_pw_hours === undefined && near(split(back).pw, 0), back && { s: back.split_pw_hours, st: back.status });
  }

  console.log('\n[the Projects report posts each part however the split booked the drive]');
  {
    // Filed with no travel (the boxes are optional): 9 work hours.
    const noDrive = (date, jobId) => Object.assign(day(date, jobId), { travel_to_site_hours: '0', travel_to_shop_hours: '0' });
    const P1 = await approvedDay(noDrive('2026-11-23', 'STD1'), [work(4), work(4, TO_PW1), Object.assign(travel(1), { dest: TO_PW1 })]);
    const P2 = await approvedDay(day('2026-11-24', 'STD1'), [work(10, TO_PW1)]);
    const P3 = await approvedDay(noDrive('2026-11-25', 'STD1'),
      [work(5), work(3, TO_PW1), Object.assign(work(1, TO_PW1), { cost_code: '02-900', sub_code: 'Travel' })]);
    const now = await listed();
    const one = id => pageProjects([now.get(id)], '2026-11-23', '2026-11-29');
    let pr = one(P1.id);
    // The hour stamped Travel is work: the day filed no drive (owner, 2026-12-30).
    assert('filed with no travel, an hour booked to Sample Field Job B on a travel row: Job B 5 h, all of it work and prevailing; Job A the other 4',
      pr.by['Sample Field Job B'] && near(pr.by['Sample Field Job B'].totalHours, 5)
        && near(pr.by['Sample Field Job B'].travelHours, 0) && near(pr.by['Sample Field Job B'].pwHours, 5)
        && pr.by.STD1 && near(pr.by.STD1.totalHours, 4) && pr.m.splitDays === 1 && pr.m.wholeSplitDays === 0,
      pr.m.projects.map(x => [x.name, x.totalHours, x.pwHours, x.travelHours]));
    const p2 = now.get(P2.id);
    assert('the whole day (9 work, 1 travel) sent to Job B as 10 h of work: 9 prevailing, and its part carries 9, never more than the day',
      near(Number(p2.split_pw_hours), 9) && Array.isArray(p2.split_parts) && p2.split_parts.length === 1
        && near(p2.split_parts[0].hours, 10) && near(p2.split_parts[0].pw, 9), { pw: p2.split_pw_hours, parts: p2.split_parts });
    pr = one(P2.id);
    assert('  and Projects posts all 10 h to Job B (9 prevailing, 1 the drive), none to the job it was filed on',
      pr.m.projects.length === 1 && pr.by['Sample Field Job B'] && near(pr.by['Sample Field Job B'].totalHours, 10)
        && near(pr.by['Sample Field Job B'].pwHours, 9) && near(pr.by['Sample Field Job B'].travelHours, 1),
      pr.m.projects.map(x => [x.name, x.totalHours, x.pwHours, x.travelHours]));
    pr = one(P3.id);
    assert('filed with no travel, an hour on Job B coded Travel (not ticked): Job B 4 h, all 4 prevailing work; Job A 5',
      pr.by['Sample Field Job B'] && near(pr.by['Sample Field Job B'].totalHours, 4) && near(pr.by['Sample Field Job B'].pwHours, 4)
        && near(pr.by['Sample Field Job B'].travelHours, 0)
        && pr.by.STD1 && near(pr.by.STD1.totalHours, 5) && pr.m.splitDays === 1 && pr.m.wholeSplitDays === 0,
      pr.m.projects.map(x => [x.name, x.totalHours, x.pwHours, x.travelHours]));
  }

  console.log('\n[a payroll row that lost its link is a manual row to the job pages, as it always was]');
  {
    const L = await approvedDay(day('2026-11-19', 'STD1'), [work(5), work(4, TO_PW1), travel(1)]);
    await q(`UPDATE daily_tracking SET timesheet_entry_id = NULL WHERE company_code = $1 AND timesheet_entry_id = $2 AND project_id = 'PW1'`, [CO, L.id]);
    const [lost] = await q(`SELECT row_id, employee, cost_code, sub_code, job_class, labor_hours::float AS labor_hours, rate::float AS rate,
                                   field_type, date::text AS date
                              FROM daily_tracking WHERE company_code = $1 AND row_id LIKE $2 AND timesheet_entry_id IS NULL`, [CO, `ts${L.id}-%`]);
    assert('as approved: 4 prevailing, on the row that lost its link', lost && near(Number((await listed()).get(L.id).split_pw_hours), 4), lost);
    let r = await rowCall('PUT', { division: 'turf', id: lost.row_id }, { projectId: 'PW1', row: {
      id: lost.row_id, date: lost.date, employee: lost.employee, cost_code: lost.cost_code, sub_code: 'B', job_class: lost.job_class,
      labor_hours: '1', field_type: lost.field_type || '', rate: String(lost.rate), quantity: 0, equipment: '', equip_hours: 0 } }, 'turfL2');
    const [after] = await q(`SELECT sub_code, labor_hours::float AS labor_hours FROM daily_tracking WHERE row_id = $1`, [lost.row_id]);
    let e = (await listed()).get(L.id);
    assert('a Turf level 2 can correct its hours (1 h), as before this change, with no silent drop of what was saved',
      r.statusCode === 200 && !(r.body && r.body.partial) && after && after.sub_code === 'B' && near(after.labor_hours, 1),
      [r.statusCode, r.body, after]);
    assert('  and the day, its rows now short of it (7 of 10 h), reads by its own job: no split figures, no prevailing on its standard job',
      e.split_pw_hours === undefined && near(split(e).pw, 0), { split: e.split_pw_hours, pw: split(e).pw });
    r = await rowCall('DELETE', { division: 'turf', id: lost.row_id }, {}, 'turfL2');
    const still = await q(`SELECT 1 FROM daily_tracking WHERE row_id = $1`, [lost.row_id]);
    const tomb = await q(`SELECT reason FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = $2`, [CO, lost.row_id]);
    e = (await listed()).get(L.id);
    assert('  and can remove it, tombstoned, the day still read by its own job',
      r.statusCode === 200 && still.length === 0 && tomb.length === 1 && tomb[0].reason === 'deleted'
        && e.split_pw_hours === undefined && near(split(e).pw, 0),
      [r.statusCode, r.body && r.body.error, still.length, tomb, e.split_pw_hours]);
  }

  console.log('\n[a worker\'s login deleted: the cost rows of their days stay, as manual rows]');
  {
    const O = await approvedDay(day('2026-11-19', 'STD1'), [work(5), work(4, TO_PW1), travel(1)], WORKER_TWO);
    await q(`DELETE FROM users WHERE id = 7705`);
    const gone = await q(`SELECT 1 FROM timesheet_entries WHERE id = $1`, [O.id]);
    const rows = await q(`SELECT row_id, project_id, employee, cost_code, job_class, labor_hours::float AS labor_hours, rate::float AS rate,
                                 field_type, date::text AS date
                            FROM daily_tracking WHERE company_code = $1 AND row_id LIKE $2 AND timesheet_entry_id IS NULL ORDER BY row_id`,
      [CO, `ts${O.id}-%`]);
    const pwRow = rows.find(x => x.project_id === 'PW1');
    assert('the entry went with the login, and its cost rows stayed with no link (the schema: they become manual rows)',
      gone.length === 0 && rows.length === 3 && pwRow, rows.map(x => [x.project_id, x.labor_hours]));
    let r = await rowCall('PUT', { division: 'turf', id: pwRow.row_id }, { projectId: 'PW1', row: {
      id: pwRow.row_id, date: pwRow.date, employee: pwRow.employee, cost_code: pwRow.cost_code, sub_code: 'A', job_class: pwRow.job_class,
      labor_hours: '2', field_type: pwRow.field_type || '', rate: String(pwRow.rate), quantity: 0, equipment: '', equip_hours: 0 } }, 'turfL2');
    const [after] = await q(`SELECT labor_hours::float AS labor_hours FROM daily_tracking WHERE row_id = $1`, [pwRow.row_id]);
    assert('a Turf level 2 can correct one of them (2 h), not told to un-approve a day that is gone',
      r.statusCode === 200 && !(r.body && r.body.partial) && after && near(after.labor_hours, 2), [r.statusCode, r.body, after]);
    r = await rowCall('DELETE', { division: 'turf', id: pwRow.row_id }, {}, 'turfL2');
    const still = await q(`SELECT 1 FROM daily_tracking WHERE row_id = $1`, [pwRow.row_id]);
    const tomb = await q(`SELECT reason FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = $2`, [CO, pwRow.row_id]);
    assert('  and remove it, tombstoned', r.statusCode === 200 && still.length === 0 && tomb.length === 1 && tomb[0].reason === 'deleted',
      [r.statusCode, r.body && r.body.error, still.length, tomb]);
  }

  console.log('\n[a new approval sweeps a row left from an earlier one]');
  {
    const S = await approvedDay(day('2026-11-20', 'STD1'), [work(5), work(4, TO_PW1), travel(1)]);
    const un = await call('POST', { action: 'unapprove', id: S.id }, {}, OFFICE);
    // Put back as a job page did before the guard on put-back rows: payroll's
    // row id, no link.
    const leftId = `ts${S.id}-1700000000000-9-1`;
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, labor_hours, rate, timesheet_entry_id)
             VALUES ($1, 'PW1', $2, 'turf', '2026-11-20', 'Test Worker', 4, 40, NULL)`, [leftId, CO]);
    const re = await call('POST', { action: 'approve', id: S.id }, { split: [work(5), work(4, TO_PW1), travel(1)] }, OFFICE);
    const gone = await q(`SELECT 1 FROM daily_tracking WHERE row_id = $1`, [leftId]);
    const rows = await q(`SELECT labor_hours::float AS h FROM daily_tracking WHERE company_code = $1 AND (timesheet_entry_id = $2 OR row_id LIKE $3)`,
      [CO, S.id, `ts${S.id}-%`]);
    const e = (await listed()).get(S.id);
    assert('un-approved, a row with its id put back, approved again: the old row is gone and the day has its own 10 h of rows',
      un.statusCode === 200 && re.statusCode === 200 && gone.length === 0 && near(rows.reduce((t, x) => t + x.h, 0), 10),
      [un.statusCode, re.statusCode, re.body && re.body.error, gone.length, rows]);
    assert('  and 4 prevailing, not 8', near(Number(e.split_pw_hours), 4) && near(split(e).pw, 4), e.split_pw_hours);
    const tomb = await q(`SELECT reason FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = $2`, [CO, leftId]);
    assert('  tombstoned, so a job page still holding it cannot put it back', tomb.length === 1 && tomb[0].reason === 'reapproved', tomb);
  }

  console.log('\n[a split day whose rows are gone reads by its own job]');
  {
    // A prevailing-wage day with 3 h sent to Truck Tracking, its cost rows then
    // gone (an un-approve that stopped part way, a resplit whose rows did not
    // go back in): the record of where its hours went is still there.
    const U = await approvedDay(day('2026-11-26', 'PW1'), [work(6), work(3, TO_TRUCKS), travel(1)]);
    assert('as approved: 6 prevailing', near(Number((await listed()).get(U.id).split_pw_hours), 6));
    await q(`DELETE FROM daily_tracking WHERE company_code = $1 AND timesheet_entry_id = $2`, [CO, U.id]);
    const e = (await listed()).get(U.id);
    assert('its cost rows gone: no split figures, and its 9 work hours prevailing by its own job, not 0',
      e.split_pw_hours === undefined && near(split(e).pw, 9), { split: e.split_pw_hours, pw: split(e).pw });
    const m = (await digestRead()).get(U.id);
    assert('  and Mathis reads it the same', m.split_pw_hours === undefined && near(split(m).pw, 9), m && m.split_pw_hours);
  }

  console.log('\n[an off-site haul sent to another prevailing-wage job]');
  {
    // A prevailing-wage day of 9 work and 1 travel, no travel row: 6 h on its
    // own job, a 4 h off-site haul (the truck priced on it) sent to
    // prevailing-wage Sample Field Job E. By hand: 9 work less the 4 h haul.
    const haul = Object.assign(work(4, TO_PW2), { is_haul: true, haul_type: 'off_site', equipment: 'Sample Triaxle', equip_hours: 4 });
    const H4 = await approvedDay(day('2026-11-27', 'PW1'), [Object.assign(work(6), { is_haul: false }), haul], WORKER, { haul_type: 'off_site' });
    const W4 = await approvedDay(day('2026-11-30', 'PW1'),
      [Object.assign(work(6), { is_haul: false }), Object.assign(work(4), { is_haul: true, haul_type: 'off_site', equipment: 'Sample Triaxle', equip_hours: 4 })],
      WORKER, { haul_type: 'off_site' });
    const now = await listed();
    const e = now.get(H4.id), w = now.get(W4.id);
    const m = (await digestRead()).get(H4.id);
    assert('payroll: 5 prevailing and 4 off-site haul noted as moved (9 - 4), not 6 and 3',
      near(Number(e.split_pw_hours), 5) && near(Number(e.split_pw_haul_hours), 4) && near(split(e).pw, 5) && near(split(e).std, 5),
      { pw: e.split_pw_hours, haul: e.split_pw_haul_hours, split: split(e) });
    assert('  the same as the same rows left on its own job (5 prevailing, 5 standard)', w.split_pw_hours === undefined
      && near(split(w).pw, 5) && near(split(w).std, 5), split(w));
    const mt = payrollMetrics({ entries: [m], periodStart: '2026-11-01', periodEnd: '2026-11-30' }).totals;
    assert('  and Mathis says the same: 5 prevailing, 4 haul moved, 4 in the truck',
      near(mt.pwHours, 5) && near(mt.haulHours, 4) && near(mt.truckHours, 4), { pw: mt.pwHours, haul: mt.haulHours, truck: mt.truckHours });
    const pr = pageProjects([e], '2026-11-23', '2026-11-29');
    const own = pr.m.projects.find(x => x.key === 'turf :: PW1'), sent = pr.m.projects.find(x => x.key === 'turf :: PW2');
    assert('  Projects: Job E has the 4 h of truck time sent to it, none of it travel or prevailing; Job B its 5 prevailing, the drive, and no truck',
      own && sent && near(sent.totalHours, 4) && near(sent.truckHours, 4) && near(sent.travelHours, 0) && near(sent.pwHours, 0)
        && near(own.totalHours, 6) && near(own.pwHours, 5) && near(own.truckHours, 0) && near(own.travelHours, 1),
      pr.m.projects.map(x => [x.key, x.totalHours, x.pwHours, x.truckHours, x.travelHours]));
  }

  console.log('\n[a cost row with no labour on another job makes no split]');
  {
    // 9 work filed with no travel; 8 h on its own job and an hour stamped
    // Travel, and a machine on standard Sample Field Job A with no labour.
    const noDrive = (date, jobId) => Object.assign(day(date, jobId), { travel_to_site_hours: '0', travel_to_shop_hours: '0' });
    const machine = Object.assign(work(0, TO_STD1), { equipment: 'Sample Roller', equip_hours: 2 });
    const Z = await approvedDay(noDrive('2026-11-28', 'PW1'), [work(8), travel(1), machine]);
    const z = (await listed()).get(Z.id);
    const onA = await q(`SELECT labor_hours::float AS labor_hours, equip_hours::float AS equip_hours FROM daily_tracking
                          WHERE company_code = $1 AND timesheet_entry_id = $2 AND project_id = 'STD1'`, [CO, Z.id]);
    assert('the machine row went to Job A with no labour on it',
      onA.length === 1 && near(onA[0].labor_hours, 0) && near(onA[0].equip_hours, 2), onA);
    assert('  and the day is not split: its 9 work hours prevailing by its own job, as without that row (not 8)',
      z.split_pw_hours === undefined && z.split_parts === undefined && near(split(z).pw, 9),
      { split: z.split_pw_hours, parts: z.split_parts, pw: split(z).pw });
  }

  console.log('\n[the drive is the travel filed, not the rows stamped Travel (owner, 2026-12-30)]');
  {
    // Sample Field Job B (prevailing wage), 07:00-16:30 with lunch: 9 work.
    // Each day keeps 4 h of work and an hour stamped Travel on Job B and sends
    // the rest of its work to prevailing-wage Sample Field Job E; beside each,
    // the same day unsplit. By hand, every one of them is 9 prevailing: a day
    // nobody split reads its work hours whole by its own job, and split
    // between two prevailing-wage jobs it must read the same.
    const filed = (date, site, shop) => Object.assign(day(date, 'PW1'), { travel_to_site_hours: site, travel_to_shop_hours: shop });
    const CASES = [
      // [what, filed travel to site / to shop, hours sent to Job E, hours kept as work on Job B, prevailing on Job E's part]
      ['filed travel 0 (E9a)',              '0',   '0',   4,   4,   4],
      ['filed travel 0.5, smaller than the hour stamped Travel', '0.5', '0', 4.5, 4, 4.5],
      ['filed travel 1.5, larger than the hour stamped Travel',  '1',   '0.5', 5, 4.5, Math.round(5 * 9 / 9.5 * 100) / 100],
    ];
    // Dates no other part of this file files on.
    const DATES = ['2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15', '2026-11-21'];
    const made = [];
    for (const [what, site, shop, sent, kept, partPw] of CASES) {
      const S = await approvedDay(filed(DATES.shift(), site, shop), [work(kept), travel(1), work(sent, TO_PW2)]);
      const U = await approvedDay(filed(DATES.shift(), site, shop), [work(kept + sent), travel(1)]);
      made.push({ what, S, U, partPw, travel: Number(site) + Number(shop) });
    }
    const now = await listed();
    const mathisNow = await digestRead();
    for (const { what, S, U, partPw, travel: drive } of made) {
      const e = now.get(S.id), u = now.get(U.id), m = mathisNow.get(S.id), mu = mathisNow.get(U.id);
      assert(`${what}: payroll 9 prevailing, as the same day unsplit`,
        near(Number(e.split_pw_hours), 9) && near(split(e).pw, 9) && u.split_pw_hours === undefined && near(split(u).pw, 9),
        { split: e.split_pw_hours, pw: split(e), unsplit: split(u) });
      assert('  the approval\'s own answer says the same', near(Number(S.answer.split_pw_hours), 9), S.answer.split_pw_hours);
      assert('  Mathis\'s payroll digest says the same, split and unsplit', near(split(m).pw, 9) && near(split(mu).pw, 9), [split(m), split(mu)]);
      const pr = pageProjects([e, u], e.work_date, u.work_date);
      const pill = pr.api.prevailingWageHtml(e), pillU = pr.api.prevailingWageHtml(u);
      assert('  the Prevailing Wage pill: Yes, as unsplit (all of its work prevailing)',
        />Yes</.test(pill) && />Yes</.test(pillU) && !/>Part</.test(pill), [pill, pillU]);
      const base = pr.api.buildReportModel();
      assert('  the Hours Report: 18 prevailing over the two days, the drive standard',
        near(base.tot.pwHours, 18) && near(base.tot.stdHours, 2 * drive), { pw: base.tot.pwHours, std: base.tot.stdHours });
      const col = pwColumn(pr.api.reportDetailSheetXml(base), 2);
      assert('  the Excel export: 9 on each day', col && near(col[0], 9) && near(col[1], 9), col);
      // Job B is filed as "PW1" (day()); Job E is named by the split.
      const B = pr.m.projects.find(x => x.key === 'turf :: PW1'), E = pr.by['Sample Field Job E'];
      // Job E's hours that are not prevailing are the part of the drive booked
      // as work there (none unless the day filed more drive than was stamped).
      const eDrive = E ? E.totalHours - partPw : NaN;
      assert(`  Projects: Job E has what was sent, ${partPw} prevailing; Job B the rest, with the day's drive; 18 in all`,
        B && E && near(E.pwHours, partPw) && near(E.travelHours, eDrive) && near(B.pwHours, 18 - partPw) && near(B.travelHours, 2 * drive - eDrive)
          && near(B.pwHours + E.pwHours, 18) && near(B.totalHours + E.totalHours, 18 + 2 * drive) && pr.m.wholeSplitDays === 0,
        pr.m.projects.map(x => [x.name, x.totalHours, x.pwHours, x.travelHours]));
      const xml = pr.api.projectSummarySheetXml(pr.m);
      assert('  and the Projects workbook says the same',
        near(projectSheetPw(xml, 'Sample Field Job E'), partPw) && near(projectSheetPw(xml, 'PW1'), 18 - partPw),
        [projectSheetPw(xml, 'Sample Field Job E'), projectSheetPw(xml, 'PW1')]);
    }
  }

  console.log('\n[a Payroll tab of an older build is told to reload]');
  {
    const range = { scope: 'all', from: '2026-11-01', to: '2026-11-30' };
    const fromPayroll = { referer: 'https://app.example.test/payroll.html', 'user-agent': 'Sample Browser 1' };
    const warned = [];
    const was = console.warn;
    console.warn = (...a) => { warned.push(a.join(' ')); };
    let r;
    try { r = await call('GET', range, {}, OFFICE, fromPayroll); } finally { console.warn = was; }
    assert('a list read from payroll.html naming no build: 409, "out of date … Reload the page (F5)", no entries',
      r.statusCode === 409 && /out of date/.test(r.body.error) && /Reload the page \(F5\)/.test(r.body.error)
        && /Reload the page \(F5\)\./.test(r.body.detail) && r.body.reload === true && !r.body.entries,
      [r.statusCode, r.body]);
    assert('  logged once, naming the Payroll page\'s build and no job page\'s',
      warned.length === 1 && /^\[old-page\] refused a read of the time list — user testoffice \(SFA\), payroll build 0, browser Sample Browser 1$/.test(warned[0])
        && !/page build/.test(warned[0]), warned);
    r = await call('GET', range, {}, OFFICE, Object.assign({ 'x-fct-payroll-rev': '1' }, fromPayroll));
    assert('  the current page (build 1) reads it', r.statusCode === 200 && Array.isArray(r.body.entries), r.statusCode);
    r = await call('GET', range, {}, OFFICE, Object.assign({ 'x-fct-payroll-rev': '1, 1' }, fromPayroll));
    assert('  and with its build named twice ("1, 1", as a header sent twice arrives)', r.statusCode === 200 && Array.isArray(r.body.entries), r.statusCode);
    r = await call('GET', range, {}, OFFICE, Object.assign({ 'x-fct-payroll-rev': '0, 1' }, fromPayroll));
    assert('  but not with an older build among them ("0, 1")', r.statusCode === 409, r.statusCode);
    r = await call('GET', range, {}, OFFICE, { referer: 'https://app.example.test/timesheet.html' });
    assert('  another page reads it as before', r.statusCode === 200 && Array.isArray(r.body.entries), r.statusCode);
    // An old tab's refetch of the day it is about to approve (openSplitModalById):
    // one worker, one day. It drives no report or export, and refused it would
    // open the approve window on the copy the tab loaded.
    const one = await call('POST', {}, day('2026-11-22', 'STD1'), WORKER);
    const oneId = one.body && one.body.entry && one.body.entry.id;
    const sub = await call('POST', { action: 'submit', id: oneId }, {}, WORKER);
    assert('  (a day filed and submitted for it)', sub.statusCode === 200, [sub.statusCode, sub.body && sub.body.error]);
    r = await call('GET', { user_id: String(WORKER.userId), from: '2026-11-22', to: '2026-11-22' }, {}, OFFICE, fromPayroll);
    assert('  an old tab\'s refetch of one worker\'s day before Approve & Inject (?user_id) is answered: that day, submitted',
      r.statusCode === 200 && Array.isArray(r.body.entries) && r.body.entries.some(x => String(x.id) === String(oneId) && x.status === 'submitted'),
      [r.statusCode, r.body && (r.body.error || (r.body.entries || []).map(x => [x.id, x.status]))]);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  await client.end();
  process.exit(failed ? 1 : 0);
}

run().catch(async err => {
  console.error(err);
  try { await client.end(); } catch { /* closing */ }
  process.exit(1);
});
