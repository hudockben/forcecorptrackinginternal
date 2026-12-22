#!/usr/bin/env node
'use strict';
/**
 * The sales level is not sent trucking or Daily Tracking money (R5), against
 * a real Postgres: the real api/trucking.js, api/daily-rows.js and
 * api/data/[key].js, real sign-in tokens, the real requireAuth reading each
 * users row.
 *
 *   GET /api/trucking               sales: entries without `rate` (nor the
 *                                   server's `rate_was`), `moneyHidden: true`,
 *                                   from the stored list and from the table
 *                                   when no list is stored; level 1 and up:
 *                                   the rates, as before (level 1/2 see
 *                                   trucking money)
 *   GET /api/daily-rows             sales: every row without its money keys
 *   GET /api/daily-rows?trucking=1  (rate, equip_unit_cost, unit_cost,
 *                                   material_cost, equip_total_override,
 *                                   total_cost), `moneyHidden: true`, the
 *                                   rest of each row as before; level 3 and
 *                                   up: as before (level 1 and 2 are sent no
 *                                   daily money either since S11, and keep a
 *                                   payroll haul's truck price and total:
 *                                   scripts/test-daily-redaction-sql.js)
 *   GET /api/data/fct_trucking      the old single trucking list, single and
 *   GET /api/data/_batch            through _batch: without `rate` to a
 *                                   caller who is sales in Turf or in
 *                                   Trucking; with it to anyone else
 *   every one of them               Cache-Control: private, no-store, for
 *                                   every caller
 *   per division                    sales in Turf and level 1 in Paving: the
 *                                   Paving answers carry money; a sales login
 *                                   with no role in a division is refused
 *                                   there before its level is read
 *   saved back                      what sales reads, saved back (an hours
 *                                   edit), leaves the stored rates and the
 *                                   linked row's money as they were
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-sales-money-reads-sql.js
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'sales-money-reads-test-secret';

const CO = 'R15SALESRD';
const pool = new Pool({ connectionString: URL, max: 10 });

const origLoad = Module._load;
const ROOT = path.resolve(__dirname, '..');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      let text = '';
      strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      return (await pool.query(text, values)).rows;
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
  trucking: require(path.join(ROOT, 'api/trucking.js')),
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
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
// roles: a division_roles map, null for a platform admin, or { legacy: role }
// for an account with no map (its level everywhere is users.role, which is
// never 'sales': a sales grant lives only in the map, auth-schema.sql).
const PEOPLE = {
  T_SALES: { turf: 'sales' }, T_L1: { turf: 'level1' }, T_L2: { turf: 'level2' }, T_L3: { turf: 'level3' },
  T_ADMIN: { turf: 'admin' }, PLAT: null,
  P_SALES: { paving: 'sales' }, P_L1: { paving: 'level1' },
  // Sales in Turf, level 1 in Paving: each division answers by its own level.
  MIXED: { turf: 'sales', paving: 'level1' },
  K_L1: { kiewit: 'level1' },
  // The old single trucking list is read under the Trucking grant.
  TS_TRK_L2: { turf: 'sales', trucking: 'level2' },
  TRK_L1: { trucking: 'level1' },
  // Sales in Paving, level 1 in Trucking, no Turf role: not sales for Turf's old list.
  PS_TRK_L1: { paving: 'sales', trucking: 'level1' },
  LEGACY_L2: { legacy: 'level2' },
};
const U = {};
async function teardown() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM trucking_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sales Money Reads Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio', 'trucking']]);
  for (const [name, spec] of Object.entries(PEOPLE)) {
    const plat = spec === null, legacy = Boolean(spec && spec.legacy);
    const roles = plat || legacy ? null : spec;
    const role = plat ? 'admin' : legacy ? spec.legacy : 'level1';
    const username = ('r15srd_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, role, plat, roles ? JSON.stringify(roles) : null]);
    U[name] = { id: row.id, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}

// ── Stored values ────────────────────────────────────────────────────────
const put = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const read = async key => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const E = (id, extra) => Object.assign({ id, tr_number: 'TR-' + id, driver: 'Dale', truck_type: 'Dump Truck 7', project_id: '',
  date: '2026-12-10', material_hauled: 'Stone', loads: '3', rate: '100', hours: '8', status: 'pending', notes: '',
  cost_code: '', sub_code: '' }, extra || {});
const JOB = 'srdjob', PJOB = 'srdpave';
const TURF_TRUCKING = () => [
  E('t1', { project_id: JOB, tr_row_id: 'link1' }),
  E('t2', { truck_type: 'Tri-Axle 12', rate: '95', rate_was: '100' }),     // filled from the list by the server (S2)
];
const MONEY = ['rate', 'equip_unit_cost', 'unit_cost', 'material_cost', 'equip_total_override', 'total_cost'];
const NOT_MONEY = ['id', '_projectId', 'date', 'field_type', 'employee', 'cost_code', 'sub_code', 'job_class',
  'labor_hours', 'equipment', 'equip_hours', 'material', 'supplier', 'po_num', 'units_purchased', 'quantity'];

async function seed() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM trucking_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await put('fct_project_' + JOB, { id: JOB, 'project-name': 'Sold Job', status: 'In Progress' });
  await put('fct_paving_project_' + PJOB, { id: PJOB, 'project-name': 'Paving Job', status: 'In Progress' });
  await put('fct_trucking:turf', TURF_TRUCKING());
  // Paving keeps no list: its entries are read from the table.
  await q(`INSERT INTO trucking_entries (id, company_code, division, tr_number, driver, truck_type, project_id, date, loads, rate, hours, status)
           VALUES ('p1', $1, 'paving', 'TR-p1', 'Pat', 'Tri-Axle 40', $2, '2026-12-11', 2, 101, 6, 'pending')`, [CO, PJOB]);
  // Turf's entries from before each division kept its own list.
  await put('fct_trucking', [E('o1', { rate: '77' }), E('o2', { rate: '66', truck_type: 'Lowboy 3' })]);
  const row = (rowId, projectId, division, cols) => {
    const c = Object.assign({ date: '2026-12-10', field_type: 'Labor', employee: 'Ann', job_class: 'Laborer', cost_code: '01',
      sub_code: '100', rate: 31, labor_hours: 8, equipment: null, equip_unit_cost: 0, equip_hours: 0, material: null, supplier: null,
      po_num: null, units_purchased: 0, unit_cost: 0, material_cost: 0, quantity: 0, equip_total_override: null,
      total_cost_override: null, num_laborers: null }, cols || {});
    return q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, job_class, cost_code,
                sub_code, rate, labor_hours, equipment, equip_unit_cost, equip_hours, material, supplier, po_num, units_purchased,
                unit_cost, material_cost, quantity, equip_total_override, total_cost_override, num_laborers)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)`,
      [rowId, projectId, CO, division, c.date, c.field_type, c.employee, c.job_class, c.cost_code, c.sub_code, c.rate, c.labor_hours,
       c.equipment, c.equip_unit_cost, c.equip_hours, c.material, c.supplier, c.po_num, c.units_purchased, c.unit_cost, c.material_cost,
       c.quantity, c.equip_total_override, c.total_cost_override, c.num_laborers]);
  };
  await row('lab1', JOB, 'turf');
  await row('eq1', JOB, 'turf', { employee: 'Ann', rate: 31, labor_hours: 4, equipment: 'Excavator 320', equip_unit_cost: 85, equip_hours: 4 });
  await row('po1', JOB, 'turf', { field_type: 'Material', employee: '', rate: 0, labor_hours: 0, material: 'Stone', supplier: 'Quarry Co',
    po_num: 'PO-0007', units_purchased: 20, unit_cost: 16, material_cost: 320 });
  await row('imp1', JOB, 'turf', { equipment: 'Roller', equip_unit_cost: 50, equip_hours: 2, equip_total_override: 120, total_cost_override: 400, num_laborers: 3 });
  await row('link1', JOB, 'turf', { field_type: 'Trucking', employee: 'Dale', job_class: 'Trucking', rate: 0, labor_hours: 0,
    equipment: 'Dump Truck 7', equip_unit_cost: 100, equip_hours: 8, material: 'Stone', quantity: 3 });
  // A payroll haul (a timesheet's row): what the Trucking tab lists from ?trucking=1.
  await row('ts9001-1-0-1', JOB, 'turf', { field_type: 'Trucking', employee: 'Dale', job_class: 'Trucking', rate: 30, labor_hours: 8,
    equipment: 'Tri-Axle 12', equip_unit_cost: 95, equip_hours: 8, equip_total_override: 760 });
  await row('pv1', PJOB, 'paving', { employee: 'Pat', rate: 40, equipment: 'Paver 2', equip_unit_cost: 150, equip_hours: 6 });
  await row('ts9002-1-0-1', PJOB, 'paving', { field_type: 'Trucking', employee: 'Pat', job_class: 'Trucking', rate: 35, labor_hours: 6,
    equipment: 'Tri-Axle 40', equip_unit_cost: 101, equip_hours: 6, equip_total_override: 606 });
}

// ── Reads ────────────────────────────────────────────────────────────────
const trucking = (user, division) => call(H.trucking, 'GET', { division }, undefined, user);
const daily = (user, division, extra) => call(H.rows, 'GET', Object.assign({ division }, extra || {}), undefined, user);
const dataGet = (user, key) => call(H.data, 'GET', { key }, undefined, user);
const batch = (user, keys) => call(H.data, 'GET', { key: '_batch', keys }, undefined, user);

const NO_STORE = r => /no-store/.test(String(r.headers['cache-control'] || '')) && /private/.test(String(r.headers['cache-control'] || ''));
const anyKey = (list, keys) => (list || []).some(x => x && keys.some(k => Object.prototype.hasOwnProperty.call(x, k)));
const byId = list => Object.fromEntries((list || []).map(x => [x.id, x]));
// A stored number as the handlers send it (a NUMERIC column comes back '8.0000').
const n = v => parseFloat(v);

async function testTrucking() {
  console.log('\n[GET /api/trucking: no rate to sales]');
  await seed();
  let r = await trucking(U.T_SALES, 'turf');
  assert('turf sales: 200, both entries', r.statusCode === 200 && r.body.truckingEntries.length === 2, show(r));
  assert('…no entry carries `rate` or `rate_was`', !anyKey(r.body.truckingEntries, ['rate', 'rate_was']), show(r));
  assert('…the answer says moneyHidden', r.body.moneyHidden === true, show(r));
  const t1 = byId(r.body.truckingEntries).t1 || {};
  assert('…the rest of each entry as stored (driver, truck, job, loads, hours, link)',
    t1.driver === 'Dale' && t1.truck_type === 'Dump Truck 7' && t1.project_id === JOB && t1.loads === '3' && t1.hours === '8' && t1.tr_row_id === 'link1', JSON.stringify(t1));
  assert('…Cache-Control: private, no-store', NO_STORE(r), JSON.stringify(r.headers));
  assert('…the stored list still holds its rates', (await read('fct_trucking:turf')).map(e => e.rate).join(',') === '100,95');

  r = await trucking(U.P_SALES, 'paving');
  assert('paving sales, no list stored (read from the table): no rate, moneyHidden',
    r.statusCode === 200 && r.body.truckingEntries.length === 1 && !anyKey(r.body.truckingEntries, ['rate', 'rate_was']) && r.body.moneyHidden === true
    && n(r.body.truckingEntries[0].hours) === 6 && r.body.truckingEntries[0].truck_type === 'Tri-Axle 40', show(r));
  assert('…no-store', NO_STORE(r), JSON.stringify(r.headers));


  console.log('\n[GET /api/trucking: level 1 and up see the rates (trucking money), as before]');
  for (const who of ['T_L1', 'T_L2', 'T_L3', 'T_ADMIN', 'PLAT', 'LEGACY_L2']) {
    r = await trucking(U[who], 'turf');
    const m = byId(r.body && r.body.truckingEntries);
    assert(`${who}: 100 and 95 (t2's rate_was as stored), no moneyHidden, no-store`,
      r.statusCode === 200 && m.t1 && m.t1.rate === '100' && m.t2.rate === '95' && m.t2.rate_was === '100' && !('moneyHidden' in r.body) && NO_STORE(r), show(r));
  }
  r = await trucking(U.P_L1, 'paving');
  assert('paving level 1, from the table: 101', r.statusCode === 200 && n(r.body.truckingEntries[0].rate) === 101 && !('moneyHidden' in r.body), show(r));

  console.log('\n[GET /api/trucking: each division by its own level]');
  r = await trucking(U.MIXED, 'turf');
  assert('sales in Turf, level 1 in Paving — Turf: no rate', r.statusCode === 200 && !anyKey(r.body.truckingEntries, ['rate']), show(r));
  r = await trucking(U.MIXED, 'paving');
  assert('…Paving: the rate 101', r.statusCode === 200 && n(r.body.truckingEntries[0].rate) === 101 && !('moneyHidden' in r.body), show(r));
  r = await trucking(U.T_SALES, 'paving');
  assert('a Turf sales login with no role in Paving: refused there (403) before its level is read', r.statusCode === 403 && !(r.body && r.body.truckingEntries), show(r));
}

async function testDailyRows() {
  console.log('\n[GET /api/daily-rows: no money to sales]');
  await seed();
  const shapes = [
    ['the division', {}],
    ['a job', { projectId: JOB }],
    ['a job since a day', { projectId: JOB, since: '2026-12-01' }],
    ['since a day', { since: '2026-12-01' }],
  ];
  for (const [label, extra] of shapes) {
    const r = await daily(U.T_SALES, 'turf', extra);
    const rows = (r.body && r.body.rows) || [];
    assert(`sales, ${label}: 200, the six rows, no money key on any, moneyHidden, no-store`,
      r.statusCode === 200 && rows.length === 6 && !anyKey(rows, MONEY) && r.body.moneyHidden === true && NO_STORE(r), show(r));
  }
  let r = await daily(U.T_SALES, 'turf', { projectId: JOB });
  let m = byId(r.body.rows);
  // Nor who worked: the employee, job class, hours, machine and crew size
  // (money-redact.js DAILY_PEOPLE_KEYS; scripts/test-hidden-records-sql.js).
  const PEOPLE = ['employee', 'job_class', 'labor_hours', 'equipment', 'equip_hours', 'num_laborers'];
  assert('…each row keeps every other key (codes, material, PO, units, quantity), none of who worked',
    Object.values(m).every(row => NOT_MONEY.filter(k => !PEOPLE.includes(k)).every(k => k in row) && PEOPLE.every(k => !(k in row))), JSON.stringify(m.lab1));
  assert('…as stored: PO-0007 20 units of Stone; no name, hours, machine or crew size',
    m.po1.po_num === 'PO-0007' && n(m.po1.units_purchased) === 20 && m.po1.material === 'Stone'
    && !/Ann|Excavator 320/.test(JSON.stringify(r.body)), JSON.stringify(m));

  console.log('\n[GET /api/daily-rows: level 3 and up as before (level 1 and 2: scripts/test-daily-redaction-sql.js)]');
  for (const who of ['T_L3', 'PLAT']) {
    r = await daily(U[who], 'turf', { projectId: JOB });
    m = byId(r.body && r.body.rows);
    assert(`${who}: the money keys as stored, no moneyHidden, no-store`,
      r.statusCode === 200 && m.lab1 && n(m.lab1.rate) === 31 && n(m.eq1.equip_unit_cost) === 85 && n(m.po1.unit_cost) === 16
      && n(m.po1.material_cost) === 320 && n(m.imp1.equip_total_override) === 120 && n(m.imp1.total_cost) === 400
      && !('moneyHidden' in r.body) && NO_STORE(r), show(r));
  }
  r = await daily(U.MIXED, 'paving', { projectId: PJOB });
  m = byId(r.body && r.body.rows);
  // Level 1 there: no daily money either since S11, but each row's flags
  // (sales gets them too).
  assert('sales in Turf, level 1 in Paving — Paving: its rows without money, as level 1 is sent them', r.statusCode === 200 && m.pv1
    && !anyKey(r.body.rows, MONEY) && m.pv1.noPrice && n(m.pv1.equip_hours) === 6 && r.body.moneyHidden === true, show(r));
  r = await daily(U.MIXED, 'turf', { projectId: JOB });
  assert('…Turf: none', r.statusCode === 200 && !anyKey(r.body.rows, MONEY) && r.body.moneyHidden === true, show(r));
  r = await daily(U.K_L1, 'kiewit');
  assert('kiewit level 1 (no rows): an empty list, moneyHidden (since S11), no-store', r.statusCode === 200 && Array.isArray(r.body.rows) && r.body.rows.length === 0
    && r.body.moneyHidden === true && NO_STORE(r), show(r));
  r = await daily(U.T_SALES, 'paving');
  assert('a Turf sales login with no role in Paving: refused there (403)', r.statusCode === 403 && !(r.body && r.body.rows), show(r));

  console.log('\n[GET /api/daily-rows?trucking=1: the payroll hauls]');
  r = await daily(U.T_SALES, 'turf', { trucking: '1' });
  let rows = (r.body && r.body.rows) || [];
  assert('sales: the haul, without its rate, price or total, moneyHidden, no-store',
    r.statusCode === 200 && rows.length === 1 && rows[0].id === 'ts9001-1-0-1' && !anyKey(rows, MONEY) && r.body.moneyHidden === true && NO_STORE(r), show(r));
  assert('…its truck, hours and driver as stored', rows[0] && rows[0].equipment === 'Tri-Axle 12' && n(rows[0].equip_hours) === 8 && rows[0].employee === 'Dale', JSON.stringify(rows[0]));
  r = await daily(U.P_SALES, 'paving', { trucking: 'true' });
  assert('paving sales (?trucking=true): no money', r.statusCode === 200 && r.body.rows.length === 1 && !anyKey(r.body.rows, MONEY) && r.body.moneyHidden === true, show(r));
  for (const who of ['T_L1', 'T_L3']) {
    r = await daily(U[who], 'turf', { trucking: '1' });
    rows = (r.body && r.body.rows) || [];
    // Level 1 sees trucking money: the truck's price and total stay (the
    // driver's pay rate does not, since S11, and the answer says so).
    assert(`${who}: the haul's price 95 and total 760, as before, no-store`,
      r.statusCode === 200 && rows.length === 1 && n(rows[0].equip_unit_cost) === 95 && n(rows[0].equip_total_override) === 760
      && (who === 'T_L3' ? !('moneyHidden' in r.body) && n(rows[0].rate) === 30 : r.body.moneyHidden === true && !('rate' in rows[0])) && NO_STORE(r), show(r));
  }
}

async function testOldTruckingList() {
  console.log('\n[GET /api/data/fct_trucking (the old single list): no rate to sales]');
  await seed();
  for (const who of ['TS_TRK_L2']) {
    let r = await dataGet(U[who], 'fct_trucking');
    let v = r.body && r.body.value;
    assert(`${who}: the two entries, no rate, no-store`, r.statusCode === 200 && Array.isArray(v) && v.length === 2 && !anyKey(v, ['rate', 'rate_was'])
      && v[0].hours === '8' && v[1].truck_type === 'Lowboy 3' && NO_STORE(r), show(r));
    r = await batch(U[who], 'fct_trucking,fct_project_' + JOB);
    v = r.body && r.body.values && r.body.values.fct_trucking;
    assert(`${who} through _batch: no rate, no-store`, r.statusCode === 200 && Array.isArray(v) && v.length === 2 && !anyKey(v, ['rate']) && NO_STORE(r), show(r));
  }
  for (const who of ['TRK_L1', 'PS_TRK_L1', 'LEGACY_L2', 'PLAT']) {
    let r = await dataGet(U[who], 'fct_trucking');
    let v = r.body && r.body.value;
    assert(`${who}: the rates 77 and 66, no-store`, r.statusCode === 200 && Array.isArray(v) && v[0].rate === '77' && v[1].rate === '66' && NO_STORE(r), show(r));
    r = await batch(U[who], 'fct_trucking');
    v = r.body && r.body.values && r.body.values.fct_trucking;
    assert(`${who} through _batch: the rates`, r.statusCode === 200 && Array.isArray(v) && v[0].rate === '77', show(r));
  }
  let r = await dataGet(U.T_SALES, 'fct_trucking');
  assert('Turf sales with no Trucking role: refused, as before', r.statusCode === 403 && !(r.body && 'value' in r.body), show(r));
  r = await batch(U.T_SALES, 'fct_trucking,fct_project_' + JOB);
  assert('…and left out of its _batch, as before', r.statusCode === 200 && !('fct_trucking' in r.body.values) && r.body.values['fct_project_' + JOB], show(r));
  assert('the stored list keeps its rates', (await read('fct_trucking')).map(e => e.rate).join(',') === '77,66');
}

async function testSavedBack() {
  console.log('\n[what sales reads, saved back]');
  await seed();
  let r = await trucking(U.T_SALES, 'turf');
  const mine = r.body.truckingEntries.map(e => (e.id === 't1' ? Object.assign({}, e, { hours: '9' }) : e));
  assert('(control) sales read no rate', !anyKey(mine, ['rate']));
  r = await call(H.trucking, 'PUT', { division: 'turf' }, { truckingEntries: mine }, U.T_SALES);
  assert('sales saves the list with t1\'s hours changed: 200', r.statusCode === 200, show(r));
  const stored = await read('fct_trucking:turf');
  const s = byId(stored);
  assert('…the hours taken; every rate kept (100, 95), t2\'s rate_was kept', s.t1.hours === '9' && s.t1.rate === '100' && s.t2.rate === '95' && s.t2.rate_was === '100', JSON.stringify(stored));
  const mirror = Object.fromEntries((await q(`SELECT id, rate::float8 AS rate FROM trucking_entries WHERE company_code = $1 AND division = 'turf'`, [CO])).map(x => [x.id, x.rate]));
  assert('…the table mirrors the rates', mirror.t1 === 100 && mirror.t2 === 95, JSON.stringify(mirror));

  r = await daily(U.T_SALES, 'turf', { projectId: JOB });
  const link = byId(r.body.rows).link1;
  // What the Trucking tab does with an hours edit on a linked entry (_syncTRRowField):
  // the row's machine price set from the entry's rate, which the tab no longer holds.
  const sent = Object.assign({}, link, { equip_hours: '9', equip_unit_cost: String(parseFloat(undefined) || 0) });
  r = await call(H.rows, 'PUT', { division: 'turf', id: 'link1' }, { row: sent, projectId: JOB }, U.T_SALES);
  assert('sales saves the linked row (hours 9, the price it does not hold sent as "0"): 200', r.statusCode === 200, show(r));
  const [row] = await q(`SELECT equip_unit_cost::float8 AS p, equip_hours::float8 AS h, rate::float8 AS rate FROM daily_tracking WHERE company_code = $1 AND row_id = 'link1'`, [CO]);
  assert('…the hours taken, the entry\'s price 100 kept', row && row.h === 9 && row.p === 100 && row.rate === 0, JSON.stringify(row));
  const lab = byId((await daily(U.T_SALES, 'turf', { projectId: JOB })).body.rows).lab1;
  r = await call(H.rows, 'PUT', { division: 'turf', id: 'lab1' }, { row: Object.assign({}, lab, { quantity: '2' }), projectId: JOB }, U.T_SALES);
  const [l] = await q(`SELECT rate::float8 AS rate, quantity::float8 AS qty FROM daily_tracking WHERE company_code = $1 AND row_id = 'lab1'`, [CO]);
  assert('a labour row read without money and saved back: its rate 31 kept', r.statusCode === 200 && l.rate === 31 && l.qty === 2, show(r) + ' ' + JSON.stringify(l));
}

async function testCarriedRows() {
  console.log('\n[the Daily Tracking rows a job record or an old job list carries: no money below level 3]');
  await seed();
  const CARRIED = (id, rate) => ({ id, date: '2026-11-02', employee: 'Ann', labor_hours: '8', rate, equip_unit_cost: '77', unit_cost: '4',
    material_cost: '40', total_cost: '250', equip_total_override: '60', equipment: 'Excavator 320', equip_hours: '1', cost_code: '01', sub_code: '100' });
  await put('fct_project_' + JOB, { id: JOB, 'project-name': 'Sold Job', status: 'In Progress', dailyRows: [CARRIED('emb1', '33')] });
  await put('fct_paving_project_' + PJOB, { id: PJOB, 'project-name': 'Paving Job', status: 'In Progress', dailyRows: [CARRIED('emb2', '41')] });
  await put('fct_projects', [{ id: 'oldjob', 'project-name': 'Old Job', dailyRows: [CARRIED('emb3', '42')] }]);
  await put('fct_paving_projects', [{ id: 'oldpave', 'project-name': 'Old Paving Job', dailyRows: [CARRIED('emb4', '43')] }]);
  const rowsOf = (key, v) => (key.endsWith('_projects') ? (Array.isArray(v) ? v.flatMap(j => (j && j.dailyRows) || []) : []) : ((v && v.dailyRows) || []));
  const bare = (key, v) => { const rs = rowsOf(key, v); return rs.length === 1 && !anyKey(rs, MONEY) && rs[0].employee === 'Ann' && rs[0].labor_hours === '8' && rs[0].equipment === 'Excavator 320'; };
  // To the sales level, nor who worked (money-redact.js salesJobShown;
  // scripts/test-hidden-records-sql.js): its date and codes as stored.
  const salesBare = (key, v) => { const rs = rowsOf(key, v); return rs.length === 1 && !anyKey(rs, MONEY)
    && !anyKey(rs, ['employee', 'labor_hours', 'equipment', 'equip_hours']) && rs[0].cost_code === '01' && rs[0].date === '2026-11-02'; };

  const priced = (key, v, rate) => { const rs = rowsOf(key, v); return rs.length === 1 && rs[0].rate === rate && rs[0].equip_unit_cost === '77' && rs[0].total_cost === '250'; };
  const KEYS = { ['fct_project_' + JOB]: '33', ['fct_paving_project_' + PJOB]: '41', fct_projects: '42', fct_paving_projects: '43' };
  // Sales since S5; level 1 and level 2 too since S9 (a job's record is read below
  // level 3 without its money, api/lib/money-redact.js redactJob).
  const TURF = ['fct_project_' + JOB, 'fct_projects'], PAVING = ['fct_paving_project_' + PJOB, 'fct_paving_projects'];
  const SALES_IN = { T_SALES: TURF, P_SALES: PAVING, MIXED: TURF };
  const BELOW_L3_IN = { T_SALES: TURF, P_SALES: PAVING, MIXED: TURF.concat(PAVING), T_L1: TURF, T_L2: TURF, P_L1: PAVING,
    LEGACY_L2: TURF.concat(PAVING) };
  for (const who of ['T_SALES', 'P_SALES', 'MIXED', 'T_L1', 'T_L2', 'T_L3', 'P_L1', 'LEGACY_L2', 'PLAT']) {
    for (const [key, rate] of Object.entries(KEYS)) {
      const r = await dataGet(U[who], key);
      if (r.statusCode === 403) continue;                       // no role in that division: refused, as before
      const v = r.body && r.body.value;
      if ((SALES_IN[who] || []).includes(key)) {
        assert(`${who} reads ${key}: its carried row without money or who worked, the rest as stored, no-store`, r.statusCode === 200 && salesBare(key, v) && NO_STORE(r), show(r));
      } else if ((BELOW_L3_IN[who] || []).includes(key)) {
        assert(`${who} reads ${key}: its carried row without money, the rest as stored, no-store`, r.statusCode === 200 && bare(key, v) && NO_STORE(r), show(r));
      } else {
        assert(`${who} reads ${key}: its carried row with its money (${rate}), no-store`, r.statusCode === 200 && priced(key, v, rate) && NO_STORE(r), show(r));
      }
    }
  }
  let r = await batch(U.T_SALES, `fct_project_${JOB},fct_projects`);
  let vs = (r.body && r.body.values) || {};
  assert('T_SALES through _batch: the record\'s and the old list\'s rows without money or who worked, no-store',
    r.statusCode === 200 && salesBare('fct_project_' + JOB, vs['fct_project_' + JOB]) && salesBare('fct_projects', vs.fct_projects) && NO_STORE(r), show(r));
  r = await batch(U.MIXED, `fct_project_${JOB},fct_paving_project_${PJOB},fct_paving_projects`);
  vs = (r.body && r.body.values) || {};
  assert('MIXED through _batch: Turf\'s without money or who worked; Paving\'s, where it is level 1, without money',
    r.statusCode === 200 && salesBare('fct_project_' + JOB, vs['fct_project_' + JOB]) && bare('fct_paving_project_' + PJOB, vs['fct_paving_project_' + PJOB])
    && bare('fct_paving_projects', vs.fct_paving_projects), show(r));
  r = await batch(U.T_L2, `fct_project_${JOB},fct_projects`);
  vs = (r.body && r.body.values) || {};
  assert('T_L2 through _batch: without their money, no-store', r.statusCode === 200 && bare('fct_project_' + JOB, vs['fct_project_' + JOB])
    && bare('fct_projects', vs.fct_projects) && NO_STORE(r), show(r));
  r = await batch(U.T_L3, `fct_project_${JOB},fct_projects`);
  vs = (r.body && r.body.values) || {};
  assert('T_L3 through _batch: with their money, no-store', r.statusCode === 200 && priced('fct_project_' + JOB, vs['fct_project_' + JOB], '33')
    && priced('fct_projects', vs.fct_projects, '42') && NO_STORE(r), show(r));
  assert('the stored record keeps its row\'s money', priced('fct_project_' + JOB, await read('fct_project_' + JOB), '33'));

  // A page moving the row out posts it as it read it: the server takes its money from the record.
  const asRead = rowsOf('fct_project_' + JOB, (await dataGet(U.T_SALES, 'fct_project_' + JOB)).body.value)[0];
  r = await call(H.rows, 'POST', { division: 'turf' }, { projectId: JOB, rows: [asRead] }, U.T_SALES);
  const [m] = await q(`SELECT rate::float8 AS rate, equip_unit_cost::float8 AS p, unit_cost::float8 AS uc, material_cost::float8 AS mc,
                              total_cost_override::float8 AS tco, employee, labor_hours::float8 AS lh, equipment
                       FROM daily_tracking WHERE company_code = $1 AND row_id = 'emb1'`, [CO]);
  assert('the row sales read, posted: the record\'s money (33 / 77 / 4 / 40, total 250)', r.statusCode === 200 && m
    && m.rate === 33 && m.p === 77 && m.uc === 4 && m.mc === 40 && m.tco === 250, show(r) + ' ' + JSON.stringify(m));
  assert('  and who worked, from the record (Ann, 8 h, Excavator 320)', m && m.employee === 'Ann' && m.lh === 8 && m.equipment === 'Excavator 320', JSON.stringify(m));
}

async function testLinkedRowZero() {
  console.log('\n[a truck\'s row sent with its price 0 or blank by anyone: its entry\'s rate]');
  await seed();
  // The sales tab's hours edit (the price it does not hold sent as "0"), held in the
  // browser's write-ahead log and sent later under a level 3 sign-in on the same browser.
  const link = byId((await daily(U.T_SALES, 'turf', { projectId: JOB })).body.rows).link1;
  const held = Object.assign({}, link, { equip_hours: '9', equip_unit_cost: '0' });
  let r = await call(H.rows, 'PUT', { division: 'turf', id: 'link1' }, { row: held, projectId: JOB }, U.T_L3);
  const linkRow = async id => (await q(`SELECT equip_unit_cost::float8 AS p, equip_hours::float8 AS h FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, id]))[0];
  let row = await linkRow('link1');
  assert('a level 3 sends it: the hours taken, the entry\'s 100 kept (not 0)', r.statusCode === 200 && row.h === 9 && row.p === 100, show(r) + ' ' + JSON.stringify(row));
  r = await call(H.rows, 'PUT', { division: 'turf', id: 'link1' }, { row: Object.assign({}, held, { equip_unit_cost: '' }) }, U.T_ADMIN);
  row = await linkRow('link1');
  assert('…an admin, blank, no job sent: 100 kept', r.statusCode === 200 && row.p === 100, show(r) + ' ' + JSON.stringify(row));
  r = await call(H.rows, 'PUT', { division: 'turf', id: 'link1' }, { row: Object.assign({}, held, { equip_unit_cost: '120' }), projectId: JOB }, U.T_L3);
  assert('(as before) a level 3 types 120 on it: 120', r.statusCode === 200 && (await linkRow('link1')).p === 120, show(r));
  await q(`UPDATE daily_tracking SET equip_unit_cost = 0 WHERE company_code = $1 AND row_id = 'eq1'`, [CO]);
  r = await call(H.rows, 'PUT', { division: 'turf', id: 'eq1' },
    { row: Object.assign(byId((await daily(U.T_L3, 'turf', { projectId: JOB })).body.rows).eq1, { equip_unit_cost: '0' }), projectId: JOB }, U.T_L3);
  assert('(as before) a level 3 sends 0 on a row no entry links: 0', r.statusCode === 200 && (await linkRow('eq1')).p === 0, show(r));

  // The row the sales tab adds when a job is picked on an entry, sent the same way.
  await put('fct_trucking:turf', TURF_TRUCKING().concat([E('t3', { project_id: JOB, tr_row_id: 'link2' })]));
  const added = { id: 'link2', date: '2026-12-10', field_type: '', employee: 'Dale', cost_code: '', sub_code: '', job_class: 'Trucking',
    rate: '', labor_hours: '', equipment: 'Dump Truck 7', equip_unit_cost: '0', equip_hours: '8', material: 'Stone', supplier: '', po_num: '',
    units_purchased: '', unit_cost: '', material_cost: '', quantity: '3' };
  r = await call(H.rows, 'POST', { division: 'turf' }, { projectId: JOB, row: added }, U.T_L3);
  row = await linkRow('link2');
  assert('a level 3 sends the new row: the entry\'s 100, not 0', r.statusCode === 200 && row && row.p === 100, show(r) + ' ' + JSON.stringify(row));
  r = await call(H.rows, 'POST', { division: 'turf' }, { projectId: JOB, row: Object.assign({}, added, { id: 'link3' }) }, U.T_L3);
  assert('(as before) a new truck\'s row no entry links, sent at 0 by a level 3: 0', r.statusCode === 200 && (await linkRow('link3')).p === 0, show(r));
}

(async () => {
  try {
    await setup();
    await testTrucking();
    await testDailyRows();
    await testOldTruckingList();
    await testSavedBack();
    await testCarriedRows();
    await testLinkedRowZero();
  } catch (err) {
    failed++;
    console.error('  ✗ crashed:', err && err.stack || err);
  } finally {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
