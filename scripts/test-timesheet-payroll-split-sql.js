#!/usr/bin/env node
'use strict';
/**
 * The split on the employee's card: how payroll split an approved day, as the
 * man who filed it reads it back on timesheet.html.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-timesheet-payroll-split-sql.js
 *      (defaults to postgres://fct_test_user:test@localhost/fct_test)
 *
 * Set the database up first — auth-schema.sql THEN neon-schema.sql, the same
 * order scripts/run-schema.js uses.
 *
 * DESTRUCTIVE: truncates timesheet_entries and timesheet_audit_log, deletes
 * the injected ("tsd-") dust tracking rows and the three injected-row blobs,
 * and rewrites a handful of users rows. It refuses to run against a database
 * whose name doesn't look like a test database.
 *
 * Mike files one day under one customer. Payroll splits it at approval — the
 * morning on Dust Control Tracking, the afternoon on Other Billing, the tail on
 * Other Billing - Non Billable — and until this his card said none of it. This
 * drives the real handler against a real PostgreSQL, with the real auth module
 * (only requireAuth stubbed), and checks:
 *
 *   - every grid a dust haul can post to comes back, in the day's leg order,
 *     with its own window and hours — midnight wrap included
 *   - a trucking day's hauls, a paving day partly sent to dust, and a day moved
 *     whole to another customer each say so; a day posted as filed says nothing
 *   - nothing priced and no cost code reaches the employee
 *   - only HIS rows, only when asked, only approved days; another entry's rows
 *     never land on his (entry 1 vs entry 11), and a malformed grid costs that
 *     grid's pieces, not the list
 *   - one query per grid however many days are on the page
 */

const path   = require('path');
const Module = require('module');
const { Client } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';

const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  console.error('This script truncates tables. Point PG_TEST_URL at a scratch database.');
  process.exit(1);
}

const client = new Client({ connectionString: URL });

// Every statement the handler sends, so the batching can be counted.
const SENT = [];
function makeSql(c) {
  return (strings, ...values) => {
    let text = '';
    strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    SENT.push(text);
    return c.query(text, values).then(r => r.rows);
  };
}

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
function eq(label, got, want) {
  assert(label, JSON.stringify(got) === JSON.stringify(want),
    `got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
}

const DAY  = '2026-11-20';
const MIKE   = { companyCode: 'FCT', userId: 81, username: 'ps_mbarr', divisionRoles: { timesheet: 'level1' } };
const OTHER  = { companyCode: 'FCT', userId: 82, username: 'ps_jdoe', divisionRoles: { timesheet: 'level1' } };
const OFFICE = { companyCode: 'FCT', userId: 83, username: 'ps_office', divisionRoles: { timesheet: 'level1', payroll: 'level3' } };
const CODER  = { companyCode: 'FCT', userId: 84, username: 'ps_foreman', divisionRoles: { timesheet: 'level1', payroll: 'level2' } };
const MY_USERS = [81, 82, 83, 84];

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

const BLOBS = {
  ob:    'FCT:dust_other_billing_rows',
  ees:   'FCT:dust_ees_other_rows',
  truck: 'FCT:fct_truck_division',
};

async function cleanup() {
  await client.query(`TRUNCATE timesheet_entries, timesheet_audit_log RESTART IDENTITY CASCADE`);
  await client.query(`DELETE FROM dust_control_entries WHERE company_code = 'FCT' AND id LIKE 'tsd-%'`);
  await client.query(`DELETE FROM app_data WHERE key = ANY($1)`, [Object.values(BLOBS)]);
  await client.query(`DELETE FROM users WHERE id = ANY($1) OR (company_code = 'FCT' AND username LIKE 'ps\_%')`, [MY_USERS]);
  await client.query(`DELETE FROM dust_companies WHERE company_code = 'FCT' AND id LIKE 'ps-co-%'`);
}

const setBlob = (key, value) => client.query(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
  [key, JSON.stringify(value)]);

// One approved (unless said otherwise) daily entry, at an id we choose — the
// collision test needs entry 1 and entry 11 to exist side by side.
async function addEntry(o) {
  await client.query(`
    INSERT INTO timesheet_entries (
      id, company_code, user_id, username, entry_type, work_date, status,
      division, job_id, job_label, start_time, end_time, computed_hours, travel_hours,
      lunch_break, proposed_split, coded_source
    ) VALUES ($1,'FCT',$2,$3,'daily',$4,$5,$6,$7,$8,$9,$10,$11,0,$12,$13::jsonb,$14)`,
    [o.id, o.uid || 81, o.name || 'ps_mbarr', o.day || DAY, o.status || 'approved',
     o.div, o.job, o.label, o.start || '06:00', o.end || '16:30', o.hours == null ? 10 : o.hours,
     o.lunch !== false, o.split ? JSON.stringify(o.split) : null, o.source || null]);
  return o.id;
}

const dustRow = (id, company, start, end, extra = {}) => client.query(`
  INSERT INTO dust_control_entries (id, company_code, date, start_time, end_time, company, v1_rate, gallons_ub)
  VALUES ($1,'FCT',$2,$3,$4,$5,$6,$7)`,
  [id, DAY, start, end, company, extra.v1_rate == null ? null : extra.v1_rate,
   extra.gallons_ub == null ? null : extra.gallons_ub]);

const ALLOWED_KEYS = ['division', 'grid', 'label', 'start', 'end', 'hours'];

async function seed() {
  await client.query(`INSERT INTO companies (code, name) VALUES ('FCT','Force Corp') ON CONFLICT (code) DO NOTHING`);
  await cleanup();
  await client.query(`INSERT INTO users (id, company_code, username, password_hash, role) VALUES
    (81,'FCT','ps_mbarr','x','level1'), (82,'FCT','ps_jdoe','x','level1'),
    (83,'FCT','ps_office','x','level1'), (84,'FCT','ps_foreman','x','level1')`);
  await client.query(`UPDATE users SET division_roles = $1 WHERE id = 83`,
    [JSON.stringify({ timesheet: 'level1', payroll: 'level3' })]);
  await client.query(`UPDATE users SET division_roles = $1 WHERE id = 84`,
    [JSON.stringify({ timesheet: 'level1', payroll: 'level2' })]);

  // 1 — the day in question: one Final Touch day, three hauls, three grids.
  await addEntry({ id: 1, div: 'dust', job: '12', label: 'Final Touch' });
  await dustRow('tsd-1-row', 'Final Touch', '06:00', '11:00', { v1_rate: 130, gallons_ub: 5000 });
  // The customers, as dust_companies has them NOW — which is how a posted row
  // names them.
  await client.query(`INSERT INTO dust_companies (id, company_code, name) VALUES
    ('ps-co-14','FCT','PS CNX'), ('ps-co-30','FCT','PS New Name Co')`);
  // 2 — posted as filed: one haul, the customer he picked.
  await addEntry({ id: 2, div: 'dust', job: 'ps-co-14', label: 'PS CNX', start: '07:00', end: '15:00', hours: 7.5 });
  await dustRow('tsd-2-row', 'PS CNX', '07:00', '15:00');
  // 3 — moved whole: filed under PS CNX, billed as Final Touch's material.
  await addEntry({ id: 3, div: 'dust', job: 'ps-co-14', label: 'PS CNX', start: '07:00', end: '15:00', hours: 7.5 });
  // 12 — posted as filed, but the customer was renamed after he filed it.
  await addEntry({ id: 12, div: 'dust', job: 'ps-co-30', label: 'PS Old Name Co', start: '07:00', end: '15:00', hours: 7.5 });
  await dustRow('tsd-12-row', 'PS New Name Co', '07:00', '15:00');
  // 4 — a trucking day split across two customers.
  await addEntry({ id: 4, div: 'trucking', job: 'Antero', label: 'Antero', start: '06:00', end: '15:00', hours: 8.5 });
  // 5 — a paving day, four of its hours sent to Final Touch's Other Billing.
  await addEntry({ id: 5, div: 'paving', job: '26019', label: 'Hempfield Fields · 26019', hours: 11, source: 'approve',
    split: [
      { cost_code: '101', sub_code: 'A', labor_hours: 5, equip_hours: 0, quantity: 0 },
      { cost_code: '102', sub_code: '',  labor_hours: 2, equip_hours: 0, quantity: 0 },
      { cost_code: '', sub_code: '', labor_hours: 4, equip_hours: 0, quantity: 0,
        dest: { division: 'dust', job_id: '12', job_label: 'Final Touch',
                extras: { dest: 'ob', start_time: '12:00', end_time: '16:00', company: 'Final Touch',
                          price_per_unit: 99.5, trucking_rate: 85 } } },
      // The machine's hours, not his — never a piece of his day.
      { cost_code: '103', sub_code: '', labor_hours: 0, equip_hours: 3, quantity: 0 },
    ] });
  // 6 — cost codes on one job: a split for the tracker, not news for his card.
  await addEntry({ id: 6, div: 'paving', job: '26019', label: 'Hempfield Fields · 26019', hours: 10, source: 'approve',
    split: [
      { cost_code: '101', sub_code: 'A', labor_hours: 6, equip_hours: 0, quantity: 0 },
      { cost_code: '102', sub_code: '',  labor_hours: 4, equip_hours: 0, quantity: 0 },
    ] });
  // 7 — approved, but what is on the column is a coder's proposal, not the answer.
  await addEntry({ id: 7, div: 'paving', job: '26019', label: 'Hempfield Fields · 26019', hours: 10, source: 'precode',
    split: [
      { cost_code: '101', sub_code: 'A', labor_hours: 6, equip_hours: 0, quantity: 0 },
      { cost_code: '', labor_hours: 4, equip_hours: 0, quantity: 0,
        dest: { division: 'turf', job_id: '9', job_label: 'Somewhere Else', extras: {} } },
    ] });
  // 8 — still pending. Rows left behind by an earlier approval are not his split.
  await addEntry({ id: 8, div: 'dust', job: '12', label: 'Final Touch', status: 'submitted' });
  await dustRow('tsd-8-row', 'Final Touch', '06:00', '11:00');
  // 9 — a standing EES activity: its one EES Other row IS the day.
  await addEntry({ id: 9, div: 'dust', job: 'ees:washing', label: 'EES - Washing' });
  // 10 — a night haul either side of midnight.
  await addEntry({ id: 10, div: 'dust', job: '12', label: 'Final Touch', day: '2026-11-19', start: '20:00', end: '01:30', hours: 5.5 });
  await dustRow('tsd-10-row', 'Final Touch', '20:00', '23:00');
  // 11 — SOMEBODY ELSE's day, whose id starts with entry 1's.
  await addEntry({ id: 11, uid: 82, name: 'ps_jdoe', div: 'dust', job: '20', label: 'Wrong Customer' });
  await dustRow('tsd-11-row', 'Wrong Customer', '05:00', '06:00');
  await client.query(`SELECT setval(pg_get_serial_sequence('timesheet_entries','id'), 50)`);

  await setBlob(BLOBS.ob, [
    { id: 'tso-1-2',  customer: 'Final Touch', start_time: '11:00', end_time: '16:30', trucking_hrs: 5.5,
      price_per_unit: 2.75, trucking_rate: 95, gallons_bags: 400, material: 'Brine' },
    { id: 'tso-3-1',  customer: 'Final Touch', start_time: '07:00', end_time: '15:00', trucking_hrs: 8 },
    { id: 'tso-10-2', customer: 'Final Touch', start_time: '23:00', end_time: '01:30', trucking_hrs: 2.5 },
    { id: 'tso-11-2', customer: 'Wrong Customer', start_time: '06:00', end_time: '07:00' },
    // An id with our prefix and no leg, and a row keyed by hand in the tab.
    { id: 'tso-1-x',  customer: 'Not A Haul', start_time: '01:00', end_time: '02:00' },
    { id: 'a1b2c3',   customer: 'Typed In',   start_time: '01:00', end_time: '02:00' },
    'not even an object',
  ]);
  await setBlob(BLOBS.ees, [
    { id: 'tse-1-3',   customer: 'Final Touch', actual_start: '16:30', actual_end: '17:15', actual_hours: 0.75, billing: 'Non-Billable', rate: '40' },
    { id: 'tse-9-row', customer: 'Final Touch', actual_start: '06:00', actual_end: '16:30', actual_hours: 10, billing: 'Billable', rate: '55' },
  ]);
  await setBlob(BLOBS.truck, [
    { id: 'tst-4-row', customer: 'Antero', actual_start: '06:00', actual_end: '10:00', total_hours: 3.5, haul_fee: 450 },
    { id: 'tst-4-2',   customer: 'EQT',    actual_start: '10:00', actual_end: '15:00', total_hours: 5,   haul_fee: 600 },
    // Entry 1's Other Billing haul also posts a trucking line. It is the same
    // haul, already on his card once — a dust day never reads this grid.
    { id: 'tst-1-2',   customer: 'Final Touch', actual_start: '11:00', actual_end: '16:30', total_hours: 5.5, haul_fee: 700 },
  ]);
}

const list = async (auth, extra = {}) => {
  const r = await call('GET', Object.assign({ include: 'payroll_split' }, extra), null, auth);
  if (r.statusCode !== 200) throw new Error(`list answered ${r.statusCode}: ${JSON.stringify(r.body)}`);
  return r.body.entries || [];
};
const byId = (entries) => new Map(entries.map(e => [Number(e.id), e]));

async function run() {
  await client.connect();
  await seed();

  console.log('\n[a dust day split across all three grids]');
  let mine = byId(await list(MIKE));
  eq('entry 1 is his and comes back', mine.has(1), true);
  eq('three hauls, in the order of the day, each with its own grid, window and hours',
    mine.get(1).payroll_split, [
      { division: 'dust', grid: 'dust', label: 'Final Touch', start: '06:00', end: '11:00', hours: 5 },
      { division: 'dust', grid: 'ob',   label: 'Final Touch', start: '11:00', end: '16:30', hours: 5.5 },
      { division: 'dust', grid: 'ees',  label: 'Final Touch', start: '16:30', end: '17:15', hours: 0.75 },
    ]);
  assert('entry 11 (someone else\'s) leaves nothing on entry 1',
    !JSON.stringify(mine.get(1).payroll_split || []).includes('Wrong Customer'));
  assert('an id naming no leg, and a row typed into the tab, are not hauls of his',
    !/Not A Haul|Typed In/.test(JSON.stringify(mine.get(1).payroll_split || [])));
  eq('a night haul wraps midnight like the grid does', mine.get(10).payroll_split, [
    { division: 'dust', grid: 'dust', label: 'Final Touch', start: '20:00', end: '23:00', hours: 3 },
    { division: 'dust', grid: 'ob',   label: 'Final Touch', start: '23:00', end: '01:30', hours: 2.5 },
  ]);

  console.log('\n[moved, split elsewhere, or as filed]');
  eq('a day posted as filed says nothing', mine.get(2).payroll_split, undefined);
  eq('a day moved whole to another customer says where', mine.get(3).payroll_split, [
    { division: 'dust', grid: 'ob', label: 'Final Touch', start: '07:00', end: '15:00', hours: 8 },
  ]);
  eq('a customer renamed since he filed is not a move', mine.get(12).payroll_split, undefined);
  eq('a trucking day split across customers — the rows\' own hours', mine.get(4).payroll_split, [
    { division: 'trucking', label: 'Antero', start: '06:00', end: '10:00', hours: 3.5 },
    { division: 'trucking', label: 'EQT',    start: '10:00', end: '15:00', hours: 5 },
  ]);
  eq('a paving day partly sent to dust: his job summed, the haul as it posted', mine.get(5).payroll_split, [
    { division: 'paving', label: 'Hempfield Fields · 26019', hours: 7 },
    { division: 'dust', grid: 'ob', label: 'Final Touch', start: '12:00', end: '16:00', hours: 4 },
  ]);
  eq('cost codes on one job stay off the card', mine.get(6).payroll_split, undefined);
  eq('a coder\'s proposal is not an approved split', mine.get(7).payroll_split, undefined);
  eq('a pending day shows no split, whatever rows are lying about', mine.get(8).payroll_split, undefined);
  eq('a standing EES activity is the day, not a split', mine.get(9).payroll_split, undefined);
  eq('somebody else\'s day is not on his list at all', mine.has(11), false);

  console.log('\n[nothing priced, no cost code]');
  const pieces = [...mine.values()].flatMap(e => e.payroll_split || []);
  assert('every piece carries only label, grid, window and hours',
    pieces.every(p => Object.keys(p).every(k => ALLOWED_KEYS.includes(k))),
    JSON.stringify(pieces.map(p => Object.keys(p))));
  const wire = JSON.stringify([...mine.values()]);
  for (const money of ['price_per_unit', 'trucking_rate', 'haul_fee', 'gallons_bags', 'gallons_ub', 'v1_rate', 'Brine', '99.5', 'cost_code']) {
    assert(`"${money}" is nowhere in his payload`, !wire.includes(money));
  }
  const pieceWire = JSON.stringify(pieces);
  assert('no rate, fee, gallons or cost anywhere in the pieces', !/rate|fee|gallon|cost|billing/i.test(pieceWire), pieceWire);
  eq('the accepted split itself is still stripped from a field user', mine.get(5).proposed_split, null);

  console.log('\n[only his rows, only when asked]');
  const plain = byId((await call('GET', {}, null, MIKE)).body.entries);
  assert('without include, no day carries the key — the list is what it was',
    [...plain.values()].every(e => !('payroll_split' in e)));
  const all = await list(OFFICE, { scope: 'all' });
  assert('payroll\'s company-wide read is not given it', all.length >= 11 && all.every(e => !('payroll_split' in e)),
    `${all.length} rows`);
  const named = await list(OFFICE, { user_id: '81' });
  assert('nor payroll reading one named man', named.length > 0 && named.every(e => !('payroll_split' in e)));
  const crew = await list(CODER, { scope: 'crew', from: DAY, to: DAY });
  assert('nor a coder\'s crew queue', crew.every(e => !('payroll_split' in e)));
  const coderOwn = await list(CODER);
  eq('a coder reading his own (empty) page is fine', coderOwn.length, 0);

  console.log('\n[one query per grid]');
  SENT.length = 0;
  await list(MIKE);
  const gridReads = SENT.filter(t => /jsonb_array_elements/.test(t)).length;
  const dustReads = SENT.filter(t => /FROM dust_control_entries/.test(t)).length;
  eq('three blob reads (Other Billing, EES Other, Truck Tracking) for the whole page', gridReads, 3);
  eq('one dust tracking read for the whole page', dustReads, 1);

  console.log('\n[a malformed grid costs its own pieces, not the list]');
  await setBlob(BLOBS.ees, { not: 'an array' });
  mine = byId(await list(MIKE));
  eq('the list still answers', mine.has(1), true);
  eq('entry 1 keeps the two grids that still read', (mine.get(1).payroll_split || []).map(p => p.grid), ['dust', 'ob']);
  await setBlob(BLOBS.ees, null);
  mine = byId(await list(MIKE));
  eq('a null grid reads as empty too', (mine.get(1).payroll_split || []).map(p => p.grid), ['dust', 'ob']);

  console.log('\n[un-approved: the split goes with the rows]');
  await client.query(`UPDATE timesheet_entries SET status = 'submitted' WHERE id IN (1, 5)`);
  mine = byId(await list(MIKE));
  eq('entry 1 back in review shows none', mine.get(1).payroll_split, undefined);
  eq('entry 5 back in review shows none', mine.get(5).payroll_split, undefined);

  await cleanup();
  await client.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

run().catch(async (err) => {
  console.error('FATAL', err);
  try { await client.end(); } catch { /* already closed */ }
  process.exit(1);
});
