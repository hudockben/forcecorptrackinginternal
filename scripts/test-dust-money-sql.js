#!/usr/bin/env node
'use strict';
/**
 * Dust Control money below level 3, against a real Postgres: the real
 * api/data/[key].js, api/dust-rows.js, api/dust-config.js and
 * api/dust-audit.js, real sign-in tokens, the real requireAuth reading each
 * users row (api/lib/dust-money.js has the rules).
 *
 *   what is sent          below level 3 in Dust Control (level 1 and 2): no
 *                         Product Cost pay rates, no employee pay rates in the
 *                         lists, and none of the rates, prices or totals of
 *                         Tracking, Other Billing and EES Other rows whose
 *                         customer is billed through Intercompany (enrolled
 *                         for Dust there, or named by a dust entry), nor
 *                         those customers' default rates; each row and
 *                         customer held back is marked, and every answer says
 *                         moneyHidden, even an empty one; the audit log's
 *                         entries about those rows without their rates.
 *                         Level 3, admin and platform admin: everything, no
 *                         marker. No answer is kept by the browser. Every row
 *                         is held when the Intercompany list cannot be read.
 *   what a save keeps     a save from a copy read without the money, a save
 *                         from a tab opened before (with the figures), a
 *                         typed figure: below level 3 the stored figures
 *                         stand; a new row takes the employee's rate, the
 *                         customer's default or the equipment's rate; a row
 *                         moved onto another customer takes the page's rule.
 *                         Never a 409. Markers never stored. At level 3 a
 *                         copy read without them keeps what it sends blank,
 *                         and a figure typed is taken.
 *   refused               the dust lists and settings saved through
 *                         /api/data, and the old dust rows record, below
 *                         level 3 (no page does either)
 *   Intercompany billing  a dust login below level 3 saving the list: the dust
 *                         entries' money stays the server's (kept, or priced
 *                         from the stored row); none removed while its row
 *                         still bills; a row saved below level 3 has its
 *                         entry repriced. Intercompany and Trucking logins
 *                         save it as sent; the list is read whole by every
 *                         Trucking, Dust Control and Intercompany level.
 *
 * Invented data only: company code DMONEY, customers "Example Customer A",
 * "Example Customer B" (not enrolled) and "Example Customer C", employees
 * "Test Employee One/Two/Three".
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-dust-money-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'dust-money-test-secret';

const CO = 'DMONEY';
const pool = new Pool({ connectionString: URL, max: 10 });
const origLoad = Module._load;
const ROOT = path.resolve(__dirname, '..');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
// The driver the handlers get: each statement as the neon driver sends it.
// `failOn(text, values)` (when set) makes a statement it answers true for
// throw, as a dropped connection would. `holdAfter(text, values)` (when set)
// holds a statement's answer that many ms, so another save can land between
// a read and the write made on it.
let failOn = null;
let holdAfter = null;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      let text = '';
      strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      if (failOn && failOn(text, values)) throw new Error('connection dropped (test)');
      const rows = (await pool.query(text, values)).rows;
      const ms = holdAfter ? holdAfter(text, values) : 0;
      if (ms) await new Promise(r => setTimeout(r, ms));
      return rows;
    } };
  }
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const H = {
  data:   require(path.join(ROOT, 'api/data/[key].js')),
  rows:   require(path.join(ROOT, 'api/dust-rows.js')),
  config: require(path.join(ROOT, 'api/dust-config.js')),
  audit:  require(path.join(ROOT, 'api/dust-audit.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body).slice(0, 500)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const quiet = async fn => {
  const w = console.warn, e = console.error, l = console.log;
  console.warn = () => {}; console.error = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; console.log = l; }
};
function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(handler, method, query, body, user) {
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': PAGE_REV, authorization: 'Bearer ' + user.token };
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  D_L1: { dust: 'level1' }, D_L2: { dust: 'level2' }, D_L3: { dust: 'level3' }, D_ADMIN: { dust: 'admin' },
  D_L2_IC: { dust: 'level2', intercompany: 'level1' },
  D_SALES_ROW: { dust: 'sales' },
  IC_L2: { intercompany: 'level2' }, TRK_L2: { trucking: 'level2' },
  // Level 3 elsewhere, level 2 in Dust Control: Dust's own level answers.
  T_L3_D_L2: { turf: 'level3', dust: 'level2' },
  PLAT: null,
};
const BELOW = ['D_L1', 'D_L2', 'D_L2_IC', 'T_L3_D_L2'];
const SEES  = ['D_L3', 'D_ADMIN', 'PLAT'];
const U = {};
async function teardown() {
  for (const t of ['dust_control_audit_log', 'dust_control_entries', 'dust_equipment', 'dust_companies', 'dust_settings', 'dropdown_lists', 'record_tombstones']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  }
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Dust Money Test', $2)`,
    [CO, ['turf', 'dust', 'trucking', 'intercompany']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const plat = roles === null;
    const username = ('dmoney_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, plat ? 'admin' : 'level1', plat, plat ? null : JSON.stringify(roles)]);
    U[name] = { id: row.id, name, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}

// ── Stored values ────────────────────────────────────────────────────────
const A = 'Example Customer A', B = 'Example Customer B', C = 'Example Customer C';
const E1 = 'Test Employee One', E2 = 'Test Employee Two', E3 = 'Test Employee Three';
const LISTS = () => ({
  equipment: [
    { id: 'deq-1', name: 'Water Truck 100', unit_number: '100', vehicle_rate: 100 },
    { id: 'deq-2', name: 'Water Truck 50',  unit_number: '50',  vehicle_rate: 50 },
    { id: 'deq-3', name: 'Water Truck 70',  unit_number: '70',  vehicle_rate: 70 },
  ],
  employees: [E1, E2, E3],
  companies: [
    { id: 'dco-a', name: A, tier: '', v1_rate: 100, v2_rate: 50, ub_rate: 0.5, men: [], locations: [] },
    { id: 'dco-b', name: B, tier: '', v1_rate: 100, v2_rate: 50, ub_rate: null, men: [], locations: [] },
    { id: 'dco-c', name: C, tier: '', v1_rate: 120, v2_rate: 60, ub_rate: null, men: [], locations: [] },
  ],
  materials: ['Test Material'], states: ['XX'], mu: ['gal'],
  employee_rates: { [E1]: 25, [E2]: 30, [E3]: 35 },
  cost_codes: [],
});
const IC_COS = () => [
  { id: 'ic-a', name: A, divisions: ['dust'] },
  { id: 'ic-c', name: C, divisions: ['dust', 'trucking'] },
  { id: 'ic-t', name: B, divisions: ['trucking'] },
];
const ROW = (id, company, extra) => Object.assign({
  id, date: '2026-12-01', start_time: '07:00', end_time: '17:00', company, company_man: '', location: '', state: '',
  vehicle1: 'Water Truck 100', v1_unit: '100', v1_rate: '100', vehicle2: 'Water Truck 50', v2_unit: '50', v2_rate: '50',
  gallons_ub: '100', inv_number: '', inv_sent: '', inv_received: '', inv_status: '', cm_approval: '', inv_location: '',
}, extra || {});
const OB = (id, customer, extra) => Object.assign({ id, date: '2026-12-02', inv_number: '', driver: '', truck_number: '',
  trailer_number: '', customer, destination: '', state: '', material: 'Test Material', gallons_bags: '10', mu: 'gal',
  price_per_unit: '20', trucking_hrs: '2', trucking_rate: '50', comments: '' }, extra || {});
const EE = (id, name, extra) => Object.assign({ id, actual_date: '2026-12-03', actual_start: '08:00', actual_end: '12:00',
  actual_hours: 4, driver: '', unit: '', customer: name, location: '', name, job_number: '', billing: 'Billable',
  activity: 'Washing', rate: 60, comments: '' }, extra || {});
const PC = (id, employee, extra) => Object.assign({ id, date: '2026-12-04', hours: '8', mix_type: '', cost_code: '', sub_code: '',
  employee, rate: 25, material: 'Test Material', supplier: '', units: '2', unit_cost: '10' }, extra || {});
// The dust entry dust.html sends for ROW('r-a', A): 10 h at 100 + 50, 100 gal at A's 0.5.
const IC_ENTRY = (id, sourceId, extra) => Object.assign({ id, source: 'dust', source_id: sourceId, company_id: 'ic-a', company_name: A,
  actual_date: '2026-12-01', actual_start: '07:00', actual_end: '17:00', total_hours: 10, total: 1550, company_man: '', location: '',
  vehicle1: 'Water Truck 100', v1_unit: '100', v1_rate: '100', v1_total: 1000, vehicle2: 'Water Truck 50', v2_unit: '50', v2_rate: '50', v2_total: 500,
  gallons_ub: '100', ub_total: 50, inv_number: '', inv_status: '', sent_at: '2026-12-01T18:00:00.000Z', sent_by: 'someone' }, extra || {});
const OB_ENTRY = () => ({ id: 'ice-ob-a', source: 'dust-other-billing', source_id: 'ob-a', company_id: 'ic-a', company_name: A,
  actual_date: '2026-12-02', total: 300, gallons_bags: '10', price_per_unit: '20', material_total: 200, trucking_hrs: '2',
  trucking_rate: '50', trucking_total: 100, sent_at: '2026-12-02T18:00:00.000Z' });
const EE_ENTRY = () => ({ id: 'ice-ee-c', source: 'dust-ees-other', source_id: 'ee-c', company_id: 'ic-c', company_name: C,
  actual_date: '2026-12-03', total_hours: 4, rate: 60, total: 240, billing: 'Billable', sent_at: '2026-12-03T18:00:00.000Z' });
const TRK_ENTRY = () => ({ id: 'ice-trk', source: 'trucking', source_id: 'tr-1', company_id: 'ic-t', company_name: B,
  actual_date: '2026-12-05', total_hours: 5, haul_fee: 90, total: 450, sent_at: '2026-12-05T18:00:00.000Z' });
const BILLING = () => [IC_ENTRY('ice-r-a', 'r-a'), OB_ENTRY(), EE_ENTRY(), TRK_ENTRY()];

const put = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const stampOf = async key => ((await q(`SELECT updated_at::text AS ts FROM app_data WHERE key = $1`, [CO + ':' + key]))[0] || {}).ts;
const read = async key => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const rowNow = async id => (await q(`SELECT * FROM dust_control_entries WHERE company_code = $1 AND id = $2`, [CO, id]))[0];
const coNow = async id => (await q(`SELECT * FROM dust_companies WHERE company_code = $1 AND id = $2`, [CO, id]))[0];
const n = v => (v == null || v === '' ? null : Number(v));
const by = (list, id) => (Array.isArray(list) ? list : []).find(x => x && x.id === id) || {};
const hasMarker = v => JSON.stringify(v || null).includes('_money_hidden');
const noStore = r => /no-store/.test(String(r.headers['cache-control'] || ''));

async function seed() {
  await teardown();
  await setup();
  const cfg = await call(H.config, 'PUT', {}, { settings: { ub_rate: 0.25 }, lists: LISTS() }, U.D_ADMIN);
  if (cfg.statusCode !== 200) throw new Error('seed config: ' + show(cfg));
  await put('fct_intercompany_companies', IC_COS());
  await put('fct_intercompany_removed_entries', []);
  await put('fct_intercompany_billing_entries', BILLING());
  const rows = await call(H.rows, 'PUT', {}, { dustRows: [ROW('r-a', A), ROW('r-b', B), ROW('r-c2', A, { id: 'r-c2', date: '2026-12-06' })], deletedIds: [] }, U.D_ADMIN);
  if (rows.statusCode !== 200) throw new Error('seed rows: ' + show(rows));
  await put('dust_other_billing_rows', [OB('ob-a', A), OB('ob-b', B)]);
  await put('dust_ees_other_rows', [EE('ee-c', C), EE('ee-b', B)]);
  await put('dust_product_cost_rows', [PC('pc-1', E1), PC('pc-2', E2, { hours: '4', rate: 30 })]);
  await q(`INSERT INTO dust_control_audit_log (company_code, row_id, action, username, changes, snapshot, source)
           VALUES ($1, 'r-a', 'UPDATE', 'someone', $2::jsonb, NULL, 'tracking'),
                  ($1, 'r-b', 'UPDATE', 'someone', $3::jsonb, NULL, 'tracking'),
                  ($1, 'ob-a', 'INSERT', 'someone', NULL, $4::jsonb, 'other-billing')`,
    [CO, JSON.stringify({ v1_rate: { from: '90', to: '100' }, location: { from: '', to: 'Pad 1' } }),
     JSON.stringify({ v1_rate: { from: '90', to: '100' } }),
     JSON.stringify({ customer: A, price_per_unit: '20', trucking_rate: '50', gallons_bags: '10' })]);
}

const get = (user, key) => call(H.data, 'GET', { key }, undefined, user);
const putData = (user, key, value, extra) => call(H.data, 'PUT', { key }, Object.assign({ value }, extra || {}), user);

async function main() {
  await setup();
  await seed();

  console.log('\n[what is sent: level 3, admin and platform admin get every figure, unmarked]');
  for (const name of SEES) {
    const u = U[name];
    const pc = await get(u, 'dust_product_cost_rows');
    assert(`${name}: Product Cost rates`, pc.statusCode === 200 && by(pc.body.value, 'pc-1').rate === 25 && !pc.body.moneyHidden && !hasMarker(pc.body), show(pc));
    const ob = await get(u, 'dust_other_billing_rows');
    assert(`${name}: Other Billing prices`, by(ob.body.value, 'ob-a').price_per_unit === '20' && !ob.body.moneyHidden, show(ob));
    const rows = await call(H.rows, 'GET', {}, undefined, u);
    assert(`${name}: Tracking rates`, n(by(rows.body.dustRows, 'r-a').v1_rate) === 100 && !rows.body.moneyHidden && !hasMarker(rows.body), show(rows));
    const cfg = await call(H.config, 'GET', {}, undefined, u);
    assert(`${name}: employee pay rates and customer defaults`,
      cfg.body.lists.employee_rates[E1] === 25 && n(by(cfg.body.lists.companies, 'dco-a').v1_rate) === 100 && !cfg.body.moneyHidden, show(cfg));
    assert(`${name}: not kept by the browser`, noStore(pc) && noStore(rows) && noStore(cfg), JSON.stringify([pc.headers, rows.headers, cfg.headers]));
  }

  console.log('\n[what is sent below level 3 in Dust Control]');
  for (const name of BELOW) {
    const u = U[name];
    const pc = await get(u, 'dust_product_cost_rows');
    const p1 = by(pc.body.value, 'pc-1');
    assert(`${name}: Product Cost rows without their pay rate, marked`,
      pc.statusCode === 200 && !('rate' in p1) && p1._money_hidden === true && p1.employee === E1 && p1.hours === '8' && p1.unit_cost === '10', show(pc));
    assert(`${name}: and the answer says moneyHidden, not kept by the browser`, pc.body.moneyHidden === true && noStore(pc), show(pc));

    const ob = await get(u, 'dust_other_billing_rows');
    const oa = by(ob.body.value, 'ob-a'), obb = by(ob.body.value, 'ob-b');
    assert(`${name}: an Other Billing row billed through Intercompany without its prices`,
      !('price_per_unit' in oa) && !('trucking_rate' in oa) && oa._money_hidden === true && oa.gallons_bags === '10', show(ob));
    assert(`${name}: one that is not, as stored`, obb.price_per_unit === '20' && obb.trucking_rate === '50' && !obb._money_hidden, show(ob));

    const ee = await get(u, 'dust_ees_other_rows');
    assert(`${name}: an EES Other row billed through Intercompany without its rate; the other as stored`,
      !('rate' in by(ee.body.value, 'ee-c')) && by(ee.body.value, 'ee-c')._money_hidden === true && by(ee.body.value, 'ee-b').rate === 60, show(ee));

    const rows = await call(H.rows, 'GET', {}, undefined, u);
    const ra = by(rows.body.dustRows, 'r-a'), rb = by(rows.body.dustRows, 'r-b');
    assert(`${name}: a Tracking row billed through Intercompany without its rates, marked`,
      rows.statusCode === 200 && !('v1_rate' in ra) && !('v2_rate' in ra) && ra._money_hidden === true && ra.gallons_ub !== undefined, show(rows));
    assert(`${name}: one that is not, as stored; the answer says moneyHidden`,
      n(rb.v1_rate) === 100 && !rb._money_hidden && rows.body.moneyHidden === true && noStore(rows), show(rows));

    const cfg = await call(H.config, 'GET', {}, undefined, u);
    const ca = by(cfg.body.lists.companies, 'dco-a'), cb = by(cfg.body.lists.companies, 'dco-b');
    assert(`${name}: the dust config without employee pay rates`,
      cfg.statusCode === 200 && !('employee_rates' in cfg.body.lists) && cfg.body.moneyHidden === true && noStore(cfg), show(cfg));
    assert(`${name}: an enrolled customer without its default rates, marked; the other as stored`,
      !('v1_rate' in ca) && !('v2_rate' in ca) && ca._money_hidden === true && n(cb.v1_rate) === 100, show(cfg));
    if (name === 'D_L2_IC') {
      assert(`${name}: with Intercompany access, that customer's UB rate stays (the Intercompany page prices UB from it)`, n(ca.ub_rate) === 0.5, JSON.stringify(ca));
    } else {
      assert(`${name}: nor its UB rate`, !('ub_rate' in ca), JSON.stringify(ca));
    }
    const lists = await get(u, 'dust_lists');
    assert(`${name}: the lists through /api/data the same way`,
      lists.statusCode === 200 && !('employee_rates' in lists.body.value) && by(lists.body.value.companies, 'dco-c')._money_hidden === true && lists.body.moneyHidden === true, show(lists));

    const batch = await call(H.data, 'GET', { key: '_batch', keys: 'dust_product_cost_rows,dust_other_billing_rows,dust_ees_other_rows' }, undefined, u);
    const bv = (batch.body && batch.body.values) || {};
    assert(`${name}: a batch read the same, the keys named under moneyHidden`,
      batch.statusCode === 200 && !('rate' in by(bv.dust_product_cost_rows, 'pc-1')) && !('price_per_unit' in by(bv.dust_other_billing_rows, 'ob-a'))
      && Array.isArray(batch.body.moneyHidden) && batch.body.moneyHidden.includes('dust_product_cost_rows'), show(batch));

    const audit = await call(H.audit, 'GET', {}, undefined, u);
    const entries = (audit.body && audit.body.entries) || [];
    const auA = entries.find(e => e.row_id === 'r-a') || {}, auB = entries.find(e => e.row_id === 'r-b') || {}, auOb = entries.find(e => e.row_id === 'ob-a') || {};
    assert(`${name}: the audit log without the rates of rows billed through Intercompany`,
      audit.statusCode === 200 && !('v1_rate' in (auA.changes || {})) && auA.money_hidden === true && (auA.changes || {}).location
      && !('price_per_unit' in (auOb.snapshot || {})) && auOb.money_hidden === true, show(audit));
    assert(`${name}: the others' as logged`, (auB.changes || {}).v1_rate && !auB.money_hidden && audit.body.moneyHidden === true, JSON.stringify(auB));

    const ic = await get(u, 'fct_intercompany_billing_entries');
    assert(`${name}: the Intercompany billing list still read whole (owner, 2026-12-20)`,
      ic.statusCode === 200 && by(ic.body.value, 'ice-r-a').v1_rate === '100' && by(ic.body.value, 'ice-ob-a').total === 300, show(ic));
  }

  console.log('\n[an empty book below level 3 still says moneyHidden]');
  {
    await put('dust_ees_other_rows', []);
    const e = await get(U.D_L2, 'dust_ees_other_rows');
    assert('an empty EES book answers moneyHidden', e.statusCode === 200 && Array.isArray(e.body.value) && e.body.moneyHidden === true, show(e));
    await q(`DELETE FROM app_data WHERE key = $1`, [CO + ':dust_ees_other_rows']);
    const none = await get(U.D_L2, 'dust_ees_other_rows');
    assert('so does one never saved', none.statusCode === 200 && none.body.value === null && none.body.moneyHidden === true, show(none));
    await put('dust_ees_other_rows', [EE('ee-c', C), EE('ee-b', B)]);
  }

  console.log('\n[an Intercompany list that cannot be read: every row held]');
  {
    await put('fct_intercompany_companies', { broken: true });
    const ob = await get(U.D_L2, 'dust_other_billing_rows');
    assert('every Other Billing row without its prices',
      ob.body.value.every(r => !('price_per_unit' in r) && r._money_hidden === true), show(ob));
    const rows = await call(H.rows, 'GET', {}, undefined, U.D_L2);
    assert('every Tracking row without its rates', rows.body.dustRows.every(r => !('v1_rate' in r)), show(rows));
    const cfg = await call(H.config, 'GET', {}, undefined, U.D_L2);
    assert('every customer without its defaults', cfg.body.lists.companies.every(c => !('v1_rate' in c)), show(cfg));
    await put('fct_intercompany_companies', IC_COS());
  }

  console.log('\n[a sales value in Dust Control is no access; Intercompany alone reads only the UB rates]');
  {
    const r = await call(H.rows, 'GET', {}, undefined, U.D_SALES_ROW);
    const p = await get(U.D_SALES_ROW, 'dust_product_cost_rows');
    assert('a sales value set by hand reads neither', r.statusCode === 403 && p.statusCode === 403, show(r) + show(p));
    const c = await call(H.config, 'GET', {}, undefined, U.IC_L2);
    assert('Intercompany reads the UB rates as before',
      c.statusCode === 200 && n(by(c.body.lists.companies.map((x, i) => Object.assign({ id: 'x' + i }, x)), 'x0').ub_rate) === 0.5 && !('employee_rates' in c.body.lists), show(c));
  }

  console.log('\n[below level 3, a save keeps the stored pay rates]');
  {
    const u = U.D_L2;
    const r = await get(u, 'dust_product_cost_rows');
    const sent = r.body.value.map(x => Object.assign({}, x));
    sent.find(x => x.id === 'pc-2').employee = E3;                      // employee changed
    sent.push({ id: 'pc-3', date: '2026-12-05', hours: '2', employee: E3, material: '', supplier: '', units: '', unit_cost: '' });
    sent.push({ id: 'pc-4', date: '2026-12-05', hours: '2', employee: E1, rate: 999, units: '', unit_cost: '' });  // typed
    const w = await putData(u, 'dust_product_cost_rows', sent, { moneyHidden: true, baseUpdatedAt: r.body.updated_at });
    assert('a save from the copy read without them is taken', w.statusCode === 200, show(w));
    const after = await read('dust_product_cost_rows');
    assert('a stored row keeps its rate', by(after, 'pc-1').rate === 25, JSON.stringify(after));
    assert('a row whose employee changed takes that employee\'s rate', by(after, 'pc-2').rate === 35, JSON.stringify(by(after, 'pc-2')));
    assert('a new row takes its employee\'s rate', by(after, 'pc-3').rate === 35, JSON.stringify(by(after, 'pc-3')));
    assert('a rate typed below level 3 is not taken', by(after, 'pc-4').rate === 25, JSON.stringify(by(after, 'pc-4')));
    assert('no marker stored', !hasMarker(after), JSON.stringify(after));

    // A tab opened before this change: it holds the figures, and sends them changed.
    const old = after.map(x => Object.assign({}, x, x.id === 'pc-1' ? { rate: 1 } : {}));
    const w2 = await putData(u, 'dust_product_cost_rows', old);
    assert('an old tab\'s save is taken, never a 409', w2.statusCode === 200, show(w2));
    assert('and its changed rate is not', by(await read('dust_product_cost_rows'), 'pc-1').rate === 25, JSON.stringify(await read('dust_product_cost_rows')));
    const w3 = await putData(U.D_L1, 'dust_product_cost_rows', old.map(x => { const y = Object.assign({}, x); delete y.rate; return y; }));
    assert('level 1 the same', w3.statusCode === 200 && by(await read('dust_product_cost_rows'), 'pc-1').rate === 25, show(w3));
  }

  console.log('\n[level 3 from a copy read without them (promoted while the tab was open): a blank keeps, a figure is taken]');
  {
    const cur = await read('dust_product_cost_rows');
    const sent = cur.map(x => { const y = Object.assign({}, x, { _money_hidden: true }); delete y.rate; return y; });
    sent.find(x => x.id === 'pc-2').rate = 40;
    const w = await putData(U.D_L3, 'dust_product_cost_rows', sent, { moneyHidden: true });
    const after = await read('dust_product_cost_rows');
    assert('taken', w.statusCode === 200, show(w));
    assert('a blank keeps the stored rate', by(after, 'pc-1').rate === 25, JSON.stringify(after));
    assert('a rate typed is taken', by(after, 'pc-2').rate === 40, JSON.stringify(by(after, 'pc-2')));
    assert('no marker stored', !hasMarker(after), JSON.stringify(after));
    const clear = after.map(x => Object.assign({}, x, x.id === 'pc-2' ? { rate: '' } : {}));
    const w2 = await putData(U.D_L3, 'dust_product_cost_rows', clear);
    assert('level 3 from a full copy can still clear a rate', w2.statusCode === 200 && by(await read('dust_product_cost_rows'), 'pc-2').rate === '', JSON.stringify(await read('dust_product_cost_rows')));
  }

  console.log('\n[below level 3, Other Billing and EES Other rows billed through Intercompany keep their money]');
  {
    const u = U.D_L2;
    const r = await get(u, 'dust_other_billing_rows');
    const sent = r.body.value.map(x => Object.assign({}, x));
    sent.find(x => x.id === 'ob-b').price_per_unit = '21';                                   // not billed: taken
    sent.push(OB('ob-new', A, { price_per_unit: '5', trucking_rate: '5' }));                // new, enrolled: unpriced
    const w = await putData(u, 'dust_other_billing_rows', sent, { moneyHidden: true });
    const after = await read('dust_other_billing_rows');
    assert('taken', w.statusCode === 200, show(w));
    assert('a billed row keeps its prices', by(after, 'ob-a').price_per_unit === '20' && by(after, 'ob-a').trucking_rate === '50', JSON.stringify(by(after, 'ob-a')));
    assert('a row not billed so takes what is sent', by(after, 'ob-b').price_per_unit === '21', JSON.stringify(by(after, 'ob-b')));
    assert('a new billed row is unpriced until level 3 prices it',
      by(after, 'ob-new').price_per_unit === '' && by(after, 'ob-new').trucking_rate === '', JSON.stringify(by(after, 'ob-new')));
    assert('no marker stored', !hasMarker(after), JSON.stringify(after));
    const old = after.map(x => Object.assign({}, x, x.id === 'ob-a' ? { price_per_unit: '1' } : {}));
    const w2 = await putData(u, 'dust_other_billing_rows', old);
    assert('an old tab\'s changed price is not taken, never a 409', w2.statusCode === 200 && by(await read('dust_other_billing_rows'), 'ob-a').price_per_unit === '20', show(w2));

    const e = await get(u, 'dust_ees_other_rows');
    const es = e.body.value.map(x => Object.assign({}, x));
    es.find(x => x.id === 'ee-b').rate = 61;
    const we = await putData(u, 'dust_ees_other_rows', es, { moneyHidden: true, baseUpdatedAt: e.body.updated_at });
    const ea = await read('dust_ees_other_rows');
    assert('EES: a billed row keeps its rate; the other takes the one sent',
      we.statusCode === 200 && by(ea, 'ee-c').rate === 60 && by(ea, 'ee-b').rate === 61 && !hasMarker(ea), show(we) + JSON.stringify(ea));
    const we2 = await putData(u, 'dust_ees_other_rows', ea.map(x => Object.assign({}, x, x.id === 'ee-c' ? { rate: 1 } : {})));
    assert('EES: an old tab\'s changed rate is not taken', we2.statusCode === 200 && by(await read('dust_ees_other_rows'), 'ee-c').rate === 60, show(we2));
  }

  console.log('\n[below level 3, Tracking rows billed through Intercompany keep their rates; new and moved rows take the page\'s rule]');
  {
    const u = U.D_L2;
    const r = await call(H.rows, 'GET', {}, undefined, u);
    const sent = r.body.dustRows.map(x => Object.assign({}, x));
    sent.find(x => x.id === 'r-a').end_time = '15:00';                         // 8 h now
    const rb = sent.find(x => x.id === 'r-b');
    rb.company = C;                                                            // onto an enrolled customer: its defaults
    sent.push(ROW('r-new', C, { v1_rate: '', v2_rate: '' }));                  // new: the customer's defaults
    sent.push(ROW('r-new2', A, { vehicle2: 'Water Truck 70', v1_rate: '1', v2_rate: '1' }));
    const w = await call(H.rows, 'PUT', {}, { dustRows: sent, deletedIds: [], moneyHidden: true }, u);
    assert('taken', w.statusCode === 200, show(w));
    assert('a billed row keeps its rates', n((await rowNow('r-a')).v1_rate) === 100 && n((await rowNow('r-a')).v2_rate) === 50, JSON.stringify(await rowNow('r-a')));
    assert('a row moved onto an enrolled customer takes its defaults (it had the old customer\'s)',
      n((await rowNow('r-b')).v1_rate) === 120 && n((await rowNow('r-b')).v2_rate) === 60, JSON.stringify(await rowNow('r-b')));
    assert('a new row takes its customer\'s defaults', n((await rowNow('r-new')).v1_rate) === 120 && n((await rowNow('r-new')).v2_rate) === 60, JSON.stringify(await rowNow('r-new')));
    assert('rates typed on a new row are not taken', n((await rowNow('r-new2')).v1_rate) === 100 && n((await rowNow('r-new2')).v2_rate) === 50,
      JSON.stringify(await rowNow('r-new2')));
    const ic = await read('fct_intercompany_billing_entries');
    const e = by(ic, 'ice-r-a');
    assert('its Intercompany entry is repriced from the stored row (8 h)',
      e.total_hours === 8 && e.v1_total === 800 && e.v2_total === 400 && e.ub_total === 50 && e.total === 1250 && e.sent_at === '2026-12-01T18:00:00.000Z',
      JSON.stringify(e));

    const old = (await call(H.rows, 'GET', {}, undefined, U.D_L3)).body.dustRows.map(x => Object.assign({}, x, x.id === 'r-a' ? { v1_rate: '1' } : {}));
    const w2 = await call(H.rows, 'PUT', {}, { dustRows: old, deletedIds: [] }, u);
    assert('an old tab\'s changed rate is not taken, never a 409', w2.statusCode === 200 && n((await rowNow('r-a')).v1_rate) === 100, show(w2));
    const w3 = await call(H.rows, 'PUT', {}, { dustRows: [Object.assign(ROW('r-b', C), { v1_rate: '7' })], deletedIds: [] }, U.D_L3);
    assert('level 3 sets a rate', w3.statusCode === 200 && n((await rowNow('r-b')).v1_rate) === 7, show(w3));
    const w4 = await call(H.rows, 'PUT', {}, { dustRows: [Object.assign(ROW('r-b', C), { v1_rate: '', _money_hidden: true })], deletedIds: [], moneyHidden: true }, U.D_L3);
    assert('level 3 from a copy read without them keeps a rate it sends blank', w4.statusCode === 200 && n((await rowNow('r-b')).v1_rate) === 7, show(w4));
  }

  console.log('\n[below level 3, the dust config keeps pay rates and enrolled customers\' rates]');
  {
    const u = U.D_L2;
    const g = await call(H.config, 'GET', {}, undefined, u);
    const lists = JSON.parse(JSON.stringify(g.body.lists));
    lists.companies.find(c => c.id === 'dco-b').v1_rate = 101;                // not enrolled: taken
    lists.companies.find(c => c.id === 'dco-a').v1_rate = 1;                  // enrolled: not taken
    lists.employees.push('Test Employee Four');
    const w = await call(H.config, 'PUT', {}, { settings: { ub_rate: g.body.settings.ub_rate, ub_rate_base: g.body.settings.ub_rate }, lists, moneyHidden: true }, u);
    assert('a save from the copy read without them is taken, never a 409', w.statusCode === 200, show(w));
    const blob = await read('dust_lists');
    assert('the employee pay rates as stored', blob.employee_rates[E1] === 25 && blob.employee_rates[E2] === 30 && blob.employee_rates[E3] === 35, JSON.stringify(blob.employee_rates));
    assert('an enrolled customer keeps its defaults', n((await coNow('dco-a')).v1_rate) === 100 && n((await coNow('dco-a')).ub_rate) === 0.5
      && n(by(blob.companies, 'dco-a').v1_rate) === 100, JSON.stringify(await coNow('dco-a')));
    assert('one not enrolled takes what is sent', n((await coNow('dco-b')).v1_rate) === 101, JSON.stringify(await coNow('dco-b')));
    assert('the new employee is listed; no marker stored', blob.employees.includes('Test Employee Four') && !hasMarker(blob), JSON.stringify(blob));

    const full = await call(H.config, 'GET', {}, undefined, U.D_L3);
    const oldLists = JSON.parse(JSON.stringify(full.body.lists));
    oldLists.employee_rates[E1] = 1;
    const w2 = await call(H.config, 'PUT', {}, { settings: { ub_rate: 0.25, ub_rate_base: 0.25 }, lists: oldLists }, u);
    assert('an old tab\'s changed pay rate is not taken', w2.statusCode === 200 && (await read('dust_lists')).employee_rates[E1] === 25, show(w2));
    const removed = JSON.parse(JSON.stringify(g.body.lists));
    removed.employees = removed.employees.filter(x => x !== E3);
    const w3 = await call(H.config, 'PUT', {}, { settings: { ub_rate: 0.25, ub_rate_base: 0.25 }, lists: removed, lists_removed: ['employees', 'employee_rates'], moneyHidden: true }, u);
    const b3 = await read('dust_lists');
    assert('an employee removed takes its rate with it; the others stay', w3.statusCode === 200 && !(E3 in b3.employee_rates) && b3.employee_rates[E1] === 25, show(w3) + JSON.stringify(b3.employee_rates));

    // Promoted while an old tab was open: its copy (markers echoed, no
    // flag, no pay rates) saved at level 3 keeps them; a rate it types is taken.
    const promoted = JSON.parse(JSON.stringify((await call(H.config, 'GET', {}, undefined, u)).body.lists));
    promoted.employee_rates = { [E2]: 31 };
    const w5 = await call(H.config, 'PUT', {}, { settings: { ub_rate: 0.25, ub_rate_base: 0.25 }, lists: promoted }, U.D_L3);
    const b5 = await read('dust_lists');
    assert('promoted: an old tab\'s save is taken (no 409); the pay rates kept, the one it types taken',
      w5.statusCode === 200 && b5.employee_rates[E1] === 25 && b5.employee_rates[E2] === 31 && n((await coNow('dco-a')).v1_rate) === 100,
      show(w5) + JSON.stringify(b5.employee_rates));

    const w4 = await call(H.config, 'PUT', {}, { settings: { ub_rate: 0.25, ub_rate_base: 0.25 }, lists: Object.assign(JSON.parse(JSON.stringify(full.body.lists)), { employee_rates: Object.assign({}, full.body.lists.employee_rates, { [E1]: 26 }) }) }, U.D_L3);
    assert('level 3 changes a pay rate', w4.statusCode === 200 && (await read('dust_lists')).employee_rates[E1] === 26, show(w4));

    // A company holding only the old record (saved before companies were
    // split), at level 2: its save is taken and no old pay rate lands as its own.
    const CO2 = 'DMONEYOLD';
    const dropOld = async () => {
      await q(`DELETE FROM app_data WHERE key = ANY($1)`, [['dust_lists', CO2 + ':dust_lists', CO2 + ':dust_settings']]);
      for (const t of ['dust_companies', 'dust_equipment', 'dust_settings', 'dropdown_lists']) {
        try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO2]); } catch { /* ok */ }
      }
      await q(`DELETE FROM users WHERE company_code = $1`, [CO2]);
      await q(`DELETE FROM companies WHERE code = $1`, [CO2]);
    };
    await dropOld();
    try {
      await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Dust Money Old', $2)`, [CO2, ['dust']]);
      const [urow] = await q(`INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
        VALUES ('dmoney_old_l2', $1, 'x', 'level1', false, $2::jsonb) RETURNING id`, [CO2, JSON.stringify({ dust: 'level2' })]);
      const old = { name: 'OLD_L2', token: jwt.sign({ userId: urow.id, username: 'dmoney_old_l2', companyCode: CO2, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
      await q(`INSERT INTO app_data (key, value, updated_at) VALUES ('dust_lists', $1::jsonb, NOW())`,
        [JSON.stringify({ employees: [E1, E2], employee_rates: { [E1]: 25, [E2]: 30 }, materials: ['Test Material'], states: ['XX'], mu: ['gal'],
          equipment: [], companies: [{ id: 'dco-old-b', name: B, tier: '', v1_rate: 100, v2_rate: 50, ub_rate: null, men: [], locations: [] }] })]);
      const wo = await call(H.config, 'PUT', {}, { settings: { ub_rate: 0.25, ub_rate_base: 0.25 },
        lists: { employees: [E1, E2], employee_rates: {}, materials: ['Test Material'], states: ['XX'], mu: ['gal'], equipment: [],
          companies: [{ id: 'dco-old-b', name: B, tier: '', v1_rate: null, v2_rate: null, ub_rate: null, men: [], locations: [] }] }, moneyHidden: true }, old);
      const own = ((await q(`SELECT value FROM app_data WHERE key = $1`, [CO2 + ':dust_lists']))[0] || {}).value || {};
      assert('a company with only the old record: its save is taken (no 409); no old pay rate stored as its own',
        wo.statusCode === 200 && !Object.keys(own.employee_rates || {}).length, show(wo) + JSON.stringify(own));
    } finally { await dropOld(); }
  }

  console.log('\n[refused below level 3: the lists and settings through /api/data, the old rows record]');
  for (const name of ['D_L1', 'D_L2']) {
    const u = U[name];
    const before = await read('dust_lists');
    const a = await putData(u, 'dust_lists', { employees: [], employee_rates: {} });
    const b = await call(H.data, 'PATCH', { key: 'dust_lists' }, { fields: { employee_rates: {} } }, u);
    const c = await putData(u, 'dust_settings', { ub_rate: 0 });
    const d = await get(u, 'dust_rows');
    const e = await putData(u, 'dust_rows', []);
    assert(`${name}: each refused (403)`, [a, b, c, d, e].every(r => r.statusCode === 403), [a, b, c, d, e].map(show).join(' | '));
    assert(`${name}: nothing changed`, JSON.stringify(await read('dust_lists')) === JSON.stringify(before));
  }
  {
    const g = await get(U.D_ADMIN, 'dust_rows');
    assert('a Dust admin still reads the old rows record', g.statusCode === 200, show(g));
  }

  console.log('\n[the Intercompany billing list saved by a dust login below level 3]');
  {
    await seed();
    const u = U.D_L2;
    // dust.html below level 3 reads every Tracking row of A as $0: an old
    // build voids the entry; a new one keeps it but cannot price it.
    const r1 = await get(u, 'fct_intercompany_billing_entries');
    const voided = r1.body.value.filter(e => e.id !== 'ice-r-a' && e.id !== 'ice-ob-a');
    const w = await putData(u, 'fct_intercompany_billing_entries', voided, { baseUpdatedAt: r1.body.updated_at });
    const after = await read('fct_intercompany_billing_entries');
    assert('an entry whose row still bills is not removed', w.statusCode === 200 && by(after, 'ice-r-a').total === 1550 && by(after, 'ice-ob-a').total === 300, show(w) + JSON.stringify(after));

    const r2 = await get(u, 'fct_intercompany_billing_entries');
    const zeroed = r2.body.value.map(e => e.id === 'ice-r-a'
      ? Object.assign({}, e, { v1_rate: '', v1_total: 0, v2_rate: '', v2_total: 0, ub_total: 0, total: 0, inv_number: 'INV-1' }) : e);
    const w2 = await putData(u, 'fct_intercompany_billing_entries', zeroed, { baseUpdatedAt: r2.body.updated_at });
    const e2 = by(await read('fct_intercompany_billing_entries'), 'ice-r-a');
    assert('its money stays as priced; the rest of the entry as sent',
      w2.statusCode === 200 && e2.total === 1550 && e2.v1_rate === '100' && e2.v1_total === 1000 && e2.inv_number === 'INV-1', show(w2) + JSON.stringify(e2));

    // A new row of an enrolled customer, saved first (its rates the server's),
    // then sent without money.
    await call(H.rows, 'PUT', {}, { dustRows: [ROW('r-n', C, { v1_rate: '', v2_rate: '', gallons_ub: '' })], deletedIds: [], moneyHidden: true }, u);
    const r3 = await get(u, 'fct_intercompany_billing_entries');
    const fresh = { id: 'ice-r-n', source: 'dust', source_id: 'r-n', company_id: 'ic-c', company_name: C, actual_date: '2026-12-01',
      total_hours: 10, vehicle1: 'Water Truck 100', vehicle2: 'Water Truck 50', sent_at: '2026-12-07T18:00:00.000Z' };
    const w3 = await putData(u, 'fct_intercompany_billing_entries', [fresh].concat(r3.body.value), { baseUpdatedAt: r3.body.updated_at });
    const e3 = by(await read('fct_intercompany_billing_entries'), 'ice-r-n');
    assert('a new entry is priced from the stored row (10 h at C\'s 120 + 60)',
      w3.statusCode === 200 && e3.v1_total === 1200 && e3.v2_total === 600 && e3.total === 1800, show(w3) + JSON.stringify(e3));

    const r4 = await get(u, 'fct_intercompany_billing_entries');
    const ts4 = await stampOf('fct_intercompany_billing_entries');
    const w4 = await putData(u, 'fct_intercompany_billing_entries', r4.body.value, { baseUpdatedAt: r4.body.updated_at });
    assert('a save that changes nothing is answered without a write', w4.statusCode === 200 && (await stampOf('fct_intercompany_billing_entries')) === ts4,
      show(w4) + ' ' + ts4);
    // Payroll's entries as its write leaves them (stamped, lib/injected-stores.js),
    // a dust one and another division's: read without the stamps, the copy
    // saved back unchanged still writes nothing, and the stamps stay.
    const ST = '2026-12-01T18:00:00.000Z';
    await put('fct_intercompany_billing_entries', (await read('fct_intercompany_billing_entries'))
      .map(e => (e.id === 'ice-ob-a' || e.id === 'ice-trk' ? Object.assign({}, e, { _c: ST, _t: ST }) : e)));
    const r4b = await get(u, 'fct_intercompany_billing_entries');
    const ts4b = await stampOf('fct_intercompany_billing_entries');
    const w4b = await putData(u, 'fct_intercompany_billing_entries', r4b.body.value, { baseUpdatedAt: r4b.body.updated_at });
    const after4b = await read('fct_intercompany_billing_entries');
    assert('…with payroll\'s entries stamped by their write: read without the stamps, the unchanged save writes nothing, the stamps stay',
      r4b.statusCode === 200 && !/"_[ct]"/.test(JSON.stringify(r4b.body.value)) && w4b.statusCode === 200
        && (await stampOf('fct_intercompany_billing_entries')) === ts4b && by(after4b, 'ice-ob-a')._t === ST && by(after4b, 'ice-trk')._t === ST,
      show(w4b) + ' ' + ts4b + ' ' + JSON.stringify(after4b));
    const r4c = await get(u, 'fct_intercompany_billing_entries');
    const w4c = await putData(u, 'fct_intercompany_billing_entries',
      r4c.body.value.map(e => (e.id === 'ice-r-n' ? Object.assign({}, e, { inv_number: 'INV-4' }) : e)), { baseUpdatedAt: r4c.body.updated_at });
    const after4c = await read('fct_intercompany_billing_entries');
    assert('  an edit of another entry lands, and the stamped dust entry, unchanged, keeps its money and stamps',
      w4c.statusCode === 200 && by(after4c, 'ice-r-n').inv_number === 'INV-4' && by(after4c, 'ice-ob-a')._t === ST && by(after4c, 'ice-ob-a').total === 300,
      show(w4c) + ' ' + JSON.stringify(after4c));

    // Removed in Intercompany: stays removed.
    await put('fct_intercompany_removed_entries', [{ source: 'dust', source_id: 'r-a', company_name: A }]);
    const r5 = await get(u, 'fct_intercompany_billing_entries');
    const w5 = await putData(u, 'fct_intercompany_billing_entries', r5.body.value.filter(e => e.id !== 'ice-r-a'), { baseUpdatedAt: r5.body.updated_at });
    assert('an entry Intercompany removed may go', w5.statusCode === 200 && !by(await read('fct_intercompany_billing_entries'), 'ice-r-a').id, show(w5));

    // Level 3 at Dust: its money as sent; the removal rule only.
    const r6 = await get(U.D_L3, 'fct_intercompany_billing_entries');
    const w6 = await putData(U.D_L3, 'fct_intercompany_billing_entries',
      r6.body.value.map(e => e.id === 'ice-ob-a' ? Object.assign({}, e, { total: 333 }) : e), { baseUpdatedAt: r6.body.updated_at });
    assert('Dust level 3 prices its own entries', w6.statusCode === 200 && by(await read('fct_intercompany_billing_entries'), 'ice-ob-a').total === 333, show(w6));

    // Level 3 from a copy read without them (promoted while the tab was
    // open): an entry sent without the rates its row has keeps its money.
    const r6b = await get(U.D_L3, 'fct_intercompany_billing_entries');
    const w6b = await putData(U.D_L3, 'fct_intercompany_billing_entries', r6b.body.value.map(e => e.id === 'ice-ob-a'
      ? Object.assign({}, e, { price_per_unit: '', trucking_rate: '', material_total: 0, trucking_total: 0, total: 0 }) : e), { baseUpdatedAt: r6b.body.updated_at });
    const e6b = by(await read('fct_intercompany_billing_entries'), 'ice-ob-a');
    assert('level 3 from a copy read without them: an entry sent without its row\'s rates keeps its money',
      w6b.statusCode === 200 && e6b.total === 333 && e6b.price_per_unit === '20', show(w6b) + JSON.stringify(e6b));

    // Level 3 leaves out an entry whose row still bills: put back.
    const r6c = await get(U.D_L3, 'fct_intercompany_billing_entries');
    const w6c = await putData(U.D_L3, 'fct_intercompany_billing_entries', r6c.body.value.filter(e => e.id !== 'ice-ob-a'), { baseUpdatedAt: r6c.body.updated_at });
    assert('level 3: an entry whose row still bills is not removed by a save', w6c.statusCode === 200 && by(await read('fct_intercompany_billing_entries'), 'ice-ob-a').id === 'ice-ob-a', show(w6c));

    // Intercompany and Trucking logins: as sent.
    for (const name of ['IC_L2', 'TRK_L2']) {
      const r = await get(U[name], 'fct_intercompany_billing_entries');
      const sent = r.body.value.map(e => e.id === 'ice-ob-a' ? Object.assign({}, e, { total: name === 'IC_L2' ? 444 : 555 }) : e);
      const ww = await putData(U[name], 'fct_intercompany_billing_entries', sent, { baseUpdatedAt: r.body.updated_at });
      assert(`${name}: its save is stored as sent`, ww.statusCode === 200 && by(await read('fct_intercompany_billing_entries'), 'ice-ob-a').total === (name === 'IC_L2' ? 444 : 555), show(ww));
    }
    // Its row now prices to nothing: level 3 may leave it out.
    await put('dust_other_billing_rows', [OB('ob-a', A, { price_per_unit: '0', trucking_rate: '0' }), OB('ob-b', B)]);
    const r6d = await get(U.D_L3, 'fct_intercompany_billing_entries');
    const w6d = await putData(U.D_L3, 'fct_intercompany_billing_entries', r6d.body.value.filter(e => e.id !== 'ice-ob-a'), { baseUpdatedAt: r6d.body.updated_at });
    assert('level 3: one whose row prices to nothing goes', w6d.statusCode === 200 && !by(await read('fct_intercompany_billing_entries'), 'ice-ob-a').id, show(w6d));

    const w7 = await putData(U.IC_L2, 'fct_intercompany_billing_entries', [TRK_ENTRY()]);
    assert('Intercompany still removes what it removes', w7.statusCode === 200 && (await read('fct_intercompany_billing_entries')).length === 1, show(w7));
  }

  console.log('\n[a row saved below level 3 has its Intercompany entry repriced; one voided at level 3 goes]');
  {
    await seed();
    const ob = (await get(U.D_L2, 'dust_other_billing_rows')).body.value.map(x => Object.assign({}, x, x.id === 'ob-a' ? { gallons_bags: '20' } : {}));
    await putData(U.D_L2, 'dust_other_billing_rows', ob, { moneyHidden: true });
    const e = by(await read('fct_intercompany_billing_entries'), 'ice-ob-a');
    assert('Other Billing: 20 at 20 + 2 h at 50', e.material_total === 400 && e.total === 500 && e.price_per_unit === '20', JSON.stringify(e));
    const ee = (await get(U.D_L2, 'dust_ees_other_rows')).body.value.map(x => Object.assign({}, x, x.id === 'ee-c' ? { actual_hours: 5 } : {}));
    // payroll owns the hours; a page never sends them changed, but the rule holds
    await putData(U.D_L2, 'dust_ees_other_rows', ee, { moneyHidden: true });
    const eeE = by(await read('fct_intercompany_billing_entries'), 'ice-ee-c');
    assert('EES Other: 5 h at 60', eeE.total_hours === 5 && eeE.total === 300 && eeE.rate === 60, JSON.stringify(eeE));
  }

  console.log('\n[the audit log below level 3: a row billed through Intercompany by any customer it is known by]');
  {
    await seed();
    // r-c2 is Example Customer A's (enrolled) and no entry names it: an
    // UPDATE carries no customer, so its row says whose it is.
    const obc = OB('ob-c2', A, { price_per_unit: '31.25' });
    await put('dust_other_billing_rows', [OB('ob-a', A), OB('ob-b', B), obc]);
    await call(H.rows, 'PUT', {}, { dustRows: [ROW('r-mv', B, { date: '2026-12-08' })], deletedIds: [] }, U.D_ADMIN);
    await q(`INSERT INTO dust_control_audit_log (company_code, row_id, action, username, changes, snapshot, source)
             VALUES ($1, 'r-c2', 'UPDATE', 'someone', $2::jsonb, NULL, 'tracking'),
                    ($1, 'ob-c2', 'UPDATE', 'someone', $3::jsonb, NULL, 'other-billing'),
                    ($1, 'gone-1', 'UPDATE', 'someone', $4::jsonb, NULL, 'tracking'),
                    ($1, 'r-mv', 'UPDATE', 'someone', $5::jsonb, NULL, 'tracking'),
                    ($1, 'r-mv', 'UPDATE', 'someone', $6::jsonb, NULL, 'tracking')`,
      [CO, JSON.stringify({ v1_rate: { from: '90', to: '141' } }), JSON.stringify({ price_per_unit: { from: '31.25', to: '33.75' } }),
       JSON.stringify({ v1_rate: { from: '91', to: '92' } }), JSON.stringify({ company: { from: A, to: B } }),
       JSON.stringify({ v1_rate: { from: '100', to: '143' } })]);
    const au = await call(H.audit, 'GET', {}, undefined, U.D_L2);
    const ents = (au.body && au.body.entries) || [];
    const c2 = ents.find(e => e.row_id === 'r-c2') || {};
    assert('a rate change on a row of an enrolled customer that no entry names: without its rates',
      au.statusCode === 200 && c2.money_hidden === true && !('v1_rate' in (c2.changes || {})) && !/141/.test(JSON.stringify(c2)), JSON.stringify(c2));
    const oc = ents.find(e => e.row_id === 'ob-c2') || {};
    assert('the same for an Other Billing row', oc.money_hidden === true && !/33\.75/.test(JSON.stringify(oc)), JSON.stringify(oc));
    const gone = ents.find(e => e.row_id === 'gone-1') || {};
    assert('a row whose customer is not known (gone, no snapshot): held', gone.money_hidden === true && !/\b92\b/.test(JSON.stringify(gone)), JSON.stringify(gone));
    const mv = ents.filter(e => e.row_id === 'r-mv');
    assert('a row billed to an enrolled customer before it moved: its rate changes held too',
      mv.filter(e => e.action === 'UPDATE').length === 2 && mv.every(e => e.money_hidden === true) && !/143/.test(JSON.stringify(mv)), JSON.stringify(mv));
    const rb = ents.find(e => e.row_id === 'r-b') || {};
    assert('a row only ever billed to a customer that is not enrolled: as logged', (rb.changes || {}).v1_rate && !rb.money_hidden, JSON.stringify(rb));
    assert('the answer is not kept by the browser', noStore(au), JSON.stringify(au.headers));
    const l3 = await call(H.audit, 'GET', {}, undefined, U.D_L3);
    assert('level 3 reads them all as logged', /141/.test(JSON.stringify(l3.body)) && /33\.75/.test(JSON.stringify(l3.body)) && !l3.body.moneyHidden, show(l3));

    // Deleted, and its entry gone from the Intercompany list: still held.
    const del = await call(H.rows, 'PUT', {}, { dustRows: [], deletedIds: ['r-a'] }, U.D_ADMIN);
    await put('fct_intercompany_billing_entries', BILLING().filter(e => e.id !== 'ice-r-a'));
    const au2 = await call(H.audit, 'GET', {}, undefined, U.D_L2);
    const ra = ((au2.body && au2.body.entries) || []).filter(e => e.row_id === 'r-a');
    assert('a row deleted with its Intercompany entry: its rate change still held',
      del.statusCode === 200 && ra.length >= 2 && ra.every(e => e.money_hidden === true) && !ra.some(e => e.changes && 'v1_rate' in e.changes), JSON.stringify(ra));

    // The rows unread: every entry held.
    failOn = text => /FROM dust_control_audit_log WHERE company_code = \$1 AND row_id = ANY/.test(text);
    const au3 = await call(H.audit, 'GET', {}, undefined, U.D_L2);
    failOn = null;
    const e3 = (au3.body && au3.body.entries) || [];
    assert('where the rows cannot be read, every entry is held', au3.statusCode === 200 && e3.length > 0 && e3.every(e => e.money_hidden === true), show(au3));
  }

  console.log('\n[below level 3 an enrolled customer keeps its name, so its rates stay held]');
  {
    await seed();
    const g = await call(H.config, 'GET', {}, undefined, U.D_L2);
    const lists = JSON.parse(JSON.stringify(g.body.lists));
    const ca = lists.companies.find(c => c.id === 'dco-a');
    ca.name = 'Example Customer A (old)';
    ca.v1_rate = 1;
    const w = await call(H.config, 'PUT', {}, { settings: { ub_rate: 0.25, ub_rate_base: 0.25 }, lists, moneyHidden: true }, U.D_L2);
    const co = await coNow('dco-a');
    assert('renaming an enrolled customer below level 3: the save is taken, its name and rates as stored',
      w.statusCode === 200 && co.name === A && n(co.v1_rate) === 100 && n(co.ub_rate) === 0.5, show(w) + JSON.stringify(co));
    const g2 = await call(H.config, 'GET', {}, undefined, U.D_L2);
    const a2 = by(g2.body.lists.companies, 'dco-a');
    assert('and it is still sent without its rates', a2.name === A && a2._money_hidden === true && !('v1_rate' in a2), JSON.stringify(a2));
    const lists3 = JSON.parse(JSON.stringify(g2.body.lists));
    lists3.companies.find(c => c.id === 'dco-b').name = 'Example Customer B2';
    const w3 = await call(H.config, 'PUT', {}, { settings: { ub_rate: 0.25, ub_rate_base: 0.25 }, lists: lists3, moneyHidden: true }, U.D_L2);
    assert('a customer that is not enrolled is renamed as before', w3.statusCode === 200 && (await coNow('dco-b')).name === 'Example Customer B2', show(w3));
    const full = JSON.parse(JSON.stringify((await call(H.config, 'GET', {}, undefined, U.D_L3)).body.lists));
    full.companies.find(c => c.id === 'dco-a').name = 'Example Customer A2';
    const w4 = await call(H.config, 'PUT', {}, { settings: { ub_rate: 0.25, ub_rate_base: 0.25 }, lists: full }, U.D_L3);
    assert('level 3 renames an enrolled customer', w4.statusCode === 200 && (await coNow('dco-a')).name === 'Example Customer A2', show(w4));
  }

  console.log('\n[below level 3 a held row moved onto a customer that is not enrolled takes no price set while it was held]');
  {
    await seed();
    const adm = (await call(H.rows, 'GET', {}, undefined, U.D_ADMIN)).body.dustRows.map(x => Object.assign({}, x));
    adm.find(x => x.id === 'r-c2').v1_rate = '145';
    adm.find(x => x.id === 'r-a').v1_rate = '146';
    await call(H.rows, 'PUT', {}, { dustRows: adm, deletedIds: [] }, U.D_ADMIN);
    const g = await call(H.rows, 'GET', {}, undefined, U.D_L2);
    const sent = g.body.dustRows.map(x => Object.assign({}, x));
    sent.find(x => x.id === 'r-c2').company = B;      // no entry names it
    sent.find(x => x.id === 'r-a').company = B;       // ice-r-a names it
    const w = await call(H.rows, 'PUT', {}, { dustRows: sent, deletedIds: [], moneyHidden: true }, U.D_L2);
    const c2 = await rowNow('r-c2');
    assert('Tracking: moved off the enrolled customer, it is priced as a new row of the new one (its defaults)',
      w.statusCode === 200 && c2.company === B && n(c2.v1_rate) === 100 && n(c2.v2_rate) === 50, show(w) + JSON.stringify(c2));
    const g2 = await call(H.rows, 'GET', {}, undefined, U.D_L2);
    const r2 = by(g2.body.dustRows, 'r-c2');
    assert('  and the next read shows that, never the rate set while it was held', n(r2.v1_rate) === 100 && !r2._money_hidden && !/145/.test(JSON.stringify(g2.body)), JSON.stringify(r2));
    assert('a row an entry still names stays held and keeps its rate', n((await rowNow('r-a')).v1_rate) === 146 && by(g2.body.dustRows, 'r-a')._money_hidden === true,
      JSON.stringify(await rowNow('r-a')));

    await put('dust_other_billing_rows', [OB('ob-a', A), OB('ob-b', B), OB('ob-c2', A, { price_per_unit: '31.25', trucking_rate: '55' })]);
    await put('dust_ees_other_rows', [EE('ee-c', C), EE('ee-b', B), EE('ee-c3', C, { rate: 70 })]);
    const ob = (await get(U.D_L2, 'dust_other_billing_rows')).body.value.map(x => Object.assign({}, x));
    ob.find(x => x.id === 'ob-c2').customer = B;
    ob.find(x => x.id === 'ob-a').customer = B;        // ice-ob-a names it
    const wo = await putData(U.D_L2, 'dust_other_billing_rows', ob, { moneyHidden: true });
    const obNow = await read('dust_other_billing_rows');
    assert('Other Billing: moved off, it is unpriced as a new row is', wo.statusCode === 200 && by(obNow, 'ob-c2').price_per_unit === '' && by(obNow, 'ob-c2').trucking_rate === '',
      show(wo) + JSON.stringify(by(obNow, 'ob-c2')));
    assert('  one an entry names keeps its prices', by(obNow, 'ob-a').price_per_unit === '20' && by(obNow, 'ob-a').trucking_rate === '50', JSON.stringify(by(obNow, 'ob-a')));
    const ee = (await get(U.D_L2, 'dust_ees_other_rows')).body.value.map(x => Object.assign({}, x));
    Object.assign(ee.find(x => x.id === 'ee-c3'), { name: B, customer: B });
    const we = await putData(U.D_L2, 'dust_ees_other_rows', ee, { moneyHidden: true });
    const eeNow = await read('dust_ees_other_rows');
    assert('EES Other: the same', we.statusCode === 200 && by(eeNow, 'ee-c3').rate === '' && by(eeNow, 'ee-c').rate === 60, show(we) + JSON.stringify(eeNow));
  }

  console.log('\n[the Intercompany billing list: an empty save, or one that is not a list, from a dust login]');
  {
    await seed();
    for (const name of ['D_L2', 'D_L3']) {
      const before = await read('fct_intercompany_billing_entries');
      const e = await putData(U[name], 'fct_intercompany_billing_entries', []);
      const nl = await putData(U[name], 'fct_intercompany_billing_entries', null);
      const after = await read('fct_intercompany_billing_entries');
      assert(`${name}: an empty list without ?force=1 is refused (409), every division's entries kept`,
        e.statusCode === 409 && Array.isArray(after) && after.length === before.length && by(after, 'ice-trk').total === 450, show(e) + JSON.stringify(after));
      assert(`${name}: so is a save of something that is not a list`, nl.statusCode === 409 && JSON.stringify(after) === JSON.stringify(before), show(nl));
    }
  }

  console.log('\n[a dust save whose payroll-row check cannot read is refused, not stored without the payroll rows\' prices]');
  {
    await seed();
    // A payroll row: its timesheet entry approved, as a haul posts one.
    const [ts] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division, job_id)
      VALUES ($1, $2, 'dmoney_d_admin', 'daily', '2026-12-02', 'approved', 'dust', 'job-x') RETURNING id`, [CO, U.D_ADMIN.id]);
    const TSO = `tso-${ts.id}-1`;
    const tso = OB(TSO, A, { price_per_unit: '19.5', price_per_unit_override: '19.5', price_per_unit_payroll: '18', trucking_rate: '60' });
    await put('dust_other_billing_rows', [OB('ob-a', A), OB('ob-b', B), tso]);
    const before = await read('dust_other_billing_rows');
    const ob = (await get(U.D_L2, 'dust_other_billing_rows')).body.value.map(x => Object.assign({}, x));
    ob.find(x => x.id === 'ob-b').comments = 'edited';
    const KEY = CO + ':dust_other_billing_rows';
    let seen = false;
    failOn = (text, values) => {
      if (/SELECT value, updated_at/.test(text) && values[0] === KEY) seen = true;
      return seen && /^SELECT value FROM app_data WHERE key = \$1$/.test(text.trim()) && values[0] === KEY;
    };
    const w = await putData(U.D_L2, 'dust_other_billing_rows', ob, { moneyHidden: true });
    failOn = null;
    const after = await read('dust_other_billing_rows');
    assert('refused (503), nothing written', w.statusCode === 503 && JSON.stringify(after) === JSON.stringify(before), show(w) + JSON.stringify(by(after, TSO)));

    // A typed override on a payroll row below level 3 is not taken.
    const ob2 = (await get(U.D_L2, 'dust_other_billing_rows')).body.value.map(x => Object.assign({}, x));
    ob2.find(x => x.id === TSO).price_per_unit_override = '1';
    const w2 = await putData(U.D_L2, 'dust_other_billing_rows', ob2, { moneyHidden: true });
    const t2 = by(await read('dust_other_billing_rows'), TSO);
    assert('an override typed on a payroll row below level 3 is not stored', w2.statusCode === 200 && Number(t2.price_per_unit_override) === 19.5 && Number(t2.price_per_unit) === 19.5, show(w2) + JSON.stringify(t2));
  }

  console.log('\n[a level 3 save landing between a level 2 save\'s read and its write: both land]');
  {
    await seed();
    const PCK = CO + ':dust_product_cost_rows';
    let held = false, release;
    const holding = new Promise(r => { release = r; });
    const hidden = (await get(U.D_L2, 'dust_product_cost_rows')).body.value.map(x => Object.assign({}, x));
    hidden.find(x => x.id === 'pc-2').hours = '9';
    // The level 2 save's read answered and held; level 3 saves meanwhile.
    holdAfter = (text, values) => { if (!held && /SELECT value, updated_at/.test(text) && values[0] === PCK) { held = true; release(); return 700; } return 0; };
    const slow = putData(U.D_L2, 'dust_product_cost_rows', hidden, { moneyHidden: true });
    await Promise.race([holding, new Promise(r => setTimeout(r, 3000))]);   // never held: a build without the read
    const l3 = (await read('dust_product_cost_rows')).map(x => Object.assign({}, x, x.id === 'pc-1' ? { rate: 35 } : {}));
    const fast = await putData(U.D_L3, 'dust_product_cost_rows', l3);
    const r = await slow;
    holdAfter = null;
    const v = await read('dust_product_cost_rows');
    assert('the level 3 rate stands, and the level 2 edit is in', fast.statusCode === 200 && r.statusCode === 200 && by(v, 'pc-1').rate === 35 && by(v, 'pc-2').hours === '9' && by(v, 'pc-2').rate === 30,
      `${show(fast)} ${show(r)} ${JSON.stringify(v)}`);
  }

  console.log('\n[level 3 from a copy read without them: Other Billing and EES Other keep a price sent blank]');
  {
    await seed();
    const ob = (await read('dust_other_billing_rows')).map(x => {
      if (x.id !== 'ob-a') return x;
      const y = Object.assign({}, x, { _money_hidden: true }); delete y.price_per_unit; delete y.trucking_rate; return y;
    });
    const w = await putData(U.D_L3, 'dust_other_billing_rows', ob, { moneyHidden: true });
    const oa = by(await read('dust_other_billing_rows'), 'ob-a');
    assert('Other Billing: kept', w.statusCode === 200 && oa.price_per_unit === '20' && oa.trucking_rate === '50', show(w) + JSON.stringify(oa));
    const ee = (await read('dust_ees_other_rows')).map(x => {
      if (x.id !== 'ee-c') return x;
      const y = Object.assign({}, x, { _money_hidden: true }); delete y.rate; return y;
    });
    const we = await putData(U.D_L3, 'dust_ees_other_rows', ee, { moneyHidden: true });
    assert('EES Other: kept', we.statusCode === 200 && by(await read('dust_ees_other_rows'), 'ee-c').rate === 60, show(we));
  }

  console.log('\n[the old dust rows record in a batch read below level 3: left out, named refused]');
  {
    await put('dust_rows', [{ id: 'old-1', company: A, v1_rate: '100', v2_rate: '50' }]);
    const b = await call(H.data, 'GET', { key: '_batch', keys: 'dust_rows,dust_other_billing_rows' }, undefined, U.D_L2);
    assert('refused, not sent', b.statusCode === 200 && !('dust_rows' in ((b.body && b.body.values) || {})) && (b.body.refused || []).includes('dust_rows'), show(b));
    await q(`DELETE FROM app_data WHERE key = $1`, [CO + ':dust_rows']);
  }

  console.log('\n[Tracking below level 3: a changed truck, and a blank rate on an invoiced row]');
  {
    await seed();
    const adm = (await call(H.rows, 'GET', {}, undefined, U.D_ADMIN)).body.dustRows.map(x => Object.assign({}, x));
    adm.find(x => x.id === 'r-c2').v1_rate = '145';
    await call(H.rows, 'PUT', {}, { dustRows: adm, deletedIds: [] }, U.D_ADMIN);
    const g = await call(H.rows, 'GET', {}, undefined, U.D_L2);
    const sent = g.body.dustRows.map(x => Object.assign({}, x));
    Object.assign(sent.find(x => x.id === 'r-c2'), { vehicle1: 'Water Truck 70', v1_unit: '70' });
    const w = await call(H.rows, 'PUT', {}, { dustRows: sent, deletedIds: [], moneyHidden: true }, U.D_L2);
    assert('a slot whose truck changed takes the customer\'s default, not the rate it had', w.statusCode === 200 && n((await rowNow('r-c2')).v1_rate) === 100,
      show(w) + JSON.stringify(await rowNow('r-c2')));

    const adm2 = (await call(H.rows, 'GET', {}, undefined, U.D_ADMIN)).body.dustRows.map(x => Object.assign({}, x));
    Object.assign(adm2.find(x => x.id === 'r-c2'), { v1_rate: '', inv_status: 'sent', inv_number: 'INV-7' });
    await call(H.rows, 'PUT', {}, { dustRows: adm2, deletedIds: [] }, U.D_ADMIN);
    const g2 = await call(H.rows, 'GET', {}, undefined, U.D_L2);
    const sent2 = g2.body.dustRows.map(x => Object.assign({}, x, x.id === 'r-c2' ? { location: 'Pad 9' } : {}));
    const w2 = await call(H.rows, 'PUT', {}, { dustRows: sent2, deletedIds: [], moneyHidden: true }, U.D_L2);
    const c2 = await rowNow('r-c2');
    assert('a blank rate on an invoiced row is not filled', w2.statusCode === 200 && c2.location === 'Pad 9' && c2.v1_rate === null, show(w2) + JSON.stringify(c2));
  }

  console.log('\n[the Intercompany billing list below level 3: stale entries repriced, entries for the same row or job]');
  {
    await seed();
    // Level 3 shortens r-a: its entry (10 h) is stale until a save reprices it.
    const adm = (await call(H.rows, 'GET', {}, undefined, U.D_ADMIN)).body.dustRows.map(x => Object.assign({}, x, x.id === 'r-a' ? { end_time: '15:00' } : {}));
    await call(H.rows, 'PUT', {}, { dustRows: adm, deletedIds: [] }, U.D_ADMIN);
    const r0 = await get(U.D_L2, 'fct_intercompany_billing_entries');
    const w0 = await putData(U.D_L2, 'fct_intercompany_billing_entries', r0.body.value.map(e => e.id === 'ice-trk' ? Object.assign({}, e, { inv_number: 'T-1' }) : e),
      { baseUpdatedAt: r0.body.updated_at });
    assert('a stale entry sent as stored is left as stored', w0.statusCode === 200 && by(await read('fct_intercompany_billing_entries'), 'ice-r-a').total_hours === 10, show(w0));
    const r1 = await get(U.D_L2, 'fct_intercompany_billing_entries');
    const w1 = await putData(U.D_L2, 'fct_intercompany_billing_entries', r1.body.value.map(e => e.id === 'ice-r-a' ? Object.assign({}, e, { inv_number: 'INV-9' }) : e),
      { baseUpdatedAt: r1.body.updated_at });
    const e1 = by(await read('fct_intercompany_billing_entries'), 'ice-r-a');
    assert('a stale entry sent changed is repriced from its row (8 h)', w1.statusCode === 200 && e1.total_hours === 8 && e1.total === 1250 && e1.inv_number === 'INV-9',
      show(w1) + JSON.stringify(e1));

    // A truck changed at level 3, nothing else: the entry is stale on it.
    const adm2 = (await call(H.rows, 'GET', {}, undefined, U.D_ADMIN)).body.dustRows.map(x => Object.assign({}, x, x.id === 'r-a' ? { vehicle2: 'Water Truck 70', v2_unit: '70' } : {}));
    await call(H.rows, 'PUT', {}, { dustRows: adm2, deletedIds: [] }, U.D_ADMIN);
    const r2 = await get(U.D_L2, 'fct_intercompany_billing_entries');
    const w2 = await putData(U.D_L2, 'fct_intercompany_billing_entries', r2.body.value.map(e => e.id === 'ice-r-a' ? Object.assign({}, e, { inv_number: 'INV-10' }) : e),
      { baseUpdatedAt: r2.body.updated_at });
    assert('an entry priced on another truck is repriced', w2.statusCode === 200 && by(await read('fct_intercompany_billing_entries'), 'ice-r-a').vehicle2 === 'Water Truck 70',
      show(w2) + JSON.stringify(by(await read('fct_intercompany_billing_entries'), 'ice-r-a')));

    // Another entry for the same row in the save (another day sent): the stored one is not put back.
    const r3 = await get(U.D_L2, 'fct_intercompany_billing_entries');
    const twin = IC_ENTRY('ice-r-a2', 'r-a', { actual_date: '2026-12-09', sent_at: '2026-12-09T18:00:00.000Z' });
    const w3 = await putData(U.D_L2, 'fct_intercompany_billing_entries', [twin].concat(r3.body.value.filter(e => e.id !== 'ice-r-a')), { baseUpdatedAt: r3.body.updated_at });
    const l3 = await read('fct_intercompany_billing_entries');
    assert('an entry left out while another for its row is in the save is not put back', w3.statusCode === 200 && !by(l3, 'ice-r-a').id && by(l3, 'ice-r-a2').id === 'ice-r-a2',
      show(w3) + JSON.stringify(l3.map(e => e.id)));
  }
  {
    await seed();
    // Two manual rows for the same job (date, customer, pad, truck), each sent:
    // Intercompany's load folds them into one and saves that.
    await call(H.rows, 'PUT', {}, { dustRows: [ROW('r-x', A, { date: '2026-12-10', location: 'Pad 1' }), ROW('r-y', A, { date: '2026-12-10', location: 'Pad 1', start_time: '08:00' })], deletedIds: [] }, U.D_ADMIN);
    const ix = IC_ENTRY('ice-x', 'r-x', { actual_date: '2026-12-10', location: 'Pad 1', sent_at: '2026-12-10T18:00:00.000Z' });
    const iy = IC_ENTRY('ice-y', 'r-y', { actual_date: '2026-12-10', location: 'Pad 1', actual_start: '08:00', total_hours: 9, total: 1400, v1_total: 900, v2_total: 450, sent_at: '2026-12-10T19:00:00.000Z' });
    await put('fct_intercompany_billing_entries', BILLING().concat([ix, iy]));
    for (const name of ['D_L3', 'D_L2']) {
      await put('fct_intercompany_billing_entries', BILLING().concat([ix, iy]));
      const w = await putData(U[name], 'fct_intercompany_billing_entries', BILLING().concat([iy]));
      const l = await read('fct_intercompany_billing_entries');
      assert(`${name}: Intercompany's fold of two entries for one job lands`, w.statusCode === 200 && !by(l, 'ice-x').id && by(l, 'ice-y').id === 'ice-y', show(w) + JSON.stringify(l.map(e => e.id)));
    }
  }
  {
    await seed();
    // UB kept where the row's customer and the division price UB at nothing now.
    const cfg = await call(H.config, 'GET', {}, undefined, U.D_ADMIN);
    const w0 = await call(H.config, 'PUT', {}, { settings: { ub_rate: 0, ub_rate_base: cfg.body.settings.ub_rate }, lists: cfg.body.lists }, U.D_ADMIN);
    await call(H.rows, 'PUT', {}, { dustRows: [ROW('r-u', C, { date: '2026-12-11', v1_rate: '120', v2_rate: '60' })], deletedIds: [] }, U.D_ADMIN);
    const iu = IC_ENTRY('ice-r-u', 'r-u', { company_id: 'ic-c', company_name: C, actual_date: '2026-12-11', v1_rate: '120', v1_total: 1200, v2_rate: '60', v2_total: 600,
      ub_total: 25, total: 1825, sent_at: '2026-12-11T18:00:00.000Z' });
    await put('fct_intercompany_billing_entries', BILLING().concat([iu]));
    const adm = (await call(H.rows, 'GET', {}, undefined, U.D_ADMIN)).body.dustRows.map(x => Object.assign({}, x, x.id === 'r-u' ? { end_time: '15:00' } : {}));
    await call(H.rows, 'PUT', {}, { dustRows: adm, deletedIds: [] }, U.D_ADMIN);
    const r = await get(U.D_L2, 'fct_intercompany_billing_entries');
    const w = await putData(U.D_L2, 'fct_intercompany_billing_entries', r.body.value.map(e => e.id === 'ice-r-u' ? Object.assign({}, e, { inv_number: 'U-1' }) : e),
      { baseUpdatedAt: r.body.updated_at });
    const eu = by(await read('fct_intercompany_billing_entries'), 'ice-r-u');
    assert('repriced where UB is now priced at nothing: the UB billed stays (8 h at 120 + 60, plus 25)',
      w0.statusCode === 200 && w.statusCode === 200 && eu.total_hours === 8 && eu.ub_total === 25 && eu.total === 1465, show(w) + JSON.stringify(eu));
  }
  {
    await seed();
    // A new entry for a row of a customer with no UB rate of its own: the division's (0.25).
    await call(H.rows, 'PUT', {}, { dustRows: [ROW('r-g', C, { date: '2026-12-12', v1_rate: '', v2_rate: '' })], deletedIds: [], moneyHidden: true }, U.D_L2);
    const r = await get(U.D_L2, 'fct_intercompany_billing_entries');
    const fresh = { id: 'ice-r-g', source: 'dust', source_id: 'r-g', company_id: 'ic-c', company_name: C, actual_date: '2026-12-12',
      total_hours: 10, vehicle1: 'Water Truck 100', vehicle2: 'Water Truck 50', sent_at: '2026-12-12T18:00:00.000Z' };
    const w = await putData(U.D_L2, 'fct_intercompany_billing_entries', [fresh].concat(r.body.value), { baseUpdatedAt: r.body.updated_at });
    const eg = by(await read('fct_intercompany_billing_entries'), 'ice-r-g');
    assert('a new entry\'s UB at the division\'s rate (100 gal at 0.25)', w.statusCode === 200 && eg.ub_total === 25 && eg.total === 1825, show(w) + JSON.stringify(eg));
  }
  {
    await seed();
    // An EES row made Non-Billable at level 3: its entry stays, at $0.
    await put('dust_ees_other_rows', [EE('ee-c', C, { billing: 'Non-Billable' }), EE('ee-b', B)]);
    const ee = (await get(U.D_L2, 'dust_ees_other_rows')).body.value.map(x => Object.assign({}, x, x.id === 'ee-c' ? { comments: 'seen' } : {}));
    const w = await putData(U.D_L2, 'dust_ees_other_rows', ee, { moneyHidden: true });
    const e = by(await read('fct_intercompany_billing_entries'), 'ice-ee-c');
    assert('an EES entry whose row has hours but no billable money is kept at $0, not dropped', w.statusCode === 200 && e.id === 'ice-ee-c' && e.total === 0 && e.total_hours === 4,
      show(w) + JSON.stringify(e));
  }
  {
    await seed();
    // The reprice after a row save is made on the list as it read it: an
    // Intercompany save landing in between stays.
    const ICK = CO + ':fct_intercompany_billing_entries';
    let held = false, release;
    const holding = new Promise(r => { release = r; });
    const ob = (await get(U.D_L2, 'dust_other_billing_rows')).body.value.map(x => Object.assign({}, x, x.id === 'ob-a' ? { gallons_bags: '20' } : {}));
    holdAfter = (text, values) => { if (!held && /SELECT value, updated_at::text AS ts FROM app_data/.test(text) && values[0] === ICK) { held = true; release(); return 700; } return 0; };
    const slow = putData(U.D_L2, 'dust_other_billing_rows', ob, { moneyHidden: true });
    await Promise.race([holding, new Promise(r => setTimeout(r, 3000))]);   // never held: a build without the read
    const cur = await read('fct_intercompany_billing_entries');
    // The Intercompany screen's own field on an entry (setIcInvDate): its
    // row-owned fields stand as the haul log has them below Truck Tracking
    // level 2 (api/lib/haul-log-level.js).
    const fast = await putData(U.IC_L2, 'fct_intercompany_billing_entries', cur.map(e => e.id === 'ice-trk' ? Object.assign({}, e, { invoice_sent_date: '2026-12-20' }) : e));
    const r = await slow;
    holdAfter = null;
    const l = await read('fct_intercompany_billing_entries');
    assert('the reprice lands without undoing the Intercompany save', held && fast.statusCode === 200 && r.statusCode === 200 && by(l, 'ice-trk').invoice_sent_date === '2026-12-20' && by(l, 'ice-ob-a').total === 500,
      `${held} ${show(fast)} ${show(r)} ${JSON.stringify([by(l, 'ice-trk'), by(l, 'ice-ob-a')])}`);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
}

main()
  .catch(err => { failed++; console.error('FATAL', err && err.stack || err); })
  .finally(async () => {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
    process.exit(failed ? 1 : 0);
  });
