#!/usr/bin/env node
'use strict';
/**
 * The old table endpoints, against a real Postgres: each one asked only for a
 * sign-in, so any login (a field hand on the Timesheet, a sales login) could
 * overwrite a money table through it. Each check here asks the server as a
 * page's own users do (a real sign-in token, the real requireAuth reading the
 * users row, real SQL), and again as a level no page sends the request from.
 *
 *   /api/suppliers      no page calls it: company admins only, every method
 *   /api/cost-rows      no page calls it: company admins only, both methods
 *   /api/scale-manual   no page calls it: company admins only, both methods
 *   /api/equipment      GET for every login (the Timesheet's picker, payroll's
 *                       split modal, coding.html's picker read names and
 *                       divisions); a machine's rate only to a company admin
 *                       or a platform admin (it is one figure merged across
 *                       the divisions' lists, so not any one division's).
 *                       PUT, POST, DELETE: company admins.
 *   /api/employees      GET (plain and ?view=people) for every login, with no
 *                       pay in it (the Team Directory, Manage Users, Custom
 *                       Reporting); PUT, POST, DELETE and every PATCH:
 *                       company admins.
 *
 * A refused request is refused before the database is touched (the only
 * query it makes is requireAuth's read of the users row) and leaves every
 * table as it was.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-dormant-endpoints-sql.js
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'dormant-endpoints-test-secret';

const CO = 'DORMANT';
const pool = new Pool({ connectionString: URL, max: 8 });

// Every query a handler sends, counted: a refusal must come before any query
// but requireAuth's own read of the users row.
let QUERIES = 0;
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => (strings, ...values) => {
      QUERIES++;
      let text = '';
      strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      return pool.query(text, values).then(r => r.rows);
    } };
  }
  return origLoad.apply(this, arguments);
};

const ROOT = path.resolve(__dirname, '..');
const jwt = require('jsonwebtoken');
const H = {
  suppliers: require(path.join(ROOT, 'api/suppliers.js')),
  costRows:  require(path.join(ROOT, 'api/cost-rows.js')),
  scale:     require(path.join(ROOT, 'api/scale-manual.js')),
  equipment: require(path.join(ROOT, 'api/equipment.js')),
  employees: require(path.join(ROOT, 'api/employees.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 400) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(handler, method, query, body, user) {
  const res = fakeRes();
  const headers = {};
  if (user) headers.authorization = 'Bearer ' + user.token;
  const before = QUERIES;
  try {
    await handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res);
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  res.queries = QUERIES - before;
  return res;
}
// Refused, plainly, before any query but requireAuth's read of the users row.
const refused = r => r.statusCode === 403 && r.body && r.body.error === 'Company admin access required' && r.queries === 1;

// ── People ───────────────────────────────────────────────────────────────
// Each a users row in CO, signed in the way login.js signs: the token names
// who; the row (read by requireAuth on every request) says what they may do.
const PEOPLE = {
  ADMIN:     { turf: 'admin' },                 // a company admin (users.role admin)
  PLAT:      null,                              // a platform admin whose users.role is level1
  T_L3:      { turf: 'level3' },
  T_L2:      { turf: 'level2' },
  T_L1:      { turf: 'level1' },
  T_SALES:   { turf: 'sales' },
  P_L3:      { paving: 'level3' },
  P_L2:      { paving: 'level2' },
  TL1_PA:    { turf: 'level1', paving: 'admin' },
  TIMESHEET: { timesheet: 'level1' },           // a field hand: the Timesheet only
  PAYROLL:   { payroll: 'level3' },             // payroll.html
  CODER:     { payroll: 'level2' },             // coding.html
  DUST_L3:   { dust: 'level3' },                // holds none of the job divisions
};
const WRITERS   = ['ADMIN', 'PLAT'];
const NOT_ADMIN = Object.keys(PEOPLE).filter(w => !WRITERS.includes(w));
const EVERYONE  = Object.keys(PEOPLE);
const U = {};
// users.role as api/company/users.js writes it (deriveLegacyRole).
function legacyRole(roles) {
  if (roles.turf === 'sales') return 'level1';
  if (roles.turf && roles.turf !== 'no_access') return roles.turf;
  return ['admin', 'level3', 'level2', 'level1'].find(r => Object.values(roles).includes(r)) || 'level1';
}

async function teardown() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  for (const t of ['suppliers', 'cost_items', 'scale_manual_entries', 'equipment_list', 'employees']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]);
  }
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Dormant Endpoints Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio', 'dust', 'timesheet', 'payroll']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const plat = roles === null;
    const username = 'dorm.' + name.toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, plat ? 'level1' : legacyRole(roles), plat, plat ? null : JSON.stringify(roles)]);
    // A token claims whatever it was signed with; requireAuth re-reads the row.
    const token = jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin', isPlatformAdmin: true },
      process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, username, token };
  }
}

// ── /api/suppliers ───────────────────────────────────────────────────────
const SUPPLIERS = [['Acme Sod', 'Ann Acme', '814-555-0101'], ['Beta Stone', 'Bob Beta', '814-555-0102'], ['Gamma Pipe', 'Gil Gamma', '814-555-0103']];
async function seedSuppliers() {
  await q(`DELETE FROM suppliers WHERE company_code = $1`, [CO]);
  for (const [i, [name, contact, phone]] of SUPPLIERS.entries()) {
    await q(`INSERT INTO suppliers (company_code, name, contact_name, phone, sort_order) VALUES ($1, $2, $3, $4, $5)`, [CO, name, contact, phone, i]);
  }
}
const snapSuppliers = () => q(`SELECT name, contact_name, phone, email, sort_order, active FROM suppliers WHERE company_code = $1 ORDER BY name`, [CO]);
const supplierId = async name => ((await q(`SELECT id FROM suppliers WHERE company_code = $1 AND name = $2`, [CO, name]))[0] || {}).id;

async function testSuppliers() {
  console.log('\n/api/suppliers — no page calls it: company admins only');
  for (const who of NOT_ADMIN) {
    await seedSuppliers();
    const before = await snapSuppliers();
    const id = await supplierId('Beta Stone');
    const rs = {
      GET:    await call(H.suppliers, 'GET', {}, undefined, U[who]),
      PUT:    await call(H.suppliers, 'PUT', {}, { suppliers: [{ name: 'Acme Sod', phone: '000' }] }, U[who]),
      POST:   await call(H.suppliers, 'POST', {}, { name: 'Intruder Supply' }, U[who]),
      DELETE: await call(H.suppliers, 'DELETE', { id: String(id) }, undefined, U[who]),
    };
    for (const [m, r] of Object.entries(rs)) assert(`${who}: ${m} is refused before the database (403)`, refused(r), show(r) + ` queries=${r.queries}`);
    assert(`${who}: no supplier is listed to them`, !(rs.GET.body && rs.GET.body.suppliers), show(rs.GET));
    assert(`${who}: and the suppliers are as they were`, same(await snapSuppliers(), before), JSON.stringify(await snapSuppliers()));
  }
  for (const who of WRITERS) {
    await seedSuppliers();
    const d = await call(H.suppliers, 'DELETE', { id: String(await supplierId('Beta Stone')) }, undefined, U[who]);
    assert(`${who}: DELETE is let through (200) and the supplier is gone`,
      d.statusCode === 200 && !(await snapSuppliers()).some(s => s.name === 'Beta Stone'), show(d));
    // GET, PUT and POST name columns the table has never had (state, address,
    // website), so they end in a database error, as before this change; they
    // are let through the check all the same.
    for (const [m, body] of [['GET'], ['PUT', { suppliers: SUPPLIERS.map(([name]) => ({ name })) }], ['POST', { name: 'Delta Rock' }]]) {
      const r = await call(H.suppliers, m, {}, body, U[who]);
      assert(`${who}: ${m} is let through the check (not 401 or 403)`, r.statusCode !== 403 && r.statusCode !== 401 && r.queries > 1, show(r));
    }
  }
}

// ── /api/cost-rows ───────────────────────────────────────────────────────
async function seedCostRows() {
  await q(`DELETE FROM cost_items WHERE company_code = $1`, [CO]);
  await q(`INSERT INTO cost_items (company_code, cost_code, sub_code, quantity, bid_item_cost, status, description)
           VALUES ($1, 'Sod', 'Install', 1200, 4.75, 'Active', 'Bermuda'), ($1, 'Stone', 'Base', 300, 31.5, 'At Risk', 'Base course')`, [CO]);
}
const snapCostRows = () => q(`SELECT cost_code, sub_code, quantity::text, bid_item_cost::text, status, description FROM cost_items WHERE company_code = $1 ORDER BY cost_code`, [CO]);

async function testCostRows() {
  console.log('\n/api/cost-rows — no page calls it: company admins only');
  for (const who of NOT_ADMIN) {
    await seedCostRows();
    const before = await snapCostRows();
    const g = await call(H.costRows, 'GET', {}, undefined, U[who]);
    const p = await call(H.costRows, 'PUT', {}, { costRows: [{ id: 9, cost_code: 'Sod', quantity: 1, bid_item_cost: 0 }] }, U[who]);
    assert(`${who}: GET is refused before the database (403), no rows listed`, refused(g) && !g.body.costRows, show(g) + ` queries=${g.queries}`);
    assert(`${who}: PUT is refused before the database (403)`, refused(p), show(p) + ` queries=${p.queries}`);
    assert(`${who}: and every cost row is as it was`, same(await snapCostRows(), before), JSON.stringify(await snapCostRows()));
  }
  // Both methods name a column the table has never had (app_id), so they end
  // in a database error, as before this change (the PUT after deleting every
  // row of the company); they are let through the check all the same.
  for (const who of WRITERS) {
    await seedCostRows();
    for (const [m, body] of [['GET'], ['PUT', { costRows: [{ id: 1001, cost_code: 'Sod', sub_code: 'Install', quantity: 1300, bid_item_cost: 4.8 }] }]]) {
      const r = await call(H.costRows, m, {}, body, U[who]);
      assert(`${who}: ${m} is let through the check (not 401 or 403)`, r.statusCode !== 403 && r.statusCode !== 401 && r.queries > 1, show(r));
    }
  }
}

// ── /api/scale-manual ────────────────────────────────────────────────────
async function seedScale() {
  await q(`DELETE FROM scale_manual_entries WHERE company_code = $1`, [CO]);
  await q(`INSERT INTO scale_manual_entries (id, company_code, label, cost_code, sub_code, run_qty, total_cost, labor_hrs, equip_hrs, bid_qty, bid_unit_cost, created_at)
           VALUES ('dorm-s1', $1, 'Spring sod', 'Sod', 'Install', 5000, 21000, 120, 40, 5000, 4.75, '2026-04-01'),
                  ('dorm-s2', $1, 'Fall stone', 'Stone', 'Base', 800, 26000, 90, 60, 800, 31.5, '2026-09-01')`, [CO]);
}
const snapScale = () => q(`SELECT id, label, total_cost::text, bid_unit_cost::text FROM scale_manual_entries WHERE company_code = $1 ORDER BY id`, [CO]);

async function testScaleManual() {
  console.log('\n/api/scale-manual — no page calls it: company admins only');
  for (const who of NOT_ADMIN) {
    await seedScale();
    const before = await snapScale();
    const g = await call(H.scale, 'GET', {}, undefined, U[who]);
    const p = await call(H.scale, 'PUT', {}, { scaleManualEntries: [{ id: 'dorm-s1', label: 'Spring sod', total_cost: 1 }] }, U[who]);
    assert(`${who}: GET is refused before the database (403), no entries listed`, refused(g) && !g.body.scaleManualEntries, show(g) + ` queries=${g.queries}`);
    assert(`${who}: PUT is refused before the database (403)`, refused(p), show(p) + ` queries=${p.queries}`);
    assert(`${who}: and both entries are as they were`, same(await snapScale(), before), JSON.stringify(await snapScale()));
  }
  for (const who of WRITERS) {
    await seedScale();
    const g = await call(H.scale, 'GET', {}, undefined, U[who]);
    assert(`${who}: GET lists the entries with their costs (200)`,
      g.statusCode === 200 && g.body.scaleManualEntries.length === 2 && g.body.scaleManualEntries.some(e => Number(e.total_cost) === 26000), show(g));
    const p = await call(H.scale, 'PUT', {}, { scaleManualEntries: [{ id: 'dorm-s1', label: 'Spring sod', total_cost: 22000, bid_unit_cost: 4.75 }] }, U[who]);
    const after = await snapScale();
    assert(`${who}: PUT syncs them (200)`, p.statusCode === 200 && after.length === 1 && after[0].total_cost === '22000.0000', show(p) + ' ' + JSON.stringify(after));
  }
}

// ── /api/equipment ───────────────────────────────────────────────────────
// Turf's table holds the mower at 45, the loader at 150 and the roller at 0;
// Paving's list holds the paver at 150, the mower at 0, the loader at 90 and
// the roller at 77; Pinetree's list holds the excavator at 200. The roster
// takes Turf's table first and fills a missing or zero price from a later
// list, so the loader comes out at Turf's 150 and the roller at Paving's 77:
// one figure per machine, not any one division's.
const RATES = { 'Turf Mower': 45, Paver: 150, Excavator: 200, 'Shared Loader': 150, 'Turf Roller': 77 };
const ALL_MACHINES = ['Excavator', 'Paver', 'Shared Loader', 'Turf Mower', 'Turf Roller'];
async function seedEquipment() {
  await q(`DELETE FROM equipment_list WHERE company_code = $1`, [CO]);
  await q(`INSERT INTO equipment_list (company_code, name, unit_cost, sort_order, active)
           VALUES ($1, 'Turf Mower', 45, 0, TRUE), ($1, 'Shared Loader', 150, 1, TRUE), ($1, 'Turf Roller', 0, 2, TRUE)`, [CO]);
  const put = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
  await put('fct_paving_lists', { equipment: [{ name: 'Paver', unit_cost: 150 }, { name: 'Turf Mower', unit_cost: 0 },
    { name: 'Shared Loader', unit_cost: 90 }, { name: 'Turf Roller', unit_cost: 77 }] });
  await put('fct_kiewit_lists', { equipment: [{ name: 'Excavator', unit_cost: 200 }] });
}
const snapEquipment = () => q(`SELECT name, unit_cost::text, sort_order, active FROM equipment_list WHERE company_code = $1 ORDER BY name`, [CO]);
// Which machines' rates each login is given: a company admin and a platform
// admin all, everyone else none. A division's admin or level 3 sees his own
// division's rates in his page's Manage Lists, but the figure here is merged
// across divisions: Paving's level 3 would be handed Turf's 150 for the
// loader his list prices at 90, and Turf's level 3 Paving's 77 for the roller
// his list prices at 0.
const RATE_SEEN = {
  ADMIN: ALL_MACHINES, PLAT: ALL_MACHINES,
};
// What timesheet.html, payroll.html and coding.html make of the answer: every
// name, and the names bucketed under each division that keeps them.
function asThePagesRead(body) {
  const rows = (body && Array.isArray(body.equipment) ? body.equipment : []).filter(e => e && e.name)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const byDiv = {};
  for (const e of rows) for (const d of (Array.isArray(e.divisions) ? e.divisions : [])) (byDiv[d] || (byDiv[d] = [])).push(String(e.name));
  return { names: rows.map(e => String(e.name)), byDiv };
}

async function testEquipment() {
  console.log('\n/api/equipment — every login reads the names; the rates and the writes are narrower');
  await seedEquipment();
  for (const who of EVERYONE) {
    const g = await call(H.equipment, 'GET', {}, undefined, U[who]);
    const rows = g.body && Array.isArray(g.body.equipment) ? g.body.equipment : [];
    const read = asThePagesRead(g.body);
    assert(`${who}: GET lists every machine with the divisions that keep it (200)`,
      g.statusCode === 200 && same(read.names, ALL_MACHINES)
      && same(read.byDiv, { kiewit: ['Excavator'], paving: ['Paver', 'Shared Loader', 'Turf Mower', 'Turf Roller'],
        turf: ['Shared Loader', 'Turf Mower', 'Turf Roller'] }), show(g));
    const seen = rows.filter(e => 'unit_cost' in e).map(e => e.name).sort();
    assert(`${who}: the rates given are ${(RATE_SEEN[who] || []).join(', ') || 'none'}`, same(seen, RATE_SEEN[who] || []), JSON.stringify(rows));
    assert(`${who}: and each rate given is the machine's own`,
      rows.filter(e => 'unit_cost' in e).every(e => Number(e.unit_cost) === RATES[e.name]), JSON.stringify(rows));
  }
  // By name, the merged rates a division's own admin or level 3 was handed
  // though they are another division's price.
  const rateOf = async (who, name) => {
    const g = await call(H.equipment, 'GET', {}, undefined, U[who]);
    const row = (g.body && g.body.equipment || []).find(e => e.name === name) || {};
    return 'unit_cost' in row ? row.unit_cost : 'none';
  };
  const pl3 = await rateOf('P_L3', 'Shared Loader');
  assert(`P_L3 (Paving level 3, no Turf) is not handed Turf's 150 for the loader Paving prices at 90`, pl3 === 'none', pl3);
  const tl3 = await rateOf('T_L3', 'Turf Roller');
  assert(`T_L3 (Turf level 3, no Paving) is not handed Paving's 77 for the roller Turf prices at 0`, tl3 === 'none', tl3);
  const pa = await rateOf('TL1_PA', 'Turf Mower');
  assert(`TL1_PA (Paving admin, Turf level 1) is not handed Turf's 45 for the mower Paving prices at 0`, pa === 'none', pa);
  // The three pages that read it, as the logins that open them.
  for (const [who, page] of [['TIMESHEET', 'timesheet.html'], ['PAYROLL', 'payroll.html'], ['CODER', 'coding.html']]) {
    const g = await call(H.equipment, 'GET', {}, undefined, U[who]);
    const read = asThePagesRead(g.body);
    assert(`${page} as ${who}: its picker still gets paving's own machines`,
      g.statusCode === 200 && same(read.byDiv.paving, ['Paver', 'Shared Loader', 'Turf Mower', 'Turf Roller']), show(g));
  }

  console.log('\n/api/equipment — PUT, POST and DELETE: company admins only');
  for (const who of NOT_ADMIN) {
    await seedEquipment();
    const before = await snapEquipment();
    const id = ((await q(`SELECT id FROM equipment_list WHERE company_code = $1 AND name = 'Turf Mower'`, [CO]))[0] || {}).id;
    const rs = {
      PUT:    await call(H.equipment, 'PUT', {}, { equipment: [{ name: 'Turf Mower', unit_cost: 1 }] }, U[who]),
      POST:   await call(H.equipment, 'POST', {}, { name: 'Turf Mower', unit_cost: 1 }, U[who]),
      DELETE: await call(H.equipment, 'DELETE', { id: String(id) }, undefined, U[who]),
    };
    for (const [m, r] of Object.entries(rs)) assert(`${who}: ${m} is refused before the database (403)`, refused(r), show(r) + ` queries=${r.queries}`);
    assert(`${who}: and the mower is still on the list at 45`, same(await snapEquipment(), before), JSON.stringify(await snapEquipment()));
  }
  for (const who of WRITERS) {
    await seedEquipment();
    const po = await call(H.equipment, 'POST', {}, { name: 'Loader', unit_cost: 90 }, U[who]);
    assert(`${who}: POST adds a machine (201)`, po.statusCode === 201 && po.body.item && po.body.item.name === 'Loader', show(po));
    const pu = await call(H.equipment, 'PUT', {}, { equipment: [{ name: 'Turf Mower', unit_cost: 60 }, { name: 'Loader', unit_cost: 90 }] }, U[who]);
    const after = await snapEquipment();
    assert(`${who}: PUT changes a rate (200)`, pu.statusCode === 200 && after.find(e => e.name === 'Turf Mower').unit_cost === '60.0000', show(pu) + ' ' + JSON.stringify(after));
    const id = ((await q(`SELECT id FROM equipment_list WHERE company_code = $1 AND name = 'Loader'`, [CO]))[0] || {}).id;
    const d = await call(H.equipment, 'DELETE', { id: String(id) }, undefined, U[who]);
    assert(`${who}: DELETE removes one (200)`, d.statusCode === 200 && !(await snapEquipment()).some(e => e.name === 'Loader'), show(d));
  }
}

// ── /api/employees ───────────────────────────────────────────────────────
async function seedEmployees() {
  await q(`DELETE FROM app_data WHERE key IN ($1, $2)`, [CO + ':fct_login_links', CO + ':fct_off_scheduler']);
  await q(`DELETE FROM employees WHERE company_code = $1`, [CO]);
  await q(`INSERT INTO employees (company_code, name, job_class, pw_rate, non_pw_rate, is_supervisor, is_driver, phone, email, supervisor_name, sort_order)
           VALUES ($1, 'Dale Smith', 'Laborer', 52.5, 31.25, FALSE, FALSE, NULL, NULL, 'Amy Todd', 0),
                  ($1, 'Amy Todd', 'Foreman', 61.25, 48.1, TRUE, TRUE, '814-555-0142', 'amy@example.com', NULL, 1)`, [CO]);
}
const snapEmployees = () => q(`SELECT name, job_class, pw_rate::text, non_pw_rate::text, is_supervisor, is_driver, phone, email, supervisor_name, active
                               FROM employees WHERE company_code = $1 ORDER BY name`, [CO]);
const snapSide = () => q(`SELECT key, value FROM app_data WHERE key IN ($1, $2) ORDER BY key`, [CO + ':fct_login_links', CO + ':fct_off_scheduler']);
const empId = async name => ((await q(`SELECT id FROM employees WHERE company_code = $1 AND name = $2`, [CO, name]))[0] || {}).id;
// No pay anywhere in a read: no key that names a rate.
const payKeys = body => JSON.stringify(body).match(/"[a-z_]*(rate|pay|wage)[a-z_]*"\s*:/gi) || [];

async function testEmployees() {
  console.log('\n/api/employees — every login reads the roster, with no pay in it');
  await seedEmployees();
  for (const who of EVERYONE) {
    const plain = await call(H.employees, 'GET', {}, undefined, U[who]);
    const people = await call(H.employees, 'GET', { view: 'people' }, undefined, U[who]);
    const amy = r => (r.body && r.body.employees || []).find(e => e.name === 'Amy Todd') || {};
    // divisions.html: Manage Users → Roles reads is_supervisor / is_driver off
    // the plain list; the Team Directory and Custom Reporting read name,
    // phone, email and supervisor_name off ?view=people.
    assert(`${who}: GET lists the roster with the flags Manage Users reads (200)`,
      plain.statusCode === 200 && amy(plain).is_supervisor === true && amy(plain).is_driver === true, show(plain));
    assert(`${who}: GET ?view=people lists the Team Directory's card (200)`,
      people.statusCode === 200 && amy(people).phone === '814-555-0142' && amy(people).email === 'amy@example.com'
      && (people.body.employees || []).some(e => e.name === 'Dale Smith' && e.supervisor_name === 'Amy Todd'), show(people));
    assert(`${who}: and neither read carries any pay`, payKeys(plain.body).length === 0 && payKeys(people.body).length === 0,
      payKeys(plain.body).concat(payKeys(people.body)).join(' '));
  }

  console.log('\n/api/employees — PUT, POST, DELETE and every PATCH: company admins only');
  for (const who of NOT_ADMIN) {
    await seedEmployees();
    const before = await snapEmployees();
    const side = await snapSide();
    const amyId = await empId('Amy Todd');
    const rs = {
      // A whole roster that gives Dale a rate of his choosing and the Supervisor flag.
      PUT: await call(H.employees, 'PUT', {}, { employees: [
        { name: 'Dale Smith', job_class: 'Foreman', prevailing_rate: 99, non_prevailing_rate: 99, is_supervisor: true },
        { name: 'Amy Todd', job_class: 'Foreman', prevailing_rate: 61.25, non_prevailing_rate: 48.1 }] }, U[who]),
      // Himself, as a supervisor at a rate of his choosing.
      POST: await call(H.employees, 'POST', {}, { name: U[who].username, prevailing_rate: 99, is_supervisor: true }, U[who]),
      DELETE: await call(H.employees, 'DELETE', { id: String(amyId) }, undefined, U[who]),
      'PATCH ?name=': await call(H.employees, 'PATCH', { name: 'Dale Smith' }, { is_supervisor: true, phone: '814-555-9999' }, U[who]),
      'PATCH ?login=': await call(H.employees, 'PATCH', { login: U.T_L1.username }, { person: 'Dale Smith' }, U[who]),
      'PATCH ?scheduler=': await call(H.employees, 'PATCH', { scheduler: 'Dale Smith' }, { on: false }, U[who]),
    };
    for (const [m, r] of Object.entries(rs)) assert(`${who}: ${m} is refused before the database (403)`, refused(r), show(r) + ` queries=${r.queries}`);
    assert(`${who}: and the roster, its rates and its flags are as they were`, same(await snapEmployees(), before), JSON.stringify(await snapEmployees()));
    assert(`${who}: and no login link or Scheduler list entry was written`, same(await snapSide(), side), JSON.stringify(await snapSide()));
  }
  for (const who of WRITERS) {
    await seedEmployees();
    // The PATCHes divisions.html and scheduler.html send.
    const card = await call(H.employees, 'PATCH', { name: 'Dale Smith' }, { phone: '814-555-0100' }, U[who]);
    assert(`${who}: PATCH ?name= saves a directory card (200)`, card.statusCode === 200 && card.body.employee.phone === '814-555-0100', show(card));
    const flag = await call(H.employees, 'PATCH', { name: 'Dale Smith' }, { is_supervisor: true }, U[who]);
    assert(`${who}: PATCH ?name= sets a role flag (200)`, flag.statusCode === 200 && flag.body.employee.is_supervisor === true, show(flag));
    const link = await call(H.employees, 'PATCH', { login: U.T_L1.username }, { person: 'Dale Smith' }, U[who]);
    const unlink = await call(H.employees, 'PATCH', { login: U.T_L1.username }, { person: null }, U[who]);
    assert(`${who}: PATCH ?login= says which employee a login is, and takes it back (200)`, link.statusCode === 200 && unlink.statusCode === 200, show(link) + ' ' + show(unlink));
    const off = await call(H.employees, 'PATCH', { scheduler: 'Dale Smith' }, { on: false }, U[who]);
    const on  = await call(H.employees, 'PATCH', { scheduler: 'Dale Smith' }, { on: true }, U[who]);
    assert(`${who}: PATCH ?scheduler= keeps a person off the Scheduler and puts them back (200)`, off.statusCode === 200 && on.statusCode === 200, show(off) + ' ' + show(on));
    // The three no page sends.
    const po = await call(H.employees, 'POST', {}, { name: 'New Hand', job_class: 'Laborer', prevailing_rate: 40, non_prevailing_rate: 25 }, U[who]);
    assert(`${who}: POST adds a person (201)`, po.statusCode === 201 && po.body.employee.name === 'New Hand', show(po));
    const pu = await call(H.employees, 'PUT', {}, { employees: [
      { name: 'Dale Smith', job_class: 'Laborer', prevailing_rate: 53, non_prevailing_rate: 31.25 },
      { name: 'Amy Todd', job_class: 'Foreman', prevailing_rate: 61.25, non_prevailing_rate: 48.1 },
      { name: 'New Hand', job_class: 'Laborer', prevailing_rate: 40, non_prevailing_rate: 25 }] }, U[who]);
    const after = await snapEmployees();
    assert(`${who}: PUT saves the roster (200)`, pu.statusCode === 200 && after.find(e => e.name === 'Dale Smith').pw_rate === '53.0000', show(pu) + ' ' + JSON.stringify(after));
    const d = await call(H.employees, 'DELETE', { id: String(await empId('New Hand')) }, undefined, U[who]);
    assert(`${who}: DELETE removes one (200)`, d.statusCode === 200 && !(await snapEmployees()).some(e => e.name === 'New Hand'), show(d));
  }
}

// No token at all is still a 401, as before, on every endpoint and method.
async function testSignedOut() {
  console.log('\nSigned out');
  for (const [name, h] of Object.entries(H)) {
    for (const m of ['GET', 'PUT', 'POST', 'DELETE']) {
      const r = await call(h, m, {}, {}, null);
      assert(`${name} ${m} without a sign-in is 401`, r.statusCode === 401, show(r));
    }
  }
}

(async () => {
  try {
    await setup();
    await testSuppliers();
    await testCostRows();
    await testScaleManual();
    await testEquipment();
    await testEmployees();
    await testSignedOut();
  } catch (err) {
    failed++;
    console.error('  ✗ suite crashed:', err && err.stack || err);
  } finally {
    await sleep(300);
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
