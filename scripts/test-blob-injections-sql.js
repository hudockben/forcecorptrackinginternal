#!/usr/bin/env node
'use strict';
/**
 * Payroll's and the scale house's writes into four tabs' stored lists (PR 7A
 * G2): every injection through a compare-and-set, every remover and read-time
 * sweep as one locked statement with its tombstones, and the mirror tables
 * kept to what the list holds. Against a real Postgres, with a colleague's
 * save landing at the worst moment (a second connection, run from a hook just
 * before the statement it races). One invented company (TQBCO), invented
 * logins, customers and round numbers.
 *
 *   T1  an office save between an approve's read and its write: both kept
 *       (Daily, Crushing, Truck Tracking, Other Billing, both EES writers)
 *   T2  the same against un-approve's removers: the office row stays
 *   T3  the same against a scale-house sale: the office row and its price edit
 *   T4  two approvals into one list at once; a quarry injection run twice
 *   T5  tombstones: un-approve, resplit, entry delete, none for the approve's
 *       rollback, a quarry-sales delete, a billing entry by source:source_id,
 *       the three read-time sweeps
 *   T6  a remover that waited on a lock stamps a later version
 *   T7  approve, un-approve, re-approve: no Other Billing tombstone stands
 *   T8  the last injected row out of a list takes its mirror row with it
 *   T9  the stored rows, the server's stamps aside, are what was written
 *       before; quarry.html's normalizers drop the stamps
 *   T11 two approvals interleaved with a mirror write: both hauls mirrored
 *   T12 a re-approval between a remover's list write and its mirror delete
 *   T13 approve, un-approve, re-approve: no billing tombstone stands
 *   T14 the same for a Dust Control Tracking row
 *   T15 a row added while the remover waited on the lock is removed too
 *   T16 every list leased: the approve rolls back within the budget, 500
 *   T17 a billing entry put back between its list write and mirror delete
 *   T18 a resplit that keeps a tab but drops one haul or leg tombstones it
 *       (Truck Tracking and its billing entry, Other Billing and its billing
 *       entry, Dust Control Tracking, EES, a quarry row replaced)
 *   T19 a remover holds back while another writer's lease stands
 *   T20 a version later than a stored one that is ahead of the clock (a
 *       remover, an injection, the task numbers); the task numbers hold back
 *       under a lease
 *   T21 one budget for an approve's writes, started at its first list write
 *   T22 un-approve with a busy tab: refused whole, in plain words; a lease
 *       met once it began: waited out, and finished
 *   T23 the quarry mirrors follow the list (the removers' deletes, the
 *       syncs' version)
 *   T24 the truck mirror: no row for a haul taken out, no older fields
 *   T25 injected rows carry their write's stamps; removers keep the order;
 *       the blob-entries store list names the four kinds
 *   T26 un-approve is refused to a payroll coder
 *   T27 the tabs' reads: no write stamps; a busy list does not hold a read
 *   T28 a Sales Tracking delete with the list busy: refused in plain words
 *   T29 the office corrects a submitted sale: the grid, the submitter's list
 *       and the mirror all take it, its price and every other row stay; two
 *       at once both land; a tab's change cannot put the old value back,
 *       not even one that lands around it (since the Quarry page's build 1 a
 *       Sales change is one op on one line, and a whole-list save from a tab
 *       opened before that is refused); refusals change nothing
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a test db> node scripts/test-blob-injections-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const { Pool, Client } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'blob-injections-test-secret';
process.env.DATABASE_URL = URL;

const CO = 'TQBCO';
const S = key => `${CO}:${key}`;
const pool = new Pool({ connectionString: URL, max: 8 });
// The colleague, and the transaction that holds a list's row.
const other = new Client({ connectionString: URL });

// The driver the code gets. `before` (when set) runs ahead of each statement
// the code sends — not of the statements it runs itself.
let before = null;
let inHook = false;
const statements = [];
const sqlTag = async (strings, ...values) => {
  let text;
  if (typeof strings === 'string') { text = strings; values = values[0] || []; }
  else text = strings.reduce((q, s, i) => q + s + (i < values.length ? '$' + (i + 1) : ''), '');
  statements.push({ text, values });
  if (before && !inHook) {
    inHook = true;
    try { await before(text, values); } finally { inHook = false; }
  }
  return (await pool.query(text, values)).rows;
};

// The real auth module, with only requireAuth replaced (the caller is the
// payload a step names), as test-timesheet-entries-sql.js does.
let AUTH = null;
const ROOT = path.resolve(__dirname, '..');
const realAuthPath = path.join(ROOT, 'api', 'lib', 'auth.js');
const origLoad = Module._load;
Module._load = function (request, parent) {
  if (request === '@neondatabase/serverless') return { neon: () => sqlTag };
  if ((request === './lib/auth' || request === '../lib/auth') && parent
      && /(timesheet-entries|quarry-sales-submissions|truck-division|\[key\])\.js$/.test(parent.filename || '')) {
    const real = origLoad.call(this, realAuthPath, parent);
    return Object.assign({}, real, { requireAuth: () => AUTH });
  }
  return origLoad.apply(this, arguments);
};

const payroll = require(path.join(ROOT, 'api', 'timesheet-entries.js'));
const T = payroll._test;
const qsales = require(path.join(ROOT, 'api', 'quarry-sales-submissions.js'));
const TI = require(path.join(ROOT, 'api', 'lib', 'truck-injected.js'));
const OBI = require(path.join(ROOT, 'api', 'lib', 'dust-ob-injected.js'));
const DI = require(path.join(ROOT, 'api', 'lib', 'dust-injected.js'));
const IS = require(path.join(ROOT, 'api', 'lib', 'injected-stores.js'));
const BE = require(path.join(ROOT, 'api', 'lib', 'blob-entries.js'));
const SN = require(path.join(ROOT, 'api', 'lib', 'sync-normalized.js'));
const truckDivision = require(path.join(ROOT, 'api', 'truck-division.js'));
const dataKey = require(path.join(ROOT, 'api', 'data', '[key].js'));
const { fnSource } = require(path.join(__dirname, 'lib', 'fn-source.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 900) : ''}`); }
}
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CONSOLE = { warn: console.warn, error: console.error };
const quiet = async fn => {
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { Object.assign(console, CONSOLE); }
};
const ids = arr => (Array.isArray(arr) ? arr.map(r => r && r.id) : []);
const strip = arr => (Array.isArray(arr) ? arr.map(e => (e && typeof e === 'object'
  ? Object.fromEntries(Object.entries(e).filter(([k]) => !k.startsWith('_'))) : e)) : arr);
const canon = v => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

async function blob(key) {
  const [r] = await q(`SELECT value FROM app_data WHERE key = $1`, [S(key)]);
  return r ? r.value : null;
}
async function version(key) {
  const [r] = await q(`SELECT updated_at FROM app_data WHERE key = $1`, [S(key)]);
  return r ? r.updated_at : null;
}
async function seed(key, arr) {
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = clock_timestamp()`,
    [S(key), JSON.stringify(arr)]);
}
// A colleague's save: rows added to the stored list (or the list replaced).
async function colleague(key, addOrFn) {
  const cur = (await other.query(`SELECT value FROM app_data WHERE key = $1`, [S(key)])).rows[0];
  const arr = cur && Array.isArray(cur.value) ? cur.value : [];
  const next = typeof addOrFn === 'function' ? addOrFn(arr) : arr.concat(addOrFn);
  await other.query(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp())
                     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = clock_timestamp()`,
    [S(key), JSON.stringify(next)]);
}
const isWrite = (text, key) => /\b(INSERT\s+INTO|UPDATE)\s+app_data\b/i.test(text);
// Run `fn` once, just before the first statement that writes `key`'s list.
const beforeWriteOf = (key, fn) => {
  let fired = false;
  before = async (text, values) => {
    if (fired || !isWrite(text) || !values.includes(S(key))) return;
    fired = true;
    await fn();
  };
  return () => fired;
};
async function tombs(kind, recordId) {
  return q(`SELECT kind, scope, record_id, reason, via, deleted_by, snapshot FROM record_tombstones
             WHERE company_code = $1 AND ($2::text IS NULL OR kind = $2) AND ($3::text IS NULL OR record_id = $3)
             ORDER BY kind, record_id`, [CO, kind || null, recordId || null]);
}

async function fresh() {
  before = null;
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${CO}:%`]);
  for (const t of ['record_tombstones', 'record_tombstone_rejects', 'truck_division_entries', 'intercompany_billing_entries',
    'dust_control_entries', 'quarry_daily_entries', 'quarry_crushing_entries', 'quarry_sales_entries',
    'quarry_sales_submissions', 'daily_tracking', 'timesheet_audit_log', 'timesheet_entries']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  }
  await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [`${CO}:%`]);
}

// ── The payroll handler, as the Payroll page drives it ──────────────────────
const FIELD = { companyCode: CO, userId: 9701, username: 'tqbfield', divisionRoles: { timesheet: 'level1' } };
const OFFICE = { companyCode: CO, userId: 9702, username: 'tqboffice',
  divisionRoles: { timesheet: 'level1', payroll: 'level3', quarry: 'level3' } };
async function call(handler, method, query, body, auth, headers = {}) {
  AUTH = auth;
  const res = {
    statusCode: 200, body: null,
    setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; },
  };
  await handler({ method, query: query || {}, body: body || {}, headers }, res);
  return res;
}
const HAUL = (over = {}) => Object.assign({
  entry_type: 'daily', work_date: '2026-10-05', division: 'trucking',
  job_id: 'Test Hauling Co', job_label: 'Test Hauling Co',
  start_time: '07:00', end_time: '15:00', lunch_break: false,
  supervisor_id: 3, supervisor_name: 'Test Supervisor', notes: '',
  truck_unit: '1000', truck_description: 'test haul',
}, over);
const DUST_DAY = (over = {}) => HAUL(Object.assign({ division: 'dust', job_id: 'Test Dust Co', job_label: 'Test Dust Co' }, over));
async function submitted(day) {
  const made = await call(payroll, 'POST', {}, day, FIELD);
  if (!made.body || !made.body.entry) throw new Error('create failed: ' + JSON.stringify(made.body));
  const id = made.body.entry.id;
  await call(payroll, 'POST', { action: 'submit', id }, {}, FIELD);
  return id;
}
const approve = (id, body) => call(payroll, 'POST', { action: 'approve', id }, body || { trucking: { haul_fee: '100', unit: '1000' } }, OFFICE);
const unapprove = id => call(payroll, 'POST', { action: 'unapprove', id }, {}, OFFICE);

// ── Entries the injectors are handed directly ───────────────────────────────
const entry = (id, over = {}) => Object.assign({
  id, company_code: CO, username: 'tqbdriver', entry_type: 'daily', division: 'trucking', status: 'approved',
  work_date: '2026-10-06', job_id: 'Test Hauling Co', job_label: 'Test Hauling Co',
  start_time: '07:00', end_time: '15:00', computed_hours: 8, travel_hours: 0,
  notes: '', truck_unit: '1000', truck_description: 'test haul',
}, over);
const dustEntry = (id, over = {}) => entry(id, Object.assign({ division: 'dust', job_id: 'Test Dust Co', job_label: 'Test Dust Co' }, over));
const eesEntry = (id, over = {}) => entry(id, Object.assign({
  division: 'dust', job_id: 'ees:preloading', job_label: 'EES - Pre Loading', computed_hours: 1,
  start_time: '13:00', end_time: '14:00', ees_unit: '', ees_customer: 'Test Energy Co', ees_location: 'Test Yard',
  ees_name: 'Test', ees_job_number: '', ees_billing: 'Non-Billable',
}, over));
const quarryFields = activity => T.validateQuarryInjection(activity, activity === 'crushing'
  ? { hourlyRate: 30, productId: 'prd-test-1', productName: 'Test Stone' } : { rate: 30 }).fields;
const quarryDest = (activity, hours = 4) => ({
  activity, job_id: `${activity}:loc-test-1`, job_label: 'Test Pit', hours, fields: quarryFields(activity),
});
const office = (id, over = {}) => Object.assign({ id, date: '2026-10-01', notes: 'typed by the office' }, over);
const QD = 'fct_quarry_daily', QC = 'fct_quarry_crushing', TRUCK = 'fct_truck_division';
const OB = 'dust_other_billing_rows', EES = 'dust_ees_other_rows', QS = 'fct_quarry_sales';
const IC = 'fct_intercompany_billing_entries';
const sub = id => ({
  id, work_date: '2026-10-07', location_id: 'loc-test-1', location_name: 'Test Pit',
  employee_id: 'emp-test-1', employee_name: 'Test Weighmaster', customer_id: 'cus-test-1', customer_name: 'Test Customer',
  product_id: 'prd-test-1', product_name: 'Test Stone', tons: 20, payment: 'Cash', price_per_ton: 10,
});

// ── T1: an office save between an approve's read and its write ──────────────
async function testInjectionRaces() {
  console.log('\n[T1 an office save lands between an approve\'s read and its write]');
  const cases = [
    ['Quarry Daily', QD, () => T.insertQuarryRowsForDests(sqlTag, CO, entry(8101, { division: 'quarry' }), [quarryDest('daily')]), 'tsq-8101-'],
    ['Quarry Crushing', QC, () => T.insertQuarryRowsForDests(sqlTag, CO, entry(8102, { division: 'quarry' }), [quarryDest('crushing')]), 'tsq-8102-'],
    ['Truck Tracking', TRUCK, () => T.insertTruckingRow(sqlTag, CO, entry(8103), { haul_fee: 100 }), 'tst-8103-'],
    ['Other Billing', OB, () => T.insertObRows(sqlTag, CO, dustEntry(8104), [{ dest: 'ob', material: 'Test Stone' }]), 'tso-8104-'],
    ['EES (an EES activity day)', EES, () => T.insertEesOtherRow(sqlTag, CO, eesEntry(8105)), 'tse-8105-'],
    ['EES (a customer haul billed to nobody)', EES, () => T.insertEesOtherRows(sqlTag, CO, dustEntry(8106),
      [{ dest: 'ees', company: 'Test Energy Co', location: 'Test Yard', start_time: '07:00', end_time: '09:00' }]), 'tse-8106-'],
  ];
  for (const [label, key, inject, prefix] of cases) {
    await fresh();
    await seed(key, [office('office-1')]);
    const fired = beforeWriteOf(key, () => colleague(key, [office('office-2', { notes: 'saved meanwhile' })]));
    let err = null;
    try { await quiet(inject); } catch (e) { err = e; }
    before = null;
    const v = await blob(key) || [];
    assert(`T1 ${label}: the office's row saved meanwhile and the approve's row are both stored (before: the office's lost)`,
      fired() && !err && ids(v).includes('office-1') && ids(v).includes('office-2') && v.some(r => String(r.id).startsWith(prefix)),
      `${err ? err.message : ''} ${JSON.stringify(ids(v))}`);
  }
}

// ── T2: the same against un-approve's removers ──────────────────────────────
async function testRemoverRaces() {
  console.log('\n[T2 an office save lands while un-approve takes the rows out]');
  const cases = [
    ['removeQuarryRows', QD, 'tsq-8201-1', () => T.removeSplitDestinationRows(sqlTag, CO, entry(8201), { keep: new Set(['trucking', 'dust']) })],
    ['removeTruckingRows', TRUCK, 'tst-8202-row', () => T.removeTruckingRows(sqlTag, CO, entry(8202))],
    ['removeEesOtherRows', EES, 'tse-8203-row', () => T.removeEesOtherRows(sqlTag, CO, entry(8203))],
  ];
  for (const [label, key, injectedId, remove] of cases) {
    await fresh();
    await seed(key, [office('office-1'), { id: injectedId, notes: 'posted by payroll' }]);
    const fired = beforeWriteOf(key, () => colleague(key, [office('office-2')]));
    let err = null;
    try { await quiet(remove); } catch (e) { err = e; }
    before = null;
    const v = await blob(key) || [];
    assert(`T2 ${label}: the office's rows stay, the injected row is gone (before: the office's row saved meanwhile lost)`,
      fired() && !err && same(ids(v).sort(), ['office-1', 'office-2']), `${err ? err.message : ''} ${JSON.stringify(ids(v))}`);
  }
}

// ── T3: a scale-house sale ──────────────────────────────────────────────────
async function testSalesRace() {
  console.log('\n[T3 an office save lands while a sale goes into Sales Tracking]');
  await fresh();
  await seed(QS, [office('office-s1', { tons: 5, pricePerTon: 10 })]);
  const fired = beforeWriteOf(QS, () => colleague(QS, arr => arr.map(r => (r.id === 'office-s1' ? Object.assign({}, r, { pricePerTon: 12 }) : r))
    .concat([office('office-s2', { tons: 3, pricePerTon: 9 })])));
  let err = null;
  try { await quiet(() => qsales._test.injectSalesRow(sqlTag, CO, sub(8301))); } catch (e) { err = e; }
  before = null;
  const v = await blob(QS) || [];
  const s1 = v.find(r => r.id === 'office-s1');
  assert('T3 the office\'s new row, its price edit and the sale are all stored (before: the office\'s save lost)',
    fired() && !err && !!s1 && s1.pricePerTon === 12 && ids(v).includes('office-s2') && v.some(r => String(r.id).startsWith('qss-8301-')),
    `${err ? err.message : ''} ${JSON.stringify(v)}`);
  assert('…the sale at the top, as "+ Add Row" puts one', v[0] && String(v[0].id).startsWith('qss-8301-'), JSON.stringify(ids(v)));
}

// ── T4: two approvals into one list at once; a re-run ───────────────────────
async function testTwoApprovals() {
  console.log('\n[T4 two approvals into one list at once]');
  await fresh();
  await seed(TRUCK, [office('office-1')]);
  beforeWriteOf(TRUCK, () => T.insertTruckingRow(sqlTag, CO, entry(8402), { haul_fee: 100 }));
  let err = null;
  try { await quiet(() => T.insertTruckingRow(sqlTag, CO, entry(8401), { haul_fee: 100 })); } catch (e) { err = e; }
  before = null;
  let v = await blob(TRUCK) || [];
  assert('T4 both approvals\' hauls land beside the office\'s row (before: one approval\'s rows lost)',
    !err && ids(v).includes('office-1') && v.some(r => String(r.id).startsWith('tst-8401-')) && v.some(r => String(r.id).startsWith('tst-8402-')),
    `${err ? err.message : ''} ${JSON.stringify(ids(v))}`);

  await fresh();
  await seed(QD, [office('office-1')]);
  const E = entry(8403, { division: 'quarry' });
  beforeWriteOf(QD, () => T.insertQuarryRowsForDests(sqlTag, CO, E, [quarryDest('daily')]));
  await quiet(() => T.insertQuarryRowsForDests(sqlTag, CO, E, [quarryDest('daily')]));
  before = null;
  v = await blob(QD) || [];
  assert('T4 a quarry injection run again while it ran leaves one set of its rows',
    v.filter(r => String(r.id).startsWith('tsq-8403-')).length === 1 && ids(v).includes('office-1'), JSON.stringify(ids(v)));
}

// ── T5: tombstones ──────────────────────────────────────────────────────────
async function testTombstones() {
  console.log('\n[T5 every row taken out leaves a tombstone with its reason]');
  await fresh();
  // Un-approve: the Truck Tracking row and its billing entry.
  let id = await submitted(HAUL());
  let r = await quiet(() => approve(id));
  const rowId = `tst-${id}-row`;
  await seed(IC, [{ id: 'ic-test-1', source: 'trucking', source_id: rowId, company_name: 'Test Hauling Co', total: 800 },
    { id: 'ic-test-2', source: 'dust', source_id: 'tsd-1-row', company_name: 'Test Dust Co', total: 100 }]);
  r = await quiet(() => unapprove(id));
  let t = await tombs('truck_entry', rowId);
  assert('T5 un-approve: one truck_entry tombstone, reason \'unapproved\', via payroll-unapprove, by the approver, the row as its snapshot (before: none)',
    r.statusCode === 200 && t.length === 1 && t[0].reason === 'unapproved' && t[0].via === 'payroll-unapprove'
      && t[0].deleted_by === 'tqboffice' && t[0].scope === TRUCK && t[0].snapshot && t[0].snapshot.id === rowId,
    `${r.statusCode} ${JSON.stringify(t)}`);
  t = await tombs('ic_billing');
  assert('T5 …and one ic_billing tombstone keyed trucking:<row id>, the entry (its own id too) as its snapshot',
    t.length === 1 && t[0].record_id === `trucking:${rowId}` && t[0].reason === 'unapproved' && t[0].scope === IC
      && t[0].snapshot && t[0].snapshot.id === 'ic-test-1',
    JSON.stringify(t));
  const icLeft = await blob(IC) || [];
  assert('T5 …the other division\'s billing entry untouched', same(ids(icLeft), ['ic-test-2']), JSON.stringify(ids(icLeft)));

  // Entry delete.
  id = await submitted(HAUL({ work_date: '2026-10-06' }));
  await quiet(() => approve(id));
  r = await quiet(() => call(payroll, 'DELETE', { id }, {}, OFFICE));
  t = await tombs('truck_entry', `tst-${id}-row`);
  assert('T5 entry delete: reason \'entry-deleted\', via payroll-entry-delete (before: none)',
    r.statusCode === 200 && t.length === 1 && t[0].reason === 'entry-deleted' && t[0].via === 'payroll-entry-delete',
    `${r.statusCode} ${JSON.stringify(t)}`);

  // Resplit: half a paving day sent to trucking, then the split without it.
  const PAVE = {
    entry_type: 'daily', work_date: '2026-10-08', division: 'paving', job_id: 'test-job-1', job_label: 'Test Job 1',
    start_time: '07:00', end_time: '15:00', lunch_break: false, supervisor_id: 3, supervisor_name: 'Test Supervisor', notes: '',
  };
  id = await submitted(PAVE);
  const leg = (h, dest) => Object.assign({ cost_code: '01-100', sub_code: '', quantity: 0, equipment: '', labor_hours: h, equip_hours: 0, is_travel: false }, dest ? { dest } : {});
  const toTruck = { division: 'trucking', job_id: 'Test Hauling Co', job_label: 'Test Hauling Co' };
  r = await quiet(() => approve(id, { split: [leg(6), leg(2, toTruck)] }));
  const beforeResplit = (await blob(TRUCK) || []).filter(x => String(x.id).startsWith(`tst-${id}-`)).map(x => x.id);
  r = await quiet(() => call(payroll, 'POST', { action: 'resplit', id }, { split: [leg(8)] }, OFFICE));
  t = beforeResplit.length ? await tombs('truck_entry', beforeResplit[0]) : [];
  assert('T5 resplit: the haul it no longer sends, reason \'resplit\', via payroll-resplit (before: none)',
    r.statusCode === 200 && beforeResplit.length === 1 && t.length === 1 && t[0].reason === 'resplit' && t[0].via === 'payroll-resplit',
    `${r.statusCode} ${JSON.stringify(r.body)} ${JSON.stringify(beforeResplit)} ${JSON.stringify(t)}`);

  // The approve's own rollback: the Truck Tracking row and the Dust Control
  // row come back out, unmarked.
  await fresh();
  id = await submitted(DUST_DAY());
  let dustLegWritten = false;
  before = async (text, values) => {
    if (/INSERT INTO dust_control_entries/i.test(text)) dustLegWritten = true;
    if (isWrite(text) && values.includes(S(OB))) throw new Error('simulated Other Billing write failure');
  };
  r = await quiet(() => approve(id, { trucking: { haul_fee: '100', unit: '1000' },
    dust: { rows: [{ dest: 'dust', location: 'Test Pad' }, { dest: 'ob', material: 'Test Stone', mu: 'TON' }] } }));
  before = null;
  const truckAfter = await blob(TRUCK) || [];
  const dustAfter = await q(`SELECT id FROM dust_control_entries WHERE company_code = $1`, [CO]);
  t = await tombs();
  assert('T5 the approve\'s rollback: answered 500, its rows taken back (Truck Tracking, Dust Control), no tombstone for any of them',
    r.statusCode === 500 && dustLegWritten && !truckAfter.some(x => String(x.id).startsWith(`tst-${id}-`)) && dustAfter.length === 0 && t.length === 0,
    `${r.statusCode} ${dustLegWritten} ${JSON.stringify(ids(truckAfter))} ${JSON.stringify(dustAfter)} ${JSON.stringify(t)}`);
  assert('T5 …and its detail is the failure itself, as before the compare-and-set',
    r.body && r.body.error === 'Approval rolled back: failed to write cost tracking rows' && r.body.detail === 'simulated Other Billing write failure',
    JSON.stringify(r.body));

  // A quarry-sales delete by the office.
  await fresh();
  await q(`INSERT INTO quarry_sales_submissions (company_code, user_id, username, status, work_date, location_id, location_name,
             customer_id, customer_name, product_id, product_name, tons, payment, price_per_ton)
           VALUES ($1, 9701, 'tqbfield', 'submitted', '2026-10-07', 'loc-test-1', 'Test Pit', 'cus-test-1', 'Test Customer',
             'prd-test-1', 'Test Stone', 20, 'Cash', 10) RETURNING id`, [CO]).then(async ([s]) => {
    await quiet(() => qsales._test.injectSalesRow(sqlTag, CO, sub(s.id)));
    r = await quiet(() => call(qsales, 'DELETE', { id: String(s.id) }, {}, OFFICE));
    t = await tombs('quarry_sale');
    assert('T5 quarry-sales delete: one quarry_sale tombstone, reason \'qsales-deleted\' (before: none)',
      r.statusCode === 200 && t.length === 1 && t[0].reason === 'qsales-deleted' && t[0].record_id === `qss-${s.id}-row` && t[0].scope === QS,
      `${r.statusCode} ${JSON.stringify(t)}`);
  });

  // The three read-time sweeps: rows whose entry no longer exists.
  await fresh();
  const ghost = 8599;
  await seed(TRUCK, [office('office-1'), { id: `tst-${ghost}-row`, customer: 'Test Hauling Co' }]);
  await seed(IC, [{ id: 'ic-ghost', source: 'trucking', source_id: `tst-${ghost}-row`, total: 100 }]);
  await quiet(() => TI.sweepInjectedTruckRows(sqlTag, CO, [office('office-1'), { id: `tst-${ghost}-row` }]));
  await seed(OB, [office('office-1'), { id: `tso-${ghost}-1` }]);
  await quiet(() => OBI.sweepInjectedObRows(sqlTag, CO, [office('office-1'), { id: `tso-${ghost}-1` }]));
  await q(`INSERT INTO dust_control_entries (id, company_code, company) VALUES ($1, $2, 'Test Dust Co')`, [`tsd-${ghost}-row`, CO]);
  await quiet(() => DI.sweepInjectedDustRows(sqlTag, CO, [{ id: `tsd-${ghost}-row`, company: 'Test Dust Co' }]));
  t = await tombs();
  const by = k => t.filter(x => x.kind === k);
  assert('T5 the three sweeps: one tombstone per row, reason \'sweep\', via sweep — Truck Tracking, Other Billing, Dust Control Tracking (before: none)',
    by('truck_entry').length === 1 && by('dust_ob_row').length === 1 && by('dust_row').length === 1
      && [...by('truck_entry'), ...by('dust_ob_row'), ...by('dust_row')].every(x => x.reason === 'sweep' && x.via === 'sweep')
      && by('dust_row')[0].scope === 'dust_control_entries',
    JSON.stringify(t));
  assert('T5 …and the swept haul\'s billing entry, keyed trucking:<row id>, reason \'sweep\'',
    by('ic_billing').length === 1 && by('ic_billing')[0].record_id === `trucking:tst-${ghost}-row` && by('ic_billing')[0].reason === 'sweep',
    JSON.stringify(by('ic_billing')));
}

// ── T6: the stamp after a lock wait ─────────────────────────────────────────
async function testStampAfterWait() {
  console.log('\n[T6 a remover that waited on the list\'s lock stamps a later version]');
  await fresh();
  await seed(TRUCK, [office('office-1'), { id: 'tst-8601-row' }]);
  await other.query('BEGIN');
  await other.query(`SELECT 1 FROM app_data WHERE key = $1 FOR UPDATE`, [S(TRUCK)]);
  const removing = quiet(() => T.removeTruckingRows(sqlTag, CO, entry(8601))).catch(e => e);
  await sleep(400);
  const [w] = (await other.query(
    `UPDATE app_data SET value = value || $2::jsonb, updated_at = clock_timestamp() WHERE key = $1 RETURNING updated_at`,
    [S(TRUCK), JSON.stringify([office('office-2')])])).rows;
  await other.query('COMMIT');
  const res = await removing;
  const v = await blob(TRUCK) || [];
  const at = await version(TRUCK);
  assert('T6 the remover\'s stamp is later than the write it waited for (before: the statement\'s start, earlier)',
    !(res instanceof Error) && at > w.updated_at, `${res instanceof Error ? res.message : ''} ${at && at.toISOString()} vs ${w.updated_at.toISOString()}`);
  assert('T6 …and the row that write added stays', same(ids(v).sort(), ['office-1', 'office-2']), JSON.stringify(ids(v)));
}

// ── T7, T13, T14: approve, un-approve, re-approve ───────────────────────────
async function testReapprove() {
  console.log('\n[T7 T13 T14 approve, un-approve, re-approve: nothing stays tombstoned]');
  await fresh();
  // Other Billing (T7) and Dust Control Tracking (T14): one leg each way.
  const id = await submitted(DUST_DAY({ work_date: '2026-10-09' }));
  const DUST_BODY = {
    trucking: { haul_fee: '100', unit: '1000' },
    dust: { rows: [{ dest: 'ob', material: 'Test Stone', mu: 'TON' }, { dest: 'dust', location: 'Test Pad' }] },
  };
  let r = await quiet(() => approve(id, DUST_BODY));
  const obIds = (await blob(OB) || []).filter(x => String(x.id).startsWith(`tso-${id}-`)).map(x => x.id);
  const dustIds = (await q(`SELECT id FROM dust_control_entries WHERE company_code = $1 AND id LIKE $2`, [CO, `tsd-${id}-%`])).map(x => x.id);
  await quiet(() => unapprove(id));
  const obTombs = (await tombs('dust_ob_row')).filter(x => obIds.includes(x.record_id));
  const dustTombs = (await tombs('dust_row')).filter(x => dustIds.includes(x.record_id));
  assert('T7 un-approve tombstones the Other Billing rows (before: none)',
    r.statusCode === 200 && obIds.length === 1 && obTombs.length === 1 && obTombs[0].reason === 'unapproved',
    `${r.statusCode} ${JSON.stringify(r.body)} ${JSON.stringify(obIds)} ${JSON.stringify(obTombs)}`);
  assert('T14 …and the Dust Control Tracking row (before: none)',
    dustIds.length === 1 && dustTombs.length === 1 && dustTombs[0].reason === 'unapproved' && dustTombs[0].scope === 'dust_control_entries',
    `${JSON.stringify(dustIds)} ${JSON.stringify(dustTombs)}`);
  r = await quiet(() => approve(id, DUST_BODY));
  const obNow = (await blob(OB) || []).filter(x => String(x.id).startsWith(`tso-${id}-`)).map(x => x.id);
  assert('T7 the re-approval writes the Other Billing rows again and lifts their tombstones',
    r.statusCode === 200 && same(obNow, obIds) && (await tombs('dust_ob_row')).filter(x => obIds.includes(x.record_id)).length === 0,
    JSON.stringify(await tombs('dust_ob_row')));
  assert('T14 …and the Dust Control Tracking row\'s',
    (await tombs('dust_row')).filter(x => dustIds.includes(x.record_id)).length === 0, JSON.stringify(await tombs('dust_row')));

  // T13: a Truck Tracking haul whose billing entry was removed with it.
  await fresh();
  const hid = await submitted(HAUL({ work_date: '2026-10-10' }));
  await quiet(() => approve(hid));
  const rowId = `tst-${hid}-row`;
  await seed(IC, [{ id: 'ic-test-13', source: 'trucking', source_id: rowId, total: 800 }]);
  await quiet(() => unapprove(hid));
  const written = await tombs('ic_billing', `trucking:${rowId}`);
  await quiet(() => approve(hid));
  const standing = await tombs('ic_billing', `trucking:${rowId}`);
  const removedList = await blob('fct_intercompany_removed_entries');
  assert('T13 un-approve tombstones the billing entry, the removed list empty; the re-approval lifts it (before: none written)',
    written.length === 1 && standing.length === 0 && !(Array.isArray(removedList) && removedList.length),
    `${JSON.stringify(written)} ${JSON.stringify(standing)} ${JSON.stringify(removedList)}`);
  const truckStanding = await tombs('truck_entry', rowId);
  assert('T13 …and the Truck Tracking row\'s own tombstone is lifted by the re-approval',
    truckStanding.length === 0 && ids(await blob(TRUCK)).includes(rowId), JSON.stringify(truckStanding));
}

// ── T8: the last injected row takes its mirror row ──────────────────────────
async function testLastRowMirror() {
  console.log('\n[T8 the last injected row out of a list takes its mirror row]');
  await fresh();
  const E = entry(8801, { division: 'quarry' });
  await T.insertQuarryRowsForDests(sqlTag, CO, E, [quarryDest('daily')]);
  const qid = ids(await blob(QD))[0];
  const mirrored = (await q(`SELECT id FROM quarry_daily_entries WHERE company_code = $1`, [CO])).map(x => x.id);
  await T.removeSplitDestinationRows(sqlTag, CO, E, { keep: new Set(['trucking', 'dust']) });
  let left = (await q(`SELECT id FROM quarry_daily_entries WHERE company_code = $1`, [CO])).map(x => x.id);
  assert('T8 removeQuarryRows: the mirror row goes with the last row', same(mirrored, [qid]) && left.length === 0, `${JSON.stringify(mirrored)} → ${JSON.stringify(left)}`);

  await T.insertTruckingRow(sqlTag, CO, entry(8802), { haul_fee: 100 });
  await quiet(() => T.removeTruckingRows(sqlTag, CO, entry(8802)));
  left = (await q(`SELECT id FROM truck_division_entries WHERE company_code = $1`, [CO])).map(x => x.id);
  assert('T8 removeTruckingRows: the mirror row goes with the last row', left.length === 0 && same(await blob(TRUCK), []), JSON.stringify(left));

  await quiet(() => qsales._test.injectSalesRow(sqlTag, CO, sub(8803)));
  const salesMirrored = (await q(`SELECT id FROM quarry_sales_entries WHERE company_code = $1`, [CO])).length;
  await quiet(() => qsales._test.removeSalesRow(sqlTag, CO, 8803));
  left = (await q(`SELECT id FROM quarry_sales_entries WHERE company_code = $1`, [CO])).map(x => x.id);
  assert('T8 removeSalesRow: the mirror row goes with the last row', salesMirrored === 1 && left.length === 0, `${salesMirrored} ${JSON.stringify(left)}`);

  await seed(IC, [{ id: 'ic-test-8', source: 'trucking', source_id: 'tst-8804-row', total: 100 }]);
  await q(`INSERT INTO intercompany_billing_entries (id, company_code, source, source_id) VALUES ('ic-test-8', $1, 'trucking', 'tst-8804-row')`, [CO]);
  await quiet(() => TI.removeIcBillingEntries(sqlTag, CO, 'trucking', ['tst-8804-row']));
  left = (await q(`SELECT id FROM intercompany_billing_entries WHERE company_code = $1`, [CO])).map(x => x.id);
  assert('T8 removeIcBillingEntries: the mirror row goes with the last entry', left.length === 0 && same(await blob(IC), []), JSON.stringify(left));
}

// ── T9: the shape kept ──────────────────────────────────────────────────────
async function testShape() {
  console.log('\n[T9 the stored rows, the server\'s stamps aside, are what was written before]');
  await fresh();
  const o = [office('office-1'), office('office-2')];
  await seed(TRUCK, o);
  const truckRows = await T.insertTruckingRows(sqlTag, CO, entry(8901), { rows: [
    { company: 'Test Hauling Co', start_time: '07:00', end_time: '11:00', haul_fee: 100 },
    { company: 'Test Gravel Co', start_time: '11:00', end_time: '15:00', haul_fee: 90 },
  ] });
  assert('T9 Truck Tracking: the office\'s rows, then the hauls as returned, in leg order',
    same(strip(await blob(TRUCK)), o.concat(truckRows)), JSON.stringify(strip(await blob(TRUCK))));

  await seed(QD, o);
  const E = entry(8902, { division: 'quarry' });
  const expectQ = await T.buildQuarryRow(sqlTag, CO, E, 'daily', quarryFields('daily'), { jobId: 'daily:loc-test-1', jobLabel: 'Test Pit', hours: 4, seq: 1 });
  await T.insertQuarryRowsForDests(sqlTag, CO, E, [quarryDest('daily')]);
  // The row id carries the moment it was built; everything else is fixed.
  const noId = arr => arr.map(r => Object.assign({}, r, { id: String(r.id).replace(/^(tsq-\d+-)\d+(-\d+)$/, '$1*$2') }));
  assert('T9 Quarry Daily: the office\'s rows, then the built row',
    same(noId(strip(await blob(QD))), noId(o.concat([expectQ]))), JSON.stringify(strip(await blob(QD))));

  await seed(OB, o);
  const obRows = await T.insertObRows(sqlTag, CO, dustEntry(8903), [{ dest: 'ob', material: 'Test Stone' }, { dest: 'dust' }, { dest: 'ob', material: 'Test Sand' }]);
  assert('T9 Other Billing: the office\'s rows, then the legs as returned', same(strip(await blob(OB)), o.concat(obRows)), JSON.stringify(strip(await blob(OB))));

  await seed(EES, o);
  const eesRow = await T.insertEesOtherRow(sqlTag, CO, eesEntry(8904));
  assert('T9 EES: the office\'s rows, then the row as returned', same(strip(await blob(EES)), o.concat([eesRow])), JSON.stringify(strip(await blob(EES))));

  await seed(QS, o);
  const saleRow = await quiet(() => qsales._test.injectSalesRow(sqlTag, CO, sub(8905)));
  assert('T9 Sales Tracking: the sale first, then the office\'s rows', same(strip(await blob(QS)), [saleRow].concat(o)), JSON.stringify(strip(await blob(QS))));

  // The quarry tab reads every row through its normalizers, which build each
  // row from named fields: a stamp never reaches a cell or a save.
  const page = fs.readFileSync(path.join(ROOT, 'quarry.html'), 'utf8');
  const ctx = vm.createContext({});
  const constOf = name => (page.match(new RegExp(`const ${name} = \\[[\\s\\S]*?\\];`)) || [''])[0];
  vm.runInContext([constOf('DAILY_NUM_FIELDS'), constOf('CRUSH_NUM_FIELDS'),
    fnSource(page, 'normalizeDailyRow'), fnSource(page, 'normalizeCrushRow'), fnSource(page, 'normalizeSalesRow'),
    'this.N = { normalizeDailyRow, normalizeCrushRow, normalizeSalesRow };'].join('\n'), ctx);
  const stamped = Object.assign({}, expectQ, { _c: '2026-10-01T00:00:00.000Z', _t: '2026-10-01T00:00:00.000Z', _l: '2026-10-01T00:00:00.000Z' });
  const noStamp = row => !Object.keys(row).some(k => k.startsWith('_'));
  assert('T9 quarry.html\'s normalizers drop the stamps (Daily, Crushing, Sales)',
    noStamp(ctx.N.normalizeDailyRow(stamped)) && noStamp(ctx.N.normalizeCrushRow(stamped)) && noStamp(ctx.N.normalizeSalesRow(Object.assign({}, saleRow, { _c: 'x', _l: 'y' })))
      && same(ctx.N.normalizeDailyRow(stamped), ctx.N.normalizeDailyRow(expectQ)));
  // Truck Tracking's and Dust Control's grids read each row's named fields:
  // their renders walk no row's keys, and no page reads a stamp.
  const truckPage = fs.readFileSync(path.join(ROOT, 'trucking.html'), 'utf8');
  const dustPage = fs.readFileSync(path.join(ROOT, 'dust.html'), 'utf8');
  const walksRow = src => /Object\.(keys|entries|values)\(\s*(r|e|row|entry|t)\s*\)/.test(src);
  const readsStamp = src => /\._(c|t|l|r|a|ab)\b|\[\s*['"]_(c|t|l|r|a|ab)['"]\s*\]/.test(src);
  // One stamp is read, since the Quarry page's build 1 (7B-2): a Sales line
  // read from the server keeps its _l (the version it was read at) in
  // normalizeSalesRow, and nowhere else on the page.
  const salesNorm = fnSource(page, 'normalizeSalesRow');
  assert('T9 trucking.html\'s and dust.html\'s grids walk no row\'s keys, and no page reads a stamp (but a Sales line\'s _l in normalizeSalesRow)',
    !walksRow(fnSource(truckPage, 'renderTrackingTab')) && !walksRow(fnSource(dustPage, 'renderTable'))
      && !readsStamp(truckPage) && !readsStamp(dustPage) && !readsStamp(page.replace(salesNorm, '')));
  const kept = ctx.N.normalizeSalesRow(Object.assign({}, saleRow, { _c: 'x', _t: 'x', _r: 'x', _a: 'x', _ab: 'x', _l: 'y' }), { fromServer: true });
  assert('T9 …a Sales line read from the server keeps its _l and no other stamp',
    same(Object.keys(kept).filter(k => k.startsWith('_')), ['_l']) && kept._l === 'y', JSON.stringify(kept));
}

// ── T11, T12: the mirror and the list, interleaved ──────────────────────────
async function testMirrorInterleaved() {
  console.log('\n[T11 T12 the mirror stays with the list when writers interleave]');
  await fresh();
  const A = entry(9101), B = entry(9102);
  let fired = false;
  before = async (text, values) => {
    if (fired || !/^\s*INSERT INTO truck_division_entries/i.test(text) || values[0] !== `tst-${A.id}-row`) return;
    fired = true;
    await T.insertTruckingRow(sqlTag, CO, B, { haul_fee: 100 });
  };
  await quiet(() => T.insertTruckingRow(sqlTag, CO, A, { haul_fee: 100 }));
  before = null;
  let m = (await q(`SELECT id FROM truck_division_entries WHERE company_code = $1 ORDER BY id`, [CO])).map(x => x.id);
  assert('T11 B\'s list write between A\'s list write and A\'s mirror upsert: both hauls mirrored',
    fired && same(m, [`tst-${A.id}-row`, `tst-${B.id}-row`]), JSON.stringify(m));

  await fresh();
  const X = entry(9103);
  await T.insertTruckingRow(sqlTag, CO, X, { haul_fee: 100 });
  fired = false;
  before = async (text) => {
    if (fired || !/^\s*DELETE FROM truck_division_entries/i.test(text)) return;
    fired = true;
    await T.insertTruckingRow(sqlTag, CO, X, { haul_fee: 100 });
  };
  await quiet(() => T.removeTruckingRows(sqlTag, CO, X));
  before = null;
  m = (await q(`SELECT id FROM truck_division_entries WHERE company_code = $1`, [CO])).map(x => x.id);
  const v = await blob(TRUCK) || [];
  assert('T12 a re-approval between the remover\'s list write and its mirror delete: the haul is in both (before: the mirror lost it)',
    fired && ids(v).includes(`tst-${X.id}-row`) && m.includes(`tst-${X.id}-row`), `${JSON.stringify(ids(v))} ${JSON.stringify(m)}`);
}

// ── T15: a row added during the remover's lock wait ─────────────────────────
async function testLockedRemover() {
  console.log('\n[T15 a row added while un-approve waited on the lock is removed with it]');
  await fresh();
  const E = entry(9201, { division: 'quarry' });
  await T.insertQuarryRowsForDests(sqlTag, CO, E, [quarryDest('daily')]);
  const first = ids(await blob(QD))[0];
  await other.query('BEGIN');
  await other.query(`SELECT 1 FROM app_data WHERE key = $1 FOR UPDATE`, [S(QD)]);
  const removing = quiet(() => T.removeSplitDestinationRows(sqlTag, CO, E, {
    keep: new Set(['trucking', 'dust']), tomb: { reason: 'unapproved', via: 'payroll-unapprove', by: 'tqboffice' },
  })).catch(e => e);
  await sleep(400);
  const added = `tsq-${E.id}-2`;
  await other.query(`UPDATE app_data SET value = value || $2::jsonb, updated_at = clock_timestamp() WHERE key = $1`,
    [S(QD), JSON.stringify([{ id: added, date: '2026-10-06', hours: 2, rate: 30 }])]);
  await other.query(`INSERT INTO quarry_daily_entries (id, company_code, hours) VALUES ($1, $2, 2)`, [added, CO]);
  await other.query('COMMIT');
  const res = await removing;
  const v = await blob(QD) || [];
  const t = (await tombs('quarry_row')).map(x => x.record_id).sort();
  const m = (await q(`SELECT id FROM quarry_daily_entries WHERE company_code = $1`, [CO])).map(x => x.id);
  assert('T15 both rows out of the list, a tombstone and a mirror delete for each (before: no tombstones)',
    !(res instanceof Error) && v.length === 0 && same(t, [first, added].sort()) && m.length === 0,
    `${res instanceof Error ? res.message : ''} ${JSON.stringify(ids(v))} ${JSON.stringify(t)} ${JSON.stringify(m)}`);
}

// ── T16: every list leased ──────────────────────────────────────────────────
async function testBudget() {
  console.log('\n[T16 every list the approve writes is leased: it rolls back within the budget]');
  await fresh();
  const id = await submitted(HAUL({ work_date: '2026-10-11' }));
  await q(`INSERT INTO blob_write_leases (key, holder, until) VALUES ($1, 'tqb-test-holder', clock_timestamp() + interval '60 seconds')
           ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until`, [S(TRUCK)]);
  const t0 = Date.now();
  const r = await quiet(() => approve(id));
  const took = Date.now() - t0;
  const [row] = await q(`SELECT status FROM timesheet_entries WHERE id = $1`, [id]);
  const v = await blob(TRUCK) || [];
  assert('T16 answered 500 inside the 8 s budget plus 2 s, the entry still pending, nothing in Truck Tracking (before: no lease read, approved)',
    r.statusCode === 500 && took < 10000 && row.status === 'submitted' && !v.some(x => String(x.id).startsWith(`tst-${id}-`)),
    `${r.statusCode} ${took} ms ${row.status} ${JSON.stringify(ids(v))}`);
  await q(`DELETE FROM blob_write_leases WHERE key = $1`, [S(TRUCK)]);
}

// ── T17: the billing mirror delete ──────────────────────────────────────────
async function testIcMirrorDelete() {
  console.log('\n[T17 a billing entry put back before its mirror delete keeps its mirror row]');
  await fresh();
  const P = { id: 'ic-test-17', source: 'trucking', source_id: 'tst-9301-row', total: 100 };
  await seed(IC, [P]);
  await q(`INSERT INTO intercompany_billing_entries (id, company_code, source, source_id) VALUES ($1, $2, 'trucking', 'tst-9301-row')`, [P.id, CO]);
  let fired = false;
  before = async (text) => {
    if (fired || !/^\s*DELETE FROM intercompany_billing_entries/i.test(text)) return;
    fired = true;
    await colleague(IC, [P]);
  };
  await quiet(() => TI.removeIcBillingEntries(sqlTag, CO, 'trucking', ['tst-9301-row']));
  before = null;
  const m = (await q(`SELECT id FROM intercompany_billing_entries WHERE company_code = $1`, [CO])).map(x => x.id);
  assert('T17 the page put the entry back between the list write and the mirror delete: its mirror row stays (before: deleted)',
    fired && ids(await blob(IC)).includes(P.id) && same(m, [P.id]), JSON.stringify(m));
}

// ── Helpers for the checks below ────────────────────────────────────────────
// Another writer's lease on a list, for `ms` from now.
async function lease(key, ms) {
  await q(`INSERT INTO blob_write_leases (key, holder, until) VALUES ($1, 'tqb-test-holder', clock_timestamp() + ($2::int * interval '1 millisecond'))
           ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until`, [S(key), ms]);
}
// A stored version an hour ahead of the clock (a writer whose clock ran ahead).
async function aheadOfClock(key) {
  const [r] = await q(`UPDATE app_data SET updated_at = date_trunc('milliseconds', clock_timestamp()) + interval '1 hour' WHERE key = $1 RETURNING updated_at`, [S(key)]);
  return r.updated_at;
}
const PAYROLL_CODER = { companyCode: CO, userId: 9704, username: 'tqbcoder', divisionRoles: { timesheet: 'level1', payroll: 'level2' } };
const TRUCK_L1 = { companyCode: CO, userId: 9705, username: 'tqbtruck', divisionRoles: { trucking: 'level1', dust: 'level1', quarry: 'level1' } };
const twoHauls = (a, b) => ({ trucking: { haul_fee: '100', unit: '1000', rows: [
  { start_time: '07:00', end_time: '11:00', company: a, haul_fee: '100' },
  { start_time: '11:00', end_time: '15:00', company: b, haul_fee: '100' },
].slice(0, b ? 2 : 1) } });
const resplit = (id, body) => call(payroll, 'POST', { action: 'resplit', id }, body, OFFICE);

// ── T18: a resplit that keeps a tab and drops a leg ─────────────────────────
async function testResplitDropsLeg() {
  console.log('\n[T18 a resplit that keeps a tab but drops one haul or leg tombstones it]');
  await fresh();
  // Truck Tracking: two hauls corrected to one; the dropped haul's billing
  // entry goes with it.
  let id = await submitted(HAUL({ work_date: '2026-10-12' }));
  let r = await quiet(() => approve(id, twoHauls('Test Hauling Co', 'Test Gravel Co')));
  const kept = `tst-${id}-row`, dropped = `tst-${id}-2`;
  await seed(IC, [{ id: 'ic-test-18a', source: 'trucking', source_id: kept, total: 400 },
    { id: 'ic-test-18b', source: 'trucking', source_id: dropped, total: 400 }]);
  const had = ids(await blob(TRUCK));
  r = await quiet(() => resplit(id, twoHauls('Test Hauling Co')));
  let v = ids(await blob(TRUCK));
  let t = await tombs('truck_entry');
  let ic = await tombs('ic_billing');
  assert('T18 Truck Tracking: the haul the edit dropped has a truck_entry tombstone, reason \'resplit\', by the approver; the kept haul none (before: none)',
    r.statusCode === 200 && had.includes(dropped) && !v.includes(dropped) && v.includes(kept)
      && t.length === 1 && t[0].record_id === dropped && t[0].reason === 'resplit' && t[0].via === 'payroll-resplit'
      && t[0].deleted_by === 'tqboffice' && t[0].snapshot && t[0].snapshot.id === dropped,
    `${r.statusCode} ${JSON.stringify(r.body).slice(0, 200)} ${JSON.stringify(had)} → ${JSON.stringify(v)} ${JSON.stringify(t)}`);
  assert('T18 …and its billing entry one, keyed trucking:<row id>, reason \'resplit\'; the kept haul\'s entry stays',
    ic.length === 1 && ic[0].record_id === `trucking:${dropped}` && ic[0].reason === 'resplit'
      && same(ids(await blob(IC)), ['ic-test-18a']),
    `${JSON.stringify(ic)} ${JSON.stringify(ids(await blob(IC)))}`);

  // Dust: two Other Billing legs to one, two Dust Control legs to one, two
  // EES legs to one.
  const leg = (dest, i, over = {}) => Object.assign({ dest, start_time: i === 1 ? '07:00' : '11:00', end_time: i === 1 ? '11:00' : '15:00' },
    dest === 'ob' ? { material: 'Test Stone', mu: 'TON' } : dest === 'dust' ? { location: 'Test Pad' } : { company: 'Test Energy Co', location: 'Test Yard' }, over);
  const dustBody = legs => ({ trucking: { haul_fee: '100', unit: '1000', rows: legs.map(l => ({ start_time: l.start_time, end_time: l.end_time, company: 'Test Dust Co', haul_fee: '100' })) },
    dust: { rows: legs } });
  const cases = [
    ['Other Billing', 'ob', 'dust_ob_row', `tso-`, OB],
    ['Dust Control Tracking', 'dust', 'dust_row', `tsd-`, null],
    ['EES Other', 'ees', 'dust_ees_row', `tse-`, EES],
  ];
  for (const [label, dest, kind, pre, key] of cases) {
    await fresh();
    id = await submitted(DUST_DAY({ work_date: '2026-10-13' }));
    r = await quiet(() => approve(id, dustBody([leg(dest, 1), leg(dest, 2)])));
    const rowsOf = async () => (key ? ids(await blob(key) || [])
      : (await q(`SELECT id FROM dust_control_entries WHERE company_code = $1 ORDER BY id`, [CO])).map(x => x.id))
      .filter(x => String(x).startsWith(`${pre}${id}-`));
    const before2 = await rowsOf();
    if (dest === 'ob') {
      await seed(IC, before2.map((sid, i) => ({ id: `ic-test-18-${i}`, source: 'dust-other-billing', source_id: sid, total: 100 })));
    }
    const r2 = await quiet(() => resplit(id, dustBody([leg(dest, 1, { end_time: '15:00' })])));
    const after2 = await rowsOf();
    const gone = before2.filter(x => !after2.includes(x));
    t = await tombs(kind);
    assert(`T18 ${label}: the leg the edit dropped has a ${kind} tombstone, reason 'resplit'; the kept leg none (before: none)`,
      r.statusCode === 200 && r2.statusCode === 200 && before2.length === 2 && after2.length === 1 && gone.length === 1
        && t.length === 1 && t[0].record_id === gone[0] && t[0].reason === 'resplit' && t[0].via === 'payroll-resplit',
      `${r.statusCode} ${r2.statusCode} ${JSON.stringify(r2.body).slice(0, 300)} ${JSON.stringify(before2)} → ${JSON.stringify(after2)} ${JSON.stringify(t)}`);
    if (dest === 'ob') {
      ic = await tombs('ic_billing');
      assert('T18 …the Other Billing leg\'s billing entry too, keyed dust-other-billing:<row id>',
        ic.length === 1 && ic[0].record_id === `dust-other-billing:${gone[0]}` && ic[0].reason === 'resplit', JSON.stringify(ic));
    }
  }

  // Quarry: a re-edit writes the day's row anew; the one it replaces is
  // tombstoned.
  await fresh();
  id = await submitted(HAUL({ work_date: '2026-10-14', division: 'quarry', job_id: 'daily:loc-test-1', job_label: 'Test Pit' }));
  r = await quiet(() => approve(id, { quarry: { rate: 30 } }));
  const q1 = ids(await blob(QD) || []).filter(x => String(x).startsWith(`tsq-${id}-`));
  await sleep(5);
  const r3 = await quiet(() => resplit(id, { quarry: { rate: 32 } }));
  const q2 = ids(await blob(QD) || []).filter(x => String(x).startsWith(`tsq-${id}-`));
  t = await tombs('quarry_row');
  assert('T18 Quarry Daily: the row a re-edit replaced has a quarry_row tombstone, reason \'resplit\'; the new row none',
    r.statusCode === 200 && r3.statusCode === 200 && q1.length === 1 && q2.length === 1 && q1[0] !== q2[0]
      && t.length === 1 && t[0].record_id === q1[0] && t[0].reason === 'resplit',
    `${r.statusCode} ${r3.statusCode} ${JSON.stringify(r3.body).slice(0, 300)} ${JSON.stringify(q1)} → ${JSON.stringify(q2)} ${JSON.stringify(t)}`);

  // An approve that re-writes rows is not a resplit: nothing tombstoned.
  await fresh();
  await seed(TRUCK, [{ id: 'tst-9181-row', customer: 'Test Hauling Co' }, { id: 'tst-9181-2', customer: 'Test Gravel Co' }]);
  await quiet(() => T.insertTruckingRow(sqlTag, CO, entry(9181), { haul_fee: 100 }));
  assert('T18 outside a resplit (an approve writing the day again) a dropped haul leaves no tombstone',
    (await tombs()).length === 0 && !ids(await blob(TRUCK)).includes('tst-9181-2'), JSON.stringify(await tombs()));
}

// ── T19: a remover and another writer's lease ───────────────────────────────
async function testRemoverLease() {
  console.log('\n[T19 a remover holds back while another writer\'s lease stands]');
  await fresh();
  await seed(TRUCK, [office('office-1'), { id: 'tst-9191-row' }]);
  await lease(TRUCK, 60000);
  const v0 = await version(TRUCK);
  let err = null;
  try { await quiet(() => IS.withWaitBudget(() => T.removeTruckingRows(sqlTag, CO, entry(9191)), 600)); } catch (e) { err = e; }
  assert('T19 a lease that outlasts the wait: the remover gives up (BLOB_BUSY) and the list is as it was',
    err && err.code === 'BLOB_BUSY' && same(ids(await blob(TRUCK)), ['office-1', 'tst-9191-row']) && +(await version(TRUCK)) === +v0,
    `${err ? err.code + ' ' + err.message : 'no error'} ${JSON.stringify(ids(await blob(TRUCK)))}`);

  await lease(TRUCK, 700);
  let during = null;
  const peek = sleep(350).then(async () => { during = ids(await blob(TRUCK)); });
  const t0 = Date.now();
  err = null;
  try { await quiet(() => IS.withWaitBudget(() => T.removeTruckingRows(sqlTag, CO, entry(9191)))); } catch (e) { err = e; }
  const took = Date.now() - t0;
  await peek;
  assert('T19 a lease that ends: nothing is written while it stands, the row is taken out once it ends',
    !err && same(during, ['office-1', 'tst-9191-row']) && took >= 500 && same(ids(await blob(TRUCK)), ['office-1']),
    `${err ? err.message : ''} during ${JSON.stringify(during)} took ${took} ms, after ${JSON.stringify(ids(await blob(TRUCK)))}`);
  await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [`${CO}:%`]);
}

// ── T20: versions later than a stored one ahead of the clock ────────────────
async function testStampAhead() {
  console.log('\n[T20 every write stamps a version later than the stored one, even one ahead of the clock]');
  await fresh();
  await seed(TRUCK, [office('office-1'), { id: 'tst-9201-row' }]);
  let ahead = await aheadOfClock(TRUCK);
  await quiet(() => T.removeTruckingRows(sqlTag, CO, entry(9201)));
  let at = await version(TRUCK);
  assert('T20 a remover: later than a stored version an hour ahead of the clock', +at > +ahead && ids(await blob(TRUCK)).length === 1,
    `${at && at.toISOString()} vs ${ahead.toISOString()}`);

  await seed(QD, [office('office-1')]);
  ahead = await aheadOfClock(QD);
  await quiet(() => T.insertQuarryRowsForDests(sqlTag, CO, entry(9202, { division: 'quarry' }), [quarryDest('daily')]));
  at = await version(QD);
  assert('T20 an injection: later than it too', +at > +ahead && ids(await blob(QD)).length === 2, `${at && at.toISOString()} vs ${ahead.toISOString()}`);

  await seed(TRUCK, [office('office-1', { task_number: 'TR-0001' }), { id: 'tst-9203-row', task_number: '' }]);
  ahead = await aheadOfClock(TRUCK);
  await quiet(() => TI.setTruckBlobTaskNumbers(sqlTag, CO, [{ id: 'tst-9203-row', task_number: 'TR-0002' }]));
  at = await version(TRUCK);
  const numbered = (await blob(TRUCK)).find(x => x.id === 'tst-9203-row');
  assert('T20 the task numbers: later than it too (before: NOW(), an hour earlier)',
    +at > +ahead && numbered && numbered.task_number === 'TR-0002', `${at && at.toISOString()} vs ${ahead.toISOString()} ${JSON.stringify(numbered)}`);

  await seed(TRUCK, [office('office-1', { task_number: 'TR-0001' }), { id: 'tst-9204-row', task_number: '' }]);
  await lease(TRUCK, 60000);
  let err = null;
  try { await quiet(() => IS.withWaitBudget(() => TI.setTruckBlobTaskNumbers(sqlTag, CO, [{ id: 'tst-9204-row', task_number: 'TR-0002' }]), 600)); } catch (e) { err = e; }
  const still = (await blob(TRUCK)).find(x => x.id === 'tst-9204-row');
  assert('T20 the task numbers hold back under another writer\'s lease and give up after the wait (before: written under it)',
    err && err.code === 'BLOB_BUSY' && still && still.task_number === '', `${err ? err.code : 'no error'} ${JSON.stringify(still)}`);
  await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [`${CO}:%`]);
}

// ── T21: the budget ─────────────────────────────────────────────────────────
async function testSharedBudget() {
  console.log('\n[T21 one budget for an approve\'s writes, started at its first list write]');
  await fresh();
  // Truck Tracking is free after 5 s; Other Billing never is. One budget:
  // the approve gives up 8 s after its first list write. A budget per write
  // would wait 5 s, then 8 s more.
  let id = await submitted(DUST_DAY({ work_date: '2026-10-15' }));
  await lease(TRUCK, 5000);
  await lease(OB, 60000);
  let t0 = Date.now();
  let r = await quiet(() => approve(id, { trucking: { haul_fee: '100', unit: '1000' }, dust: { rows: [{ dest: 'ob', material: 'Test Stone', mu: 'TON' }] } }));
  let took = Date.now() - t0;
  let [row] = await q(`SELECT status FROM timesheet_entries WHERE id = $1`, [id]);
  assert('T21 two busy lists: the approve rolls back within one budget plus 2 s, not one per list',
    r.statusCode === 500 && took < 10000 && row.status === 'submitted' && !ids(await blob(TRUCK) || []).some(x => String(x).startsWith(`tst-${id}-`)),
    `${r.statusCode} ${took} ms ${row.status} ${JSON.stringify(ids(await blob(TRUCK) || []))}`);
  await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [`${CO}:%`]);

  // A slow start (the database waking up) does not use the budget: a save
  // that races the approve after 8 s is still met by a second attempt.
  await fresh();
  await seed(TRUCK, [office('office-1')]);
  id = await submitted(HAUL({ work_date: '2026-10-16' }));
  let slept = false, raced = false;
  before = async (text, values) => {
    if (!slept) { slept = true; await sleep(8200); return; }
    if (!raced && isWrite(text) && values.includes(S(TRUCK))) { raced = true; await colleague(TRUCK, [office('office-2')]); }
  };
  r = await quiet(() => approve(id));
  before = null;
  [row] = await q(`SELECT status FROM timesheet_entries WHERE id = $1`, [id]);
  const v = ids(await blob(TRUCK) || []);
  assert('T21 a first statement 8.2 s slow, then a save between the approve\'s read and write: approved, both rows kept (before: rolled back)',
    raced && r.statusCode === 200 && row.status === 'approved' && v.includes('office-1') && v.includes('office-2') && v.includes(`tst-${id}-row`),
    `${raced} ${r.statusCode} ${JSON.stringify(r.body).slice(0, 300)} ${row.status} ${JSON.stringify(v)}`);
}

// ── T22: un-approve with a busy tab ─────────────────────────────────────────
async function testBusyTeardown() {
  console.log('\n[T22 un-approve with a busy tab: refused whole, or waited out and finished]');
  await fresh();
  const DUST_BODY = {
    trucking: { haul_fee: '100', unit: '1000' },
    dust: { rows: [{ dest: 'ob', material: 'Test Stone', mu: 'TON' }, { dest: 'dust', location: 'Test Pad' }] },
  };
  let id = await submitted(DUST_DAY({ work_date: '2026-10-17' }));
  let r = await quiet(() => approve(id, DUST_BODY));
  const state = async eid => ({
    truck: ids(await blob(TRUCK) || []).filter(x => String(x).startsWith(`tst-${eid}-`)).length,
    ob: ids(await blob(OB) || []).filter(x => String(x).startsWith(`tso-${eid}-`)).length,
    dust: (await q(`SELECT id FROM dust_control_entries WHERE company_code = $1 AND id LIKE $2`, [CO, `tsd-${eid}-%`])).length,
    status: (await q(`SELECT status FROM timesheet_entries WHERE id = $1`, [eid]))[0].status,
  });
  const was = await state(id);
  await lease(OB, 60000);
  let t0 = Date.now();
  r = await quiet(() => unapprove(id));
  let took = Date.now() - t0;
  let now = await state(id);
  assert('T22 Other Billing busy the whole wait: answered within the budget plus 2 s, in plain words, nothing changed — every row still in its tab, the entry approved, no tombstone (before: 500 "Database error", Truck Tracking and Dust Control rows gone, the entry approved)',
    r.statusCode === 503 && took < 10000 && /^Nothing was changed: /.test(r.body && r.body.error)
      && was.truck === 1 && was.ob === 1 && was.dust === 1 && same(now, was) && now.status === 'approved' && (await tombs()).length === 0,
    `${r.statusCode} ${took} ms ${JSON.stringify(r.body)} ${JSON.stringify(was)} → ${JSON.stringify(now)} ${JSON.stringify(await tombs())}`);
  await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [`${CO}:%`]);

  // Other Billing busy for 5 s, then Truck Tracking taken for 4.5 s just as
  // its rows come out: more than one budget in all, and still finished.
  let fired = false;
  before = async (text, values) => {
    if (fired || !/^\s*WITH cur AS MATERIALIZED/i.test(text) || !values.includes(S(TRUCK))) return;
    fired = true;
    await lease(TRUCK, 4500);
  };
  await lease(OB, 5000);
  t0 = Date.now();
  r = await quiet(() => unapprove(id));
  took = Date.now() - t0;
  before = null;
  now = await state(id);
  assert('T22 a lease met after the un-approve began: waited out and finished — every row out, the entry pending (without a fresh budget to finish: half done)',
    fired && r.statusCode === 200 && took > 8000 && now.truck === 0 && now.ob === 0 && now.dust === 0 && now.status === 'submitted',
    `${fired} ${r.statusCode} ${took} ms ${JSON.stringify(r.body).slice(0, 300)} ${JSON.stringify(now)}`);
  await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [`${CO}:%`]);

  // A lease on a list this day has no rows in holds nothing back.
  await fresh();
  id = await submitted(HAUL({ work_date: '2026-10-18' }));
  await quiet(() => approve(id));
  await lease(EES, 60000);
  t0 = Date.now();
  r = await quiet(() => unapprove(id));
  took = Date.now() - t0;
  assert('T22 a busy list this day never posted to holds nothing back', r.statusCode === 200 && took < 3000, `${r.statusCode} ${took} ms`);
  await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [`${CO}:%`]);
}

// ── T23: the quarry mirrors ─────────────────────────────────────────────────
async function testQuarryMirrors() {
  console.log('\n[T23 the quarry mirrors follow the list as it is stored]');
  await fresh();
  const E = entry(9231, { division: 'quarry' });
  await seed(QD, [office('office-1', { hours: 1, rate: 1 })]);
  await T.insertQuarryRowsForDests(sqlTag, CO, E, [quarryDest('daily')]);
  const X = (await blob(QD)).find(r => String(r.id).startsWith('tsq-9231-'));
  let fired = false;
  before = async (text) => {
    if (fired || !/^\s*DELETE FROM quarry_daily_entries/i.test(text)) return;
    fired = true;
    await colleague(QD, arr => (arr.some(r => r.id === X.id) ? arr : arr.concat([X])));
  };
  await quiet(() => T.removeSplitDestinationRows(sqlTag, CO, E, { keep: new Set(['trucking', 'dust']) }));
  before = null;
  let m = (await q(`SELECT id FROM quarry_daily_entries WHERE company_code = $1 ORDER BY id`, [CO])).map(x => x.id);
  assert('T23 Quarry Daily: a row put back between the remover\'s list write and its mirror delete keeps its mirror row (the delete and the sync both)',
    fired && ids(await blob(QD)).includes(X.id) && m.includes(X.id), `${JSON.stringify(ids(await blob(QD)))} ${JSON.stringify(m)}`);

  await fresh();
  await seed(QS, [office('office-s1', { tons: 5, pricePerTon: 10 })]);
  const sale = await quiet(() => qsales._test.injectSalesRow(sqlTag, CO, sub(9232)));
  const S1 = (await blob(QS)).find(r => r.id === sale.id);
  fired = false;
  before = async (text) => {
    if (fired || !/^\s*DELETE FROM quarry_sales_entries/i.test(text)) return;
    fired = true;
    await colleague(QS, arr => (arr.some(r => r.id === S1.id) ? arr : [S1].concat(arr)));
  };
  await quiet(() => qsales._test.removeSalesRow(sqlTag, CO, 9232));
  before = null;
  m = (await q(`SELECT id FROM quarry_sales_entries WHERE company_code = $1 ORDER BY id`, [CO])).map(x => x.id);
  assert('T23 Sales Tracking: the same for a sale',
    fired && ids(await blob(QS)).includes(S1.id) && m.includes(S1.id), `${JSON.stringify(ids(await blob(QS)))} ${JSON.stringify(m)}`);

  // A sync handed a version the list has moved on from changes nothing.
  await fresh();
  await T.insertQuarryRowsForDests(sqlTag, CO, entry(9233, { division: 'quarry' }), [quarryDest('daily')]);
  const before3 = (await q(`SELECT id, hours::float8 AS hours FROM quarry_daily_entries WHERE company_code = $1 ORDER BY id`, [CO]));
  const stale = '2001-01-01T00:00:00.000000Z';
  for (const key of [QD, QC, QS]) {
    await SN.syncForKey(sqlTag, CO, key, [Object.assign(office('office-z'), { hours: 9, tons: 9, pricePerTon: 9 })], stale);
  }
  const after3 = (await q(`SELECT id, hours::float8 AS hours FROM quarry_daily_entries WHERE company_code = $1 ORDER BY id`, [CO]));
  const others = (await q(`SELECT (SELECT count(*) FROM quarry_crushing_entries WHERE company_code = $1)::int AS c,
                                  (SELECT count(*) FROM quarry_sales_entries WHERE company_code = $1)::int AS s`, [CO]))[0];
  assert('T23 a quarry sync on a version the list has moved on from deletes and writes nothing (Daily, Crushing, Sales)',
    before3.length === 1 && same(after3, before3) && others.c === 0 && others.s === 0, `${JSON.stringify(before3)} → ${JSON.stringify(after3)} ${JSON.stringify(others)}`);
}

// ── T24: the truck mirror's upsert ──────────────────────────────────────────
async function testTruckMirrorUpsert() {
  console.log('\n[T24 the truck mirror is written only for the haul the list holds, as that write left it]');
  await fresh();
  const A = entry(9241);
  let fired = false;
  before = async (text, values) => {
    if (fired || !/^\s*INSERT INTO truck_division_entries/i.test(text) || values[0] !== `tst-${A.id}-row`) return;
    fired = true;
    await colleague(TRUCK, arr => arr.filter(r => r.id !== `tst-${A.id}-row`));
  };
  await quiet(() => T.insertTruckingRow(sqlTag, CO, A, { haul_fee: 100 }));
  before = null;
  let m = (await q(`SELECT id FROM truck_division_entries WHERE company_code = $1`, [CO])).map(x => x.id);
  assert('T24 a haul taken out of the list between its write and its mirror upsert gets no mirror row',
    fired && m.length === 0 && !ids(await blob(TRUCK)).includes(`tst-${A.id}-row`), JSON.stringify(m));

  await fresh();
  const B = entry(9242);
  fired = false;
  before = async (text, values) => {
    if (fired || !/^\s*INSERT INTO truck_division_entries/i.test(text) || values[0] !== `tst-${B.id}-row`) return;
    fired = true;
    await T.insertTruckingRow(sqlTag, CO, B, { haul_fee: 90 });
  };
  await quiet(() => T.insertTruckingRow(sqlTag, CO, B, { haul_fee: 100 }));
  before = null;
  const [mr] = await q(`SELECT haul_fee::float8 AS fee FROM truck_division_entries WHERE company_code = $1 AND id = $2`, [CO, `tst-${B.id}-row`]);
  const stored = (await blob(TRUCK)).find(r => r.id === `tst-${B.id}-row`);
  assert('T24 two edits of one haul whose mirror writes land in the other order: the mirror has the fee the list has',
    fired && stored && Number(stored.haul_fee) === 90 && mr && mr.fee === 90, `${JSON.stringify(stored && stored.haul_fee)} ${JSON.stringify(mr)}`);
}

// ── T25: stamps, order, the store list ──────────────────────────────────────
async function testStampsOrderStores() {
  console.log('\n[T25 injected rows carry their write\'s stamps; removers keep the order]');
  await fresh();
  await T.insertTruckingRow(sqlTag, CO, entry(9251), { haul_fee: 100 });
  const [ver] = await q(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM app_data WHERE key = $1`, [S(TRUCK)]);
  const row = (await blob(TRUCK)).find(r => r.id === 'tst-9251-row');
  await T.insertQuarryRowsForDests(sqlTag, CO, entry(9252, { division: 'quarry' }), [quarryDest('daily')]);
  const [qver] = await q(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM app_data WHERE key = $1`, [S(QD)]);
  const qrow = (await blob(QD))[0];
  assert('T25 an injected row\'s _c and _t are the version of the write that put it there (Truck Tracking, Quarry Daily)',
    row && row._c === ver.v && row._t === ver.v && row._l === ver.v && qrow && qrow._c === qver.v && qrow._t === qver.v,
    `${JSON.stringify(row)} ${ver.v} ${JSON.stringify(qrow)} ${qver.v}`);

  await seed(TRUCK, [office('office-c'), { id: 'tst-9253-row' }, office('office-a'), { id: 'tst-9253-2' }, office('office-b')]);
  await quiet(() => T.removeTruckingRows(sqlTag, CO, entry(9253)));
  assert('T25 a remover keeps every other row in its place', JSON.stringify(ids(await blob(TRUCK))) === JSON.stringify(['office-c', 'office-a', 'office-b']),
    JSON.stringify(ids(await blob(TRUCK))));

  assert('T25 blob-entries\' store list names the four kinds these lists are written under',
    BE.STORES.quarry_row === 'fct_quarry_daily, fct_quarry_crushing' && BE.STORES.quarry_sale === QS
      && BE.STORES.truck_entry === TRUCK && BE.STORES.ic_billing === IC, JSON.stringify(BE.STORES));
}

// ── T26: un-approve's own check ─────────────────────────────────────────────
async function testUnapproveRefused() {
  console.log('\n[T26 un-approve is refused to a payroll coder]');
  await fresh();
  await q(`INSERT INTO users (id, company_code, username, password_hash, role) VALUES (9704, $1, 'tqbcoder', 'x', 'level1') ON CONFLICT (id) DO NOTHING`, [CO]);
  const id = await submitted(HAUL({ work_date: '2026-10-19' }));
  await quiet(() => approve(id));
  const r = await quiet(() => call(payroll, 'POST', { action: 'unapprove', id }, {}, PAYROLL_CODER));
  const [row] = await q(`SELECT status FROM timesheet_entries WHERE id = $1`, [id]);
  assert('T26 a payroll coder (level 2) is refused: 403, the entry still approved, its haul still in Truck Tracking',
    r.statusCode === 403 && r.body && r.body.error === 'Payroll admin access is required' && row.status === 'approved'
      && ids(await blob(TRUCK)).includes(`tst-${id}-row`) && (await tombs()).length === 0,
    `${r.statusCode} ${JSON.stringify(r.body)} ${row.status}`);
}

// ── T27: the tabs' reads ────────────────────────────────────────────────────
async function testReads() {
  console.log('\n[T27 the tabs\' reads: no write stamps, and a busy list does not hold a read]');
  await fresh();
  const id = await submitted(DUST_DAY({ work_date: '2026-10-20' }));
  await quiet(() => approve(id, { trucking: { haul_fee: '100', unit: '1000' }, dust: { rows: [{ dest: 'ob', material: 'Test Stone', mu: 'TON' }] } }));
  await colleague(TRUCK, [office('office-1')]);
  await quiet(() => T.insertQuarryRowsForDests(sqlTag, CO, entry(9271, { division: 'quarry' }), [quarryDest('daily')]));
  const stamped = v => (Array.isArray(v) ? v : []).some(e => e && typeof e === 'object' && Object.keys(e).some(k => BE.STAMPS.includes(k)));
  const storedStamped = stamped(await blob(TRUCK)) && stamped(await blob(OB)) && stamped(await blob(QD));
  const td = await quiet(() => call(truckDivision, 'GET', {}, {}, TRUCK_L1));
  const one = await quiet(() => call(dataKey, 'GET', { key: TRUCK }, {}, TRUCK_L1));
  const ob = await quiet(() => call(dataKey, 'GET', { key: OB }, {}, TRUCK_L1));
  const qd = await quiet(() => call(dataKey, 'GET', { key: QD }, {}, TRUCK_L1));
  const bt = await quiet(() => call(dataKey, 'GET', { key: '_batch', keys: [TRUCK, OB, QD].join(',') }, {}, TRUCK_L1));
  const vals = bt.body && bt.body.values || {};
  assert('T27 the lists are stored stamped, and every read of them is served without the stamps (GET /api/truck-division, /api/data single and batch) (before: _c, _t, _l on every read)',
    storedStamped && td.statusCode === 200 && Array.isArray(td.body.entries) && td.body.entries.length >= 2 && !stamped(td.body.entries)
      && !stamped(one.body && one.body.value) && !stamped(ob.body && ob.body.value) && !stamped(qd.body && qd.body.value)
      && Array.isArray(vals[TRUCK]) && !stamped(vals[TRUCK]) && !stamped(vals[OB]) && !stamped(vals[QD])
      && same(td.body.entries, strip(await blob(TRUCK))),
    `${storedStamped} ${td.statusCode} ${JSON.stringify(td.body).slice(0, 300)}`);

  // A ghost haul (its entry gone) in a busy list: the read is served the list
  // as swept, within about a second, and the ghost stays for a later read.
  await fresh();
  await seed(TRUCK, [office('office-1'), { id: 'tst-999271-row', customer: 'Test Hauling Co' }]);
  await seed(IC, [{ id: 'ic-ghost-27', source: 'trucking', source_id: 'tst-999271-row', total: 100 }]);
  await seed(OB, [office('office-ob'), { id: 'tso-999271-1' }]);
  for (const k of [TRUCK, IC, OB]) await lease(k, 60000);
  let t0 = Date.now();
  const r1 = await quiet(() => call(truckDivision, 'GET', {}, {}, TRUCK_L1));
  const took1 = Date.now() - t0;
  t0 = Date.now();
  const r2 = await quiet(() => call(dataKey, 'GET', { key: OB }, {}, TRUCK_L1));
  const took2 = Date.now() - t0;
  assert('T27 a busy list does not hold a read: Truck Tracking and Other Billing answer within 3 s, served as swept (before: 16 s and 8 s, the ghost served)',
    r1.statusCode === 200 && took1 < 3000 && same(ids(r1.body.entries), ['office-1'])
      && r2.statusCode === 200 && took2 < 3000 && same(ids(r2.body.value), ['office-ob'])
      && ids(await blob(TRUCK)).includes('tst-999271-row'),
    `${r1.statusCode} ${took1} ms ${JSON.stringify(ids(r1.body && r1.body.entries))} ${r2.statusCode} ${took2} ms ${JSON.stringify(ids(r2.body && r2.body.value))}`);
  await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [`${CO}:%`]);
  const r3 = await quiet(() => call(truckDivision, 'GET', {}, {}, TRUCK_L1));
  assert('T27 …and the next read, the list free, sweeps it for good',
    r3.statusCode === 200 && same(ids(r3.body.entries), ['office-1']) && same(ids(await blob(TRUCK)), ['office-1']),
    JSON.stringify(ids(await blob(TRUCK))));
}

// ── T28: a Sales Tracking delete with the list busy ─────────────────────────
async function testSalesBusy() {
  console.log('\n[T28 a Sales Tracking delete with the list busy]');
  await fresh();
  const [s] = await q(`INSERT INTO quarry_sales_submissions (company_code, user_id, username, status, work_date, location_id, location_name,
             customer_id, customer_name, product_id, product_name, tons, payment, price_per_ton)
           VALUES ($1, 9701, 'tqbfield', 'submitted', '2026-10-07', 'loc-test-1', 'Test Pit', 'cus-test-1', 'Test Customer',
             'prd-test-1', 'Test Stone', 20, 'Cash', 10) RETURNING id`, [CO]);
  await quiet(() => qsales._test.injectSalesRow(sqlTag, CO, sub(s.id)));
  await lease(QS, 60000);
  // The deadline a write of this request waits to, read twice 30 ms apart
  // inside it: one budget holds still; none moves with the clock.
  let deadlines = null;
  before = async (text, values) => {
    if (deadlines || !values.includes(S(QS))) return;
    const d1 = IS.waitDeadline(); await sleep(30); deadlines = [d1, IS.waitDeadline()];
  };
  const t0 = Date.now();
  const r = await quiet(() => call(qsales, 'DELETE', { id: String(s.id) }, {}, OFFICE));
  const took = Date.now() - t0;
  before = null;
  const left = await q(`SELECT id FROM quarry_sales_submissions WHERE id = $1`, [s.id]);
  assert('T28 answered within the budget plus 2 s, in plain words, nothing changed: the sale and its row both stay (before: 500 "Database error")',
    r.statusCode === 503 && took < 10000 && /^Nothing was changed: /.test(r.body && r.body.error)
      && left.length === 1 && ids(await blob(QS)).includes(`qss-${s.id}-row`) && (await tombs()).length === 0,
    `${r.statusCode} ${took} ms ${JSON.stringify(r.body)} ${left.length}`);
  assert('T28 …its writes wait within one request budget, as payroll\'s do (before: none)',
    deadlines && deadlines[0] === deadlines[1], JSON.stringify(deadlines));
  await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [`${CO}:%`]);

  // Both endpoints that wait on a busy list get the time to: the files every
  // other function entry ships, and no limit below the plan's default.
  const fns = (JSON.parse(require('fs').readFileSync(path.join(ROOT, 'vercel.json'), 'utf8')).functions) || {};
  const okEntry = f => fns[f] && fns[f].includeFiles === 'api/**' && Number(fns[f].maxDuration) >= 300;
  assert('T28 vercel.json: api/timesheet-entries.js and api/quarry-sales-submissions.js keep includeFiles "api/**" and 300 seconds (before: 60 seconds and no includeFiles; no entry for sales)',
    okEntry('api/timesheet-entries.js') && okEntry('api/quarry-sales-submissions.js'),
    JSON.stringify([fns['api/timesheet-entries.js'], fns['api/quarry-sales-submissions.js']]));
}

// ── T29: the office corrects a submitted sale ───────────────────────────────
async function testSaleCorrection() {
  console.log('\n[T29 the office corrects a submitted sale]');
  const LISTS = { customer: [{ id: 'cus-test-1', name: 'Test Customer' }, { id: 'cus-test-2', name: 'Second Customer' }],
    location: [{ id: 'loc-test-1', name: 'Test Pit' }], product: [{ id: 'prd-test-1', name: 'Test Stone' }], employees: [] };
  const setUp = async () => {
    await fresh();
    await seed('fct_quarry_lists', LISTS);
    await seed(QS, [office('office-1', { tons: 5, pricePerTon: 10 })]);
    const made = [];
    for (let i = 0; i < 2; i++) {
      const [s] = await q(`INSERT INTO quarry_sales_submissions (company_code, user_id, username, status, work_date, location_id, location_name,
                 employee_id, employee_name, customer_id, customer_name, product_id, product_name, tons, payment, price_per_ton, amount_charged)
               VALUES ($1, 9701, 'tqbfield', 'submitted', '2026-10-07', 'loc-test-1', 'Test Pit', 'emp-test-1', 'Test Weighmaster',
                 'cus-test-1', 'Test Customer', 'prd-test-1', 'Test Stone', 20, 'Cash', 10, 200) RETURNING id`, [CO]);
      await quiet(() => qsales._test.injectSalesRow(sqlTag, CO, sub(s.id)));
      made.push(s.id);
    }
    return made;
  };
  const correct = (id, set, auth = OFFICE) => quiet(() => call(qsales, 'POST', { action: 'correct', id: String(id) }, { set }, auth));
  const rowOf = async id => (await blob(QS)).find(r => r.id === `qss-${id}-row`);
  const subOf = async id => (await q(`SELECT *, work_date::text AS d FROM quarry_sales_submissions WHERE id = $1`, [id]))[0];
  const mirrorOf = async id => (await q(`SELECT * FROM quarry_sales_entries WHERE company_code = $1 AND id = $2`, [CO, `qss-${id}-row`]))[0];
  // Sales Tracking is saved one line at a time since the Quarry page's build
  // 1 (7B-2): a change is an op on one line, sent with the page's build. A
  // whole-list save is what a tab opened before that still sends.
  let rid = 0;
  const pageOp = body => quiet(() => call(dataKey, 'POST', { key: QS }, Object.assign({ rid: `tqb29.${process.pid}.${++rid}` }, body), OFFICE, { 'x-fct-page-rev': '1' }));
  const oldTabSave = rows => quiet(() => call(dataKey, 'PUT', { key: QS }, { value: rows }, OFFICE));

  // The customer, on a sale the office has re-priced.
  let [a, b] = await setUp();
  let r = await pageOp({ op: 'set', id: `qss-${a}-row`, fields: { pricePerTon: 12.5 } });
  assert('T29 the office prices a submitted sale with a page op', r.statusCode === 200 && r.body.ok, `${r.statusCode} ${JSON.stringify(r.body)}`);
  const before1 = await blob(QS);
  r = await correct(a, { customer_id: 'cus-test-2', customer_name: 'an old spelling' });
  let row = await rowOf(a), s = await subOf(a), m = await mirrorOf(a);
  assert('T29 the customer changes in Sales Tracking, spelled as the list has it',
    r.statusCode === 200 && r.body.ok && row.customerId === 'cus-test-2' && row.customerName === 'Second Customer', `${JSON.stringify(r.body)} ${JSON.stringify(row)}`);
  assert('T29 …the office\'s own price stays on it', row.pricePerTon === 12.5, row.pricePerTon);
  assert('T29 …and nothing else on the row moves', same(strip([row])[0],
    Object.assign({}, strip([before1.find(x => x.id === row.id)])[0], { customerId: 'cus-test-2', customerName: 'Second Customer' })), JSON.stringify(row));
  assert('T29 …the submitter\'s list says the same', s.customer_id === 'cus-test-2' && s.customer_name === 'Second Customer' && s.status === 'submitted'
    && Number(s.tons) === 20 && Number(s.amount_charged) === 200, JSON.stringify(s));
  assert('T29 …so does its mirror row', m && m.customer_name === 'Second Customer' && Number(m.price_per_ton) === 12.5 && Number(m.total) === 250, JSON.stringify(m));
  assert('T29 …every other row, and the order, is untouched',
    same((await blob(QS)).filter(x => x.id !== row.id).map(x => strip([x])[0]), before1.filter(x => x.id !== row.id).map(x => strip([x])[0]))
      && same(ids(await blob(QS)), ids(before1)));

  // Tons, date and payment: the amount on the submission follows its price.
  r = await correct(b, { tons: '22.5', work_date: '2026-10-09', payment: 'Credit' });
  row = await rowOf(b); s = await subOf(b);
  assert('T29 tons, date and payment change on both sides, the amount charged with them',
    r.statusCode === 200 && row.tons === 22.5 && row.date === '2026-10-09' && row.payment === 'Credit'
      && Number(s.tons) === 22.5 && s.d === '2026-10-09' && s.payment === 'Credit' && Number(s.amount_charged) === 225, `${JSON.stringify(row)} ${JSON.stringify(s)}`);

  // A name with no id: neither side keeps the old name's id.
  r = await correct(b, { product_name: 'Off the list' });
  row = await rowOf(b); s = await subOf(b);
  assert('T29 a name that comes without an id takes the old id off both sides', r.statusCode === 200 && row.productName === 'Off the list' && row.productId === ''
    && s.product_name === 'Off the list' && s.product_id === '', `${JSON.stringify(row)} ${JSON.stringify(s)}`);

  // Refusals: nothing written on either side.
  const held = [await blob(QS), await subOf(a), await subOf(b)];
  const cases = [
    ['the submitter', () => correct(a, { customer_id: 'cus-test-1' }, Object.assign({}, FIELD, { divisionRoles: { quarry_sales: 'level1' } })), 403, /only the quarry office/],
    ['a blank customer', () => correct(a, { customer_id: '', customer_name: '' }), 400, /Customer can't be left blank/],
    ['blank tons', () => correct(a, { tons: '' }), 400, /Tons can't be left blank/],
    ['a load over the limit', () => correct(a, { tons: 240 }), 400, /200-ton limit/],
    ['a date that is not one', () => correct(a, { work_date: '2026-02-30' }), 400, /real calendar date/],
    ['a payment not offered', () => correct(a, { payment: 'Check' }), 400, /Payment must be/],
    ['no field at all', () => correct(a, {}), 400, /Nothing to change/],
    ['the price, which the grid saves', () => correct(a, { price_per_ton: 1 }), 400, /Nothing to change/],
    ['a sale not in the grid', () => correct(99999999, { customer_id: 'cus-test-1' }), 404, /no longer in Sales Tracking/],
  ];
  for (const [label, go, status, re] of cases) {
    r = await go();
    assert(`T29 refused: ${label}`, r.statusCode === status && re.test(r.body && r.body.error), `${r.statusCode} ${JSON.stringify(r.body)}`);
  }
  assert('T29 …and none of them changed anything', same(held, [await blob(QS), await subOf(a), await subOf(b)]));

  // Another company's office.
  r = await correct(a, { customer_id: 'cus-test-2', customer_name: 'Second Customer' }, Object.assign({}, OFFICE, { companyCode: 'TQBOTHER' }));
  assert('T29 another company cannot reach it', r.statusCode === 404 && same(held[0], await blob(QS)), `${r.statusCode}`);

  // Two corrections to one sale at once, different fields: both land.
  [a, b] = await setUp();
  const [r1, r2] = await Promise.all([correct(a, { customer_id: 'cus-test-2', customer_name: 'Second Customer' }), correct(a, { tons: 21 })]);
  row = await rowOf(a); s = await subOf(a);
  assert('T29 two people correcting one sale at once: both changes on both sides',
    r1.statusCode === 200 && r2.statusCode === 200 && row.customerId === 'cus-test-2' && row.tons === 21
      && s.customer_id === 'cus-test-2' && Number(s.tons) === 21 && Number(s.amount_charged) === 210, `${JSON.stringify(row)} ${JSON.stringify(s)}`);

  // A tab open since before the correction, and from before build 1, saves
  // its whole list: refused in the out-of-date words, nothing of it written.
  [a, b] = await setUp();
  const stale = strip(await blob(QS));
  await correct(a, { customer_id: 'cus-test-2', customer_name: 'Second Customer' });
  const held2 = await blob(QS);
  r = await oldTabSave(stale.map(x => (x.id === 'office-1' ? Object.assign({}, x, { pricePerTon: 11 }) : x)));
  assert('T29 a tab opened before it (and before build 1) saves its list: refused with the reload words, the correction stays',
    r.statusCode === 409 && r.body && r.body.error === 'Reload' && /This page is out of date, so the change was not saved\. Reload the page, then make the change again\./.test(r.body.detail)
      && same(await blob(QS), held2) && (await rowOf(a)).customerId === 'cus-test-2', `${r.statusCode} ${JSON.stringify(r.body)} ${JSON.stringify(await rowOf(a))}`);
  r = await pageOp({ op: 'set', id: 'office-1', fields: { pricePerTon: 11 } });
  assert('T29 …a page of build 1 makes the same edit as one op: it lands, the old customer does not come back',
    r.statusCode === 200 && (await rowOf(a)).customerId === 'cus-test-2' && (await blob(QS)).find(x => x.id === 'office-1').pricePerTon === 11, `${r.statusCode} ${JSON.stringify(await rowOf(a))}`);

  // The same op, with the correction landing after it read the stored list
  // and just before it writes.
  [a, b] = await setUp();
  let fired = beforeWriteOf(QS, async () => { await correct(a, { customer_id: 'cus-test-2', customer_name: 'Second Customer' }); });
  r = await pageOp({ op: 'set', id: 'office-1', fields: { pricePerTon: 13 } });
  before = null;
  assert('T29 a correction landing inside that op is kept, and so is the op (a whole save used to write the old customer back)',
    fired() && r.statusCode === 200 && (await rowOf(a)).customerId === 'cus-test-2' && (await blob(QS)).find(x => x.id === 'office-1').pricePerTon === 13,
    `${fired()} ${r.statusCode} ${JSON.stringify(await rowOf(a))}`);

  // And a grid save landing inside the correction.
  [a, b] = await setUp();
  fired = beforeWriteOf(QS, () => colleague(QS, [office('office-2')]));
  r = await correct(a, { customer_id: 'cus-test-2', customer_name: 'Second Customer' });
  before = null;
  assert('T29 a row saved inside the correction is kept', fired() && r.statusCode === 200
    && ids(await blob(QS)).includes('office-2') && (await rowOf(a)).customerId === 'cus-test-2', JSON.stringify(ids(await blob(QS))));

  // The list busy for the whole wait: said plainly, neither side changed.
  [a, b] = await setUp();
  await lease(QS, 60000);
  r = await correct(a, { customer_id: 'cus-test-2', customer_name: 'Second Customer' });
  assert('T29 the list busy: 503 in plain words, neither side changed', r.statusCode === 503 && /^Nothing was changed: /.test(r.body.error)
    && (await rowOf(a)).customerId === 'cus-test-1' && (await subOf(a)).customer_id === 'cus-test-1', `${r.statusCode} ${JSON.stringify(r.body)}`);
  await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [`${CO}:%`]);

  // The login that sent it is gone, and its submissions with it.
  await q(`DELETE FROM quarry_sales_submissions WHERE id = $1`, [a]);
  r = await correct(a, { customer_id: 'cus-test-2', customer_name: 'Second Customer' });
  assert('T29 a sale whose submitter was deleted can still be corrected in the grid',
    r.statusCode === 200 && r.body.entry === null && (await rowOf(a)).customerId === 'cus-test-2', JSON.stringify(r.body));
}

(async () => {
  await other.connect();
  await q(`INSERT INTO companies (code, name) VALUES ($1, 'Test Company Q') ON CONFLICT (code) DO NOTHING`, [CO]);
  await q(`DELETE FROM users WHERE id IN (9701, 9702, 9704, 9705)`);
  await q(`INSERT INTO users (id, company_code, username, password_hash, role)
           VALUES (9701, $1, 'tqbfield', 'x', 'level1'), (9702, $1, 'tqboffice', 'x', 'admin')`, [CO]);
  const steps = [testInjectionRaces, testRemoverRaces, testSalesRace, testTwoApprovals, testTombstones, testStampAfterWait,
    testReapprove, testLastRowMirror, testShape, testMirrorInterleaved, testLockedRemover, testBudget, testIcMirrorDelete,
    testResplitDropsLeg, testRemoverLease, testStampAhead, testSharedBudget, testBusyTeardown, testQuarryMirrors,
    testTruckMirrorUpsert, testStampsOrderStores, testUnapproveRefused, testReads, testSalesBusy, testSaleCorrection];
  // BLOB_STEPS=testReads,testSalesBusy runs only those steps (to try one
  // change to the code against the checks that pin it).
  const only = String(process.env.BLOB_STEPS || '').split(',').map(x => x.trim()).filter(Boolean);
  for (const step of steps.filter(f => !only.length || only.includes(f.name))) {
    try { await step(); } catch (err) {
      failed++;
      before = null;
      await other.query('ROLLBACK').catch(() => {});
      console.error(`  ✗ ${step.name} threw: ${err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : err}`);
    }
  }
  await fresh();
  await other.end();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error('FATAL', err); process.exit(1); });
