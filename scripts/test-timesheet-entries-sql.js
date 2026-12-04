#!/usr/bin/env node
'use strict';
/**
 * SQL-level integration test for /api/timesheet-entries.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-timesheet-entries-sql.js
 *      (defaults to postgres://fct_test_user:test@localhost/fct_test)
 *
 * Set the database up first — auth-schema.sql THEN neon-schema.sql, the same
 * order scripts/run-schema.js uses.
 *
 * DESTRUCTIVE: truncates timesheet_entries, daily_tracking, timesheet_audit_log
 * and app_data. It refuses to run against a database whose name doesn't look
 * like a test database.
 *
 * The mocked suites (test-timesheet-entries.js, test-injection-autofill.js)
 * assert what the handler intends to send. This one drives the real handler
 * against a real PostgreSQL and asserts what the database does with it:
 *
 *   - the whole life cycle: create → submit → approve → un-approve → delete
 *   - hours and travel computed server-side, and the DATE surviving the round
 *     trip out to Postgres and back
 *   - the injected daily_tracking rows carrying the roster name, job class,
 *     rate and equipment price the cost tab reads
 *   - a split whose hours don't add up leaving nothing behind
 *   - un-approve and delete sweeping every injected row
 *   - list scoping — own rows by default, ?scope=all for the review grid
 *   - the duplicate gate on submit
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

// The REAL api/lib/auth.js, with only requireAuth replaced: it reads the
// caller's account from the database, and here the caller is whichever payload
// a step hands to call(). Everything that decides what that caller may do —
// hasDivisionAccess, payrollAccess (canApprove, the gate on every money path),
// accessFromRow, PAYROLL_CODER_LEVEL — is the code the server runs, so the
// scoping and approval assertions below test the permission checks that exist.
//
// The payloads give their grants the way a signed-in account carries them:
// divisionRoles.payroll 'level3' approves, 'level2' is a coder who may not.
// A hand-written copy of payrollAccess here once read a payrollAdmin flag no
// real payload carries, and every approval in this suite answered 403.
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

async function seed() {
  const q = (t, v) => client.query(t, v);
  await q(`TRUNCATE daily_tracking, timesheet_entries, timesheet_audit_log, app_data RESTART IDENTITY CASCADE`);
  await q(`DELETE FROM users WHERE id IN (7, 42)`);
  await q(`INSERT INTO companies (code, name) VALUES ('FCT','Force Corp') ON CONFLICT (code) DO NOTHING`);
  await q(`INSERT INTO users (id, company_code, username, password_hash, role)
           VALUES (7,'FCT','strickallen','x','level1'), (42,'FCT','office','x','admin')`);
  // What the injector reads for rate, job class and machine price.
  await q(`INSERT INTO app_data (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    ['FCT:fct_paving_lists', JSON.stringify({
      employees: [{ name: 'Allen Strick', job_class: 'Operator', non_prevailing_rate: 34.5, prevailing_rate: 61 }],
      equipment: [{ name: 'Roller', unit_cost: 22.5 }, { name: 'Pickup Truck', unit_cost: 12 }],
    })]);
  await q(`INSERT INTO app_data (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    ['FCT:fct_paving_project_26019', JSON.stringify({ name: 'Punxsy Storage Lot', prevailing_wage: false })]);
}

// 07:00–16:30 is 9.5 gross; the lunch answer takes 30 minutes off, so the
// server should land on 9.00 work + 1.00 travel.
const DAY = {
  entry_type: 'daily', work_date: '2026-07-29', division: 'paving',
  job_id: '26019', job_label: 'Punxsy Storage Lot',
  start_time: '07:00', end_time: '16:30', lunch_break: true, operated_equipment: true,
  travel_to_site_hours: '0.5', travel_to_shop_hours: '0.5',
  supervisor_id: 3, supervisor_name: 'Steve Travis', notes: '',
};

async function run() {
  await client.connect();
  await seed();

  console.log('\n[create]');
  const created = await call('POST', {}, DAY, FIELD);
  assert('draft created', created.statusCode === 200 && created.body.ok, JSON.stringify(created.body));
  const id = created.body.entry.id;
  assert('hours computed server-side (9.5 gross − 0.5 lunch)', created.body.entry.computed_hours === 9,
    String(created.body.entry.computed_hours));
  assert('travel legs summed', created.body.entry.travel_hours === 1, String(created.body.entry.travel_hours));
  // The DATE goes out to Postgres and comes back as a driver Date object. It
  // must land on the day the worker typed, wherever the process is running.
  assert('work_date survives the round-trip', created.body.entry.work_date === '2026-07-29',
    created.body.entry.work_date);

  console.log('\n[submit + duplicate gate]');
  const sub = await call('POST', { action: 'submit', id }, {}, FIELD);
  assert('submitted', sub.statusCode === 200 && sub.body.entry.status === 'submitted', JSON.stringify(sub.body));

  const dup = await call('POST', {}, DAY, FIELD);
  const dupSub = await call('POST', { action: 'submit', id: dup.body.entry.id }, {}, FIELD);
  assert('an identical second submit is refused', dupSub.statusCode === 409, JSON.stringify(dupSub.body));
  assert('naming the row that already covers the day', dupSub.body.duplicate_of === String(id),
    JSON.stringify(dupSub.body));

  const shifted = await call('POST', {}, Object.assign({}, DAY, { start_time: '17:00', end_time: '21:00' }), FIELD);
  const shiftedSub = await call('POST', { action: 'submit', id: shifted.body.entry.id }, {}, FIELD);
  assert('a split shift on the same day still goes through', shiftedSub.statusCode === 200,
    JSON.stringify(shiftedSub.body));
  await call('DELETE', { id: shifted.body.entry.id }, {}, ADMIN);
  await call('DELETE', { id: dup.body.entry.id }, {}, FIELD);

  console.log('\n[approve → injected cost rows]');
  const appr = await call('POST', { action: 'approve', id }, {
    split: [
      { cost_code: '02-100', sub_code: 'A', quantity: 120, equipment: 'Roller',       labor_hours: 9, equip_hours: 8, is_travel: false },
      { cost_code: '02-900', sub_code: '',  quantity: 0,   equipment: 'Pickup Truck', labor_hours: 1, equip_hours: 1, is_travel: true  },
    ],
  }, ADMIN);
  assert('approved', appr.statusCode === 200 && appr.body.entry.status === 'approved', JSON.stringify(appr.body));

  const rows = (await client.query(
    `SELECT * FROM daily_tracking WHERE timesheet_entry_id = $1`, [id])).rows;
  assert('two cost rows injected', rows.length === 2, String(rows.length));
  const work = rows.find(r => r.field_type === null);
  const trav = rows.find(r => r.field_type === 'Travel');
  assert('the cost row lands on the entry\'s date',
    !!work && work.date.getFullYear() === 2026 && work.date.getMonth() === 6 && work.date.getDate() === 29,
    work && String(work.date));
  assert('the roster name replaces the login', work && work.employee === 'Allen Strick', work && work.employee);
  assert('the job class comes across',         work && work.job_class === 'Operator', work && work.job_class);
  assert('the non-prevailing rate is used',    work && Number(work.rate) === 34.5, work && String(work.rate));
  assert('the machine price resolved',         work && Number(work.equip_unit_cost) === 22.5, work && String(work.equip_unit_cost));
  assert('labor hours match the split',        work && Number(work.labor_hours) === 9, work && String(work.labor_hours));
  assert('quantity carried',                   work && Number(work.quantity) === 120, work && String(work.quantity));
  assert('project_id is the job',              work && work.project_id === '26019', work && work.project_id);
  assert('division carried',                   work && work.division === 'paving', work && work.division);
  assert('the travel leg is tagged Travel',    !!trav, 'no Travel row');
  assert('travel books to its own cost code',  trav && trav.cost_code === '02-900', trav && trav.cost_code);

  console.log('\n[a split that does not add up leaves nothing behind]');
  const other = await call('POST', {}, Object.assign({}, DAY, { work_date: '2026-07-30' }), FIELD);
  const otherId = other.body.entry.id;
  await call('POST', { action: 'submit', id: otherId }, {}, FIELD);
  const bad = await call('POST', { action: 'approve', id: otherId }, {
    split: [{ cost_code: '02-100', sub_code: '', quantity: 0, equipment: '', labor_hours: 5, equip_hours: 0, is_travel: false }],
  }, ADMIN);
  assert('hours that do not add up are rejected', bad.statusCode === 400, JSON.stringify(bad.body));
  const still = (await client.query(`SELECT status FROM timesheet_entries WHERE id = $1`, [otherId])).rows[0];
  assert('the entry stays submitted', still.status === 'submitted', still.status);
  const none = (await client.query(`SELECT count(*)::int c FROM daily_tracking WHERE timesheet_entry_id = $1`, [otherId])).rows[0];
  assert('with nothing injected', none.c === 0, String(none.c));

  console.log('\n[un-approve sweeps the cost rows]');
  const un = await call('POST', { action: 'unapprove', id }, {}, ADMIN);
  assert('un-approved', un.statusCode === 200, JSON.stringify(un.body));
  const swept = (await client.query(`SELECT count(*)::int c FROM daily_tracking WHERE row_id LIKE $1`, [`ts${id}-%`])).rows[0];
  assert('every injected row is gone', swept.c === 0, String(swept.c));

  console.log('\n[?action=split returns a split, not the entry list]');
  await call('POST', { action: 'approve', id }, {
    split: [{ cost_code: '02-100', sub_code: 'A', quantity: 0, equipment: '', labor_hours: 10, equip_hours: 0, is_travel: false }],
  }, ADMIN);
  const split = await call('GET', { action: 'split', id }, {}, ADMIN);
  assert('the split comes back', Array.isArray(split.body.split) && split.body.split.length === 1,
    JSON.stringify(split.body).slice(0, 120));
  assert('with its cost code', split.body.split && split.body.split[0].cost_code === '02-100',
    JSON.stringify(split.body.split));

  console.log('\n[list scoping]');
  const mine  = await call('GET', { status: 'submitted_approved' }, {}, FIELD);
  const admin = await call('GET', { status: 'submitted_approved' }, {}, ADMIN);
  const all   = await call('GET', { status: 'submitted_approved', scope: 'all' }, {}, ADMIN);
  assert('the field user sees their own rows', mine.body.entries.length >= 1);
  assert('and only their own', mine.body.entries.every(e => e.user_id === 7));
  assert('the admin\'s own timesheet view is empty — they filed nothing',
    admin.body.entries.length === 0, String(admin.body.entries.length));
  assert('scope=all is what widens it', all.body.entries.length === mine.body.entries.length);

  console.log('\n[delete takes the cost rows with it]');
  const del = await call('DELETE', { id }, {}, ADMIN);
  assert('deleted', del.statusCode === 200, JSON.stringify(del.body));
  assert('reporting what it removed', del.body.removed_split_rows === 1, String(del.body.removed_split_rows));
  const orphans = (await client.query(`SELECT count(*)::int c FROM daily_tracking WHERE row_id LIKE $1`, [`ts${id}-%`])).rows[0];
  assert('no orphaned cost rows left behind', orphans.c === 0, String(orphans.c));

  console.log('\n[audit trail]');
  const events = (await client.query(
    `SELECT action, changes FROM timesheet_audit_log WHERE entry_id = $1 ORDER BY id`, [id])).rows;
  const actions = events.map(e => e.action);
  assert('every state change is logged',
    ['INSERT', 'SUBMIT', 'APPROVE', 'ADMIN_EDIT', 'DELETE'].every(a => actions.includes(a)), actions.join(','));
  // An un-approve is logged ADMIN_EDIT (the table's CHECK has no UNAPPROVE),
  // so the changes payload is the only thing separating it from payroll
  // correcting an entry — payroll.html's audit table reads it for that reason.
  const unapproveEv = events.find(e => e.changes && e.changes.unapprove);
  assert('the un-approve is marked as one in its changes payload', !!unapproveEv,
    JSON.stringify(events.map(e => e.changes)));
  assert('and records the cost rows it pulled back out',
    unapproveEv && unapproveEv.changes.removed_split_rows === 2,
    unapproveEv && JSON.stringify(unapproveEv.changes));

  await haulFieldsSurviveAnEdit();
  await theUnitIsOnlyWrittenOnceTheRowExists();
  await eesFieldsSurviveAnEdit();
  await eesRowIsEditableWithoutUnapproving();
  await theMachinesNamedSurviveTheRoundTrip();

  console.log(`\n${passed} passed, ${failed} failed`);
  await client.end();
  process.exit(failed ? 1 : 0);
}

// The machines an entry says it ran and the hours on each, out to Postgres and
// back.
//
// The column is JSONB holding an array of { name, hours }, so unlike every
// other field on this row there is a serialization in the middle of it — which
// is exactly the kind of thing the mocked suites cannot see. It carries the two
// rules the field lives by as well: it is tied to the Yes/No answer beside it
// (a day that says it ran no equipment can never name any), and payroll's Edit
// Entry modal sends no such key, so an absent one has to keep what is stored
// the way haul_type and the EES columns do.
async function theMachinesNamedSurviveTheRoundTrip() {
  console.log('\n[the machines named survive the round trip]');
  const RAN = {
    entry_type: 'daily', work_date: '2026-08-20', division: 'paving',
    job_id: '26019', job_label: 'Punxsy Storage Lot',
    start_time: '07:00', end_time: '15:30', lunch_break: false,
    operated_equipment: true,
    equipment_used: [{ name: 'Roller', hours: 7 }, { name: 'Pickup Truck', hours: 1.5 }],
    supervisor_id: 3, supervisor_name: 'Steve Travis', notes: '',
  };
  const made = await call('POST', {}, RAN, FIELD);
  const rid  = made.body.entry.id;
  assert('a day naming two machines is created', made.statusCode === 200, JSON.stringify(made.body));
  assert('  and both come back with their hours, in the order he named them',
    JSON.stringify(made.body.entry.equipment_used)
      === JSON.stringify([{ name: 'Roller', hours: 7 }, { name: 'Pickup Truck', hours: 1.5 }]),
    JSON.stringify(made.body.entry.equipment_used));
  const stored = (await client.query(
    `SELECT equipment_used FROM timesheet_entries WHERE id=$1`, [rid])).rows[0];
  assert('  stored as a JSON array of objects, not as a string of one',
    Array.isArray(stored.equipment_used) && stored.equipment_used.length === 2
      && stored.equipment_used[0].name === 'Roller' && Number(stored.equipment_used[0].hours) === 7,
    JSON.stringify(stored.equipment_used));

  // Payroll edits a day once it has been handed in: the PUT lets payroll touch
  // a submitted or approved entry, never somebody's draft. Without the submit
  // every edit below was refused, and the first check passed only because
  // nothing had changed.
  const handedIn = await call('POST', { action: 'submit', id: rid }, {}, FIELD);
  assert('  the day is submitted for payroll', handedIn.statusCode === 200, JSON.stringify(handedIn.body));

  // Payroll's Edit Entry modal: it edits the day and sends no equipment_used.
  const edited = await call('PUT', { id: rid }, {
    entry_type: 'daily', work_date: '2026-08-20', division: 'paving',
    job_id: '26019', job_label: 'Punxsy Storage Lot',
    start_time: '06:30', end_time: '15:30',
    lunch_break: false, operated_equipment: true,
    supervisor_id: 3, supervisor_name: 'Steve Travis', notes: '',
  }, ADMIN);
  assert('payroll\'s edit goes through', edited.statusCode === 200, JSON.stringify(edited.body));
  const kept = (await client.query(
    `SELECT start_time, equipment_used FROM timesheet_entries WHERE id=$1`, [rid])).rows[0];
  assert('an edit that never mentions them keeps them, hours and all',
    Array.isArray(kept.equipment_used) && kept.equipment_used.length === 2
      && Number(kept.equipment_used[1].hours) === 1.5,
    JSON.stringify(kept.equipment_used));
  assert('  while the edit it DID ask about landed', String(kept.start_time).startsWith('06:30'),
    String(kept.start_time));

  // Answering No takes them with it — a row claiming no equipment while naming
  // an excavator is a row nobody can price.
  const turnedOff = await call('PUT', { id: rid }, Object.assign({}, RAN, {
    operated_equipment: false, equipment_used: undefined,
  }), ADMIN);
  assert('  (the No goes through)', turnedOff.statusCode === 200, JSON.stringify(turnedOff.body));
  const off = (await client.query(
    `SELECT operated_equipment, equipment_used FROM timesheet_entries WHERE id=$1`, [rid])).rows[0];
  assert('turning the answer off clears the machines',
    off.operated_equipment === false && off.equipment_used == null, JSON.stringify(off));

  // Present still wins — this is how the operator's own form clears a mistake.
  const named = await call('PUT', { id: rid }, Object.assign({}, RAN, {
    equipment_used: [{ name: 'Excavator', hours: 8 }],
  }), ADMIN);
  const emptied = await call('PUT', { id: rid }, Object.assign({}, RAN, { equipment_used: [] }), ADMIN);
  assert('  (both edits go through)', named.statusCode === 200 && emptied.statusCode === 200,
    JSON.stringify([named.body, emptied.body]));
  const blanked = (await client.query(
    `SELECT equipment_used FROM timesheet_entries WHERE id=$1`, [rid])).rows[0];
  assert('sending an empty list still clears them',
    blanked.equipment_used == null, JSON.stringify(blanked));

  // And the normalizer's rules hold over the wire, not just in a unit test.
  const messy = await call('PUT', { id: rid }, Object.assign({}, RAN, {
    equipment_used: [
      { name: '  Roller  ', hours: 4 }, { name: 'roller', hours: 2.5 },
      { name: '', hours: 3 }, { name: 'Excavator', hours: null },
    ],
  }), ADMIN);
  assert('  (the untidy list goes through)', messy.statusCode === 200, JSON.stringify(messy.body));
  const tidied = (await client.query(
    `SELECT equipment_used FROM timesheet_entries WHERE id=$1`, [rid])).rows[0];
  assert('blanks drop, one machine named twice stays one, and its hours add up',
    JSON.stringify(tidied.equipment_used)
      === JSON.stringify([{ name: 'Roller', hours: 6.5 }, { name: 'Excavator', hours: null }]),
    JSON.stringify(tidied.equipment_used));

  await call('DELETE', { id: rid }, {}, ADMIN);
}

// A haul carries two fields no other division has — the truck unit and the haul
// description — and payroll's entry-edit form has inputs for neither: it edits
// the day (hours, job, supervisor), not the haul. It therefore PUTs a body with
// both keys missing, which used to normalize to null and silently wipe them, so
// correcting a start time threw away the driver's unit and description along
// with the unit payroll had typed at approval. Absent means keep; present still
// wins, blank included, so the driver's own form can still clear a field.
async function haulFieldsSurviveAnEdit() {
  console.log('\n[a payroll edit keeps the haul fields it does not ask about]');
  const HAUL = {
    entry_type: 'daily', work_date: '2026-08-13', division: 'dust',
    job_id: 'CNX', job_label: 'CNX',
    start_time: '06:30', end_time: '15:30', lunch_break: false,
    supervisor_id: 3, supervisor_name: 'Steve Travis', notes: '',
    truck_unit: '', truck_description: 'stone to the pad',
  };
  const made = await call('POST', {}, HAUL, FIELD);
  const hid  = made.body.entry.id;
  await call('POST', { action: 'submit', id: hid }, {}, FIELD);
  await call('POST', { action: 'approve', id: hid }, { trucking: { haul_fee: '121', unit: '1000' } }, ADMIN);
  const approved = (await client.query(`SELECT truck_unit FROM timesheet_entries WHERE id=$1`, [hid])).rows[0];
  assert('payroll\'s unit is on the entry after approval', approved.truck_unit === '1000', approved.truck_unit);

  await call('POST', { action: 'unapprove', id: hid }, {}, ADMIN);
  // Exactly the shape payroll.html's edit modal sends — no truck_* keys at all.
  const edited = await call('PUT', { id: hid }, {
    entry_type: 'daily', work_date: '2026-08-13', division: 'dust',
    job_id: 'CNX', job_label: 'CNX',
    start_time: '06:00', end_time: '15:30',
    travel_to_site_hours: '0', travel_to_shop_hours: '0',
    lunch_break: false, operated_equipment: false,
    supervisor_id: 3, supervisor_name: 'Steve Travis', notes: '',
  }, ADMIN);
  assert('the edit goes through', edited.statusCode === 200, JSON.stringify(edited.body));
  const kept = (await client.query(
    `SELECT truck_unit, truck_description FROM timesheet_entries WHERE id=$1`, [hid])).rows[0];
  assert('the unit survives it', kept.truck_unit === '1000', JSON.stringify(kept));
  assert('and so does the description', kept.truck_description === 'stone to the pad', JSON.stringify(kept));

  // Present still wins — this is how the driver's own form clears a mistake.
  await call('PUT', { id: hid }, Object.assign({}, HAUL, {
    truck_unit: '', truck_description: '',
  }), ADMIN);
  const cleared = (await client.query(
    `SELECT truck_unit, truck_description FROM timesheet_entries WHERE id=$1`, [hid])).rows[0];
  assert('sending them blank still clears them', !cleared.truck_unit && !cleared.truck_description,
    JSON.stringify(cleared));

  // And a division change off the haul divisions must not let a stale unit ride
  // along — normalizeEntryBody nulls both off a non-truck row on purpose.
  await call('PUT', { id: hid }, Object.assign({}, HAUL, { truck_unit: '999' }), ADMIN);
  await call('PUT', { id: hid }, {
    entry_type: 'daily', work_date: '2026-08-13', division: 'turf',
    job_id: '26019', job_label: 'Punxsy Storage Lot',
    start_time: '06:30', end_time: '15:30',
    travel_to_site_hours: '0', travel_to_shop_hours: '0',
    lunch_break: false, operated_equipment: false,
    supervisor_id: 3, supervisor_name: 'Steve Travis', notes: '',
  }, ADMIN);
  const moved = (await client.query(`SELECT truck_unit FROM timesheet_entries WHERE id=$1`, [hid])).rows[0];
  assert('moving the entry off a haul division drops the unit', !moved.truck_unit, JSON.stringify(moved));
  await call('DELETE', { id: hid }, {}, ADMIN);
}

// The unit payroll types is written to the entry AND to the injected row. Those
// are two statements with no transaction around them, so the order matters: if
// the entry is updated first and the injection then fails, the timesheet claims
// a unit the Truck Tracking row never got, and the failure looks recoverable
// when the data has already drifted. Both paths write the entry last.
async function theUnitIsOnlyWrittenOnceTheRowExists() {
  console.log('\n[a failed injection leaves no half-written unit]');
  const made = await call('POST', {}, {
    entry_type: 'daily', work_date: '2026-08-14', division: 'dust',
    job_id: 'Antero', job_label: 'Antero',
    start_time: '06:30', end_time: '15:30', lunch_break: false,
    supervisor_id: 3, supervisor_name: 'Steve Travis', notes: '',
    truck_unit: 'AAA', truck_description: 'x',
  }, FIELD);
  const hid = made.body.entry.id;
  await call('POST', { action: 'submit', id: hid }, {}, FIELD);
  // Billed off Other Billing, so the day posts a Truck Tracking row: this is
  // about the ORDER the unit and that row are written in, and an all-UB day
  // posts no row here to get out of step with.
  const OB_HAUL = { dust: { rows: [{ dest: 'ob', material: 'Limestone', mu: 'TON' }] } };
  await call('POST', { action: 'approve', id: hid },
    { trucking: { haul_fee: '121', unit: 'AAA' }, ...OB_HAUL }, ADMIN);

  // Fail the next blob write, which is how insertTruckingRow persists the row.
  const realQuery = client.query.bind(client);
  let armed = true;
  client.query = (text, vals) => {
    if (armed && typeof text === 'string' && text.includes('INSERT INTO app_data')) {
      armed = false;
      return Promise.reject(new Error('simulated blob write failure'));
    }
    return realQuery(text, vals);
  };
  const failed = await call('POST', { action: 'resplit', id: hid }, {
    trucking: { haul_fee: '121', unit: 'BBB' }, ...OB_HAUL,
  }, ADMIN);
  client.query = realQuery;

  assert('the edit reports the failure', failed.statusCode === 500, JSON.stringify(failed.body));
  const after = (await client.query(`SELECT truck_unit FROM timesheet_entries WHERE id=$1`, [hid])).rows[0];
  assert('the entry still holds the unit the row actually has', after.truck_unit === 'AAA', after.truck_unit);
  const blob = (await client.query(`SELECT value FROM app_data WHERE key = 'FCT:fct_truck_division'`)).rows[0];
  const arr  = blob ? (typeof blob.value === 'string' ? JSON.parse(blob.value) : blob.value) : [];
  const row  = arr.find(r => String(r.id || '').startsWith(`tst-${hid}-`));
  assert('and the Truck Tracking row agrees with it', row && row.unit === 'AAA',
    JSON.stringify(row && row.unit));

  // The retry, once whatever broke is fixed, lands both.
  const retried = await call('POST', { action: 'resplit', id: hid }, {
    trucking: { haul_fee: '121', unit: 'BBB' }, ...OB_HAUL,
  }, ADMIN);
  assert('a retry succeeds', retried.statusCode === 200, JSON.stringify(retried.body));
  const done = (await client.query(`SELECT truck_unit FROM timesheet_entries WHERE id=$1`, [hid])).rows[0];
  assert('and both sides move together', done.truck_unit === 'BBB', done.truck_unit);
  await call('DELETE', { id: hid }, {}, ADMIN);
}

run().catch(async err => {
  console.error(err);
  try { await client.end(); } catch { /* already closed */ }
  process.exit(1);
});

// A dust day on a standing EES activity carries six columns no other division
// has — unit, customer, location, name, job number and billing — and payroll's
// entry-edit form has inputs for none of them: it edits the day, not the EES
// row. It therefore PUTs a body with all six keys missing, which normalized to
// null and silently wiped what the driver typed, resetting Billing to
// Non-Billable so the tab billed nobody for a day that was Billable. Exactly
// the failure haulFieldsSurviveAnEdit covers for the two haul fields, and the
// same rule fixes it: absent means keep, present still wins, blank included.
async function eesFieldsSurviveAnEdit() {
  console.log('\n[a payroll edit keeps the EES fields it does not ask about]');
  const EES = {
    entry_type: 'daily', work_date: '2026-08-14', division: 'dust',
    job_id: 'ees:preloading', job_label: 'EES - Pre Loading',
    start_time: '07:00', end_time: '15:00', lunch_break: false,
    supervisor_id: 3, supervisor_name: 'Steve Travis', notes: 'PRE LOADED TRUCK',
    ees_unit: 'T-12', ees_customer: 'Environmental Energy Services',
    ees_location: 'EES', ees_name: 'Contact', ees_job_number: 'J-900',
    ees_billing: 'Billable',
  };
  const made = await call('POST', {}, EES, FIELD);
  const eid  = made.body.entry.id;
  // Payroll may only edit a submitted or approved entry, so put it in the state
  // it is actually in when the office opens the edit modal on it.
  await call('POST', { action: 'submit', id: eid }, {}, FIELD);
  const born = (await client.query(
    `SELECT ees_unit, ees_billing FROM timesheet_entries WHERE id=$1`, [eid])).rows[0];
  assert('the driver\'s EES fields are on the entry', born.ees_unit === 'T-12'
    && born.ees_billing === 'Billable', JSON.stringify(born));

  // Exactly the shape payroll.html's edit modal sends — no ees_* keys at all.
  const edited = await call('PUT', { id: eid }, {
    entry_type: 'daily', work_date: '2026-08-14', division: 'dust',
    job_id: 'ees:preloading', job_label: 'EES - Pre Loading',
    start_time: '06:30', end_time: '15:00',
    travel_to_site_hours: '0', travel_to_shop_hours: '0',
    lunch_break: false, operated_equipment: false,
    supervisor_id: 3, supervisor_name: 'Steve Travis', notes: 'PRE LOADED TRUCK',
  }, ADMIN);
  assert('the edit goes through', edited.statusCode === 200, JSON.stringify(edited.body));
  const kept = (await client.query(
    `SELECT ees_unit, ees_customer, ees_location, ees_name, ees_job_number, ees_billing,
            start_time
       FROM timesheet_entries WHERE id=$1`, [eid])).rows[0];
  assert('the unit survives it',       kept.ees_unit === 'T-12', JSON.stringify(kept));
  assert('the customer survives it',   kept.ees_customer === 'Environmental Energy Services');
  assert('the location survives it',   kept.ees_location === 'EES');
  assert('the name survives it',       kept.ees_name === 'Contact');
  assert('the job number survives it', kept.ees_job_number === 'J-900');
  // The one that silently cost money: a Billable day reset to Non-Billable is a
  // day Intercompany stops picking up, with nothing on screen to say so.
  assert('and Billable is not reset to Non-Billable', kept.ees_billing === 'Billable',
    JSON.stringify(kept));
  assert('while the edit it DID ask about landed', String(kept.start_time).startsWith('06:30'),
    String(kept.start_time));

  // Present still wins — this is how the driver's own form clears a mistake.
  await call('PUT', { id: eid }, Object.assign({}, EES, {
    ees_unit: '', ees_job_number: '', ees_billing: 'Non-Billable',
  }), ADMIN);
  const cleared = (await client.query(
    `SELECT ees_unit, ees_job_number, ees_billing FROM timesheet_entries WHERE id=$1`, [eid])).rows[0];
  assert('sending them blank still clears them',
    !cleared.ees_unit && !cleared.ees_job_number && cleared.ees_billing === 'Non-Billable',
    JSON.stringify(cleared));

  // And a job change off the standing activities must not let stale EES columns
  // ride along — normalizeEntryBody nulls them off a non-EES job on purpose.
  await call('PUT', { id: eid }, Object.assign({}, EES, { ees_unit: 'T-99' }), ADMIN);
  await call('PUT', { id: eid }, {
    entry_type: 'daily', work_date: '2026-08-14', division: 'dust',
    job_id: 'CNX', job_label: 'CNX',
    start_time: '06:30', end_time: '15:30',
    travel_to_site_hours: '0', travel_to_shop_hours: '0',
    lunch_break: false, operated_equipment: false,
    supervisor_id: 3, supervisor_name: 'Steve Travis', notes: '',
  }, ADMIN);
  const moved = (await client.query(
    `SELECT ees_unit FROM timesheet_entries WHERE id=$1`, [eid])).rows[0];
  assert('moving the entry off an EES job drops the unit', !moved.ees_unit, JSON.stringify(moved));
  await call('DELETE', { id: eid }, {}, ADMIN);
}

// An approved EES day used to be uneditable from payroll in both directions:
// the PUT refuses while an injected row exists ("un-approve it first"), and
// resplit — the door every other division uses to correct an injected row in
// place — answered 400 because its branches only knew turf/paving/kiewit,
// quarry and hauling. So the six columns the tab shows could not be corrected
// at all without deleting the day. This is that door.
async function eesRowIsEditableWithoutUnapproving() {
  console.log('\n[an approved EES day can be corrected in place]');
  const EES = {
    entry_type: 'daily', work_date: '2026-08-15', division: 'dust',
    job_id: 'ees:preloading', job_label: 'EES - Pre Loading',
    start_time: '07:00', end_time: '15:00', lunch_break: false,
    supervisor_id: 3, supervisor_name: 'Steve Travis', notes: 'PRE LOADED TRUCK',
    ees_unit: '', ees_customer: '', ees_location: '', ees_name: '',
    ees_job_number: '', ees_billing: 'Non-Billable',
  };
  const made = await call('POST', {}, EES, FIELD);
  const eid  = made.body.entry.id;
  await call('POST', { action: 'submit', id: eid }, {}, FIELD);
  const appr = await call('POST', { action: 'approve', id: eid }, {}, ADMIN);
  assert('the day approves', appr.statusCode === 200, JSON.stringify(appr.body));

  const blobRows = async () => {
    const r = await client.query(
      `SELECT value FROM app_data WHERE key='FCT:dust_ees_other_rows'`);
    const v = r.rows[0] && r.rows[0].value;
    return Array.isArray(v) ? v.filter(x => String(x.id || '').startsWith(`tse-${eid}-`)) : [];
  };
  const posted = await blobRows();
  assert('approval posted one EES Other row', posted.length === 1, JSON.stringify(posted));
  assert('and it billed nobody yet', posted[0].billing === 'Non-Billable');

  // The dust office types its rate on the row — the one column the tab owns.
  const all = (await client.query(
    `SELECT value FROM app_data WHERE key='FCT:dust_ees_other_rows'`)).rows[0].value;
  all.find(r => r.id === posted[0].id).rate = '95';
  await client.query(
    `UPDATE app_data SET value=$1 WHERE key='FCT:dust_ees_other_rows'`,
    [JSON.stringify(all)]);

  // Payroll opens Edit Row and fills in what the driver left off.
  const saved = await call('POST', { action: 'resplit', id: eid }, { ees: {
    unit: 'T-12', customer: 'Environmental Energy Services', location: 'EES',
    name: 'Contact', job_number: 'J-900', billing: 'Billable',
  } }, ADMIN);
  assert('the edit goes through without un-approving', saved.statusCode === 200,
    JSON.stringify(saved.body));

  const onEntry = (await client.query(
    `SELECT status, ees_unit, ees_customer, ees_job_number, ees_billing
       FROM timesheet_entries WHERE id=$1`, [eid])).rows[0];
  assert('the entry stays approved', onEntry.status === 'approved', onEntry.status);
  assert('and carries the corrected columns', onEntry.ees_unit === 'T-12'
    && onEntry.ees_job_number === 'J-900' && onEntry.ees_billing === 'Billable',
    JSON.stringify(onEntry));

  const after = await blobRows();
  assert('still exactly one row', after.length === 1, JSON.stringify(after));
  assert('the row id is unchanged', after[0].id === posted[0].id,
    `${posted[0].id} -> ${after[0].id}`);
  assert('the tab shows the corrected unit',     after[0].unit === 'T-12');
  assert('the tab shows the corrected customer', after[0].customer === 'Environmental Energy Services');
  assert('the tab now bills the day',            after[0].billing === 'Billable');
  // The whole reason the edit re-injects from the entry instead of writing the
  // row: the office's rate is not payroll's to overwrite, and a correction that
  // wiped it would take the figure the day bills at with it.
  assert('and the office\'s rate is untouched',  after[0].rate === '95', JSON.stringify(after[0]));

  // A billing value the tab cannot render is refused rather than written —
  // Intercompany reads this column positively, so a third value un-bills.
  const bad = await call('POST', { action: 'resplit', id: eid }, {
    ees: { billing: 'Maybe' },
  }, ADMIN);
  assert('an unknown billing value is a 400', bad.statusCode === 400, JSON.stringify(bad.body));
  const untouched = await blobRows();
  assert('and changed nothing', untouched[0].billing === 'Billable' && untouched[0].unit === 'T-12',
    JSON.stringify(untouched[0]));

  // Un-approve still sweeps the row it just edited.
  await call('POST', { action: 'unapprove', id: eid }, {}, ADMIN);
  assert('un-approve takes the row back', (await blobRows()).length === 0);
  await call('DELETE', { id: eid }, {}, ADMIN);
}
