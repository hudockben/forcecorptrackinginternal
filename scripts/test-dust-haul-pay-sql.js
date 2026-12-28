#!/usr/bin/env node
'use strict';
/**
 * Haul prices in the payroll approve window, below Payroll level 3
 * (api/lib/dust-haul-pay.js), through the real handlers and a real Postgres.
 *
 *   reads     GET /api/timesheet-entries?action=split for a trucking day and
 *             a dust customer haul: a Payroll level 1 approver gets no haul
 *             fee, no vehicle rate, no Other Billing price or trucking rate,
 *             no customer default rate and no equipment rate, the answer says
 *             moneyHidden and is not kept by the browser; Payroll level 3,
 *             admin and a platform admin get every figure as stored.
 *             GET /api/truck-division?lists=1: the customers' haul rates only
 *             at Payroll level 3 and admin (ratesHidden below; a Trucking
 *             level 3 login that approves at Payroll level 1 gets none).
 *   approvals an approval or re-split below Payroll level 3 is priced on the
 *             server as level 3's window would price it, whatever was typed
 *             (999 everywhere here): a fresh haul takes its customer's haul
 *             rate, its customer's default vehicle rates and a blank Other
 *             Billing price; a posted haul keeps the figures it was posted at
 *             while it bills the same customer (and vehicle); a haul moved to
 *             another customer takes that one's; a posted haul with no fee
 *             takes its customer's rate. A window opened below level 3 says
 *             which posted haul each haul came from, so removing one does not
 *             hand the next another haul's price; a login promoted since
 *             (moneyHidden in its body) keeps the posted prices too. Unread
 *             posted rows refuse the approval (503) and nothing is written.
 *             Payroll level 3 is unchanged (a typed price is stored as typed).
 *   margin    PUT /api/dust-config answers marginLeftOut only when the
 *             margin a save carried was not stored (checked against the old
 *             records change, api/lib/own-records.js, when it is present).
 *
 * Invented data only (company DHPAYTEST, "Example Hauler A/B", "Example
 * Customer A/B", "Water Truck Alpha", "Escort Truck Beta").
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-dust-haul-pay-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 */

const path   = require('path');
const fs     = require('fs');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'dust-haul-pay-test-secret';
process.env.DATABASE_URL = URL;

const CO = 'DHPAYTEST';
const pool = new Pool({ connectionString: URL, max: 8 });

// `failOn(text, values)` (when set) makes a statement it answers true for
// throw, as a dropped connection would.
let failOn = null;
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      let text = '';
      if (typeof strings === 'string') text = strings;
      else strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      if (failOn && failOn(text, values)) throw new Error('connection dropped (test)');
      return (await pool.query(text, typeof strings === 'string' ? (values[0] || []) : values)).rows;
    } };
  }
  return origLoad.apply(this, arguments);
};

const ROOT = path.resolve(__dirname, '..');
const jwt = require('jsonwebtoken');
const { MIN_PAGE_REV } = require(path.join(ROOT, 'api/lib/page-rev.js'));
const H = {
  ts:     require(path.join(ROOT, 'api/timesheet-entries.js')),
  truck:  require(path.join(ROOT, 'api/truck-division.js')),
  dustCfg: require(path.join(ROOT, 'api/dust-config.js')),
  audit:  require(path.join(ROOT, 'api/timesheet-audit-log.js')),
};
const HAS_OWN_RECORDS = fs.existsSync(path.join(ROOT, 'api/lib/own-records.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const J = v => JSON.stringify(v);
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const quiet = async fn => {
  const w = console.warn, e = console.error, l = console.log;
  console.warn = () => {}; console.error = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; console.log = l; }
};
function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(handler, method, query, body, user) {
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': String(MIN_PAGE_REV) };
  if (user) headers.authorization = 'Bearer ' + user.token;
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}
const show = r => `${r.statusCode} ${J(r.body)}`;
const noStoreOf = r => /no-store/.test(String(r.headers['cache-control'] || ''));

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  PR1: { payroll: 'level1' }, PR3: { payroll: 'level3' }, PR_ADMIN: { payroll: 'admin' },
  T3_PR1: { trucking: 'level3', payroll: 'level1' }, D3_PR1: { dust: 'admin', payroll: 'level1' },
  TS_ONLY: { timesheet: 'level1' }, TRUCK_ONLY: { trucking: 'level1' },
  PROMOTED: { payroll: 'level1' },
  D_ADMIN: { dust: 'admin' },
  WORKER: { timesheet: 'level1' },
  PLAT: null,
};
const U = {};
async function teardown() {
  try { await q(`DELETE FROM timesheet_entries WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  for (const t of ['dust_control_entries', 'truck_division_entries', 'truck_division_units', 'dust_settings', 'dropdown_lists', 'dust_control_audit_log', 'record_tombstones']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  }
  try { await q(`DELETE FROM dust_company_locations WHERE dust_company_id LIKE 'dhp-%'`); } catch { /* ok */ }
  try { await q(`DELETE FROM dust_company_personnel WHERE dust_company_id LIKE 'dhp-%'`); } catch { /* ok */ }
  try { await q(`DELETE FROM dust_equipment WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  try { await q(`DELETE FROM dust_companies WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  try { await q(`DELETE FROM timesheet_audit_log WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Haul Pay Test', $2)`,
    [CO, ['payroll', 'timesheet', 'trucking', 'dust', 'intercompany']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const plat = roles === null;
    const username = name === 'WORKER' ? 'driverone' : ('dhp_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, plat ? 'admin' : 'level1', plat, plat ? null : J(roles)]);
    const token = jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' },
      process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, token, username, roles };
  }
}
const setRoles = (u, roles) => q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J(roles), u.id]);

// ── Records (invented, with prices no other figure here shares) ─────────
const HA = 'Example Hauler A', HB = 'Example Hauler B';
const CA = 'Example Customer A', CB = 'Example Customer B';
const V1 = 'Water Truck Alpha', V2 = 'Escort Truck Beta';
const TRUCK_RATES = { [HA]: '111.11', [HB]: '122.22', [CA]: '133.33', [CB]: '144.44' };
// Every price that may not reach a level 1 answer, as text.
const SECRET = ['111.11', '122.22', '133.33', '144.44', '137.15', '53.45', '126.35', '101.11', '51.11',
  '141.25', '57.75', '2.35', '93.5', '127.5', '150.15', '160.16', '170.17'];
const leaks = v => SECRET.filter(s => J(v).includes(s));

async function seed() {
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [CO + ':fct_truck_division_lists', J({ drivers: ['Driver One'], customers: [HA, HB], units: [], rates: TRUCK_RATES })]);
  await q(`INSERT INTO dust_companies (id, company_code, name, v1_rate, v2_rate, sort_order) VALUES
           ('dhp-co-a', $1, $2, 137.15, 53.45, 0), ('dhp-co-b', $1, $3, 126.35, NULL, 1)`, [CO, CA, CB]);
  await q(`INSERT INTO dust_equipment (id, company_code, name, unit_number, vehicle_rate, sort_order) VALUES
           ('dhp-e1', $1, $2, 'U-A', 101.11, 0), ('dhp-e2', $1, $3, 'U-B', 51.11, 1)`, [CO, V1, V2]);
}
let dayN = 0;
async function entry(division, label, jobId) {
  dayN++;
  const date = `2026-07-${String(dayN).padStart(2, '0')}`;
  const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division,
      job_id, job_label, computed_hours, start_time, end_time, submitted_at, truck_unit)
    VALUES ($1, $2, 'driverone', 'daily', $3, 'submitted', $4, $5, $6, 10, '06:00', '16:00', NOW(), $7) RETURNING id`,
    [CO, U.WORKER.id, date, division, jobId || label, label, division === 'dust' ? V1 : 'Unit 9']);
  return String(e.id);
}
const truckDay = () => entry('trucking', HA);
const dustDay  = () => entry('dust', CA, 'dhp-co-a');
const blobOf = async key => ((await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]))[0] || {}).value;
const legOf = id => (/-row$/.test(String(id)) ? 1 : Number(String(id).split('-').pop()));
const truckRows = async id => ((await blobOf('fct_truck_division')) || []).filter(r => String(r.id).startsWith(`tst-${id}-`))
  .sort((a, b) => legOf(a.id) - legOf(b.id));
const obRows = async id => ((await blobOf('dust_other_billing_rows')) || []).filter(r => String(r.id).startsWith(`tso-${id}-`))
  .sort((a, b) => legOf(a.id) - legOf(b.id));
const dustRows = async id => (await q(`SELECT * FROM dust_control_entries WHERE company_code = $1 AND id LIKE $2`, [CO, `tsd-${id}-%`]))
  .sort((a, b) => legOf(a.id) - legOf(b.id));
const num = v => (v == null || v === '' ? '' : Number(v));
const approve = (id, body, who) => call(H.ts, 'POST', { action: 'approve', id }, body, U[who]);
const resplit = (id, body, who) => call(H.ts, 'POST', { action: 'resplit', id }, body, U[who]);
const splitOf = (id, who) => call(H.ts, 'GET', { action: 'split', id }, undefined, U[who]);

// A dust day's body as a window sends it: leg 1 UB on the timesheet's
// customer, leg 2 material for customer B (it also posts a Truck Tracking row).
const DUST_BODY = (p = {}) => ({
  trucking: { division: '', unit: V1, ...(p.dayFee !== undefined ? { haul_fee: p.dayFee } : {}),
    rows: [
      { start_time: '06:00', end_time: '11:00', ...(p.fee1 !== undefined ? { haul_fee: p.fee1 } : {}) },
      { company: p.co2 || CB, start_time: '11:00', end_time: '16:00', ...(p.fee2 !== undefined ? { haul_fee: p.fee2 } : {}) },
    ] },
  dust: { rows: [
    { dest: 'dust', company_man: '', location: '', state: '', start_time: '06:00', end_time: '11:00', gallons_ub: 4000,
      vehicle1: p.v1 || V1, vehicle2: p.v2 !== undefined ? p.v2 : V2,
      ...(p.v1Rate !== undefined ? { v1_rate: p.v1Rate } : {}), ...(p.v2Rate !== undefined ? { v2_rate: p.v2Rate } : {}) },
    { dest: 'ob', company: p.co2 || CB, location: '', state: '', start_time: '11:00', end_time: '16:00', vehicle1: V1,
      trailer_number: '', material: 'Test Material', gallons_bags: 10, mu: 'gal',
      ...(p.ppu !== undefined ? { price_per_unit: p.ppu } : {}), ...(p.trk !== undefined ? { trucking_rate: p.trk } : {}),
      ...(p.shown !== undefined ? { trucking_rate_shown: p.shown } : {}) },
  ] },
});
// The marks a window opened below level 3 puts on each haul it built from a
// posted one (payroll.html haulBodyWithoutMoney): the leg it read the haul at
// and the haul as read there — its window and its customer — off the split
// that window was shown.
async function readMarks(id) {
  const g = await splitOf(id, 'PR1');
  const hm = v => String(v == null ? '' : v).slice(0, 5);
  const t = new Map(), d = new Map();
  for (const r of (((g.body || {}).trucking || {}).rows || [])) t.set(r.leg, { start: hm(r.actual_start), end: hm(r.actual_end), company: r.customer || '' });
  const dust = (g.body || {}).dust || {};
  for (const r of [...(dust.rows || []), ...(dust.ob_rows || [])]) d.set(r.leg, { start: hm(r.start_time), end: hm(r.end_time), company: r.company || '' });
  return {
    truck: n => (t.has(n) ? { posted_leg: n, posted_as: t.get(n) } : {}),
    dust:  n => (d.has(n) ? { posted_leg: n, posted_as: d.get(n) } : {}),
  };
}
const fees = async id => (await truckRows(id)).map(r => num(r.haul_fee));
const THREE = { trucking: { division: '', unit: 'Unit 9', rows: [
  { start_time: '06:00', end_time: '09:00', haul_fee: '150.15' }, { start_time: '09:00', end_time: '12:00', haul_fee: '160.16' },
  { start_time: '12:00', end_time: '16:00', haul_fee: '170.17' }] } };
let PM_OLD_S = null, PM_NEW_S = null;
const TYPED = { dayFee: 999, fee1: 999, fee2: 999, v1Rate: 999, v2Rate: 999, ppu: 999, trk: 999, shown: 999 };

async function main() {
  await setup();
  await seed();

  // ── The pure parts ─────────────────────────────────────────────────────
  console.log('\nThe library on its own');
  let DH = null;
  try { DH = require(path.join(ROOT, 'api/lib/dust-haul-pay.js')); } catch { DH = null; }
  assert('api/lib/dust-haul-pay.js is here', !!DH);
  if (DH) {
    const below = { companyCode: CO, divisionRoles: { payroll: 'level1' }, allowedDivisions: ['payroll'] };
    const l3 = { companyCode: CO, divisionRoles: { payroll: 'level3' }, allowedDivisions: ['payroll'] };
    const stored = [{ labor_hours: 2, dest: { division: 'trucking', job_id: HA, extras: { start_time: '06:00', haul_fee: '150.15' } } },
      { labor_hours: 3, dest: { division: 'dust', job_id: 'dhp-co-a', extras: { v1_rate: '141.25', vehicle1: V1 } } }];
    const out = DH.splitDestsForCaller(stored, below);
    assert('a turf day\'s rows sent to Trucking or Dust Control come without their prices below Payroll level 3',
      leaks(out).length === 0 && out[0].dest.extras.start_time === '06:00' && out[1].dest.extras.vehicle1 === V1, J(out));
    assert('  and as stored at level 3', DH.splitDestsForCaller(stored, l3) === stored);
    const body = { split: [{ dest: { division: 'trucking', trucking: { start_time: '06:00', haul_fee: 999 } } },
      { dest: { division: 'dust', dust: { v1_rate: 999, v2_rate: 999, vehicle1: V1 } } }] };
    await DH.priceBodyForCaller(null, CO, 0, body, {});
    assert('a re-split\'s rows sent to Trucking or Dust Control lose every typed price (the server fills them in)',
      !J(body).includes('999') && body.split[0].dest.trucking.start_time === '06:00', J(body));
  }

  // ── Reads ──────────────────────────────────────────────────────────────
  console.log('\nGET ?action=split and ?lists=1');
  const tId = await truckDay();
  {
    const a = await approve(tId, { trucking: { division: '', unit: 'Unit 9', haul_fee: '150.15',
      rows: [{ start_time: '06:00', end_time: '16:00', haul_fee: '150.15' }] } }, 'PR3');
    assert('Payroll level 3 approves a trucking day at a typed 150.15', a.statusCode === 200 && num((await truckRows(tId))[0].haul_fee) === 150.15,
      `${show(a)} ${J(await truckRows(tId))}`);
  }
  const dId = await dustDay();
  {
    const a = await approve(dId, DUST_BODY({ fee2: '127.5', v1Rate: '141.25', v2Rate: '57.75', ppu: '2.35', trk: '93.5' }), 'PR3');
    const d = await dustRows(dId), o = await obRows(dId), t = await truckRows(dId);
    assert('Payroll level 3 approves a dust day: UB at 141.25 + 57.75, material at 2.35 and 93.5/h, its truck row at 127.5',
      a.statusCode === 200 && d.length === 1 && num(d[0].v1_rate) === 141.25 && num(d[0].v2_rate) === 57.75
      && o.length === 1 && num(o[0].price_per_unit) === 2.35 && num(o[0].trucking_rate) === 93.5
      && t.length === 1 && num(t[0].haul_fee) === 127.5, `${show(a)} ${J({ d, o, t })}`);
  }
  {
    // The office's backup fee on the posted row (Truck Tracking's own column).
    const v = (await blobOf('fct_truck_division')) || [];
    v.forEach(r => { if (String(r.id).startsWith(`tst-${tId}-`)) r.haul_fee_override = '175.75'; });
    await q(`UPDATE app_data SET value = $2::jsonb WHERE key = $1`, [CO + ':fct_truck_division', J(v)]);
    const g = await splitOf(tId, 'PR1');
    const row = ((g.body.trucking || {}).rows || [])[0] || {};
    assert('PR1: the office\'s backup haul fee on a posted row is not in the split answer either',
      g.statusCode === 200 && !('haul_fee_override' in row) && !J(g.body).includes('175.75'), show(g));
    const g3 = await splitOf(tId, 'PR3');
    assert('  (guard) PR3 reads it', String(((g3.body.trucking || {}).rows || [])[0].haul_fee_override) === '175.75', show(g3));
    v.forEach(r => { delete r.haul_fee_override; });
    await q(`UPDATE app_data SET value = $2::jsonb WHERE key = $1`, [CO + ':fct_truck_division', J(v)]);
  }
  for (const who of ['PR1', 'T3_PR1', 'D3_PR1']) {
    const g = await splitOf(tId, who);
    const row = g.body && g.body.trucking && g.body.trucking.rows && g.body.trucking.rows[0];
    assert(`${who}: a trucking day's split answer has no haul fee, says moneyHidden, is not kept`,
      g.statusCode === 200 && row && !('haul_fee' in row) && row.customer === HA && g.body.moneyHidden === true
      && leaks(g.body).length === 0 && noStoreOf(g), show(g));
    const gd = await splitOf(dId, who);
    const b = gd.body || {};
    const dust = b.dust || {};
    assert(`${who}: a dust day's split answer has no vehicle rate, price, trucking rate, haul fee, default or equipment rate`,
      gd.statusCode === 200 && b.moneyHidden === true && noStoreOf(gd) && leaks(b).length === 0
      && dust.rows && dust.rows[0] && dust.rows[0].vehicle1 === V1 && !('v1_rate' in dust.rows[0]) && !('v2_rate' in dust.rows[0])
      && dust.ob_rows && dust.ob_rows[0] && dust.ob_rows[0].material === 'Test Material' && !('price_per_unit' in dust.ob_rows[0]) && !('trucking_rate' in dust.ob_rows[0])
      && dust.options && !('v1_rate' in dust.options) && (dust.options.equipment || []).every(e => !('vehicle_rate' in e)) && (dust.options.equipment || []).length === 2
      && (dust.companies || []).length === 2 && dust.companies.every(c => !('v1_rate' in c) && !('v2_rate' in c))
      && b.trucking && (b.trucking.rows || []).every(r => !('haul_fee' in r)), `${show(gd)} leaks: ${leaks(b)}`);
  }
  for (const who of ['PR3', 'PR_ADMIN', 'PLAT']) {
    const g = await splitOf(tId, who);
    const gd = await splitOf(dId, who);
    const dust = (gd.body || {}).dust || {};
    assert(`${who}: every figure as stored, no moneyHidden`,
      g.statusCode === 200 && num(g.body.trucking.rows[0].haul_fee) === 150.15 && !g.body.moneyHidden
      && gd.statusCode === 200 && !gd.body.moneyHidden && num(dust.rows[0].v1_rate) === 141.25 && num(dust.ob_rows[0].price_per_unit) === 2.35
      && dust.options.v1_rate === 137.15 && dust.options.equipment.some(e => e.vehicle_rate === 101.11)
      && num(gd.body.trucking.rows[0].haul_fee) === 127.5, `${show(g)} ${show(gd)}`);
  }
  for (const who of ['PR1', 'T3_PR1', 'TS_ONLY', 'D3_PR1']) {
    const r = await call(H.truck, 'GET', { lists: '1' }, undefined, U[who]);
    assert(`${who}: ?lists=1 gives the rosters without the customers' rates, says ratesHidden, is not kept`,
      r.statusCode === 200 && r.body.lists && Array.isArray(r.body.lists.customers) && r.body.lists.customers.includes(HA)
      && !('rates' in r.body.lists) && r.body.ratesHidden === true && leaks(r.body).length === 0 && noStoreOf(r), show(r));
  }
  for (const who of ['PR3', 'PR_ADMIN', 'PLAT']) {
    const r = await call(H.truck, 'GET', { lists: '1' }, undefined, U[who]);
    assert(`${who}: ?lists=1 with the customers' rates`,
      r.statusCode === 200 && r.body.lists && r.body.lists.rates && r.body.lists.rates[HA] === '111.11' && !r.body.ratesHidden, show(r));
  }
  {
    // A turf day approved with rows sent to Trucking and Dust Control, priced
    // by level 3 (as a page that sent the prices, or the old records, hold
    // them): the split it was approved with, in the entry list and in the
    // audit log's copy of the entry.
    const split = [
      { cost_code: '', labor_hours: 2, dest: { division: 'trucking', job_id: HA, job_label: HA, extras: { haul_fee: '66.66', start_time: '06:00', end_time: '08:00', company: HA } } },
      { cost_code: '', labor_hours: 2, dest: { division: 'dust', job_id: 'dhp-co-a', job_label: CA, extras: { v1_rate: '67.67', vehicle1: V1, start_time: '08:00', end_time: '10:00', company: CA } } },
    ];
    const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division, job_id, job_label,
        computed_hours, start_time, end_time, submitted_at, proposed_split, coded_source, split_destinations)
      VALUES ($1, $2, 'driverone', 'daily', '2026-07-28', 'approved', 'turf', 'p1', 'Example Field', 10, '06:00', '16:00', NOW(), $3::jsonb, 'approve', $3::jsonb) RETURNING id`,
      [CO, U.WORKER.id, J(split)]);
    await q(`INSERT INTO timesheet_audit_log (company_code, entry_id, action, user_id, username, changes, snapshot)
      VALUES ($1, $2, 'APPROVE', $3, 'dhp_pr3', '{}'::jsonb, $4::jsonb)`, [CO, e.id, U.PR3.id, J({ id: e.id, proposed_split: split })]);
    const list = who => call(H.ts, 'GET', { scope: 'all', status: 'submitted_approved', from: '2026-07-01', to: '2026-07-31' }, undefined, U[who]);
    const audit = who => call(H.audit, 'GET', { entry_id: String(e.id) }, undefined, U[who]);
    const mine = r => ((r.body && r.body.entries) || []).find(x => String(x.id) === String(e.id));
    const l1 = await list('PR1'), a1 = await audit('PR1');
    const ps = (mine(l1) || {}).proposed_split || [];
    assert('PR1: the entry list carries the split a turf day was approved with, without the Trucking haul fee (66.66) or the Dust Control rate (67.67)',
      l1.statusCode === 200 && ps.length === 2 && ps[0].dest.extras.start_time === '06:00' && !J(l1.body).includes('66.66') && !J(l1.body).includes('67.67'),
      `${l1.statusCode} ${J(ps)}`);
    assert('  nor does the audit log\'s copy of the entry',
      a1.statusCode === 200 && (a1.body.events || []).length === 1 && !J(a1.body).includes('66.66') && !J(a1.body).includes('67.67'), show(a1));
    const l3 = await list('PR3'), a3 = await audit('PR3');
    assert('  (guard) PR3 reads both prices in each', J(l3.body).includes('66.66') && J(l3.body).includes('67.67') && J(a3.body).includes('66.66') && J(a3.body).includes('67.67'),
      `${show(l3).slice(0, 300)} ${show(a3).slice(0, 300)}`);
  }
  {
    const r = await call(H.truck, 'GET', { lists: '1' }, undefined, U.WORKER);
    assert('a timesheet login still reads the rosters (as before), without rates', r.statusCode === 200 && r.body.lists && !('rates' in r.body.lists), show(r));
  }

  // ── Approvals below Payroll level 3 ───────────────────────────────────
  console.log('\nApprovals and re-splits below Payroll level 3 are priced on the server');
  {
    const id = await truckDay();
    const a = await approve(id, { trucking: { division: '', unit: 'Unit 9', haul_fee: 999, rows: [{ start_time: '06:00', end_time: '16:00', haul_fee: 999 }] } }, 'PR1');
    const t = await truckRows(id);
    assert('a fresh trucking day approved with 999 typed: its customer\'s haul rate (111.11)', a.statusCode === 200 && t.length === 1 && num(t[0].haul_fee) === 111.11, `${show(a)} ${J(t)}`);
    const b = await resplit(id, { trucking: { division: '', unit: 'Unit 9', rows: [{ company: HB, start_time: '06:00', end_time: '16:00', haul_fee: 999 }] } }, 'PR1');
    const t2 = await truckRows(id);
    assert('  re-split onto another customer with 999 typed: that customer\'s rate (122.22)', b.statusCode === 200 && num(t2[0].haul_fee) === 122.22 && t2[0].customer === HB, `${show(b)} ${J(t2)}`);
  }
  {
    const id = await truckDay();
    const a = await approve(id, { trucking: { division: 'Paving', haul_fee: 999 } }, 'PR1');
    assert('bulk approve (one fee for the card) with 999: its customer\'s rate', a.statusCode === 200 && num((await truckRows(id))[0].haul_fee) === 111.11, `${show(a)} ${J(await truckRows(id))}`);
  }
  {
    // Posted by level 3 at 150.15 (tId): kept on a re-split, whatever is sent.
    const b = await resplit(tId, { trucking: { division: 'Paving', unit: 'Unit 9', haul_fee: 999, rows: [{ start_time: '06:00', end_time: '16:00', haul_fee: 999 }] } }, 'PR1');
    const t = await truckRows(tId);
    assert('a trucking day posted at 150.15 by level 3, re-split below it with 999 typed: still 150.15, and the rest of the edit lands',
      b.statusCode === 200 && num(t[0].haul_fee) === 150.15 && t[0].division === 'Paving', `${b.statusCode} ${J(t)}`);
    const c = await resplit(tId, { trucking: { division: '', unit: 'Unit 9', rows: [{ start_time: '06:00', end_time: '16:00', haul_fee: '' }] } }, 'PR1');
    assert('  sent as cleared (an old page showing a blank box): still 150.15', c.statusCode === 200 && num((await truckRows(tId))[0].haul_fee) === 150.15, show(c));
  }
  {
    // Posted by level 3 with the fee left blank: the customer's rate, as the
    // level 3 window's pre-fill would put in the blank box.
    const id = await truckDay();
    await approve(id, { trucking: { division: '', unit: 'Unit 9', haul_fee: '', rows: [{ start_time: '06:00', end_time: '16:00', haul_fee: '' }] } }, 'PR3');
    const was = (await truckRows(id))[0];
    const b = await resplit(id, { trucking: { division: '', unit: 'Unit 9', rows: [{ start_time: '06:00', end_time: '16:00' }] } }, 'PR1');
    assert('a haul posted with no fee, re-split below level 3: its customer\'s rate (111.11)',
      was && num(was.haul_fee) === '' && b.statusCode === 200 && num((await truckRows(id))[0].haul_fee) === 111.11, `${J(was)} ${show(b)} ${J(await truckRows(id))}`);
  }
  {
    // Two hauls for one customer at 150.15 and 160.16; the window (opened
    // below level 3) removes the first: the one left was posted as haul 2.
    const id = await truckDay();
    await approve(id, { trucking: { division: '', unit: 'Unit 9', rows: [
      { start_time: '06:00', end_time: '11:00', haul_fee: '150.15' }, { start_time: '11:00', end_time: '16:00', haul_fee: '160.16' }] } }, 'PR3');
    let m = await readMarks(id);
    const b = await resplit(id, { moneyHidden: true, trucking: { division: '', unit: 'Unit 9', rows: [
      { start_time: '11:00', end_time: '16:00', ...m.truck(2) }] } }, 'PR1');
    const t = await truckRows(id);
    assert('haul 1 of two removed in a window opened below level 3: the haul left keeps its own 160.16',
      b.statusCode === 200 && t.length === 1 && num(t[0].haul_fee) === 160.16, `${show(b)} ${J(t)}`);
    const again = await resplit(id, { moneyHidden: true, trucking: { division: '', unit: 'Unit 9', rows: [
      { start_time: '11:00', end_time: '16:00', ...m.truck(2) }] } }, 'PR1');
    assert('  the same save sent again (its answer lost), the day now one haul on the day\'s own window: still 160.16',
      again.statusCode === 200 && J(await fees(id)) === J([160.16]), `${show(again)} ${J(await truckRows(id))}`);
    m = await readMarks(id);
    const c = await resplit(id, { moneyHidden: true, trucking: { division: '', unit: 'Unit 9', rows: [
      { start_time: '11:00', end_time: '14:00', ...m.truck(1) }, { start_time: '14:00', end_time: '16:00' }] } }, 'PR1');
    const t2 = await truckRows(id);
    assert('  a haul added in that window: its customer\'s rate (111.11), the posted one keeps 160.16',
      c.statusCode === 200 && t2.length === 2 && num(t2[0].haul_fee) === 160.16 && num(t2[1].haul_fee) === 111.11, `${show(c)} ${J(t2)}`);
  }
  {
    const id = await dustDay();
    const a = await approve(id, DUST_BODY(TYPED), 'PR1');
    const d = await dustRows(id), o = await obRows(id), t = await truckRows(id);
    assert('a fresh dust day approved with 999 typed everywhere: the customer\'s vehicle rates (137.15, 53.45), a blank material price and trucking rate, customer B\'s haul rate on its truck row (144.44)',
      a.statusCode === 200 && d.length === 1 && num(d[0].v1_rate) === 137.15 && num(d[0].v2_rate) === 53.45
      && o.length === 1 && num(o[0].price_per_unit) === '' && num(o[0].trucking_rate) === ''
      && t.length === 1 && num(t[0].haul_fee) === 144.44, `${show(a)} ${J({ d, o, t })}`);
  }
  {
    // dId was posted by level 3 (141.25 + 57.75, 2.35 and 93.5/h, 127.5).
    const b = await resplit(dId, DUST_BODY(TYPED), 'PR1');
    const d = await dustRows(dId), o = await obRows(dId), t = await truckRows(dId);
    assert('that day re-split below level 3 with 999 typed everywhere: every posted figure stays',
      b.statusCode === 200 && num(d[0].v1_rate) === 141.25 && num(d[0].v2_rate) === 57.75
      && num(o[0].price_per_unit) === 2.35 && num(o[0].trucking_rate) === 93.5 && num(t[0].haul_fee) === 127.5, `${show(b)} ${J({ d, o, t })}`);
    const c = await resplit(dId, DUST_BODY({ ...TYPED, v1: V2, v2: '' }), 'PR1');
    const d2 = await dustRows(dId);
    assert('  vehicle 1 changed and the escort cleared: vehicle 1 takes the customer\'s default (137.15), the escort none',
      c.statusCode === 200 && d2[0].vehicle1 === V2 && num(d2[0].v1_rate) === 137.15 && num(d2[0].v2_rate) === '', `${show(c)} ${J(d2)}`);
    const e = await resplit(dId, DUST_BODY({ ...TYPED, co2: CA }), 'PR1');
    const o3 = await obRows(dId), t3 = await truckRows(dId);
    assert('  the material haul moved to another customer: a blank price and trucking rate, that customer\'s haul rate (133.33)',
      e.statusCode === 200 && o3[0].customer === CA && num(o3[0].price_per_unit) === '' && num(o3[0].trucking_rate) === ''
      && num(t3[0].haul_fee) === 133.33, `${show(e)} ${J({ o3, t3 })}`);
  }
  {
    // A window opened below level 3 whose login was promoted since: its body
    // says moneyHidden and carries no prices. Without the mark, a level 3
    // body without prices would post the material haul at a blank price.
    const id = await dustDay();
    await approve(id, DUST_BODY({ fee2: '127.5', v1Rate: '141.25', v2Rate: '57.75', ppu: '2.35', trk: '93.5' }), 'PR3');
    await setRoles(U.PROMOTED, { payroll: 'level3' });
    // As the window sends it: each haul names the posted haul it was built from.
    const m = await readMarks(id);
    const body = DUST_BODY({});
    body.trucking.rows.forEach((r, i) => Object.assign(r, m.truck(i + 1)));
    body.dust.rows.forEach((r, i) => Object.assign(r, m.dust(i + 1)));
    const b = await resplit(id, { ...body, moneyHidden: true }, 'PROMOTED');
    const d = await dustRows(id), o = await obRows(id), t = await truckRows(id);
    assert('a window opened below level 3, its login promoted since (moneyHidden, no prices): every posted figure stays',
      b.statusCode === 200 && num(d[0].v1_rate) === 141.25 && num(d[0].v2_rate) === 57.75
      && num(o[0].price_per_unit) === 2.35 && num(o[0].trucking_rate) === 93.5 && num(t[0].haul_fee) === 127.5, `${b.statusCode} ${J({ d: d.map(r => [r.v1_rate, r.v2_rate]), o, t })}`);
    await setRoles(U.PROMOTED, { payroll: 'level1' });
  }
  {
    // The UB haul moved to customer B (same vehicles): customer B's default
    // vehicle 1 rate, not the posted one.
    const id = await dustDay();
    await approve(id, DUST_BODY({ fee2: '127.5', v1Rate: '141.25', v2Rate: '57.75', ppu: '2.35', trk: '93.5' }), 'PR3');
    const body = DUST_BODY(TYPED);
    body.dust.rows[0].company = CB;
    const r = await resplit(id, body, 'PR1');
    const d = await dustRows(id);
    assert('a dust day\'s UB haul moved to customer B below level 3: customer B\'s vehicle 1 rate (126.35), not the 141.25 posted for A',
      r.statusCode === 200 && d.length === 1 && d[0].company === CB && num(d[0].v1_rate) === 126.35, `${show(r)} ${J(d.map(x => [x.company, x.v1_rate, x.v2_rate]))}`);
  }
  {
    // The dust office's backup trucking rate on a material haul: a re-split
    // below level 3 leaves the row as a level 3 one that changed nothing does.
    const ids = [await dustDay(), await dustDay()];
    for (const id of ids) {
      await approve(id, DUST_BODY({ fee2: '127.5', v1Rate: '141.25', v2Rate: '57.75', ppu: '2.35', trk: '93.5' }), 'PR3');
      const v = (await blobOf('dust_other_billing_rows')) || [];
      v.forEach(x => { if (String(x.id).startsWith(`tso-${id}-`)) Object.assign(x, { trucking_rate_override: '88.8', trucking_rate_payroll: '93.5', trucking_rate: '88.8' }); });
      await q(`UPDATE app_data SET value = $2::jsonb WHERE key = $1`, [CO + ':dust_other_billing_rows', J(v)]);
    }
    // Level 3's window shows the billed 88.8 in the box and sends it back as shown.
    await resplit(ids[0], DUST_BODY({ fee2: '127.5', v1Rate: '141.25', v2Rate: '57.75', ppu: '2.35', trk: '88.8', shown: '88.8' }), 'PR3');
    await resplit(ids[1], DUST_BODY(TYPED), 'PR1');
    const pick = x => [num(x.price_per_unit), num(x.trucking_rate), num(x.trucking_rate_override), num(x.trucking_rate_payroll)];
    const [a, b] = [await obRows(ids[0]), await obRows(ids[1])];
    assert('the dust office\'s backup trucking rate (88.8) over payroll\'s 93.5: re-split below level 3, the row ends as level 3\'s does',
      a.length === 1 && b.length === 1 && J(pick(a[0])) === J(pick(b[0])) && num(b[0].trucking_rate) === 88.8, `L3 ${J(pick(a[0] || {}))} L1 ${J(pick(b[0] || {}))}`);
  }
  {
    // A window opened below level 3 that took the posted haul off and added
    // one in its place (no mark on it): a haul added in the window, priced as
    // new — as level 3's window would pre-fill it.
    const id = await truckDay();
    await approve(id, { trucking: { division: '', unit: 'Unit 9', rows: [{ start_time: '06:00', end_time: '16:00', haul_fee: '150.15' }] } }, 'PR3');
    const r = await resplit(id, { moneyHidden: true, trucking: { division: '', unit: 'Unit 9', rows: [{ start_time: '06:00', end_time: '16:00' }] } }, 'PR1');
    assert('a window opened below level 3 replaces the posted haul with one added in it: the added haul is priced as new (111.11)',
      r.statusCode === 200 && J(await fees(id)) === J([111.11]), `${show(r)} ${J(await fees(id))}`);
  }

  // ── The posted hauls may have changed since the window read them ──────
  {
    // A re-split sent again after its answer was lost: the hauls it named
    // were re-numbered by the first one.
    const id = await truckDay();
    await approve(id, JSON.parse(J(THREE)), 'PR3');
    const m = await readMarks(id);
    const body = () => ({ moneyHidden: true, trucking: { division: '', unit: 'Unit 9', rows: [
      { start_time: '09:00', end_time: '12:00', ...m.truck(2) }, { start_time: '12:00', end_time: '16:00', ...m.truck(3) }] } });
    const a = await resplit(id, body(), 'PR1');
    const f1 = await fees(id);
    const b = await resplit(id, body(), 'PR1');
    const f2 = await fees(id);
    assert('haul 1 of three removed below level 3, the same re-split sent again: each haul keeps its own (160.16, 170.17) both times',
      a.statusCode === 200 && b.statusCode === 200 && J(f1) === J([160.16, 170.17]) && J(f2) === J([160.16, 170.17]), `${J(f1)} then ${J(f2)}`);
  }
  {
    // The same, with a haul's window edited in it.
    const id = await truckDay();
    await approve(id, JSON.parse(J(THREE)), 'PR3');
    const m = await readMarks(id);
    const body = () => ({ moneyHidden: true, trucking: { division: '', unit: 'Unit 9', rows: [
      { start_time: '09:30', end_time: '12:00', ...m.truck(2) }, { start_time: '12:00', end_time: '16:00', ...m.truck(3) }] } });
    await resplit(id, body(), 'PR1');
    const f1 = await fees(id);
    await resplit(id, body(), 'PR1');
    const f2 = await fees(id);
    assert('  with a haul\'s start moved in that re-split: (160.16, 170.17) both times',
      J(f1) === J([160.16, 170.17]) && J(f2) === J([160.16, 170.17]), `${J(f1)} then ${J(f2)}`);
  }
  {
    // Two tabs read the day; one removes haul 1 and saves; the other then
    // saves the three hauls it read, haul 1's end moved.
    const id = await truckDay();
    await approve(id, JSON.parse(J(THREE)), 'PR3');
    const m = await readMarks(id);
    await resplit(id, { moneyHidden: true, trucking: { division: '', unit: 'Unit 9', rows: [
      { start_time: '09:00', end_time: '12:00', ...m.truck(2) }, { start_time: '12:00', end_time: '16:00', ...m.truck(3) }] } }, 'PR1');
    const x = await resplit(id, { moneyHidden: true, trucking: { division: '', unit: 'Unit 9', rows: [
      { start_time: '06:00', end_time: '09:30', ...m.truck(1) }, { start_time: '09:30', end_time: '12:00', ...m.truck(2) },
      { start_time: '12:00', end_time: '16:00', ...m.truck(3) }] } }, 'PR1');
    const f = await fees(id);
    assert('  a second tab, opened before another tab removed haul 1, saves all three: the two still posted keep theirs, haul 1 is priced as new (111.11, 160.16, 170.17)',
      x.statusCode === 200 && J(f) === J([111.11, 160.16, 170.17]), `${show(x)} ${J(f)}`);
  }
  {
    // A payroll page from before this change, open below level 3: no marks,
    // no moneyHidden, blank fee boxes.
    const id = await truckDay();
    await approve(id, JSON.parse(J(THREE)), 'PR3');
    const r = await resplit(id, { trucking: { division: '', unit: 'Unit 9', haul_fee: '', rows: [
      { start_time: '09:00', end_time: '12:00', haul_fee: '' }, { start_time: '12:00', end_time: '16:00', haul_fee: '' }] } }, 'PR1');
    const f = await fees(id);
    assert('an old page below level 3 removes haul 1 of three: each haul left keeps its own (160.16, 170.17), as at level 3',
      r.statusCode === 200 && J(f) === J([160.16, 170.17]), `${show(r)} ${J(f)}`);
    const id2 = await truckDay();
    await approve(id2, JSON.parse(J(THREE)), 'PR3');
    const r2 = await resplit(id2, { trucking: { division: '', unit: 'Unit 9', haul_fee: '', rows: [
      { start_time: '06:00', end_time: '09:30', haul_fee: '' }, { start_time: '09:30', end_time: '12:00', haul_fee: '' },
      { start_time: '12:00', end_time: '16:00', haul_fee: '' }] } }, 'PR1');
    assert('  (guard) one that keeps all three and moves a time: by position, (150.15, 160.16, 170.17)',
      r2.statusCode === 200 && J(await fees(id2)) === J([150.15, 160.16, 170.17]), `${show(r2)} ${J(await fees(id2))}`);
  }
  {
    // A body naming one posted haul for two legs: the second is a new haul.
    const id = await truckDay();
    await approve(id, JSON.parse(J(THREE)), 'PR3');
    const m = await readMarks(id);
    const r = await resplit(id, { moneyHidden: true, trucking: { division: '', unit: 'Unit 9', rows: [
      { start_time: '09:00', end_time: '12:00', ...m.truck(2) }, { start_time: '09:00', end_time: '12:00', ...m.truck(2) }] } }, 'PR1');
    assert('a body naming posted haul 2 for two legs: one keeps 160.16, the other is priced as new (111.11)',
      r.statusCode === 200 && J(await fees(id)) === J([160.16, 111.11]), `${show(r)} ${J(await fees(id))}`);
  }
  {
    // A dust day: the window removes the UB haul and the save is sent again.
    const id = await dustDay();
    await approve(id, DUST_BODY({ fee2: '127.5', v1Rate: '141.25', v2Rate: '57.75', ppu: '2.35', trk: '93.5' }), 'PR3');
    const m = await readMarks(id);
    const full = DUST_BODY({});
    const body = () => {
      const b = JSON.parse(J(full));
      b.trucking.rows = [Object.assign(b.trucking.rows[1], m.truck(2))];
      b.dust.rows = [Object.assign(b.dust.rows[1], m.dust(2))];
      return { ...b, moneyHidden: true };
    };
    const a = await resplit(id, body(), 'PR1');
    const o1 = await obRows(id), t1 = await truckRows(id), d1 = await dustRows(id);
    const b = await resplit(id, body(), 'PR1');
    const o2 = await obRows(id), t2 = await truckRows(id);
    assert('a dust day\'s UB haul removed below level 3, the save sent again: the material haul keeps 2.35, 93.5 and 127.5 both times',
      a.statusCode === 200 && b.statusCode === 200 && d1.length === 0
      && [o1, o2].every(o => o.length === 1 && num(o[0].price_per_unit) === 2.35 && num(o[0].trucking_rate) === 93.5)
      && [t1, t2].every(t => t.length === 1 && num(t[0].haul_fee) === 127.5),
      J({ d1: d1.length, o: [o1, o2].map(o => o.map(r => [r.id, r.price_per_unit, r.trucking_rate])), t: [t1, t2].map(t => t.map(r => [r.id, r.haul_fee])) }));
  }
  {
    // Unread posted rows: nothing approved, nothing written.
    const id = await truckDay();
    failOn = text => /FROM timesheet_entries WHERE id = \$1 AND company_code = \$2/.test(text.replace(/\s+/g, ' ')) && /truck_unit/.test(text);
    const a = await approve(id, { trucking: { division: '', haul_fee: 999 } }, 'PR1');
    failOn = null;
    const [e] = await q(`SELECT status FROM timesheet_entries WHERE id = $1`, [id]);
    assert('the posted rows cannot be read: 503, the day stays submitted, no row is written',
      a.statusCode === 503 && /could not be read/.test(J(a.body)) && e.status === 'submitted' && (await truckRows(id)).length === 0, `${show(a)} ${J(e)}`);
    const wasRows = J(await dustRows(dId));
    failOn = text => /FROM dust_control_entries/.test(text) && /LIKE/.test(text);
    const b = await resplit(dId, DUST_BODY(TYPED), 'PR1');
    failOn = null;
    assert('  the same on a re-split of a dust day (503), the posted rows as they were',
      b.statusCode === 503 && J(await dustRows(dId)) === wasRows, show(b));
  }

  // ── Level 3, admin and the guard ──────────────────────────────────────
  console.log('\nLevel 3 and admin unchanged; no payroll, no approval');
  {
    const id = await truckDay();
    const a = await approve(id, { trucking: { division: '', unit: 'Unit 9', rows: [{ start_time: '06:00', end_time: '16:00', haul_fee: 999 }] } }, 'PR3');
    assert('Payroll level 3 approves with 999 typed: 999 stored', a.statusCode === 200 && num((await truckRows(id))[0].haul_fee) === 999, show(a));
    const id2 = await dustDay();
    const b = await approve(id2, DUST_BODY({ v1Rate: 999, ppu: 999, trk: 999, fee2: 999 }), 'PR_ADMIN');
    assert('Payroll admin approves a dust day with 999 typed: 999 stored',
      b.statusCode === 200 && num((await dustRows(id2))[0].v1_rate) === 999 && num((await obRows(id2))[0].price_per_unit) === 999, show(b));
    const c = await approve(await truckDay(), { trucking: { haul_fee: 1 } }, 'TRUCK_ONLY');
    assert('a login without payroll cannot approve (403)', c.statusCode === 403, show(c));
  }

  // ── The margin left out ────────────────────────────────────────────────
  console.log('\nPUT /api/dust-config: marginLeftOut');
  {
    const PM_OLD = { base_gal: 10, base_rate: 1.5, soap_gal: 1, soap_rate: 2, water_gal: 5, water_rate: 0.1, mix_parts: 3, charge_basis: 'invoice', charge: null };
    const PM_NEW = { ...PM_OLD, base_rate: 1.75 };
    const put = (settings, who = 'D_ADMIN') => call(H.dustCfg, 'PUT', {}, { settings }, U[who]);
    const own = async () => { const pm = ((await blobOf('dust_settings')) || {}).profit_margin; return pm === undefined ? undefined : sortKeys(pm); };
    const sortKeys = o => Object.keys(o || {}).sort().reduce((a, k) => { a[k] = o[k]; return a; }, {});
    PM_OLD_S = sortKeys(PM_OLD); PM_NEW_S = sortKeys(PM_NEW);
    if (!HAS_OWN_RECORDS) {
      const r = await put({ ub_rate: 0.25, ub_rate_base: 0.25, profit_margin: PM_OLD });
      assert('a margin the save carries is stored, and the answer has no marginLeftOut', r.statusCode === 200 && !r.body.marginLeftOut && J(await own()) === J(PM_OLD_S), show(r));
      console.log('  (api/lib/own-records.js is not here: the margin it leaves out is checked once it is)');
    } else {
      const bare = await q(`SELECT value FROM app_data WHERE key = 'dust_settings'`);
      await q(`INSERT INTO app_data (key, value, updated_at) VALUES ('dust_settings', $1::jsonb, NOW())
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [J({ ub_rate: 0.3, profit_margin: PM_OLD })]);
      try {
        await q(`DELETE FROM app_data WHERE key = $1`, [CO + ':dust_settings']);
        const r = await put({ ub_rate: 0.25, ub_rate_base: 0.25, profit_margin: PM_OLD });
        assert('the old shared records\' margin, sent by a company holding none: not stored, marginLeftOut',
          r.statusCode === 200 && r.body.marginLeftOut === true && (await own()) === undefined, show(r));
        const r2 = await put({ ub_rate: 0.25, ub_rate_base: 0.25, profit_margin: PM_NEW });
        assert('  a margin of its own: stored, no marginLeftOut', r2.statusCode === 200 && !r2.body.marginLeftOut && J(await own()) === J(PM_NEW_S), show(r2));
        const r3 = await put({ ub_rate: 0.25, ub_rate_base: 0.25, profit_margin: PM_OLD });
        assert('  once it holds one, the same numbers as the old margin are its own: stored, no marginLeftOut',
          r3.statusCode === 200 && !r3.body.marginLeftOut && J(await own()) === J(PM_OLD_S), show(r3));
        const r4 = await put({ ub_rate: 0.25, ub_rate_base: 0.25 });
        assert('  a save without a margin: no marginLeftOut, its margin as stored', r4.statusCode === 200 && !r4.body.marginLeftOut && J(await own()) === J(PM_OLD_S), show(r4));
        // The main workspace (named for the test, as own-records.js lets a
        // test do), off production, with a settings record of its own and no
        // margin in it: the save leaves the old margin out there, and the
        // answer never says marginLeftOut — its browser keeps its copy.
        await q(`UPDATE app_data SET value = $2::jsonb WHERE key = $1`, [CO + ':dust_settings', J({ ub_rate: 0.25 })]);
        const env0 = { n: process.env.NODE_ENV, o: process.env.FCT_TEST_OLD_RECORDS_OWNER, v: process.env.VERCEL_ENV };
        process.env.NODE_ENV = 'test'; process.env.FCT_TEST_OLD_RECORDS_OWNER = CO; delete process.env.VERCEL_ENV;
        let r5;
        try { r5 = await put({ ub_rate: 0.25, ub_rate_base: 0.25, profit_margin: PM_OLD }); }
        finally {
          for (const [k, v] of [['NODE_ENV', env0.n], ['FCT_TEST_OLD_RECORDS_OWNER', env0.o], ['VERCEL_ENV', env0.v]]) {
            if (v === undefined) delete process.env[k]; else process.env[k] = v;
          }
        }
        assert('the main workspace on a preview: no marginLeftOut, whatever the save keeps', r5.statusCode === 200 && !r5.body.marginLeftOut, show(r5));
      } finally {
        if (bare.length) await q(`UPDATE app_data SET value = $1::jsonb WHERE key = 'dust_settings'`, [J(bare[0].value)]);
        else await q(`DELETE FROM app_data WHERE key = 'dust_settings'`);
      }
    }
  }
}

main()
  .catch(err => { failed++; console.error('  ✗ threw:', err && err.stack); })
  .finally(async () => {
    try { await teardown(); } catch { /* ok */ }
    await pool.end();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
