#!/usr/bin/env node
'use strict';
/**
 * Kiewit Mansio through /api/timesheet-entries, over a real PostgreSQL.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-mansio-timesheet-sql.js
 *      (defaults to postgres://fct_test_user:test@localhost/fct_test)
 *
 * Set the database up first — auth-schema.sql THEN neon-schema.sql, the same
 * order scripts/run-schema.js uses.
 *
 * DESTRUCTIVE: truncates timesheet_entries, daily_tracking, timesheet_audit_log
 * and app_data. It refuses to run against a database whose name doesn't look
 * like a test database.
 *
 * Kiewit Mansio ('mansio') is built as Kiewit Pinetree ('kiewit') is: its own
 * job records (fct_mansio_project_<id>), its own lists (fct_mansio_lists), its
 * own division on daily_tracking. The injector resolves a division's lists and
 * job records through two maps, and a division missing from either one falls
 * back to TURF's — so a Mansio day would quietly post at turf's rates, with
 * turf's job classes, against turf's prevailing-wage flag for a job of the same
 * number, and nothing would look wrong until the job cost came out light.
 *
 * Every figure below is seeded differently in the turf, Pinetree and Mansio
 * lists, and job M100 exists in all three divisions with only the Mansio one on
 * prevailing wage, so each assertion can only pass when the value came from
 * Mansio's own records:
 *
 *   - a Mansio day is accepted at all (the old code answered 400),
 *   - its approval posts daily_tracking rows with division 'mansio', priced
 *     from fct_mansio_lists at the prevailing rate fct_mansio_project_M100 asks
 *     for, travel at the standard rate, machines at Mansio's price,
 *   - a turf day with one row sent to Mansio posts that row under Mansio,
 *     priced from Mansio, and leaves the rest on turf at turf's rates,
 *   - cost codes can be proposed (?action=precode) on a Mansio day, as on
 *     Pinetree's,
 *   - refresh-rates?division=mansio re-prices the Mansio rows from Mansio's
 *     list — the turf day's row sent to Mansio off Mansio's job, as its
 *     approval was — and leaves turf's alone,
 *   - Kiewit's operator rate (api/lib/operator-rate.js): his hours on the
 *     Excavator post at 75, not his own rate, and a refresh keeps them there;
 *     his hours in the pickup keep his own (prevailing) rate.
 */

const path   = require('path');
const Module = require('module');
const { Client } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';

// This truncates. Make it hard to point at something real by accident.
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  console.error('This script truncates tables. Point PG_TEST_URL at a scratch database.');
  process.exit(1);
}

const client = new Client({ connectionString: URL });

// neon-serverless' tagged template, backed by pg: same contract (a Promise of
// the row array), so the handler cannot tell the difference.
function makeSql(c) {
  return (strings, ...values) => {
    let text = '';
    strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    return c.query(text, values).then(r => r.rows);
  };
}

// The REAL api/lib/auth.js with only requireAuth replaced, so who may approve
// is decided by the permission code the server runs.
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

const handler = require(path.resolve(__dirname, '..', 'api', 'timesheet-entries.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const FIELD = { companyCode: 'FCT', userId: 7,  username: 'strickallen', divisionRoles: { timesheet: 'level1' } };
const ADMIN = { companyCode: 'FCT', userId: 42, username: 'office',      divisionRoles: { timesheet: 'level1', payroll: 'level3' } };

async function call(method, query, body, auth) {
  AUTH = auth;
  const res = {
    statusCode: 200, body: null,
    setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; },
  };
  await handler({ method, query: query || {}, body: body || {} }, res);
  return res;
}

const q = (t, v) => client.query(t, v);
const put = (key, value) => q(
  `INSERT INTO app_data (key, value) VALUES ($1, $2)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  [key, JSON.stringify(value)]);

// One man on all three rosters, at three different sets of figures.
const lists = (jobClass, standard, prevailing, excavator, pickup) => ({
  employees: [{ name: 'Allen Strick', job_class: jobClass, non_prevailing_rate: standard, prevailing_rate: prevailing }],
  equipment: [{ name: 'Excavator', unit_cost: excavator }, { name: 'Pickup Truck', unit_cost: pickup }],
});

async function seed() {
  await q(`TRUNCATE daily_tracking, timesheet_entries, timesheet_audit_log, app_data RESTART IDENTITY CASCADE`);
  await q(`DELETE FROM users WHERE id IN (7, 42)`);
  await q(`INSERT INTO companies (code, name) VALUES ('FCT','Force Corp') ON CONFLICT (code) DO NOTHING`);
  await q(`INSERT INTO users (id, company_code, username, password_hash, role)
           VALUES (7,'FCT','strickallen','x','level1'), (42,'FCT','office','x','admin')`);

  await put('FCT:fct_lists',        lists('Turf Laborer',      22, 31, 11,  9));
  await put('FCT:fct_kiewit_lists', lists('Pinetree Operator', 39, 63, 55, 12));
  await put('FCT:fct_mansio_lists', lists('Mansio Operator',   41, 67, 75, 14));

  // Job M100 in all three divisions; only Mansio's is prevailing wage.
  await put('FCT:fct_mansio_project_M100', { name: 'Mansio Plant', prevailing_wage: true });
  await put('FCT:fct_mansio_projects_index', ['M100']);
  await put('FCT:fct_kiewit_project_M100', { name: 'Pinetree twin', prevailing_wage: false });
  await put('FCT:fct_project_M100',        { name: 'Turf twin',     prevailing_wage: false });
  // A turf job of its own for the routed day.
  await put('FCT:fct_project_T7',          { name: 'Hempfield Fields', prevailing_wage: false });
}

// 07:00–16:30 is 9.5 gross; the lunch answer takes 30 minutes off, so the
// server lands on 9.00 work + 1.00 travel = 10 hours to split.
const MANSIO_DAY = {
  entry_type: 'daily', work_date: '2026-07-29', division: 'mansio',
  job_id: 'M100', job_label: 'Mansio Plant',
  start_time: '07:00', end_time: '16:30', lunch_break: true, operated_equipment: true,
  travel_to_site_hours: '0.5', travel_to_shop_hours: '0.5',
  supervisor_id: 3, supervisor_name: 'Steve Travis', notes: '',
};
const TURF_DAY = Object.assign({}, MANSIO_DAY, {
  work_date: '2026-07-30', division: 'turf', job_id: 'T7', job_label: 'Hempfield Fields',
});

const rowsOf = async id => (await q(
  `SELECT * FROM daily_tracking WHERE timesheet_entry_id = $1 ORDER BY row_id`, [id])).rows;

async function run() {
  await client.connect();
  await seed();

  // ── A Kiewit Mansio day, end to end ──────────────────────────────────────
  console.log('\n[a Kiewit Mansio day: create → submit]');
  const created = await call('POST', {}, MANSIO_DAY, FIELD);
  assert('a Mansio day is accepted', created.statusCode === 200 && created.body && created.body.ok,
    `${created.statusCode} ${JSON.stringify(created.body)}`);
  const id = created.body && created.body.entry && created.body.entry.id;
  assert('filed under mansio', created.body && created.body.entry && created.body.entry.division === 'mansio',
    JSON.stringify(created.body && created.body.entry && created.body.entry.division));
  const sub = id ? await call('POST', { action: 'submit', id }, {}, FIELD) : { statusCode: 0, body: null };
  assert('submitted', sub.statusCode === 200 && sub.body.entry.status === 'submitted', JSON.stringify(sub.body));

  console.log('\n[cost codes can be proposed on a Mansio day, as on Pinetree\'s]');
  // 5 hours on the Excavator (Kiewit's operator rate), 4 in the pickup (his
  // own rate), 1 hour of travel.
  const codes = [
    { cost_code: '31-200', sub_code: 'Excavation', quantity: 300, equipment: 'Excavator',    labor_hours: 5, equip_hours: 5, is_travel: false },
    { cost_code: '31-100', sub_code: 'Grading',    quantity: 0,   equipment: 'Pickup Truck', labor_hours: 4, equip_hours: 4, is_travel: false },
    { cost_code: '01-900', sub_code: 'Travel',     quantity: 0,   equipment: 'Pickup Truck', labor_hours: 1, equip_hours: 1, is_travel: true  },
  ];
  const coded = id ? await call('POST', { action: 'precode', id }, { split: codes }, ADMIN) : { statusCode: 0, body: null };
  assert('the coding is taken, not refused as a non-coded division',
    coded.statusCode === 200, `${coded.statusCode} ${JSON.stringify(coded.body)}`);

  console.log('\n[approve → priced from Kiewit Mansio\'s own records]');
  const appr = id ? await call('POST', { action: 'approve', id }, { split: codes }, ADMIN) : { statusCode: 0, body: null };
  assert('approved', appr.statusCode === 200 && appr.body.entry && appr.body.entry.status === 'approved',
    `${appr.statusCode} ${JSON.stringify(appr.body)}`);

  const rows = id ? await rowsOf(id) : [];
  assert('three cost rows injected', rows.length === 3, String(rows.length));
  assert('every row is booked to mansio — none to turf or Pinetree',
    rows.length > 0 && rows.every(r => r.division === 'mansio'), JSON.stringify(rows.map(r => r.division)));
  const op   = rows.find(r => r.field_type === null && r.equipment === 'Excavator');
  const work = rows.find(r => r.field_type === null && r.equipment === 'Pickup Truck');
  const trav = rows.find(r => r.field_type === 'Travel');
  assert('project_id is the Mansio job',  work && work.project_id === 'M100', work && work.project_id);
  assert('the roster name replaces the login', work && work.employee === 'Allen Strick', work && work.employee);
  assert('the job class is Mansio\'s (not turf\'s "Turf Laborer" or Pinetree\'s)',
    work && work.job_class === 'Mansio Operator', work && work.job_class);
  assert('work in the pickup is paid Mansio\'s PREVAILING rate — fct_mansio_project_M100 is prevailing wage, '
    + 'its turf and Pinetree namesakes are not',
    work && Number(work.rate) === 67, work && String(work.rate));
  assert('his hours on the Excavator: Kiewit\'s operator rate, 75, not his own 67',
    op && Number(op.rate) === 75 && Number(op.labor_hours) === 5, op && `${op.rate} × ${op.labor_hours}`);
  assert('the machine is priced from Mansio\'s list (75, not turf\'s 11 or Pinetree\'s 55)',
    op && Number(op.equip_unit_cost) === 75, op && String(op.equip_unit_cost));
  assert('the travel leg is tagged Travel', !!trav, 'no Travel row');
  assert('travel is paid Mansio\'s standard rate', trav && Number(trav.rate) === 41, trav && String(trav.rate));
  assert('the pickup is priced from Mansio\'s list', trav && Number(trav.equip_unit_cost) === 14,
    trav && String(trav.equip_unit_cost));

  // ── A turf day with one row sent to Kiewit Mansio ────────────────────────
  console.log('\n[a turf day with one row sent to Kiewit Mansio]');
  const turfCreated = await call('POST', {}, TURF_DAY, FIELD);
  const turfId = turfCreated.body && turfCreated.body.entry && turfCreated.body.entry.id;
  assert('the turf day is filed', !!turfId, JSON.stringify(turfCreated.body));
  if (turfId) await call('POST', { action: 'submit', id: turfId }, {}, FIELD);
  const routed = turfId ? await call('POST', { action: 'approve', id: turfId }, {
    split: [
      { cost_code: '02-100', sub_code: 'A',          quantity: 0, equipment: '',          labor_hours: 4, equip_hours: 0, is_travel: false },
      // In the pickup: his own rate, not Kiewit's operator rate.
      { cost_code: '31-200', sub_code: 'Excavation', quantity: 0, equipment: 'Pickup Truck', labor_hours: 5, equip_hours: 5, is_travel: false,
        dest: { division: 'mansio', job_id: 'M100', job_label: 'Mansio Plant' } },
      { cost_code: '02-900', sub_code: '',           quantity: 0, equipment: '',          labor_hours: 1, equip_hours: 0, is_travel: true },
    ],
  }, ADMIN) : { statusCode: 0, body: null };
  assert('Kiewit Mansio is a destination the split accepts',
    routed.statusCode === 200 && routed.body.entry && routed.body.entry.status === 'approved',
    `${routed.statusCode} ${JSON.stringify(routed.body)}`);

  const turfRows = turfId ? await rowsOf(turfId) : [];
  const sent  = turfRows.filter(r => r.division === 'mansio');
  const stays = turfRows.filter(r => r.division === 'turf');
  assert('three rows: one on Mansio, two staying on turf', sent.length === 1 && stays.length === 2,
    JSON.stringify(turfRows.map(r => r.division)));
  const s = sent[0];
  assert('the sent row books to the Mansio job', s && s.project_id === 'M100', s && s.project_id);
  assert('priced at Mansio\'s prevailing rate off Mansio\'s job record', s && Number(s.rate) === 67, s && String(s.rate));
  assert('with Mansio\'s job class', s && s.job_class === 'Mansio Operator', s && s.job_class);
  assert('and Mansio\'s price for the pickup (14, not turf\'s 9 or Pinetree\'s 12)', s && Number(s.equip_unit_cost) === 14, s && String(s.equip_unit_cost));
  assert('the rows that stay are turf\'s, on the turf job, at turf\'s standard rate',
    stays.length === 2 && stays.every(r => r.project_id === 'T7' && Number(r.rate) === 22 && r.job_class === 'Turf Laborer'),
    JSON.stringify(stays.map(r => [r.project_id, r.rate, r.job_class])));

  // ── refresh-rates?division=mansio ────────────────────────────────────────
  console.log('\n[refresh-rates?division=mansio re-prices from Mansio\'s list, and only Mansio]');
  await put('FCT:fct_mansio_lists', lists('Mansio Operator', 44, 72, 75, 14));
  await put('FCT:fct_lists',        lists('Turf Laborer',    25, 33, 11,  9));
  // The Mansio day first; the turf day's row sent to Mansio is checked below,
  // under the wider range.
  const refreshed = await call('POST',
    { action: 'refresh-rates', division: 'mansio', from: '2026-07-29', to: '2026-07-29' }, {}, ADMIN);
  assert('refresh ran', refreshed.statusCode === 200 && refreshed.body.ok, JSON.stringify(refreshed.body));
  assert('nothing on the Mansio day failed to resolve',
    refreshed.body && Array.isArray(refreshed.body.unresolved) && refreshed.body.unresolved.length === 0,
    JSON.stringify(refreshed.body && refreshed.body.unresolved));
  const after = id ? await rowsOf(id) : [];
  const w2 = after.find(r => r.field_type === null && r.equipment === 'Pickup Truck');
  const o2 = after.find(r => r.field_type === null && r.equipment === 'Excavator');
  const t2 = after.find(r => r.field_type === 'Travel');
  assert('work in the pickup re-prices to Mansio\'s new prevailing rate', w2 && Number(w2.rate) === 72, w2 && String(w2.rate));
  assert('his hours on the Excavator stay at Kiewit\'s operator rate, 75', o2 && Number(o2.rate) === 75, o2 && String(o2.rate));
  assert('travel re-prices to Mansio\'s new standard rate', t2 && Number(t2.rate) === 44, t2 && String(t2.rate));

  const wide = await call('POST',
    { action: 'refresh-rates', division: 'mansio', from: '2026-07-29', to: '2026-07-30' }, {}, ADMIN);
  assert('a wider Mansio refresh runs', wide.statusCode === 200 && wide.body.ok, JSON.stringify(wide.body));
  const turfAfter = (turfId ? await rowsOf(turfId) : []).filter(r => r.division === 'turf');
  assert('turf\'s rows keep turf\'s old rate — ?division=mansio did not reach them',
    turfAfter.length === 2 && turfAfter.every(r => Number(r.rate) === 22),
    JSON.stringify(turfAfter.map(r => r.rate)));
  // Priced off the job it was sent to, as its approval was: Mansio's M100 is
  // prevailing wage. Read off the turf day's own job instead, it looked for a
  // Mansio job T7, found none, and fell to Mansio's standard rate (44).
  const sentAfter = (turfId ? await rowsOf(turfId) : []).find(r => r.division === 'mansio');
  assert('the turf day\'s row sent to Mansio re-prices to Mansio\'s new PREVAILING rate, off M100',
    sentAfter && Number(sentAfter.rate) === 72, sentAfter && String(sentAfter.rate));

  console.log(`\n${passed} passed, ${failed} failed`);
  await client.end();
  process.exit(failed ? 1 : 0);
}

run().catch(async err => {
  console.error(err);
  try { await client.end(); } catch (_) { /* already closed */ }
  process.exit(1);
});
