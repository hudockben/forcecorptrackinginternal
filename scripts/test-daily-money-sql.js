#!/usr/bin/env node
'use strict';
/**
 * Daily-row money below level 3 is the server's, against a real Postgres: the
 * real api/daily-rows.js (and api/trucking.js for a truck's row), real
 * sign-in tokens, the real requireAuth reading each users row. The rules are
 * api/lib/daily-money.js.
 *
 * Each tab below sends what a level 1 or 2 tab sends once its lists carry no
 * rates (a blank, or the figure it still holds), or a figure it should not
 * set (999): the server prices the row from the lists as stored.
 *
 *   Daily Tracking at level 2, the job sent (the upsert): a row added blank,
 *     then an employee picked, hours, a machine, units → the list's rate, the
 *     machine's price, units × the stored material price; a haul on and off;
 *     travel on and off; travel cleared by a cost code change; an employee
 *     or machine not on the list keeps the stored price; a fill-drag of an
 *     employee re-prices; hours alone keep the money; a prevailing-wage job
 *   the same with no job sent (the plain update: a phone row edited before
 *     a reload), and a level 1/2 row sent under a level 3 sign-in (costFree,
 *     the write-ahead log)
 *   a stale copy after a level 3 set the rate: the level 3 rate stays; a
 *     level 3 change landing between the keeper's reads and its write is
 *     what the write weighs
 *   new rows below level 3: 999 sent → the list; a Trucking-class driver's
 *     labour → his rate; a machine's own row → rate 0; a truck's row → its
 *     entry's rate (entry saved first, from the table when no list is
 *     stored), the list's until its entry is saved, then the entry's; a
 *     purchase-order row → as sent; no overrides; a copy (named, and a twin,
 *     a truck's row among them) → its source's money, one whose quantity or
 *     hours differ (its source's edit still on its way) → its prices without
 *     the overrides; a row the job record or the old single job list still
 *     carries → that row's money; a source on another job is no source; a
 *     labour row like a machine's own row (no labour hours, rate 0) of the
 *     day → priced, not that row's 0
 *   level 3: as sent; costFree → priced; a PUT that leaves money keys out
 *     keeps them (both branches); a blank is still 0
 *   a PUT that inserts → priced as a new row
 *   a truck's row: a machine change below level 3 keeps the entry's rate,
 *     the trucking save before it or after it
 *   sales: a truck's row priced from its entry, its "0" not taken
 *   divisions: each its own lists; a login level 3 in turf and level 2 in
 *     paving is priced in paving; a login with no role map (level 2 by its
 *     role) keeps
 *   a payroll row: untouched; a lists read that fails: 503, nothing stored
 *   rows a job carries, saved below level 3 (level 1, level 2, sales): a
 *     record's save with a priced row in it takes none in, a merge of rows
 *     and the old single job list are refused (403), and the row then posted
 *     is priced; a level 3's carried row keeps its money through a level 2
 *     save that lists it
 *   a name alone on the employee list (no rates): read as rate 0, as the
 *     pages read it — a change to him, or out of travel, stores 0
 *   an entry that names a row not a truck's own (a labour or machine row,
 *     or a truck's row of another job): priced and re-priced as any row;
 *     a truck's row posted while its entry's save lands, and one left at
 *     the list's price, end at the entry's rate
 *   the SQL tests of a haul and of travel agree with the pages' over the
 *     same strings
 *   a number too large for a daily entry: below level 3 units of 1,000,000
 *     or more that add a row or change its units are refused, so a hidden
 *     unit cost cannot be found from where units x unit cost stops fitting;
 *     at every level a value or a worked-out cost past its column answers a
 *     plain 400, never the database's words, with nothing written (PUT with
 *     and without a job, the payroll arm, POST across its batches); a resend
 *     of the stored units, level 3's large units and the tombstone's 409
 *     answer as before; whether units change is weighed in the write, so a
 *     change landing between a save's reads and its write is refused (the
 *     answer the same whatever the hidden price), and a row deleted there
 *     answers 409 with its reject log; a row its job's record carries is
 *     moved in with the record's units; a row id another company stores is
 *     left alone; every column is checked across a POST's batches; another
 *     error keeps its own answer; the hold is the request's division's; units
 *     with text after them are held; the old page's 404 and payroll's 409
 *     come first
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-daily-money-sql.js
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'daily-money-test-secret';

const CO = 'R15DAYMONEY';
// Another company's row, for a row id stored elsewhere (no company record: the table has no tie to one).
const OTHER_CO = 'R15DMOTHER';
const pool = new Pool({ connectionString: URL, max: 10 });

// The driver the handlers get: each statement as the neon driver sends it,
// tagged or as text and parameters. `hook` (when set) is told of each
// statement before it runs and may throw (a failed read) or wait (a
// colleague's save landing in between).
let hook = null;
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      let text = '', params = values;
      if (typeof strings === 'string') { text = strings; params = values[0] || []; }
      else strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      if (hook) await hook(text, params);
      return (await pool.query(text, params)).rows;
    } };
  }
  return origLoad.apply(this, arguments);
};

const ROOT = path.resolve(__dirname, '..');
const jwt = require('jsonwebtoken');
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const H = {
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
  trucking: require(path.join(ROOT, 'api/trucking.js')),
  data:     require(path.join(ROOT, 'api/data/[key].js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const quiet = async fn => {
  const w = console.warn, e = console.error;
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; }
};

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(handler, method, query, body, user, rev = PAGE_REV) {
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': rev, authorization: 'Bearer ' + user.token };
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  T_ADMIN: { turf: 'admin' }, T_L3: { turf: 'level3' }, T_L2: { turf: 'level2' }, T_L1: { turf: 'level1' },
  T_SALES: { turf: 'sales' }, T_L3_P_L2: { turf: 'level3', paving: 'level2' }, P_L3: { paving: 'level3' },
  K_L2: { kiewit: 'level2' }, M_L2: { mansio: 'level2' }, PLAT: null, LEGACY_L2: 'legacy',
};
const U = {};
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Daily Money Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const plat = roles === null, legacy = roles === 'legacy';
    const role = plat ? 'admin' : legacy ? 'level2' : 'level1';
    const username = ('r15dm_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, role, plat, plat || legacy ? null : JSON.stringify(roles)]);
    U[name] = { id: row.id, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' },
      process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}
async function teardown() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [OTHER_CO]);
  await q(`DELETE FROM trucking_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM timesheet_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM record_tombstones WHERE company_code = $1`, [CO]).catch(() => {});
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}

// ── Stored values ────────────────────────────────────────────────────────
const LISTS = {
  employees: [
    { name: 'Ann',  non_prevailing_rate: 31,      prevailing_rate: 52.5, job_class: 'Laborer' },
    { name: 'Bo',   non_prevailing_rate: '28.50', prevailing_rate: 40,   job_class: 'Operator' },
    { name: 'Dale', non_prevailing_rate: 30,      prevailing_rate: 45,   job_class: 'Trucking' },
  ],
  equipment: [
    { name: 'Excavator 320', unit_cost: 85 }, { name: 'Skid Steer', unit_cost: '55.5' },
    { name: 'Tri-Axle 12', unit_cost: 95 }, { name: 'Lowboy 3', unit_cost: 140 },
  ],
  suppliers: [],
};
const OTHER_LISTS = (rate, machine) => ({
  employees: [{ name: 'Ann', non_prevailing_rate: rate, prevailing_rate: rate + 10 }],
  equipment: [{ name: 'Excavator 320', unit_cost: machine }],
});
const putKey = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const J1 = 'dmjob1', J2 = 'dmjob2pw', J3 = 'dmjob3old';
async function seed() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM trucking_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await putKey('fct_lists', LISTS);
  await putKey('fct_paving_lists', OTHER_LISTS(40, 70));
  await putKey('fct_kiewit_lists', OTHER_LISTS(33, 60));
  await putKey('fct_mansio_lists', OTHER_LISTS(35, 65));
  await putKey('fct_project_' + J1, { id: J1, 'project-name': 'Plain Job', prevailing_wage: false,
    dailyRows: [{ id: 'emb1', date: '2026-12-01', employee: 'Ann', labor_hours: '8', rate: '33', equip_unit_cost: '77',
      unit_cost: '4', material_cost: '40', total_cost: '250', equipment: 'Excavator 320', equip_hours: '1' }] });
  await putKey('fct_project_' + J2, { id: J2, 'project-name': 'Prevailing Job', prevailing_wage: true });
  // J3 has no record: the old single list holds it, as the pages recover it.
  await putKey('fct_projects', [{ id: J3, 'project-name': 'Old Job', prevailing_wage: true,
    dailyRows: [{ id: 'emb2', date: '2026-11-02', employee: 'Bo', labor_hours: '6', rate: '41', equip_unit_cost: '', unit_cost: '', material_cost: '' }] }]);
  await putKey('fct_paving_project_pj1', { id: 'pj1', 'project-name': 'Paving Job' });
  await putKey('fct_kiewit_project_kj1', { id: 'kj1', 'project-name': 'Kiewit Job' });
  await putKey('fct_mansio_project_mj1', { id: 'mj1', 'project-name': 'Mansio Job' });
}

// A row as a job page holds it (defaultDailyRow's blanks), with what is given.
const ROW = (id, extra) => Object.assign({ id, date: '2026-12-10', field_type: '', employee: '', cost_code: 'Sod', sub_code: 'Lay',
  job_class: '', rate: '', labor_hours: '', equipment: '', equip_unit_cost: '', equip_hours: '', material: '', supplier: '',
  po_num: '', units_purchased: '', unit_cost: '', material_cost: '', quantity: '' }, extra || {});
const post = (user, projectId, rows, division = 'turf', extra = {}) =>
  call(H.rows, 'POST', { division }, Object.assign({ projectId, rows }, extra), user);
const put = (user, id, row, projectId, division = 'turf') =>
  call(H.rows, 'PUT', { division, id }, { row: Object.assign({}, row, { id }), projectId }, user);
const money = async id => {
  const r = await q(`SELECT rate::float8 AS rate, equip_unit_cost::float8 AS equip, unit_cost::float8 AS uc,
                            material_cost::float8 AS mc, equip_total_override::float8 AS eto, total_cost_override::float8 AS tco,
                            employee, equipment, labor_hours::float8 AS hours, units_purchased::float8 AS units, project_id
                     FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, String(id)]);
  return r[0] || null;
};
const J = v => JSON.stringify(v);
/** The row as the tab holds it after a read (dbRowToFrontend's strings), with `extra` typed over it. */
async function tabRow(id, extra) {
  const [r] = await q(`SELECT * FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, String(id)]);
  const s = v => (v == null ? '' : String(v));
  return Object.assign({ id: r.row_id, date: r.date instanceof Date ? r.date.toISOString().slice(0, 10) : s(r.date),
    field_type: s(r.field_type), employee: s(r.employee), cost_code: s(r.cost_code), sub_code: s(r.sub_code), job_class: s(r.job_class),
    rate: s(r.rate), labor_hours: s(r.labor_hours), equipment: s(r.equipment), equip_unit_cost: s(r.equip_unit_cost),
    equip_hours: s(r.equip_hours), material: s(r.material), supplier: s(r.supplier), po_num: s(r.po_num),
    units_purchased: s(r.units_purchased), unit_cost: s(r.unit_cost), material_cost: s(r.material_cost), quantity: s(r.quantity) }, extra || {});
}
// What a level 1/2 tab whose lists carry no rates sends: its own figures blank.
const noMoney = { rate: '', equip_unit_cost: '', unit_cost: '', material_cost: '' };

// ── Daily Tracking at level 2, the job sent ──────────────────────────────
async function testDesktop() {
  console.log('\n[level 2, Daily Tracking, the job sent: add, employee, hours, machine, units]');
  await seed();
  let r = await post(U.T_L2, J1, [ROW('d1')]);
  assert('a blank row added: 200, stored at 0', r.statusCode === 200 && r.body.inserted === 1, show(r));
  r = await put(U.T_L2, 'd1', await tabRow('d1', Object.assign({ employee: 'Ann', job_class: 'Laborer' }, noMoney)), J1);
  let m = await money('d1');
  assert('Ann picked (the tab sends no rate): the list\'s 31', r.statusCode === 200 && m.rate === 31, show(r) + ' ' + J(m));
  // Since S11 a keeper's write is answered with its rows' "no price" flags.
  assert('…the answer: ok, and the row\'s flags, none set (Ann has a rate now)',
    J(r.body) === '{"ok":true,"noPrice":{"d1":{"labor":false,"equip":false,"material":false}}}', show(r));
  await put(U.T_L2, 'd1', await tabRow('d1', Object.assign({ labor_hours: '8' }, noMoney)), J1);
  m = await money('d1');
  assert('8 hours typed: the rate kept, 31', m.rate === 31 && m.hours === 8, J(m));
  await put(U.T_L2, 'd1', await tabRow('d1', Object.assign({ equipment: 'Excavator 320', equip_hours: '2' }, noMoney)), J1);
  m = await money('d1');
  assert('Excavator 320 picked: the list\'s 85, the rate still 31', m.equip === 85 && m.rate === 31, J(m));
  // The material price is level 3's (or an order's): set by a level 3.
  r = await put(U.T_L3, 'd1', await tabRow('d1', { material: 'Topsoil', unit_cost: '12.5' }), J1);
  assert('(control) a level 3 sets the material price 12.5', (await money('d1')).uc === 12.5, show(r));
  await put(U.T_L2, 'd1', await tabRow('d1', Object.assign({ units_purchased: '4' }, noMoney)), J1);
  m = await money('d1');
  assert('4 units typed: material 4 × 12.5 = 50, the price kept', m.mc === 50 && m.uc === 12.5 && m.units === 4, J(m));
  await put(U.T_L2, 'd1', await tabRow('d1', { quantity: '30', rate: '999', equip_unit_cost: '999', unit_cost: '999', material_cost: '999' }), J1);
  m = await money('d1');
  assert('a quantity typed with 999s sent: every price kept', m.rate === 31 && m.equip === 85 && m.uc === 12.5 && m.mc === 50, J(m));

  console.log('\n[level 2: a haul, travel, codes]');
  await put(U.T_L2, 'd1', await tabRow('d1', { field_type: 'Haul — On Site', rate: '31' }), J1);
  assert('field type to a haul: rate 0', (await money('d1')).rate === 0, J(await money('d1')));
  await put(U.T_L2, 'd1', await tabRow('d1', { field_type: 'Haul – To/From Site', rate: '' }), J1);
  assert('from one haul to another: still 0 (no change of class)', (await money('d1')).rate === 0, J(await money('d1')));
  await put(U.T_L2, 'd1', await tabRow('d1', { field_type: 'Labor', rate: '' }), J1);
  assert('out of the haul: Ann\'s 31 again', (await money('d1')).rate === 31, J(await money('d1')));
  await put(U.T_L2, 'd1', await tabRow('d1', { sub_code: 'Travel', rate: '' }), J1);
  assert('sub code to travel: 45', (await money('d1')).rate === 45, J(await money('d1')));
  await put(U.T_L2, 'd1', await tabRow('d1', { sub_code: 'Lay', rate: '45' }), J1);
  assert('out of travel: 31', (await money('d1')).rate === 31, J(await money('d1')));
  await put(U.T_L2, 'd1', await tabRow('d1', { sub_code: ' travel ', rate: '' }), J1);
  assert('" travel " (spaces): travel, 45', (await money('d1')).rate === 45, J(await money('d1')));
  await put(U.T_L2, 'd1', await tabRow('d1', { cost_code: 'Grading', sub_code: '', rate: '45' }), J1);
  assert('a cost code change clears travel: 31', (await money('d1')).rate === 31, J(await money('d1')));
  await put(U.T_L2, 'd1', await tabRow('d1', { sub_code: 'Travel Time', rate: '' }), J1);
  assert('"Travel Time" is not travel: 31 kept', (await money('d1')).rate === 31, J(await money('d1')));

  console.log('\n[level 2: not on the list, a fill-drag, hours alone]');
  await put(U.T_L2, 'd1', await tabRow('d1', { employee: 'Walk-in', rate: '' }), J1);
  assert('an employee not on the list: the rate kept (31)', (await money('d1')).rate === 31 && (await money('d1')).employee === 'Walk-in', J(await money('d1')));
  await put(U.T_L2, 'd1', await tabRow('d1', { equipment: 'Rented Lift', equip_unit_cost: '' }), J1);
  assert('a machine not on the list: its price kept (85)', (await money('d1')).equip === 85 && (await money('d1')).equipment === 'Rented Lift', J(await money('d1')));
  await put(U.T_L2, 'd1', await tabRow('d1', { equipment: 'Skid Steer', equip_unit_cost: '' }), J1);
  assert('then Skid Steer: 55.5', (await money('d1')).equip === 55.5, J(await money('d1')));
  // A fill-drag writes the dragged employee into the row with its own rate.
  await put(U.T_L2, 'd1', await tabRow('d1', { employee: 'Dale' }), J1);
  assert('a fill-drag of Dale onto the row (its own rate sent): Dale\'s 30', (await money('d1')).rate === 30, J(await money('d1')));
  await put(U.T_L2, 'd1', await tabRow('d1', { labor_hours: '9', rate: '' }), J1);
  m = await money('d1');
  assert('hours alone: every price kept', m.rate === 30 && m.equip === 55.5 && m.uc === 12.5 && m.mc === 50 && m.hours === 9, J(m));

  console.log('\n[a prevailing-wage job]');
  await post(U.T_L2, J2, [ROW('d2')]);
  await put(U.T_L2, 'd2', await tabRow('d2', Object.assign({ employee: 'Ann', labor_hours: '8' }, noMoney)), J2);
  assert('Ann on the prevailing-wage job: 52.5', (await money('d2')).rate === 52.5, J(await money('d2')));
}

// ── The same with no job sent ────────────────────────────────────────────
async function testPlainUpdate() {
  console.log('\n[a phone row edited before a reload: no job sent (the plain update)]');
  await seed();
  // As the phone form sends it: the tab's own figures (0: no list rates).
  let r = await post(U.T_L1, J1, [ROW('m1', { employee: 'Ann', labor_hours: '8', rate: 0, equipment: 'Skid Steer', equip_hours: '3', equip_unit_cost: 0 })]);
  let m = await money('m1');
  assert('the phone row: Ann\'s 31, Skid Steer\'s 55.5', r.statusCode === 200 && m.rate === 31 && m.equip === 55.5, show(r) + ' ' + J(m));
  r = await put(U.T_L2, 'm1', await tabRow('m1', { employee: 'Bo', rate: '' }), null);
  assert('Bo picked, no job sent: 28.5', r.statusCode === 200 && (await money('m1')).rate === 28.5, show(r) + ' ' + J(await money('m1')));
  await put(U.T_L2, 'm1', await tabRow('m1', { field_type: 'Haul — On Site', rate: '' }), null);
  assert('a haul: 0', (await money('m1')).rate === 0, J(await money('m1')));
  await put(U.T_L2, 'm1', await tabRow('m1', { field_type: '', sub_code: 'travel', rate: '' }), null);
  assert('out of the haul into travel: 45', (await money('m1')).rate === 45, J(await money('m1')));
  await put(U.T_L2, 'm1', await tabRow('m1', { sub_code: 'Lay', rate: '45' }), null);
  assert('out of travel: Bo\'s 28.5', (await money('m1')).rate === 28.5, J(await money('m1')));
  await put(U.T_L2, 'm1', await tabRow('m1', { employee: 'Walk-in', rate: '' }), null);
  assert('an employee not on the list: kept', (await money('m1')).rate === 28.5, J(await money('m1')));
  await put(U.T_L2, 'm1', await tabRow('m1', { equipment: 'Excavator 320', equip_unit_cost: '' }), null);
  assert('Excavator 320: 85', (await money('m1')).equip === 85, J(await money('m1')));
  await put(U.T_L2, 'm1', await tabRow('m1', { equipment: 'Rented Lift', equip_unit_cost: '999' }), null);
  assert('a machine not on the list (999 sent): 85 kept', (await money('m1')).equip === 85, J(await money('m1')));
  await q(`UPDATE daily_tracking SET unit_cost = 7.25 WHERE company_code = $1 AND row_id = 'm1'`, [CO]);
  await put(U.T_L2, 'm1', await tabRow('m1', { units_purchased: '2', unit_cost: '', material_cost: '' }), null);
  m = await money('m1');
  assert('2 units: 2 × 7.25 = 14.5, the price kept', m.mc === 14.5 && m.uc === 7.25, J(m));
  await put(U.T_L2, 'm1', await tabRow('m1', Object.assign({ labor_hours: '10' }, noMoney)), null);
  m = await money('m1');
  assert('hours alone: every price kept', m.rate === 28.5 && m.equip === 85 && m.uc === 7.25 && m.mc === 14.5 && m.hours === 10, J(m));

  console.log('\n[a level 1/2 row sent under a level 3 sign-in (costFree: the write-ahead log)]');
  r = await put(U.T_L3, 'm1', await tabRow('m1', { employee: 'Dale', rate: '999', equip_unit_cost: '999', costFree: true }), null);
  m = await money('m1');
  assert('Dale, 999s sent, costFree: Dale\'s 30, the machine kept', r.statusCode === 200 && m.rate === 30 && m.equip === 85, show(r) + ' ' + J(m));
  r = await put(U.T_L3, 'm1', await tabRow('m1', { employee: 'Ann', rate: '999', costFree: true }), J1);
  assert('…and with the job sent: Ann\'s 31', r.statusCode === 200 && (await money('m1')).rate === 31, J(await money('m1')));
  r = await post(U.T_ADMIN, J1, [ROW('w1', { employee: 'Bo', labor_hours: '8', rate: '999', costFree: true }),
    ROW('w2', { employee: 'Ann', labor_hours: '8', rate: '77' })]);
  assert('a POST under an admin sign-in: the costFree row priced (28.5), the other as sent (77)',
    r.statusCode === 200 && (await money('w1')).rate === 28.5 && (await money('w2')).rate === 77, J(await money('w1')) + ' ' + J(await money('w2')));
}

// ── Stale copies, and a level 3 change landing mid-write ─────────────────
async function testStale() {
  console.log('\n[a stale level 2 copy after a level 3 set the rate]');
  await seed();
  await post(U.T_L2, J1, [ROW('s1', { employee: 'Ann', labor_hours: '8' })]);
  const stale = await tabRow('s1');                                     // the level 2 tab's copy: 31
  await put(U.T_L3, 's1', await tabRow('s1', { rate: '60' }), J1);
  assert('(control) the level 3 sets 60', (await money('s1')).rate === 60);
  await put(U.T_L2, 's1', Object.assign({}, stale, { labor_hours: '9' }), J1);
  let m = await money('s1');
  assert('the stale copy (31) with an hours edit: 60 stays, the hours taken', m.rate === 60 && m.hours === 9, J(m));
  await put(U.T_L2, 's1', Object.assign({}, stale, { labor_hours: '9' }), null);
  assert('…and with no job sent', (await money('s1')).rate === 60, J(await money('s1')));

  console.log('\n[a level 3 change landing between the keeper\'s reads and its write]');
  await post(U.T_L2, J1, [ROW('s2', { employee: 'Ann', labor_hours: '8' })]);
  const tab = await tabRow('s2', Object.assign({ employee: 'Bo' }, noMoney));
  let landed = false;
  hook = async text => {
    if (!landed && /\bINSERT INTO daily_tracking\b/.test(text) && /ON CONFLICT \(row_id\) DO UPDATE/.test(text)) {
      landed = true;
      const h = hook; hook = null;
      await put(U.T_L3, 's2', await tabRow('s2', { employee: 'Bo', rate: '70' }), J1);
      hook = h;
    }
  };
  const r = await put(U.T_L2, 's2', tab, J1);
  hook = null;
  m = await money('s2');
  assert('(control) the level 3 save landed first', landed);
  assert('the level 2 pick of Bo, made when Ann was stored: Bo is stored already, 70 kept (not 28.5)',
    r.statusCode === 200 && m.rate === 70 && m.employee === 'Bo', show(r) + ' ' + J(m));
}

// ── New rows below level 3 ───────────────────────────────────────────────
async function testNewRows() {
  console.log('\n[new rows below level 3]');
  await seed();
  let r = await post(U.T_L2, J1, [
    ROW('n1', { employee: 'Ann', labor_hours: '8', rate: '999', equipment: 'Excavator 320', equip_hours: '2', equip_unit_cost: '999' }),
    ROW('n2', { employee: 'Dale', job_class: 'Trucking', labor_hours: '8' }),
    ROW('n3', { employee: 'Ann', labor_hours: '0', rate: '31', equipment: 'Skid Steer', equip_hours: '3', equip_unit_cost: '55.5' }),
    ROW('n4', { employee: 'Ann', labor_hours: '8', equip_total_override: '500', total_cost: '700' }),
    ROW('n5', { field_type: 'Material', po_num: 'PO-0007', units_purchased: '4', unit_cost: '12.5', material_cost: '50', material: 'Stone' }),
    ROW('n6', { employee: 'Walk-in', labor_hours: '8', rate: '44', equipment: 'Rented Lift', equip_hours: '1', equip_unit_cost: '44' }),
    ROW('n7', { employee: 'Ann', labor_hours: '8', sub_code: 'travel' }),
  ]);
  assert('a batch of seven: 200, all inserted', r.statusCode === 200 && r.body.inserted === 7, show(r));
  let m = await money('n1');
  assert('999s sent: the list\'s 31 and 85', m.rate === 31 && m.equip === 85, J(m));
  assert('a Trucking-class driver\'s 8 h labour: his 30, not 0', (await money('n2')).rate === 30, J(await money('n2')));
  m = await money('n3');
  assert('a machine\'s own row with its operator (no labour hours): rate 0, the machine 55.5', m.rate === 0 && m.equip === 55.5, J(m));
  m = await money('n4');
  assert('overrides sent: none stored', m.eto === null && m.tco === null && m.rate === 31, J(m));
  m = await money('n5');
  assert('a purchase-order row: its material money as sent', m.uc === 12.5 && m.mc === 50, J(m));
  m = await money('n6');
  assert('an employee and a machine not on the list: 0 and 0', m.rate === 0 && m.equip === 0, J(m));
  assert('travel: 45', (await money('n7')).rate === 45, J(await money('n7')));
  r = await post(U.T_L2, J1, [ROW('n8', { employee: 'Bo', labor_hours: '4', rate: '999' })]);
  assert('one row alone: 28.5', r.statusCode === 200 && (await money('n8')).rate === 28.5, J(await money('n8')));

  console.log('\n[a truck\'s row]');
  await putKey('fct_trucking:turf', [{ id: 'te1', truck_type: 'Tri-Axle 12', rate: '100', project_id: J1, tr_row_id: 'lk1', hours: '8' }]);
  r = await post(U.T_L2, J1, [ROW('lk1', { employee: 'Dale', job_class: 'Trucking', equipment: 'Tri-Axle 12', equip_unit_cost: '0', equip_hours: '8' })]);
  m = await money('lk1');
  assert('its entry saved first (100): 100, rate 0', r.statusCode === 200 && m.equip === 100 && m.rate === 0, J(m));
  await q(`DELETE FROM app_data WHERE key = $1`, [CO + ':fct_trucking:turf']);
  await q(`INSERT INTO trucking_entries (id, company_code, division, truck_type, project_id, rate, tr_row_id)
           VALUES ('te9', $1, 'turf', 'Tri-Axle 12', $2, 105, 'lk9')`, [CO, J1]);
  await post(U.T_L2, J1, [ROW('lk9', { employee: 'Bo', job_class: 'Trucking', equipment: 'Tri-Axle 12', equip_unit_cost: '0', equip_hours: '8' })]);
  assert('no list stored, its entry in the table (105): 105', (await money('lk9')).equip === 105, J(await money('lk9')));
  await q(`DELETE FROM trucking_entries WHERE company_code = $1`, [CO]);
  await putKey('fct_trucking:turf', [{ id: 'te1', truck_type: 'Tri-Axle 12', rate: '100', project_id: J1, tr_row_id: 'lk1', hours: '8' }]);
  r = await post(U.T_L2, J1, [ROW('lk2', { employee: 'Cal', job_class: 'Trucking', equipment: 'Tri-Axle 12', equip_unit_cost: '100', equip_hours: '7' })]);
  assert('posted before its entry is saved: the list\'s 95', (await money('lk2')).equip === 95, J(await money('lk2')));
  r = await call(H.trucking, 'PUT', { division: 'turf' }, { truckingEntries: [
    { id: 'te1', truck_type: 'Tri-Axle 12', rate: '100', project_id: J1, tr_row_id: 'lk1', hours: '8' },
    { id: 'te2', truck_type: 'Tri-Axle 12', rate: '100', project_id: J1, tr_row_id: 'lk2', hours: '7' },
    { id: 'te3', truck_type: 'Tri-Axle 12', rate: '110', project_id: J1, tr_row_id: 'lk3', hours: '8' }] }, U.T_L2);
  assert('then its entry is saved (100): the row takes it', r.statusCode === 200 && (await money('lk2')).equip === 100, show(r) + ' ' + J(await money('lk2')));
  r = await post(U.T_L2, J1, [ROW('lk3', { employee: 'Dale', job_class: 'Trucking', equipment: 'Tri-Axle 12', equip_unit_cost: '0', equip_hours: '8' })]);
  assert('a truck\'s row like another in every field (a twin at 100), its own entry saved first at 110: 110',
    (await money('lk3')).equip === 110, J(await money('lk3')));

  console.log('\n[copies]');
  r = await post(U.T_L3, J1, [ROW('src1', { employee: 'Ann', labor_hours: '8', rate: '60', equipment: 'Excavator 320', equip_hours: '2',
    equip_unit_cost: '90', unit_cost: '3', material_cost: '9', total_cost: '900' })]);
  assert('(control) a level 3 row at 60 / 90 / 3 / 900', (await money('src1')).rate === 60 && (await money('src1')).tco === 900);
  const copy = await tabRow('src1', Object.assign({}, noMoney));
  r = await post(U.T_L2, J1, [Object.assign({}, copy, { id: 'c1', copyOf: 'src1' })]);
  m = await money('c1');
  assert('a copy naming its source: 60 / 90 / 3, material 0, override 900', r.statusCode === 200
    && m.rate === 60 && m.equip === 90 && m.uc === 3 && m.mc === 0 && m.tco === 900, J(m));
  r = await post(U.T_L2, J1, [Object.assign({}, copy, { id: 'c2' })]);
  m = await money('c2');
  assert('a copy from a tab that does not name it (its twin): the same', m.rate === 60 && m.equip === 90 && m.uc === 3 && m.mc === 0 && m.tco === 900, J(m));
  r = await post(U.T_L2, J1, [Object.assign({}, copy, { id: 'c3', quantity: '5' })]);
  m = await money('c3');
  assert('a copy whose quantity differs from its source\'s: its prices (60 / 90 / 3), material 0, no override',
    m.rate === 60 && m.equip === 90 && m.uc === 3 && m.mc === 0 && m.tco === null && m.eto === null, J(m));
  r = await post(U.T_L2, J1, [Object.assign({}, copy, { id: 'c3b', employee: 'Bo' })]);
  m = await money('c3b');
  assert('a row like it but for the employee: priced (28.5, 85)', m.rate === 28.5 && m.equip === 85 && m.uc === 0 && m.tco === null, J(m));
  const truckCopy = await tabRow('lk1', Object.assign({}, noMoney));
  r = await post(U.T_L2, J1, [Object.assign({}, truckCopy, { id: 'c4b' })]);
  assert('a copy of a truck\'s row, unnamed, two rows like it: the newest\'s (its entry\'s 110)', (await money('c4b')).equip === 110, J(await money('c4b')));
  r = await post(U.T_L2, J1, [Object.assign({}, truckCopy, { id: 'c4', copyOf: 'lk1' })]);
  assert('…named: lk1\'s entry\'s 100', (await money('c4')).equip === 100, J(await money('c4')));
  await post(U.T_L3, J2, [ROW('src2', { employee: 'Ann', labor_hours: '8', rate: '61' })]);
  r = await post(U.T_L2, J1, [ROW('c5', { employee: 'Ann', labor_hours: '8', copyOf: 'src2' })]);
  assert('a source on another job is no source: priced (31)', (await money('c5')).rate === 31, J(await money('c5')));

  console.log('\n[rows a job still carries]');
  r = await post(U.T_L2, J1, [ROW('emb1', { date: '2026-12-01', employee: 'Ann', labor_hours: '8', equipment: 'Excavator 320', equip_hours: '1' })]);
  m = await money('emb1');
  assert('a row the job record carries, sent without money: its money (33 / 77 / 4 / 40 / 250)',
    r.statusCode === 200 && m.rate === 33 && m.equip === 77 && m.uc === 4 && m.mc === 40 && m.tco === 250, J(m));
  r = await post(U.T_L2, J3, [ROW('emb2', { date: '2026-11-02', employee: 'Bo', labor_hours: '6', rate: '999' })]);
  assert('a row the old single job list carries (no record): its 41', (await money('emb2')).rate === 41, J(await money('emb2')));
  r = await post(U.T_L2, J3, [ROW('o1', { employee: 'Ann', labor_hours: '8' })]);
  assert('a new row of that job: its prevailing wage from the old list (52.5)', (await money('o1')).rate === 52.5, J(await money('o1')));
}

// ── Level 3, and a PUT that inserts ──────────────────────────────────────
async function testLevel3() {
  console.log('\n[level 3 and admin]');
  await seed();
  let r = await post(U.T_L3, J1, [ROW('l1', { employee: 'Ann', labor_hours: '8', rate: '999', equip_unit_cost: '88', equipment: 'Excavator 320' })]);
  assert('a POST: as sent (999, 88)', (await money('l1')).rate === 999 && (await money('l1')).equip === 88, J(await money('l1')));
  r = await post(U.PLAT, J1, [ROW('l2', { employee: 'Ann', labor_hours: '8', rate: '998' })]);
  assert('a platform admin\'s POST: as sent', (await money('l2')).rate === 998, J(await money('l2')));
  r = await post(U.T_L3, J1, [ROW('l3', { date: '2026-12-12', employee: 'Ann', labor_hours: '7', rate: '999' })], 'turf', { costFree: true });
  assert('a POST that says costFree: priced (31)', (await money('l3')).rate === 31, J(await money('l3')));
  await q(`UPDATE daily_tracking SET rate = 60, equip_unit_cost = 90, unit_cost = 3, material_cost = 50 WHERE company_code = $1 AND row_id = 'l1'`, [CO]);
  const bare = await tabRow('l1', { labor_hours: '9' });
  ['rate', 'equip_unit_cost', 'unit_cost', 'material_cost'].forEach(k => delete bare[k]);
  r = await put(U.T_L3, 'l1', bare, J1);
  let m = await money('l1');
  assert('a PUT with the money keys left out (the job sent): kept, not 0', r.statusCode === 200
    && m.rate === 60 && m.equip === 90 && m.uc === 3 && m.mc === 50 && m.hours === 9, J(m));
  r = await put(U.T_L3, 'l1', Object.assign({}, bare, { labor_hours: '10' }), null);
  m = await money('l1');
  assert('…no job sent: kept', r.statusCode === 200 && m.rate === 60 && m.equip === 90 && m.uc === 3 && m.mc === 50 && m.hours === 10, J(m));
  r = await put(U.T_L3, 'l1', await tabRow('l1', { rate: '65', equip_unit_cost: '91', unit_cost: '4', material_cost: '51' }), J1);
  m = await money('l1');
  assert('(control) a PUT with the money sent: as sent', m.rate === 65 && m.equip === 91 && m.uc === 4 && m.mc === 51, J(m));
  r = await put(U.T_L3, 'l1', await tabRow('l1', { rate: '', equip_unit_cost: '' }), null);
  m = await money('l1');
  assert('(as before) a blank sent by level 3 is 0', m.rate === 0 && m.equip === 0, J(m));
  r = await put(U.T_L3, 'l1', await tabRow('l1', { employee: 'Dale', rate: '66' }), J1);
  assert('(as before) a level 3 employee change takes the rate sent', (await money('l1')).rate === 66, J(await money('l1')));

  console.log('\n[a PUT that inserts]');
  r = await put(U.T_L2, 'pi1', ROW('pi1', { employee: 'Ann', labor_hours: '8', rate: '999', equipment: 'Skid Steer', equip_unit_cost: '999' }), J1);
  m = await money('pi1');
  assert('below level 3, a row not stored: priced as a new one (31, 55.5)', r.statusCode === 200 && m.rate === 31 && m.equip === 55.5, show(r) + ' ' + J(m));
  r = await put(U.T_L3, 'pi2', ROW('pi2', { employee: 'Ann', labor_hours: '8', rate: '999' }), J1);
  assert('(control) at level 3: as sent', (await money('pi2')).rate === 999, J(await money('pi2')));
}

// ── A truck's row: a machine change below level 3 ────────────────────────
async function testTruckRow() {
  for (const order of ['the trucking save first', 'the row\'s save first']) {
    console.log(`\n[a truck's row moved to a Lowboy below level 3: ${order}]`);
    await seed();
    const entry = { id: 'te5', tr_number: 'TR-5', driver: 'Dale', truck_type: 'Tri-Axle 12', rate: '95', project_id: J1, tr_row_id: 'lk5', hours: '8', date: '2026-12-10' };
    await putKey('fct_trucking:turf', [entry]);
    await post(U.T_L3, J1, [ROW('lk5', { employee: 'Dale', job_class: 'Trucking', equipment: 'Tri-Axle 12', equip_unit_cost: '95', equip_hours: '8' })]);
    // The tab's two writes: the row (_syncTRRowField, the rate it holds) and the list.
    const rowSave = async () => put(U.T_L2, 'lk5', await tabRow('lk5', { equipment: 'Lowboy 3', equip_unit_cost: '95' }), J1);
    const listSave = () => call(H.trucking, 'PUT', { division: 'turf' }, { truckingEntries: [Object.assign({}, entry, { truck_type: 'Lowboy 3' })] }, U.T_L2);
    let a, b;
    if (order === 'the trucking save first') { a = await listSave(); b = await rowSave(); } else { b = await rowSave(); a = await listSave(); }
    const m = await money('lk5');
    assert('both saves 200', a.statusCode === 200 && b.statusCode === 200, show(a) + ' ' + show(b));
    assert('the row: Lowboy 3 at the entry\'s 140 (the list\'s fill), not the tab\'s 95', m.equipment === 'Lowboy 3' && m.equip === 140, J(m));
  }
  console.log('\n[sales and a truck\'s row]');
  await seed();
  await putKey('fct_trucking:turf', [{ id: 'te6', truck_type: 'Tri-Axle 12', rate: '120', project_id: J1, tr_row_id: 'lk6', hours: '8' }]);
  let r = await post(U.T_SALES, J1, [ROW('lk6', { equipment: 'Tri-Axle 12', equip_unit_cost: '0', equip_hours: '8', job_class: 'Trucking' })]);
  assert('sales picks the job (the tab holds no rate, "0"): the entry\'s 120', r.statusCode === 200 && (await money('lk6')).equip === 120, show(r) + ' ' + J(await money('lk6')));
  r = await put(U.T_SALES, 'lk6', await tabRow('lk6', { equip_hours: '9', equip_unit_cost: '0' }), J1);
  assert('sales edits the hours ("0" sent): 120 kept, 9 hours', (await money('lk6')).equip === 120 && r.statusCode === 200, J(await money('lk6')));
}

// ── Divisions, logins, payroll, a failed read ────────────────────────────
async function testDivisions() {
  console.log('\n[each division its own lists]');
  await seed();
  let r = await post(U.T_L3_P_L2, 'pj1', [ROW('pv1', { employee: 'Ann', labor_hours: '8', rate: '999', equipment: 'Excavator 320', equip_unit_cost: '999' })], 'paving');
  let m = await money('pv1');
  assert('level 3 in turf, level 2 in paving: priced from paving\'s lists (40, 70)', r.statusCode === 200 && m.rate === 40 && m.equip === 70, show(r) + ' ' + J(m));
  r = await post(U.T_L3_P_L2, J1, [ROW('pv2', { date: '2026-12-11', employee: 'Ann', labor_hours: '8', rate: '999' })]);
  assert('…the same login in turf: as sent', (await money('pv2')).rate === 999, J(await money('pv2')));
  r = await post(U.P_L3, 'pj1', [ROW('pv3', { employee: 'Ann', labor_hours: '8', rate: '999' })], 'paving');
  assert('(control) paving level 3: as sent', (await money('pv3')).rate === 999, J(await money('pv3')));
  // Kiewit's operator rate (api/lib/operator-rate.js): Ann on the excavator
  // is at 75 there, not kiewit's 33; with no machine, kiewit's 33.
  r = await post(U.K_L2, 'kj1', [ROW('kw1', { employee: 'Ann', labor_hours: '8', equipment: 'Excavator 320' })], 'kiewit');
  m = await money('kw1');
  assert('kiewit level 2: on the excavator, the operator rate 75; kiewit\'s machine price 60', m && m.rate === 75 && m.equip === 60, show(r) + ' ' + J(m));
  r = await post(U.K_L2, 'kj1', [ROW('kw0', { date: '2026-12-11', employee: 'Ann', labor_hours: '8' })], 'kiewit');
  m = await money('kw0');
  assert('kiewit level 2: no machine, kiewit\'s 33', m && m.rate === 33, show(r) + ' ' + J(m));
  r = await post(U.M_L2, 'mj1', [ROW('ms1', { employee: 'Ann', labor_hours: '8', equipment: 'Excavator 320' })], 'mansio');
  m = await money('ms1');
  assert('mansio level 2: on the excavator, the operator rate 75; mansio\'s machine price 65', m && m.rate === 75 && m.equip === 65, show(r) + ' ' + J(m));
  r = await post(U.M_L2, 'mj1', [ROW('ms0', { date: '2026-12-11', employee: 'Ann', labor_hours: '8' })], 'mansio');
  assert('mansio level 2: no machine, mansio\'s 35', (await money('ms0')).rate === 35, show(r) + ' ' + J(await money('ms0')));
  r = await put(U.K_L2, 'kw0', await tabRow('kw0', { employee: 'Walk-in', rate: '1' }), 'kiewit', 'kiewit');
  assert('kiewit: a change to someone not on the list keeps 33', (await money('kw0')).rate === 33, J(await money('kw0')));

  console.log('\n[logins]');
  r = await post(U.LEGACY_L2, J1, [ROW('lg1', { employee: 'Ann', labor_hours: '5', rate: '999' })]);
  assert('a login with no role map (level 2 by its role): priced (31)', (await money('lg1')).rate === 31, J(await money('lg1')));
  r = await post(U.T_L1, J1, [ROW('lv1', { employee: 'Ann', labor_hours: '6', rate: '999', sub_code: 'Edge' })]);
  assert('level 1: priced (31)', (await money('lv1')).rate === 31, J(await money('lv1')));
  r = await post(U.T_SALES, J1, [ROW('sl1', { employee: 'Ann', labor_hours: '4', rate: '999', sub_code: 'Seed' })]);
  assert('sales: priced (31)', (await money('sl1')).rate === 31, J(await money('sl1')));

  console.log('\n[a payroll row]');
  const [ts] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date)
                        VALUES ($1, $2, 'r15dm_t_l2', 'daily', '2026-12-10') RETURNING id`, [CO, U.T_L2.id]);
  const tsRow = `ts${ts.id}-1-0-1`;
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, rate, labor_hours, timesheet_entry_id)
           VALUES ($3, $1, $2, 'turf', '2026-12-10', 'Ann', 29, 8, $4)`, [J1, CO, tsRow, ts.id]);
  r = await put(U.T_L2, tsRow, await tabRow(tsRow, { employee: 'Dale', rate: '999', cost_code: 'Grading' }), J1);
  m = await money(tsRow);
  assert('a keeper\'s write of a payroll row: only its codes (29 kept, Ann kept)', r.statusCode === 200 && r.body.partial === true
    && m.rate === 29 && m.employee === 'Ann', show(r) + ' ' + J(m));

  console.log('\n[the lists cannot be read]');
  hook = async (text, values) => {
    if (/FROM app_data WHERE key = \$1/.test(text) && values.some(v => String(v).endsWith(':fct_lists'))) throw new Error('read failed');
  };
  r = await post(U.T_L2, J1, [ROW('f1', { employee: 'Ann', labor_hours: '8' })]);
  const r2 = await put(U.T_L2, 'lv1', await tabRow('lv1', { employee: 'Bo' }), J1);
  hook = null;
  assert('a POST: 503, nothing stored', r.statusCode === 503 && (await money('f1')) === null, show(r));
  assert('a PUT: 503, the row as it was', r2.statusCode === 503 && (await money('lv1')).employee === 'Ann' && (await money('lv1')).rate === 31, show(r2));
  assert('…in the shape of the other "try again" refusals', r.body && r.body.error === 'Unavailable' && /Try again/.test(r.body.detail || ''), show(r));
  r = await post(U.T_L3, J1, [ROW('f2', { employee: 'Ann', labor_hours: '8', rate: '77' })]);
  assert('(control) level 3 reads no lists for its own rows', r.statusCode === 200 && (await money('f2')).rate === 77, show(r));
}

// ── Rows a job record carries, saved below level 3 ───────────────────────
const storedValue = async key => {
  const r = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? r[0].value : undefined;
};
// G1b: a change to a stored job record names the version it was read at (baseVersion),
// as each page sends it; this reads it the way a read with versions=1 hands it out.
const storedVersion = async key => {
  const r = await q(`SELECT ${require(path.join(ROOT, 'api/lib/job-version.js')).VERSION_SQL} AS version FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? r[0].version : undefined;
};
const carriedIds = v => (v && Array.isArray(v.dailyRows) ? v.dailyRows.map(r => String(r.id)) : []);
async function testCarriedRows() {
  console.log('\n[a job record saved below level 3 with priced rows in it, then the row posted]');
  await seed();
  const PRICED = (id, date) => ({ id, date, employee: 'Ann', labor_hours: '8', rate: '999', equip_unit_cost: '5000',
    unit_cost: '50', material_cost: '400', total_cost: '123456', equip_total_override: '7777', equipment: 'Excavator 320', equip_hours: '1' });
  const REC = rows => ({ id: J1, 'project-name': 'Plain Job', prevailing_wage: false, dailyRows: rows });
  const AS_POSTED = (id, date) => ROW(id, { date, employee: 'Ann', labor_hours: '8', equipment: 'Excavator 320', equip_hours: '1' });
  const priced = m => m && m.rate === 31 && m.equip === 85 && m.uc === 0 && m.mc === 0 && m.eto === null && m.tco === null;
  let day = 3;
  for (const who of ['T_L1', 'T_L2', 'T_SALES']) {
    const date = '2026-12-0' + (day++);
    const id = 'cr_' + who.toLowerCase();
    let r = await call(H.data, 'PUT', { key: 'fct_project_' + J1 }, { value: REC([PRICED(id, date)]), baseVersion: await storedVersion('fct_project_' + J1) }, U[who]);
    const v = await storedValue('fct_project_' + J1);
    assert(`${who}: the record saved with a row priced at 999 / 5000 in it: the row not taken into it`,
      (r.statusCode === 200 || r.statusCode === 403) && !carriedIds(v).includes(id), show(r) + ' ' + J(carriedIds(v)));
    r = await post(U[who], J1, [AS_POSTED(id, date)]);
    let m = await money(id);
    assert(`${who}: …then the row posted: priced (31 / 85), no overrides`, r.statusCode === 200 && priced(m), show(r) + ' ' + J(m));

    const pid = 'cp_' + who.toLowerCase();
    r = await call(H.data, 'PATCH', { key: 'fct_project_' + J1 }, { fields: { dailyRows: [PRICED(pid, date)] }, baseVersion: await storedVersion('fct_project_' + J1) }, U[who]);
    assert(`${who}: a merge of rows into the record: refused (403), not taken`,
      r.statusCode === 403 && !carriedIds(await storedValue('fct_project_' + J1)).includes(pid), show(r));
    await post(U[who], J1, [AS_POSTED(pid, date)]);
    m = await money(pid);
    assert(`${who}: …then posted: priced`, priced(m), J(m));

    const oid = 'ol_' + who.toLowerCase();
    const oldList = [{ id: J3, 'project-name': 'Old Job', prevailing_wage: true, dailyRows: [PRICED(oid, date)] }];
    r = await call(H.data, 'PUT', { key: 'fct_projects' }, { value: oldList }, U[who]);
    const ol = await storedValue('fct_projects');
    assert(`${who}: the old single job list saved with a priced row: refused (403), the list as it was`,
      r.statusCode === 403 && J(ol[0].dailyRows.map(x => x.id)) === '["emb2"]', show(r) + ' ' + J(ol));
    r = await call(H.data, 'PATCH', { key: 'fct_projects' }, { fields: { 0: oldList[0] } }, U[who]);
    assert(`${who}: …and merged: refused (403)`, r.statusCode === 403, show(r));
    await post(U[who], J3, [AS_POSTED(oid, date)]);
    m = await money(oid);
    assert(`${who}: …then the row posted on that job: priced (its prevailing 52.5, 85)`,
      m && m.rate === 52.5 && m.equip === 85 && m.eto === null && m.tco === null, J(m));
  }

  console.log('\n[the record\'s rows at level 3, and below it after]');
  let r = await call(H.data, 'PUT', { key: 'fct_project_' + J1 }, { value: REC([PRICED('cr_l3', '2026-12-07')]), baseVersion: await storedVersion('fct_project_' + J1) }, U.T_L3);
  assert('(control) a level 3 saves the record with a priced row in it: taken',
    r.statusCode === 200 && J(carriedIds(await storedValue('fct_project_' + J1))) === '["cr_l3"]', show(r));
  r = await call(H.data, 'PUT', { key: 'fct_project_' + J1 },
    { value: REC([Object.assign(PRICED('cr_l3', '2026-12-07'), { rate: '1', equip_unit_cost: '1', total_cost: '' }), PRICED('cr_new', '2026-12-07')]), baseVersion: await storedVersion('fct_project_' + J1) }, U.T_L2);
  let v = await storedValue('fct_project_' + J1);
  assert('a level 2 save that lists it with other money and adds one: the stored row kept as stored, none added',
    r.statusCode === 200 && J(carriedIds(v)) === '["cr_l3"]' && v.dailyRows[0].rate === '999' && v.dailyRows[0].total_cost === '123456', show(r) + ' ' + J(v));
  r = await post(U.T_L2, J1, [AS_POSTED('cr_l3', '2026-12-07')]);
  let m = await money('cr_l3');
  assert('…the row then posted below level 3: the money the level 3 entered (999 / 5000 / 50 / 400, 7777, 123456)',
    m && m.rate === 999 && m.equip === 5000 && m.uc === 50 && m.mc === 400 && m.eto === 7777 && m.tco === 123456, J(m));
  r = await call(H.data, 'PUT', { key: 'fct_project_' + J1 }, { value: { id: J1, 'project-name': 'Plain Job', prevailing_wage: false }, baseVersion: await storedVersion('fct_project_' + J1) }, U.T_L2);
  v = await storedValue('fct_project_' + J1);
  assert('a level 2 save without rows (as each page saves the record once it moved them out): none left',
    r.statusCode === 200 && v && !('dailyRows' in v), show(r) + ' ' + J(v));
  r = await call(H.data, 'PUT', { key: 'fct_projects' }, { value: [{ id: J3, 'project-name': 'Old Job', prevailing_wage: true }] }, U.T_L3);
  assert('(control) a level 3 saves the old single job list: 200', r.statusCode === 200, show(r));
}

// ── A name alone on the employee list ────────────────────────────────────
async function testNameAlone() {
  console.log('\n[a name alone on the employee list (the lists before rates): read as rate 0, as the pages read it]');
  await seed();
  await putKey('fct_lists', Object.assign({}, LISTS, { employees: LISTS.employees.concat(['Cy']) }));
  await post(U.T_L2, J1, [ROW('na1', { employee: 'Ann', labor_hours: '8' })]);
  assert('(control) Ann: 31', (await money('na1')).rate === 31, J(await money('na1')));
  let r = await put(U.T_L2, 'na1', await tabRow('na1', { employee: 'Cy', rate: '' }), J1);
  assert('Ann changed to Cy: Cy\'s 0, not Ann\'s 31 kept', r.statusCode === 200 && (await money('na1')).rate === 0, show(r) + ' ' + J(await money('na1')));
  await post(U.T_L2, J1, [ROW('na2', { employee: 'Cy', labor_hours: '8', sub_code: 'travel' })]);
  assert('(control) Cy on travel: 45', (await money('na2')).rate === 45, J(await money('na2')));
  r = await put(U.T_L2, 'na2', await tabRow('na2', { sub_code: 'Lay', rate: '45' }), J1);
  assert('…the sub code changed to Lay: Cy\'s 0, not the travel 45 kept', r.statusCode === 200 && (await money('na2')).rate === 0, show(r) + ' ' + J(await money('na2')));
  await post(U.T_L2, J1, [ROW('na3', { employee: 'Cy', labor_hours: '8', sub_code: 'Edge' })]);
  assert('a new row for Cy: 0', (await money('na3')).rate === 0, J(await money('na3')));
}

// ── What a trucking entry's link gives a row ─────────────────────────────
async function testLinks() {
  console.log('\n[an entry that names a row that is not a truck\'s own]');
  await seed();
  await putKey('fct_trucking:turf', [
    { id: 'te7', truck_type: 'Tri-Axle 12', rate: '130', project_id: J1, tr_row_id: 'xl1', hours: '8' },
    { id: 'te8', truck_type: 'Tri-Axle 12', rate: '130', project_id: J2, tr_row_id: 'xl2', hours: '8' }]);
  let r = await post(U.T_L2, J1, [ROW('xl1', { date: '2026-12-06', employee: 'Ann', labor_hours: '8', equipment: 'Excavator 320', equip_hours: '2' })]);
  let m = await money('xl1');
  assert('a labour row an entry names, posted below level 3: priced (31 / 85), not the entry\'s 130',
    r.statusCode === 200 && m.rate === 31 && m.equip === 85, show(r) + ' ' + J(m));
  r = await put(U.T_L3, 'xl1', await tabRow('xl1', { equip_unit_cost: '120' }), J1);
  assert('(control) a level 3 sets its machine at 120', (await money('xl1')).equip === 120, show(r));
  r = await put(U.T_L2, 'xl1', await tabRow('xl1', { equip_hours: '3', equip_unit_cost: '' }), J1);
  assert('a level 2 hours edit: 120 kept, not the entry\'s 130', (await money('xl1')).equip === 120, J(await money('xl1')));
  r = await put(U.T_L2, 'xl1', await tabRow('xl1', Object.assign({ equipment: 'Skid Steer' }, noMoney)), J1);
  assert('a level 2 machine change: the list\'s 55.5, as on any row', (await money('xl1')).equip === 55.5, J(await money('xl1')));
  r = await post(U.T_L2, J1, [ROW('xl2', { date: '2026-12-06', employee: 'Dale', job_class: 'Trucking', equipment: 'Tri-Axle 12', equip_hours: '8' })]);
  assert('a truck\'s row an entry of another job names: the list\'s 95, not that entry\'s 130', (await money('xl2')).equip === 95, J(await money('xl2')));

  console.log('\n[a truck\'s row posted while its entry\'s save lands]');
  await seed();
  let landed = null;
  hook = async (text, values) => {
    if (!landed && /\bINSERT INTO daily_tracking\b/.test(text) && values.includes('tr1')) {
      const h = hook; hook = null;
      landed = await call(H.trucking, 'PUT', { division: 'turf' }, { truckingEntries: [
        { id: 'te10', truck_type: 'Tri-Axle 12', driver: 'Dale', rate: '130', project_id: J1, tr_row_id: 'tr1', hours: '8', date: '2026-12-10' }] }, U.T_L2);
      hook = h;
    }
  };
  r = await post(U.T_L2, J1, [ROW('tr1', { employee: 'Dale', job_class: 'Trucking', equipment: 'Tri-Axle 12', equip_unit_cost: '130', equip_hours: '8' })]);
  hook = null;
  m = await money('tr1');
  assert('(control) the entry\'s save (130) landed after the row was priced, before it was stored', landed && landed.statusCode === 200, landed && show(landed));
  assert('the row: the entry\'s 130, not the list\'s 95 it was priced at', r.statusCode === 200 && m.equip === 130, show(r) + ' ' + J(m));
  await q(`UPDATE daily_tracking SET equip_unit_cost = 95 WHERE company_code = $1 AND row_id = 'tr1'`, [CO]);
  r = await put(U.T_L2, 'tr1', await tabRow('tr1', { equip_hours: '9', equip_unit_cost: '95' }), J1);
  m = await money('tr1');
  assert('a row left at 95 that its entry links at 130: a level 2 edit of it brings it to 130', r.statusCode === 200 && m.equip === 130, show(r) + ' ' + J(m));
  r = await put(U.T_L2, 'tr1', await tabRow('tr1', { equip_hours: '7', equip_unit_cost: '' }), null);
  assert('…and with no job sent: 130', r.statusCode === 200 && (await money('tr1')).equip === 130, show(r) + ' ' + J(await money('tr1')));
}

// ── A copy that lands before its source's hours edit ─────────────────────
async function testCopyRace() {
  console.log('\n[a copy that lands before its source\'s hours edit]');
  await seed();
  await post(U.T_L3, J1, [ROW('cs1', { employee: 'Ann', labor_hours: '8', rate: '60', equipment: 'Lowboy 3', equip_hours: '8', equip_unit_cost: '150' })]);
  // The level 2 tab types 9 hours on it, and copies it while that edit is on its way.
  const copy = await tabRow('cs1', Object.assign({ labor_hours: '9' }, noMoney));
  let r = await post(U.T_L2, J1, [Object.assign({}, copy, { id: 'cs2' })]);
  let m = await money('cs2');
  assert('the copy (9 hours, its source still 8): its source\'s 60 / 150, not the list\'s 31 / 140',
    r.statusCode === 200 && m.rate === 60 && m.equip === 150 && m.hours === 9, show(r) + ' ' + J(m));
  r = await put(U.T_L2, 'cs1', await tabRow('cs1', Object.assign({ labor_hours: '9' }, noMoney)), J1);
  m = await money('cs1');
  assert('…then the edit lands: the source 60 / 150 at 9 hours', r.statusCode === 200 && m.rate === 60 && m.equip === 150 && m.hours === 9, J(m));

  console.log('\n[a labour row like a machine\'s own row of the same day]');
  // The phone form's morning entry: an operator's second machine on a row of
  // its own, no labour hours, so rate 0. Then the afternoon's: 4 hours for
  // her on the same codes, the same machine on her labour row.
  await post(U.T_L2, J1, [ROW('pm1', { date: '2026-12-11', employee: 'Ann', labor_hours: 0, equipment: 'Skid Steer', equip_hours: 4 })]);
  m = await money('pm1');
  assert('(control) the machine\'s own row: rate 0, the list\'s 55.5', m.rate === 0 && m.equip === 55.5, J(m));
  r = await post(U.T_L2, J1, [ROW('pl1', { date: '2026-12-11', employee: 'Ann', labor_hours: 4, equipment: 'Skid Steer', equip_hours: 4 })]);
  m = await money('pl1');
  assert('the labour row: Ann\'s 31 from the list, not that row\'s 0', r.statusCode === 200 && m.rate === 31 && m.equip === 55.5 && m.hours === 4, show(r) + ' ' + J(m));
}

// ── A number too large for a daily entry ─────────────────────────────────
// Invented, round figures: a hidden material price of 37.50, 2.00 or 20,000.
const TOO_LARGE_TEXT = 'A number in this change is too large to store on a daily entry.';
const DB_WORDS = /numeric|overflow|precision|10\^|database/i;
/** A 400 in the plain words, and nothing of the database's. */
const plainTooLarge = r => r.statusCode === 400 && Boolean(r.body) && r.body.detail === TOO_LARGE_TEXT
  && !DB_WORDS.test(JSON.stringify(r.body));
/** A Material row as stored, written an hour ago, its price hidden below level 3. */
async function seedMaterial(id, units, unitCost, extra = {}) {
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, cost_code, sub_code,
                                       material, units_purchased, unit_cost, material_cost, labor_hours, quantity, updated_at)
           VALUES ($1, $2, $3, 'turf', '2026-12-10', 'Material', 'Materials', 'Sod', 'Test Sod', $4, $5, $6, $7, $8, NOW() - interval '1 hour')`,
    [id, extra.project === undefined ? J1 : extra.project, CO, units, unitCost, Math.round(units * unitCost * 1e4) / 1e4,
      extra.hours || 0, extra.quantity || 0]);
}
/** Everything a write could change on a row, and when it was written. */
const rowNow = async id => {
  const [r] = await q(`SELECT units_purchased::text AS units, unit_cost::text AS uc, material_cost::text AS mc, rate::text AS rate,
                              labor_hours::text AS hours, quantity::text AS qty, employee, cost_code, updated_at
                       FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, String(id)]);
  return r ? J(r) : null;
};
const countRows = async ids => (await q(`SELECT count(*)::int AS n FROM daily_tracking WHERE company_code = $1 AND row_id = ANY($2)`,
  [CO, ids.map(String)]))[0].n;

async function testTooLarge() {
  await seed();
  const statuses = [];
  const seen = r => { statuses.push(r.statusCode); return r; };

  console.log('\n[a number too large: finding a hidden unit cost from where units overflow]');
  await seedMaterial('ov1', 10, 37.5);
  let before = await rowNow('ov1');
  let a = seen(await put(U.T_L2, 'ov1', await tabRow('ov1', Object.assign({ units_purchased: '300000000' }, noMoney)), J1));
  let b = seen(await put(U.T_L2, 'ov1', await tabRow('ov1', Object.assign({ units_purchased: '200000000' }, noMoney)), J1));
  assert('level 2, the job sent: units of 300,000,000 then 200,000,000 both answer the plain 400',
    plainTooLarge(a) && plainTooLarge(b), show(a) + ' | ' + show(b));
  assert('…the two answers are the same, so neither tells where the product stops fitting', J(a.body) === J(b.body) && a.statusCode === b.statusCode,
    show(a) + ' | ' + show(b));
  assert('…the row unchanged (units, material cost, when it was written)', (await rowNow('ov1')) === before, await rowNow('ov1'));

  await seedMaterial('ov2', 10, 37.5);
  before = await rowNow('ov2');
  a = seen(await put(U.T_L2, 'ov2', await tabRow('ov2', Object.assign({ units_purchased: '300000000' }, noMoney)), null));
  b = seen(await put(U.T_L2, 'ov2', await tabRow('ov2', Object.assign({ units_purchased: '200000000' }, noMoney)), null));
  assert('level 2, no job sent (the plain update): the same plain 400 both times, the row unchanged',
    plainTooLarge(a) && plainTooLarge(b) && J(a.body) === J(b.body) && (await rowNow('ov2')) === before, show(a) + ' | ' + show(b) + ' ' + await rowNow('ov2'));

  console.log('\n[a number too large: level 2 units at the edge]');
  await seedMaterial('ov3', 10, 2);
  before = await rowNow('ov3');
  a = seen(await put(U.T_L2, 'ov3', await tabRow('ov3', Object.assign({ units_purchased: '1000000' }, noMoney)), J1));
  assert('level 2: exactly 1,000,000 units refused, plain 400, nothing written', plainTooLarge(a) && (await rowNow('ov3')) === before, show(a) + ' ' + await rowNow('ov3'));
  a = seen(await put(U.T_L2, 'ov3', await tabRow('ov3', Object.assign({ units_purchased: '999999.99995' }, noMoney)), null));
  assert('level 2: 999,999.99995 (stored as 1,000,000.0000) refused, nothing written', plainTooLarge(a) && (await rowNow('ov3')) === before, show(a) + ' ' + await rowNow('ov3'));
  a = seen(await put(U.T_L2, 'ov3', await tabRow('ov3', Object.assign({ units_purchased: '999999.9999' }, noMoney)), J1));
  let m = await money('ov3');
  assert('(guard) level 2: 999,999.9999 stored, priced by the server', a.statusCode === 200 && m.units === 999999.9999 && m.mc === 1999999.9998,
    show(a) + ' ' + J(m));

  console.log('\n[a number too large: a hidden unit cost of $10,000 or more]');
  await seedMaterial('ov4', 10, 20000);
  before = await rowNow('ov4');
  a = seen(await put(U.T_L2, 'ov4', await tabRow('ov4', Object.assign({ units_purchased: '999999' }, noMoney)), J1));
  assert('level 2: 999,999 units at a hidden 20,000 (a cost past the column): plain 400, nothing written',
    plainTooLarge(a) && (await rowNow('ov4')) === before, show(a) + ' ' + await rowNow('ov4'));

  console.log('\n[a number too large: level 3 and the payroll arm]');
  await seedMaterial('ov5', 0, 0, { hours: 8 });
  before = await rowNow('ov5');
  a = seen(await put(U.T_L3, 'ov5', await tabRow('ov5', { labor_hours: '10000000000' }), J1));
  assert('level 3: labour hours of 10,000,000,000: plain 400, nothing written', plainTooLarge(a) && (await rowNow('ov5')) === before, show(a));
  a = seen(await put(U.T_L3, 'ov5', await tabRow('ov5', { labor_hours: '-9999999999.99995' }), null));
  assert('level 3: labour hours of -9,999,999,999.99995 (Postgres rounds it past the column): plain 400, nothing written',
    plainTooLarge(a) && (await rowNow('ov5')) === before, show(a));
  a = seen(await put(U.T_L3, 'ov5', await tabRow('ov5', { labor_hours: '9999999999.9999' }), J1));
  assert('(guard) level 3: labour hours of 9,999,999,999.9999 stored', a.statusCode === 200 && (await money('ov5')).hours === 9999999999.9999, show(a));
  const [ts] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date)
                        VALUES ($1, $2, 'r15dm_t_l3', 'daily', '2026-12-10') RETURNING id`, [CO, U.T_L3.id]);
  const tsRow = `ts${ts.id}-1-0-1`;
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, rate, labor_hours, timesheet_entry_id, updated_at)
           VALUES ($3, $1, $2, 'turf', '2026-12-10', 'Ann', 29, 8, $4, NOW() - interval '1 hour')`, [J1, CO, tsRow, ts.id]);
  before = await rowNow(tsRow);
  a = seen(await put(U.T_L3, tsRow, await tabRow(tsRow, { quantity: '10000000000', cost_code: 'Grading' }), J1));
  assert('a payroll row\'s quantity of 10,000,000,000 (level 3): plain 400, nothing written', plainTooLarge(a) && (await rowNow(tsRow)) === before, show(a));
  a = seen(await put(U.T_L3, tsRow, await tabRow(tsRow, { quantity: '12', cost_code: 'Grading' }), J1));
  assert('(guard) its quantity of 12: the partial update, as before', a.statusCode === 200 && a.body.partial === true
    && JSON.parse(await rowNow(tsRow)).qty === '12.0000', show(a));

  console.log('\n[a number too large: a POST across its batches]');
  for (const bad of ['10000000000', '-9999999999.99995']) {
    const ids = Array.from({ length: 60 }, (_, i) => `bt${bad.length}-${i + 1}`);
    const rows = ids.map((id, i) => ROW(id, { quantity: i === 54 ? bad : String(i + 1) }));
    a = seen(await post(U.T_L3, J1, rows));
    assert(`level 3, 60 rows, the 55th with a quantity of ${bad}: plain 400, none of the 60 stored`,
      plainTooLarge(a) && (await countRows(ids)) === 0, show(a) + ' stored ' + (await countRows(ids)));
  }

  console.log('\n[a number too large: new rows below level 3]');
  a = seen(await post(U.T_L2, J1, [ROW('nw1', { material: 'Test Sod', units_purchased: '5' }), ROW('nw2', { material: 'Test Sod', units_purchased: '2000000' })]));
  assert('level 2 posts two new rows, one of 2,000,000 units: plain 400, neither stored', plainTooLarge(a) && (await countRows(['nw1', 'nw2'])) === 0,
    show(a) + ' stored ' + (await countRows(['nw1', 'nw2'])));
  a = seen(await put(U.T_L2, 'nw3', ROW('nw3', { material: 'Test Sod', units_purchased: '2000000' }), J1));
  b = seen(await post(U.T_L2, J1, [ROW('nw3', { material: 'Test Sod', units_purchased: '2000000' })]));
  assert('level 2: a new row of 2,000,000 units by PUT, then by POST: plain 400 both, nothing stored',
    plainTooLarge(a) && plainTooLarge(b) && (await countRows(['nw3'])) === 0, show(a) + ' | ' + show(b));
  a = seen(await put(U.T_L3, 'nw4', ROW('nw4', { material: 'Test Sod', units_purchased: '2000000' }), J1));
  b = seen(await post(U.T_L3, J1, [ROW('nw5', { material: 'Test Sod', units_purchased: '2000000' })]));
  assert('(guard) level 3: the same by PUT and by POST, both stored', a.statusCode === 200 && b.statusCode === 200
    && (await money('nw4')).units === 2000000 && (await money('nw5')).units === 2000000, show(a) + ' | ' + show(b));

  console.log('\n[a number too large: a resend of the stored units]');
  await seedMaterial('ov10', 10, 2);
  a = seen(await put(U.T_L3, 'ov10', await tabRow('ov10', { units_purchased: '-2000000', material_cost: '-4000000' }), J1));
  assert('(control) level 3 stores -2,000,000 units', a.statusCode === 200 && (await money('ov10')).units === -2000000, show(a));
  before = await rowNow('ov10');
  a = seen(await put(U.T_L2, 'ov10', await tabRow('ov10', Object.assign({ units_purchased: '-2000000.00005', labor_hours: '3' }, noMoney)), J1));
  assert('level 2 resends it as -2000000.00005 (stored as -2,000,000.0001, a change): plain 400, nothing written',
    plainTooLarge(a) && (await rowNow('ov10')) === before, show(a) + ' ' + await rowNow('ov10'));
  a = seen(await put(U.T_L2, 'ov10', await tabRow('ov10', Object.assign({ units_purchased: '-2000000.00004', labor_hours: '3' }, noMoney)), J1));
  m = await money('ov10');
  assert('(guard) …as -2000000.00004 (stored as -2,000,000.0000, no change): 200, the hours stored, the units and price kept',
    a.statusCode === 200 && m.hours === 3 && m.units === -2000000 && m.mc === -4000000, show(a) + ' ' + J(m));

  console.log('\n[a number too large: ordinary saves and the refusals there were]');
  await seedMaterial('ov11', 10, 37.5);
  a = seen(await put(U.T_L2, 'ov11', await tabRow('ov11', Object.assign({ units_purchased: '999999' }, noMoney)), J1));
  m = await money('ov11');
  assert('(guard) level 2: 999,999 units stored, the server prices it at 37,499,962.50', a.statusCode === 200 && m.units === 999999 && m.mc === 37499962.5,
    show(a) + ' ' + J(m));
  await seedMaterial('ov12', 10, 37.5);
  a = seen(await put(U.T_L3, 'ov12', await tabRow('ov12', { units_purchased: '2000000', material_cost: '75000000' }), J1));
  b = seen(await put(U.T_L2, 'ov12', await tabRow('ov12', Object.assign({ labor_hours: '4' }, noMoney)), J1));
  m = await money('ov12');
  assert('(guard) level 3 sets 2,000,000 units, then level 2 sends the row back with hours changed: 200, the hours stored, the price kept',
    a.statusCode === 200 && b.statusCode === 200 && m.hours === 4 && m.units === 2000000 && m.mc === 75000000, show(a) + ' | ' + show(b) + ' ' + J(m));
  b = seen(await put(U.T_L2, 'ov12', await tabRow('ov12', Object.assign({ labor_hours: '5' }, noMoney)), null));
  assert('(guard) …and with no job sent: 200, the hours stored', b.statusCode === 200 && (await money('ov12')).hours === 5, show(b));
  await seedMaterial('ov13', 10, 2);
  a = seen(await put(U.T_L3, 'ov13', await tabRow('ov13', { units_purchased: '1000000' }), J1));
  assert('(guard) level 3: 1,000,000 units stored', a.statusCode === 200 && (await money('ov13')).units === 1000000, show(a));
  a = seen(await put(U.T_L3, 'rp1', ROW('rp1', { material: 'Test Sod', units_purchased: '2000000' }), J1));
  before = await rowNow('rp1');
  b = seen(await post(U.T_L2, J1, [ROW('rp1', { material: 'Test Sod', units_purchased: '2000000' })]));
  assert('(guard) a row level 3 stored with 2,000,000 units, posted again by level 2 (a replay): 200, the row unchanged',
    a.statusCode === 200 && b.statusCode === 200 && (await rowNow('rp1')) === before, show(a) + ' | ' + show(b));
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, deleted_by, via)
           VALUES ($1, 'daily_row', 'turf', 'tb1', 'turf', 'deleted', 'r15dm_t_l3', 'daily-delete')`, [CO]);
  a = seen(await put(U.T_L2, 'tb1', ROW('tb1', { material: 'Test Sod', units_purchased: '2000000' }), J1));
  const rejects = await q(`SELECT count(*)::int AS n FROM record_tombstone_rejects WHERE company_code = $1 AND record_id = 'tb1'`, [CO]);
  assert('(guard) level 2 sends 2,000,000 units for a row deleted since: 409 removed, as before, what it sent kept in the reject log',
    a.statusCode === 409 && a.body.removed === true && rejects[0].n === 1 && (await countRows(['tb1'])) === 0, show(a) + ' rejects ' + J(rejects));
  assert('(guard) the only 409 here is that deleted row\'s', statuses.filter(c => c === 409).length === 1, J(statuses));
  assert('(guard) no answer here is a 500', !statuses.some(c => c === 500 || c === 'threw'), J(statuses));
}

// ── A number too large: the hold weighed in the write, and its edges ────
async function testTooLargeWrite() {
  await seed();
  let before;
  const plainSame = (a, b) => plainTooLarge(a) && plainTooLarge(b) && J(a.body) === J(b.body);

  console.log('\n[a number too large: a change landing between a level 2 save\'s reads and its write]');
  // The level 2's own second save (B: units 1, priced) lands just before its
  // first (A: the stored 2,000,000 sent back, hours 6) writes. A must not
  // re-price the row from 2,000,000 x the hidden unit cost: the answer would
  // say whether that product fits, so give the price away.
  const raced = {};
  for (const [uc, job] of [[4000, J1], [6000, J1], [4000, null], [6000, null]]) {
    const id = `rc${uc}${job ? 'j' : 'n'}`;
    await seedMaterial(id, 10, uc);
    await q(`UPDATE daily_tracking SET units_purchased = 2000000, material_cost = 1000 WHERE company_code = $1 AND row_id = $2`, [CO, id]);
    const sentBack = await tabRow(id, Object.assign({ labor_hours: '6' }, noMoney));
    hook = async text => {
      if (/ON CONFLICT \(row_id\) DO UPDATE SET/.test(text) || /UPDATE daily_tracking SET\s+date\s+=/.test(text)) {
        hook = null;
        await q(`UPDATE daily_tracking SET units_purchased = 1, material_cost = $3, updated_at = NOW() WHERE company_code = $1 AND row_id = $2`, [CO, id, uc]);
      }
    };
    raced[id] = await put(U.T_L2, id, sentBack, job);
    hook = null;
    const m = await money(id);
    assert(`hidden unit cost ${uc}, ${job ? 'the job sent' : 'no job sent'}: the plain 400, the other save's 1 unit kept, the hours not written`,
      plainTooLarge(raced[id]) && m.units === 1 && m.mc === uc && m.hours === 0, show(raced[id]) + ' ' + J(m));
  }
  assert('…the answer is the same at a hidden 4,000 and at 6,000, so it says nothing of the price',
    plainSame(raced.rc4000j, raced.rc6000j) && plainSame(raced.rc4000n, raced.rc6000n), Object.values(raced).map(show).join(' | '));
  {
    // A level 3 sets 5 units in the same moment as a level 2's stale resend of 2,000,000.
    await seedMaterial('rc3', 10, 37.5);
    await q(`UPDATE daily_tracking SET units_purchased = 2000000, material_cost = 75000000 WHERE company_code = $1 AND row_id = 'rc3'`, [CO]);
    const stale = await tabRow('rc3', Object.assign({ labor_hours: '2' }, noMoney));
    hook = async text => {
      if (/ON CONFLICT \(row_id\) DO UPDATE SET/.test(text)) {
        hook = null;
        await q(`UPDATE daily_tracking SET units_purchased = 5, material_cost = 187.5, updated_at = NOW() WHERE company_code = $1 AND row_id = 'rc3'`, [CO]);
      }
    };
    const r = await put(U.T_L2, 'rc3', stale, J1);
    hook = null;
    const m = await money('rc3');
    assert('a level 3\'s 5 units landing as a level 2 sends back the 2,000,000 it read: the plain 400, the level 3\'s 5 units and 187.50 kept',
      plainTooLarge(r) && m.units === 5 && m.mc === 187.5, show(r) + ' ' + J(m));
  }
  {
    // (guard) The same resend with nothing in between: stored, the price kept.
    await seedMaterial('rc4', 10, 37.5);
    await q(`UPDATE daily_tracking SET units_purchased = 2000000, material_cost = 75000000 WHERE company_code = $1 AND row_id = 'rc4'`, [CO]);
    const r = await put(U.T_L2, 'rc4', await tabRow('rc4', Object.assign({ labor_hours: '2' }, noMoney)), J1);
    const m = await money('rc4');
    assert('(guard) with nothing in between: 200, the hours stored, 2,000,000 units and 75,000,000 kept',
      r.statusCode === 200 && m.hours === 2 && m.units === 2000000 && m.mc === 75000000, show(r) + ' ' + J(m));
  }

  console.log('\n[a number too large: a row deleted between a level 2 save\'s first read and its write]');
  // dl5 and dl6: at a hidden unit cost of 6,000, where 2,000,000 units would
  // not fit once priced: the same 409, so a delete racing the save tells
  // nothing of the price either.
  for (const [id, change, job, uc] of [['dl1', true, J1, 2], ['dl2', false, J1, 2], ['dl3', true, null, 2], ['dl4', false, null, 2],
    ['dl5', true, J1, 6000], ['dl6', true, null, 6000]]) {
    await seedMaterial(id, change ? 10 : 2000000, uc);
    const sent = await tabRow(id, Object.assign(change ? { units_purchased: '2000000' } : { labor_hours: '3' }, noMoney));
    let armed = false;
    hook = async text => {
      if (armed) {
        hook = null;
        await q(`DELETE FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, id]);
        await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, deleted_by, via)
                 VALUES ($1, 'daily_row', 'turf', $2, 'turf', 'deleted', 'r15dm_t_l3', 'daily-delete')`, [CO, id]);
      } else if (/SELECT timesheet_entry_id, po_num FROM daily_tracking/.test(text)) armed = true;
    };
    const r = await put(U.T_L2, id, sent, job);
    hook = null;
    const rejects = await q(`SELECT count(*)::int AS n FROM record_tombstone_rejects WHERE company_code = $1 AND record_id = $2`, [CO, id]);
    assert(`${change ? 'units changed to 2,000,000' : 'the stored 2,000,000 units sent back, hours 3'}, ${job ? 'the job sent' : 'no job sent'}`
      + `${uc === 2 ? '' : `, hidden unit cost ${uc}`}: `
      + '409 removed, as for any row deleted meanwhile, what it sent kept in the reject log, the row not put back',
      r.statusCode === 409 && r.body && r.body.removed === true && rejects[0].n === 1 && (await countRows([id])) === 0,
      show(r) + ' rejects ' + J(rejects));
  }

  console.log('\n[a number too large: rows a job\'s record still carries, moved in below level 3]');
  const J4 = 'dmjob4carry';
  const carried = (id, units, mc) => ({ id, date: '2026-12-09', field_type: 'Material', cost_code: 'Materials', sub_code: 'Sod',
    material: 'Test Sod', units_purchased: units, unit_cost: '2', material_cost: mc, labor_hours: '', quantity: '' });
  await putKey('fct_project_' + J4, { id: J4, 'project-name': 'Carry Job', prevailing_wage: false,
    dailyRows: [carried('cb1', '5', '10'), carried('cb2', '2000000', '4000000'), carried('cb3', '2000000', '4000000'), carried('cb4', '2000000', '4000000')] });
  // As the page sends them below level 3 (_drOut): no money, costFree.
  const asSent = (id, units) => ROW(id, { date: '2026-12-09', field_type: 'Material', cost_code: 'Materials', sub_code: 'Sod',
    material: 'Test Sod', units_purchased: units, rate: undefined, equip_unit_cost: undefined, unit_cost: undefined, material_cost: undefined, costFree: true });
  let r = await post(U.T_L2, J4, [asSent('cb1', '5'), asSent('cb2', '2000000')]);
  let m = await money('cb2');
  assert('level 2 moves in the record\'s rows, one of 2,000,000 units: 200, both stored, that one\'s money the record\'s (2.00, 4,000,000)',
    r.statusCode === 200 && r.body.inserted === 2 && (await countRows(['cb1', 'cb2'])) === 2 && m && m.units === 2000000 && m.uc === 2 && m.mc === 4000000,
    show(r) + ' ' + J(m));
  r = await post(U.T_L2, J4, [asSent('cb3', '3000000')]);
  assert('…a carried row sent with other units (3,000,000, not the record\'s): the plain 400, not stored',
    plainTooLarge(r) && (await countRows(['cb3'])) === 0, show(r));
  r = await put(U.T_L2, 'cb4', asSent('cb4', '2000000'), J4);
  m = await money('cb4');
  assert('…a carried row edited before its move (a PUT, the record\'s 2,000,000 units): 200, stored with the record\'s money',
    r.statusCode === 200 && m && m.units === 2000000 && m.mc === 4000000, show(r) + ' ' + J(m));
  r = await put(U.T_L2, 'cb3', asSent('cb3', '3000000'), J4);
  assert('…the same with other units (3,000,000): the plain 400, not stored', plainTooLarge(r) && (await countRows(['cb3'])) === 0, show(r));

  console.log('\n[a number too large: a row id another company stores]');
  await q(`DELETE FROM daily_tracking WHERE row_id = 'xco1'`);
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, units_purchased) VALUES ('xco1', 'zz', $1, 'turf', '2026-12-10', 7)`, [OTHER_CO]);
  r = await post(U.T_L2, J1, [ROW('xco1', { material: 'Test Sod', units_purchased: '2000000' }), ROW('xgood1', { material: 'Test Sod', units_purchased: '5' })]);
  const [other] = await q(`SELECT company_code, units_purchased::float8 AS u FROM daily_tracking WHERE row_id = 'xco1'`);
  assert('level 2 posts a row whose id another company stores (2,000,000 units) beside a good row: 200 as before, the good row stored, the other company\'s row untouched',
    r.statusCode === 200 && (await countRows(['xgood1'])) === 1 && other && other.company_code === OTHER_CO && other.u === 7, show(r) + ' ' + J(other));
  await q(`DELETE FROM daily_tracking WHERE row_id = 'xco1'`);

  console.log('\n[a number too large: every column, across a POST\'s batches]');
  const keys = ['rate', 'labor_hours', 'equip_unit_cost', 'equip_hours', 'units_purchased', 'unit_cost', 'material_cost', 'quantity',
    'equip_total_override', 'total_cost', 'num_laborers'];
  const leaked = [];
  for (const k of keys) {
    const ids = Array.from({ length: 60 }, (_, i) => `col-${k}-${i + 1}`);
    const rows = ids.map((id, i) => ROW(id, i === 54 ? { [k]: '10000000000' } : {}));
    const a = await post(U.T_L3, J1, rows);
    const n = await countRows(ids);
    if (!plainTooLarge(a) || n !== 0) leaked.push(`${k}: ${show(a)} stored ${n}`);
  }
  assert(`level 3, 60 rows, the 55th with 10,000,000,000 in each of the ${keys.length} number columns in turn: the plain 400, none stored`,
    leaked.length === 0, leaked.join(' | '));

  console.log('\n[a number too large: another failure keeps its own answer]');
  await seedMaterial('ot1', 10, 2);
  before = await rowNow('ot1');
  const long = 'x'.repeat(300);
  const others = [
    ['the job sent', await put(U.T_L3, 'ot1', await tabRow('ot1', { employee: long }), J1)],
    ['no job sent', await put(U.T_L3, 'ot1', await tabRow('ot1', { employee: long }), null)],
    ['a new row by POST', await post(U.T_L3, J1, [ROW('ot2', { employee: long })])],
  ];
  const [tsE] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date)
                         VALUES ($1, $2, 'r15dm_t_l3', 'daily', '2026-12-10') RETURNING id`, [CO, U.T_L3.id]);
  const tsOt = `ts${tsE.id}-1-0-1`;
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, rate, labor_hours, timesheet_entry_id, updated_at)
           VALUES ($1, $2, $3, 'turf', '2026-12-10', 'Ann', 29, 8, $4, NOW())`, [tsOt, J1, CO, tsE.id]);
  others.push(['the payroll arm', await put(U.T_L3, tsOt, await tabRow(tsOt, { cost_code: long }), J1)]);
  assert('a text past its column (an employee, a code of 300 letters) is not answered as a number too large: the PUT with and without a job, POST, the payroll arm',
    others.every(([, x]) => !(x.body && x.body.detail === TOO_LARGE_TEXT)) && (await rowNow('ot1')) === before && (await countRows(['ot2'])) === 0,
    others.map(([w, x]) => w + ': ' + show(x)).join(' | '));

  console.log('\n[a number too large: the hold is the request\'s division\'s]');
  r = await put(U.T_L3_P_L2, 'dv1', ROW('dv1', { material: 'Test Sod', units_purchased: '2000000' }), 'pj1', 'paving');
  let r2 = await post(U.T_L3_P_L2, 'pj1', [ROW('dv2', { material: 'Test Sod', units_purchased: '2000000' })], 'paving');
  assert('level 3 in Turf, level 2 in Paving: a new Paving row of 2,000,000 units by PUT and by POST, the plain 400, not stored',
    plainTooLarge(r) && plainTooLarge(r2) && (await countRows(['dv1', 'dv2'])) === 0, show(r) + ' | ' + show(r2));
  r = await put(U.T_L3_P_L2, 'dv3', ROW('dv3', { material: 'Test Sod', units_purchased: '2000000' }), J1, 'turf');
  r2 = await post(U.T_L3_P_L2, J1, [ROW('dv4', { material: 'Test Sod', units_purchased: '2000000' })], 'turf');
  assert('(guard) …the same login in Turf: both stored', r.statusCode === 200 && r2.statusCode === 200 && (await countRows(['dv3', 'dv4'])) === 2,
    show(r) + ' | ' + show(r2));

  console.log('\n[a number too large: units read as the write reads them]');
  await seedMaterial('jx1', 10, 37.5);
  before = await rowNow('jx1');
  r = await put(U.T_L2, 'jx1', await tabRow('jx1', Object.assign({ units_purchased: '2000000x' }, noMoney)), J1);
  r2 = await put(U.T_L2, 'jx2', ROW('jx2', { material: 'Test Sod', units_purchased: '2000000 units' }), J1);
  const r3 = await post(U.T_L2, J1, [ROW('jx3', { material: 'Test Sod', units_purchased: '2000000x' })]);
  assert('level 2: units of "2000000x" (stored as 2,000,000) on a stored row, a new row by PUT and by POST: the plain 400 each, nothing written',
    plainTooLarge(r) && plainTooLarge(r2) && plainTooLarge(r3) && (await rowNow('jx1')) === before && (await countRows(['jx2', 'jx3'])) === 0,
    [r, r2, r3].map(show).join(' | '));

  console.log('\n[a number too large: the refusals there were come first]');
  r = await call(H.rows, 'PUT', { division: 'turf', id: 'op1' }, { row: ROW('op1', { material: 'Test Sod', units_purchased: '2000000' }), projectId: 'dmnorecord' },
    U.T_L2, '4');
  assert('an out-of-date page (build 4) adds a row of 2,000,000 units to a job with no record: its 404 (reload), as before',
    r.statusCode === 404 && !plainTooLarge(r) && (await countRows(['op1'])) === 0, show(r));
  r = await put(U.T_L2, 'ts999999-1-0-1', ROW('ts999999-1-0-1', { material: 'Test Sod', units_purchased: '2000000' }), J1);
  assert('a payroll row un-approved since, sent with 2,000,000 units: payroll\'s 409 (removed), as before',
    r.statusCode === 409 && r.body && r.body.removed === true && !plainTooLarge(r) && (await countRows(['ts999999-1-0-1'])) === 0, show(r));
}

// ── The SQL tests of a haul and of travel ────────────────────────────────
async function testSqlTests() {
  console.log('\n[the SQL tests of a haul and of travel agree with the pages\']');
  const M = require(path.join(ROOT, 'api/lib/daily-money.js'));
  const HAUL = /^haul\s*[—–-]\s/i;
  const fieldTypes = ['', 'Labor', 'Haul — On Site', 'Haul – To/From Site', 'haul - x', '  Haul — On Site  ', 'Haul —', 'Haul — ',
    'Haul Off', 'Hauling', 'HAUL-x', 'Haul -  y', 'xHaul — y'];
  const subCodes = ['', 'travel', 'Travel', ' TRAVEL ', 'Travel Time', 'travels', 'Lay'];
  const bad = [];
  for (const v of fieldTypes) {
    const [{ m }] = await q(`SELECT COALESCE($1::text, '') ~* $2::text AS m`, [v, M.SQL_HAUL_RE]);
    if (m !== HAUL.test(v.trim())) bad.push(`field type ${J(v)}: SQL ${m}`);
  }
  for (const v of subCodes) {
    const [{ m }] = await q(`SELECT COALESCE($1::text, '') ~* $2::text AS m`, [v, M.SQL_TRAVEL_RE]);
    if (m !== (v.trim().toLowerCase() === 'travel')) bad.push(`sub code ${J(v)}: SQL ${m}`);
  }
  assert(`each of ${fieldTypes.length + subCodes.length} strings is a haul / travel in SQL as on the page`, bad.length === 0, bad.join(' | '));
}

(async () => {
  try {
    await setup();
    await testDesktop();
    await testPlainUpdate();
    await testStale();
    await testNewRows();
    await testLevel3();
    await testTruckRow();
    await testDivisions();
    await testCarriedRows();
    await testNameAlone();
    await testLinks();
    await testCopyRace();
    await testSqlTests();
    await testTooLarge();
    await testTooLargeWrite();
  } catch (err) {
    failed++;
    console.error('  ✗ crashed:', err && err.stack || err);
  } finally {
    hook = null;
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
