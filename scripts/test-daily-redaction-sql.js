#!/usr/bin/env node
'use strict';
/**
 * Daily Tracking money is not sent below level 3 (R3), against a real
 * Postgres: the real api/daily-rows.js, real sign-in tokens, the real
 * requireAuth reading each users row.
 *
 *   GET /api/daily-rows             below level 3 in the division (level 1,
 *                                   level 2, sales): every row without its
 *                                   money keys (rate, equip_unit_cost,
 *                                   unit_cost, material_cost,
 *                                   equip_total_override, total_cost), with
 *                                   its "no price on file" flags (noPrice:
 *                                   { labor, equip, material }, worked out
 *                                   from the row as stored), and the answer
 *                                   says moneyHidden; level 3, admin and
 *                                   platform admins as before; every query
 *                                   shape (the division, a job, since a day);
 *                                   Cache-Control: private, no-store
 *   GET ?trucking=1                 level 1 and 2: a payroll haul keeps the
 *                                   truck's price and total (they see
 *                                   trucking money), nothing else of its
 *                                   money; sales none of it; level 3 all
 *   noPrice, rule by rule           labour hours at a rate of 0 (a row
 *                                   stored at 0 whose man now has a rate on
 *                                   the list too: nothing priced it since);
 *                                   machine hours at 0 and no machine total;
 *                                   units at no unit cost and no cost; none
 *                                   on a haul or on a row an import totalled
 *   what a keeper's write answers   POST (one row, and several) and PUT (the
 *                                   upsert and the plain update): noPrice
 *                                   for each row it wrote, as stored; level
 *                                   3's own writes as before (no noPrice)
 *   saved back                      a row read below level 3, saved back as
 *                                   build 4 sends it (costFree) and as build
 *                                   3 does (as read, flags and all): its
 *                                   money as stored
 *   sent later under a level 3      a row read without its money, written
 *                                   back as read by an older tab and sent
 *                                   from the browser's write-ahead log under
 *                                   a level 3 (a copy, a row moved out of
 *                                   its job's record, an hours edit, an
 *                                   employee or machine picked on a tab whose
 *                                   lists have no rates, which blanks the
 *                                   price): the copy takes its source's
 *                                   money, the pick the list's, not $0; a
 *                                   price above 0 typed on such a row, and
 *                                   level 3's own rows, are as sent
 *   intercompany                    the requests intercompany.html makes,
 *                                   per division by the reader's level: the
 *                                   rows it must draw "hidden" come without
 *                                   a rate and say moneyHidden, hours kept
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-daily-redaction-sql.js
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'daily-redaction-test-secret';

const CO = 'R15DAILYRD';
const pool = new Pool({ connectionString: URL, max: 10 });

const origLoad = Module._load;
const ROOT = path.resolve(__dirname, '..');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      // sql(text, params): a statement built as text (several rows at once).
      if (typeof strings === 'string') return (await pool.query(strings, values[0] || [])).rows;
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
const rowsHandler = require(path.join(ROOT, 'api/daily-rows.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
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
async function call(method, query, body, user) {
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': PAGE_REV, authorization: 'Bearer ' + user.token };
  try {
    await quiet(() => rowsHandler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
// roles: a division_roles map, null for a platform admin, or { legacy: role }
// for an account with no map (its level is users.role).
const PEOPLE = {
  T_SALES: { turf: 'sales' }, T_L1: { turf: 'level1' }, T_L2: { turf: 'level2' }, T_L3: { turf: 'level3' },
  T_ADMIN: { turf: 'admin' }, PLAT: null, LEGACY_L2: { legacy: 'level2' }, LEGACY_L3: { legacy: 'level3' },
  // Level 2 in Turf, level 3 in Paving: each division answers by its own level.
  MIXED: { turf: 'level2', paving: 'level3' },
  K_L2: { kiewit: 'level2' }, M_L1: { mansio: 'level1' },
  // What intercompany.html reads with: the grant, and a level in each job division.
  IC: { intercompany: 'level3', turf: 'level2', paving: 'level3', kiewit: 'level1', mansio: 'admin' },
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
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Daily Redaction Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio', 'intercompany']]);
  for (const [name, spec] of Object.entries(PEOPLE)) {
    const plat = spec === null, legacy = Boolean(spec && spec.legacy);
    const roles = plat || legacy ? null : spec;
    const role = plat ? 'admin' : legacy ? spec.legacy : 'level1';
    const username = ('r15drd_' + name).toLowerCase();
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
const JOB = 'drdjob', PJOB = 'drdpave', KJOB = 'drdkiew', MJOB = 'drdmans';
const LISTS = () => ({
  employees: [{ name: 'Ann', non_prevailing_rate: 31, prevailing_rate: 52.5 }, { name: 'Dale', non_prevailing_rate: 30, prevailing_rate: 45 }],
  equipment: [{ name: 'Excavator 320', unit_cost: 85 }, { name: 'Tri-Axle 12', unit_cost: 95 }],
  suppliers: [],
});
const MONEY = ['rate', 'equip_unit_cost', 'unit_cost', 'material_cost', 'equip_total_override', 'total_cost'];
const NOT_MONEY = ['id', '_projectId', 'date', 'field_type', 'employee', 'cost_code', 'sub_code', 'job_class',
  'labor_hours', 'equipment', 'equip_hours', 'material', 'supplier', 'po_num', 'units_purchased', 'quantity'];

async function insertRow(rowId, projectId, division, cols) {
  const c = Object.assign({ date: '2026-12-10', field_type: 'Labor', employee: 'Ann', job_class: 'Laborer', cost_code: '01',
    sub_code: '100', rate: 31, labor_hours: 8, equipment: null, equip_unit_cost: 0, equip_hours: 0, material: null, supplier: null,
    po_num: null, units_purchased: 0, unit_cost: 0, material_cost: 0, quantity: 0, equip_total_override: null,
    total_cost_override: null, num_laborers: null }, cols || {});
  // A blank is stored as null, as the handler stores one.
  for (const k of Object.keys(c)) if (c[k] === '') c[k] = null;
  return q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, job_class, cost_code,
              sub_code, rate, labor_hours, equipment, equip_unit_cost, equip_hours, material, supplier, po_num, units_purchased,
              unit_cost, material_cost, quantity, equip_total_override, total_cost_override, num_laborers)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)`,
    [rowId, projectId, CO, division, c.date, c.field_type, c.employee, c.job_class, c.cost_code, c.sub_code, c.rate, c.labor_hours,
     c.equipment, c.equip_unit_cost, c.equip_hours, c.material, c.supplier, c.po_num, c.units_purchased, c.unit_cost, c.material_cost,
     c.quantity, c.equip_total_override, c.total_cost_override, c.num_laborers]);
}

// Each row is one case of the "no price on file" rules (the flags it must be
// sent with, in the order labor, equip, material).
const CASES = {
  lab1:   [{}, '---'],                                                                    // Ann at her 31
  lab0:   [{ employee: 'Zed', rate: 0 }, 'L--'],                                          // no rate on file for Zed
  lab0b:  [{ rate: 0 }, 'L--'],                                                           // stored at 0; the list has Ann's 31 now
  nolab:  [{ rate: 0, labor_hours: 0 }, '---'],                                           // no hours, no gap
  eq1:    [{ labor_hours: 4, equipment: 'Excavator 320', equip_unit_cost: 85, equip_hours: 4 }, '---'],
  eq0:    [{ rate: 0, labor_hours: 0, equipment: 'Bobcat 9', equip_unit_cost: 0, equip_hours: 3 }, '-E-'],
  eqov:   [{ labor_hours: 2, equipment: 'Roller', equip_unit_cost: 0, equip_hours: 2, equip_total_override: 120 }, '---'],
  mat0:   [{ field_type: 'Material', employee: '', rate: 0, labor_hours: 0, material: 'Sand', units_purchased: 20 }, '--M'],
  matmc:  [{ field_type: 'Material', employee: '', rate: 0, labor_hours: 0, material: 'Sand', units_purchased: 20, material_cost: 300 }, '---'],
  po1:    [{ field_type: 'Material', employee: '', rate: 0, labor_hours: 0, material: 'Stone', supplier: 'Quarry Co', po_num: 'PO-0007',
             units_purchased: 20, unit_cost: 16, material_cost: 320 }, '---'],
  haul:   [{ field_type: 'Haul — Stone', employee: 'Dale', job_class: 'Trucking', rate: 0, labor_hours: 8, equipment: 'Bobcat 9',
             equip_unit_cost: 0, equip_hours: 8 }, '---'],
  imp1:   [{ rate: 0, equipment: 'Roller', equip_unit_cost: 0, equip_hours: 2, units_purchased: 5, total_cost_override: 400, num_laborers: 3 }, '---'],
  trav:   [{ sub_code: 'travel', rate: 45, labor_hours: 2 }, '---'],
};
const flagsOf = np => (np && typeof np === 'object' ? (np.labor === true ? 'L' : '-') + (np.equip === true ? 'E' : '-') + (np.material === true ? 'M' : '-') : String(np));

async function seed() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM trucking_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await put('fct_project_' + JOB, { id: JOB, 'project-name': 'Turf Job', status: 'In Progress' });
  await put('fct_paving_project_' + PJOB, { id: PJOB, 'project-name': 'Paving Job', status: 'In Progress' });
  await put('fct_kiewit_project_' + KJOB, { id: KJOB, 'project-name': 'Kiewit Job', status: 'In Progress' });
  await put('fct_mansio_project_' + MJOB, { id: MJOB, 'project-name': 'Mansio Job', status: 'In Progress' });
  for (const key of ['fct_lists', 'fct_paving_lists', 'fct_kiewit_lists', 'fct_mansio_lists']) await put(key, LISTS());
  for (const [id, [cols]] of Object.entries(CASES)) await insertRow(id, JOB, 'turf', cols);
  // A payroll haul (a timesheet's row): what the Trucking tab lists from ?trucking=1.
  await insertRow('ts9101-1-0-1', JOB, 'turf', { field_type: 'Trucking', employee: 'Dale', job_class: 'Trucking', rate: 30, labor_hours: 8,
    equipment: 'Tri-Axle 12', equip_unit_cost: 95, equip_hours: 8, equip_total_override: 760, units_purchased: 4, unit_cost: 2, material_cost: 8 });
  await insertRow('pv1', PJOB, 'paving', { employee: 'Pat', rate: 40, equipment: 'Paver 2', equip_unit_cost: 150, equip_hours: 6 });
  await insertRow('kw1', KJOB, 'kiewit', { employee: 'Kim', rate: 44, labor_hours: 10 });
  await insertRow('ms1', MJOB, 'mansio', { employee: 'Mo', rate: 47, labor_hours: 9 });
}

// ── Reads ────────────────────────────────────────────────────────────────
const daily = (user, division, extra) => call('GET', Object.assign(division ? { division } : {}, extra || {}), undefined, user);
const NO_STORE = r => /no-store/.test(String(r.headers['cache-control'] || '')) && /private/.test(String(r.headers['cache-control'] || ''));
const anyKey = (list, keys) => (list || []).some(x => x && keys.some(k => Object.prototype.hasOwnProperty.call(x, k)));
const byId = list => Object.fromEntries((list || []).map(x => [x.id, x]));
const n = v => parseFloat(v);
const stored = async id => (await q(`SELECT employee, rate::float8 AS rate, labor_hours::float8 AS hours, equipment, equip_unit_cost::float8 AS equip,
    equip_hours::float8 AS equip_hours, unit_cost::float8 AS uc, material_cost::float8 AS mc, quantity::float8 AS qty,
    equip_total_override::float8 AS eto, total_cost_override::float8 AS tco
  FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, String(id)]))[0];

async function testReads() {
  console.log('\n[GET /api/daily-rows: below level 3, no money, each row\'s "no price on file" flags]');
  await seed();
  const shapes = [
    ['the division', {}],
    ['a job', { projectId: JOB }],
    ['a job since a day', { projectId: JOB, since: '2026-12-01' }],
    ['since a day', { since: '2026-12-01' }],
  ];
  const all = Object.keys(CASES).length + 1;
  for (const who of ['T_L1', 'T_L2', 'T_SALES', 'LEGACY_L2']) {
    for (const [label, extra] of shapes) {
      const r = await daily(U[who], 'turf', extra);
      const rows = (r.body && r.body.rows) || [];
      assert(`${who}, ${label}: 200, all ${all} rows, no money key on any, each with its flags, moneyHidden, no-store`,
        r.statusCode === 200 && rows.length === all && !anyKey(rows, MONEY) && rows.every(x => x.noPrice && typeof x.noPrice === 'object')
        && r.body.moneyHidden === true && NO_STORE(r), show(r));
    }
  }
  let r = await daily(U.T_L2, 'turf', { projectId: JOB });
  let m = byId(r.body.rows);
  assert('…each row keeps every other key',
    Object.values(m).every(row => NOT_MONEY.every(k => k in row)), JSON.stringify(m.lab1));
  assert('…as stored: Ann 8 h; Excavator 320 4 h; PO-0007 20 units of Stone; 3 laborers on the import',
    n(m.lab1.labor_hours) === 8 && n(m.eq1.equip_hours) === 4 && m.eq1.equipment === 'Excavator 320'
    && m.po1.po_num === 'PO-0007' && n(m.po1.units_purchased) === 20 && m.po1.material === 'Stone' && n(m.imp1.num_laborers) === 3, JSON.stringify(m));
  assert('…no figure of their money anywhere in the answer', !/"31(\.0+)?"|"85(\.0+)?"|"16(\.0+)?"|"320(\.0+)?"/.test(JSON.stringify(r.body)),
    JSON.stringify(r.body).slice(0, 400));

  console.log('\n[GET /api/daily-rows: level 3, admin and platform admins as before]');
  for (const who of ['T_L3', 'T_ADMIN', 'PLAT', 'LEGACY_L3']) {
    r = await daily(U[who], 'turf', { projectId: JOB });
    m = byId(r.body && r.body.rows);
    assert(`${who}: the money keys as stored, no flags, no moneyHidden, no-store`,
      r.statusCode === 200 && m.lab1 && n(m.lab1.rate) === 31 && n(m.eq1.equip_unit_cost) === 85 && n(m.po1.unit_cost) === 16
      && n(m.po1.material_cost) === 320 && n(m.eqov.equip_total_override) === 120 && n(m.imp1.total_cost) === 400
      && !anyKey(r.body.rows, ['noPrice']) && !('moneyHidden' in r.body) && NO_STORE(r), show(r));
  }

  console.log('\n[GET /api/daily-rows: each division by the caller\'s level in it]');
  r = await daily(U.MIXED, 'turf', { projectId: JOB });
  assert('level 2 in Turf, level 3 in Paving — Turf: no money, flags', r.statusCode === 200 && !anyKey(r.body.rows, MONEY)
    && r.body.rows.every(x => x.noPrice) && r.body.moneyHidden === true, show(r));
  r = await daily(U.MIXED, 'paving', { projectId: PJOB });
  m = byId(r.body && r.body.rows);
  assert('…Paving: its rows\' money, no flags', r.statusCode === 200 && m.pv1 && n(m.pv1.rate) === 40 && n(m.pv1.equip_unit_cost) === 150
    && !('noPrice' in m.pv1) && !('moneyHidden' in r.body), show(r));
  r = await daily(U.K_L2, 'kiewit');
  assert('Kiewit level 2: no money, flags, moneyHidden', r.statusCode === 200 && r.body.rows.length === 1 && !anyKey(r.body.rows, MONEY)
    && flagsOf(r.body.rows[0].noPrice) === '---' && n(r.body.rows[0].labor_hours) === 10 && r.body.moneyHidden === true && NO_STORE(r), show(r));
  r = await daily(U.M_L1, 'mansio');
  assert('Mansio level 1: the same', r.statusCode === 200 && r.body.rows.length === 1 && !anyKey(r.body.rows, MONEY) && r.body.moneyHidden === true, show(r));
  r = await daily(U.T_L2, 'paving');
  assert('a Turf level 2 with no role in Paving: refused there (403), before its level is read', r.statusCode === 403 && !(r.body && r.body.rows), show(r));
}

async function testNoPrice() {
  console.log('\n[noPrice: rule by rule, from the row as stored]');
  await seed();
  const r = await daily(U.T_L2, 'turf', { projectId: JOB });
  const m = byId(r.body.rows);
  const label = {
    lab1: 'labour at a rate: none', lab0: 'labour at no rate (a man not on the list): labor',
    lab0b: 'labour stored at 0 whose man has a rate on the list now (nothing priced it since): labor',
    nolab: 'no hours at no rate: none', eq1: 'machine hours at a price: none', eq0: 'machine hours at no price: equip',
    eqov: 'machine hours at no price, with a machine total: none', mat0: 'units at no unit cost and no cost: material',
    matmc: 'units with a cost: none', po1: 'units at a purchase order\'s price: none',
    haul: 'a haul (its 0 is the truck paying the driver): none', imp1: 'a row an import totalled: none', trav: 'travel at the travel rate: none',
  };
  for (const [id, [, want]] of Object.entries(CASES)) {
    assert(`${id}, ${label[id]} (${want})`, m[id] && flagsOf(m[id].noPrice) === want, JSON.stringify(m[id] && m[id].noPrice));
  }
  const sales = byId((await daily(U.T_SALES, 'turf', { projectId: JOB })).body.rows);
  assert('the sales level is sent the same flags', Object.keys(CASES).every(id => flagsOf(sales[id].noPrice) === CASES[id][1]), JSON.stringify(sales.lab0));
}

async function testTruckingHauls() {
  console.log('\n[GET ?trucking=1: a payroll haul keeps its truck\'s price and total for level 1 and 2]');
  await seed();
  for (const who of ['T_L1', 'T_L2']) {
    const r = await daily(U[who], 'turf', { trucking: '1' });
    const rows = (r.body && r.body.rows) || [];
    assert(`${who}: the haul, its truck's price 95 and total 760, no other money, no flags, moneyHidden, no-store`,
      r.statusCode === 200 && rows.length === 1 && rows[0].id === 'ts9101-1-0-1' && n(rows[0].equip_unit_cost) === 95
      && n(rows[0].equip_total_override) === 760 && !anyKey(rows, ['rate', 'unit_cost', 'material_cost', 'total_cost', 'noPrice'])
      && r.body.moneyHidden === true && NO_STORE(r), show(r));
    assert('  its truck, hours and driver as stored', rows[0] && rows[0].equipment === 'Tri-Axle 12' && n(rows[0].equip_hours) === 8 && rows[0].employee === 'Dale',
      JSON.stringify(rows[0]));
  }
  let r = await daily(U.T_SALES, 'turf', { trucking: '1' });
  assert('sales: no money at all (as before)', r.statusCode === 200 && r.body.rows.length === 1 && !anyKey(r.body.rows, MONEY) && r.body.moneyHidden === true, show(r));
  r = await daily(U.T_L3, 'turf', { trucking: '1' });
  assert('level 3: all of it (the driver\'s 30, the material\'s 2 and 8)', r.statusCode === 200 && n(r.body.rows[0].rate) === 30 && n(r.body.rows[0].unit_cost) === 2
    && n(r.body.rows[0].material_cost) === 8 && n(r.body.rows[0].equip_unit_cost) === 95 && !('moneyHidden' in r.body), show(r));
}

async function testKeeperAnswers() {
  console.log('\n[what a write below level 3 is answered with: each row\'s flags, as stored]');
  await seed();
  // As build 4 sends a row below level 3 (_drOut): no money, costFree.
  const row4 = (id, extra) => Object.assign({ id, date: '2026-12-11', field_type: '', employee: '', cost_code: '01', sub_code: '100',
    job_class: '', labor_hours: '', equipment: '', equip_hours: '', material: '', supplier: '', po_num: '', units_purchased: '',
    quantity: '', costFree: true }, extra || {});
  let r = await call('POST', { division: 'turf' }, { projectId: JOB, row: row4('n1', { employee: 'Zed', labor_hours: '8' }) }, U.T_L2);
  assert('POST, Zed (not on the list) for 8 hours: 200, the answer names the row, labor', r.statusCode === 200 && r.body.noPrice
    && flagsOf(r.body.noPrice.n1) === 'L--' && Object.keys(r.body.noPrice).join() === 'n1', show(r));
  assert('  the answer carries no figure', !anyKey([r.body], MONEY) && !/"rate"/.test(JSON.stringify(r.body)), show(r));
  r = await call('POST', { division: 'turf' }, { projectId: JOB, rows: [
    row4('n2', { employee: 'Ann', labor_hours: '8' }),
    row4('n3', { equipment: 'Excavator 320', equip_hours: '3' }),
    row4('n4', { equipment: 'Bobcat 9', equip_hours: '3' }),
  ] }, U.T_L1);
  assert('POST of several: each row\'s flags (Ann at 31: none; Excavator 320 at 85: none; Bobcat 9, not on the list: equip)',
    r.statusCode === 200 && r.body.noPrice && flagsOf(r.body.noPrice.n2) === '---' && flagsOf(r.body.noPrice.n3) === '---' && flagsOf(r.body.noPrice.n4) === '-E-',
    show(r));
  assert('  as stored: 31, 85, 0', (await stored('n2')).rate === 31 && (await stored('n3')).equip === 85 && (await stored('n4')).equip === 0);

  r = await call('PUT', { division: 'turf', id: 'n1' }, { projectId: JOB, row: row4('n1', { employee: 'Ann', labor_hours: '8' }) }, U.T_L2);
  assert('PUT, Zed changed to Ann (on the list): priced 31, the answer clears labor', r.statusCode === 200 && r.body.noPrice
    && flagsOf(r.body.noPrice.n1) === '---' && (await stored('n1')).rate === 31, show(r));
  r = await call('PUT', { division: 'turf', id: 'lab0b' }, { projectId: JOB, row: row4('lab0b', { employee: 'Ann', labor_hours: '9', date: '2026-12-10' }) }, U.T_L2);
  assert('PUT, an hours edit on Ann\'s row stored at 0 (nothing that sets a price changed): kept at 0, labor still',
    r.statusCode === 200 && r.body.noPrice && flagsOf(r.body.noPrice.lab0b) === 'L--' && (await stored('lab0b')).rate === 0 && (await stored('lab0b')).hours === 9, show(r));
  r = await call('PUT', { division: 'turf', id: 'n4' }, { row: row4('n4', { equipment: 'Excavator 320', equip_hours: '3' }) }, U.T_L2);
  assert('PUT with no job (the plain update): Bobcat 9 changed to Excavator 320, priced 85, the answer clears equip',
    r.statusCode === 200 && r.body.noPrice && flagsOf(r.body.noPrice.n4) === '---' && (await stored('n4')).equip === 85, show(r));
  r = await call('PUT', { division: 'turf', id: 'n9' }, { projectId: JOB, row: row4('n9', { employee: 'Zed', labor_hours: '2' }) }, U.T_L2);
  assert('PUT of a row not stored yet (it is added): labor', r.statusCode === 200 && r.body.noPrice && flagsOf(r.body.noPrice.n9) === 'L--', show(r));

  console.log('\n[level 3\'s own writes are answered as before]');
  // As a level 3 page sends a row: every money key, blank on a new row; no costFree.
  const l3 = (id, extra) => {
    const x = Object.assign(row4(id), { rate: '', equip_unit_cost: '', unit_cost: '', material_cost: '' }, extra || {});
    delete x.costFree;
    return x;
  };
  r = await call('POST', { division: 'turf' }, { projectId: JOB, row: l3('m1', { employee: 'Ann', labor_hours: '8', rate: '40' }) }, U.T_L3);
  assert('a level 3 POST: as sent (40), no flags in the answer', r.statusCode === 200 && !('noPrice' in r.body) && (await stored('m1')).rate === 40, show(r));
  r = await call('PUT', { division: 'turf', id: 'm1' }, { projectId: JOB, row: l3('m1', { employee: 'Ann', labor_hours: '8', rate: '41' }) }, U.T_L3);
  assert('a level 3 PUT: as sent (41), no flags in the answer', r.statusCode === 200 && !('noPrice' in r.body) && (await stored('m1')).rate === 41, show(r));
  r = await call('PUT', { division: 'turf', id: 'm1' }, { projectId: JOB, row: row4('m1', { employee: 'Ann', labor_hours: '6' }) }, U.T_L3);
  assert('a row a level 2 tab left unsent (costFree), sent under a level 3: its money kept (41), its flags in the answer',
    r.statusCode === 200 && r.body.noPrice && flagsOf(r.body.noPrice.m1) === '---' && (await stored('m1')).rate === 41 && (await stored('m1')).hours === 6, show(r));
}

async function testSavedBack() {
  console.log('\n[a row read below level 3, saved back: its money as stored]');
  await seed();
  const read = byId((await daily(U.T_L2, 'turf', { projectId: JOB })).body.rows);
  assert('(control) the rows were read without money', !anyKey(Object.values(read), MONEY), JSON.stringify(read.eq1));
  // Build 4 (_drOut): the row as read, no flags, costFree.
  const b4 = Object.assign({}, read.eq1, { quantity: '7', costFree: true });
  delete b4.noPrice;
  let r = await call('PUT', { division: 'turf', id: 'eq1' }, { projectId: JOB, row: b4 }, U.T_L2);
  let s = await stored('eq1');
  assert('as build 4 sends it (a quantity changed): taken, the rate 31 and the machine\'s 85 kept', r.statusCode === 200
    && s.qty === 7 && s.rate === 31 && s.equip === 85 && s.hours === 4, show(r) + ' ' + JSON.stringify(s));
  // Build 3: the row as read, flags and all, no costFree.
  r = await call('PUT', { division: 'turf', id: 'po1' }, { projectId: JOB, row: Object.assign({}, read.po1, { quantity: '3' }) }, U.T_L2);
  s = await stored('po1');
  assert('as build 3 sends it (as read, with its flags): the order\'s 16 and 320 kept', r.statusCode === 200 && s.qty === 3 && s.uc === 16 && s.mc === 320,
    show(r) + ' ' + JSON.stringify(s));
  r = await call('PUT', { division: 'turf', id: 'imp1' }, { projectId: JOB, row: Object.assign({}, read.imp1, { quantity: '2' }) }, U.T_L1);
  s = await stored('imp1');
  assert('…an imported row: its totals (400, and the machine\'s 0) kept', r.statusCode === 200 && s.qty === 2 && s.tco === 400 && s.equip === 0,
    show(r) + ' ' + JSON.stringify(s));
  r = await call('PUT', { division: 'turf', id: 'eqov' }, { projectId: JOB, row: Object.assign({}, read.eqov, { quantity: '2' }) }, U.T_L2);
  s = await stored('eqov');
  assert('…a machine total: 120 kept', r.statusCode === 200 && s.eto === 120, show(r) + ' ' + JSON.stringify(s));
}

async function testSentLaterUnderLevel3() {
  console.log('\n[a row read without its money, written back by an older tab, sent later under a level 3]');
  await seed();
  const read = byId((await daily(U.T_L2, 'turf', { projectId: JOB })).body.rows);
  // Build 3's copyDailyRow: every field but the id, the material cost blanked, no copyOf.
  const copy = Object.assign({}, read.eq1, { id: 'cp1', material_cost: '' });
  let r = await call('POST', { division: 'turf' }, { projectId: JOB, row: copy }, U.T_L3);
  let s = await stored('cp1');
  assert('a copy, sent under a level 3: its source\'s money (31 and 85), not $0', r.statusCode === 200 && s && s.rate === 31 && s.equip === 85 && s.hours === 4,
    show(r) + ' ' + JSON.stringify(s));
  const pcopy = Object.assign({}, read.po1, { id: 'cp2', material_cost: '' });
  r = await call('POST', { division: 'turf' }, { projectId: JOB, row: pcopy }, U.T_ADMIN);
  s = await stored('cp2');
  assert('a copy of a purchase order\'s row, under an admin: the order\'s unit price 16, its cost 0 (as a copy)', r.statusCode === 200 && s && s.uc === 16 && s.mc === 0,
    show(r) + ' ' + JSON.stringify(s));
  // A row moved out of its job's record (the page's migration), read without its money.
  await put('fct_project_' + JOB, { id: JOB, 'project-name': 'Turf Job', status: 'In Progress',
    dailyRows: [{ id: 'emb1', date: '2026-11-02', employee: 'Ann', labor_hours: '8', rate: '33', equip_unit_cost: '77', equipment: 'Excavator 320', equip_hours: '1' }] });
  r = await call('POST', { division: 'turf' }, { projectId: JOB, rows: [{ id: 'emb1', date: '2026-11-02', employee: 'Ann', labor_hours: '8', equipment: 'Excavator 320', equip_hours: '1' }] }, U.T_L3);
  s = await stored('emb1');
  assert('a row moved out of its record without its money, under a level 3: the record\'s 33 and 77', r.statusCode === 200 && s && s.rate === 33 && s.equip === 77,
    show(r) + ' ' + JSON.stringify(s));
  // An hours edit of a row read without its money.
  r = await call('PUT', { division: 'turf', id: 'lab1' }, { projectId: JOB, row: Object.assign({}, read.lab1, { labor_hours: '9' }) }, U.T_L3);
  s = await stored('lab1');
  assert('an hours edit, under a level 3: 9 hours, the rate 31 kept', r.statusCode === 200 && s.hours === 9 && s.rate === 31, show(r) + ' ' + JSON.stringify(s));
  r = await call('PUT', { division: 'turf', id: 'eq1' }, { row: Object.assign({}, read.eq1, { equip_hours: '5' }) }, U.T_L3);
  s = await stored('eq1');
  assert('…with no job sent (the plain update): 5 machine hours, the 85 kept', r.statusCode === 200 && s.equip_hours === 5 && s.equip === 85, show(r) + ' ' + JSON.stringify(s));
  // An employee picked on build 3, whose lists come without rates: it blanks
  // the rate (dailyRateOut), and the row still carries the flags it was read with.
  r = await call('PUT', { division: 'turf', id: 'lab1' }, { projectId: JOB, row: Object.assign({}, read.lab1, { employee: 'Dale', rate: '' }) }, U.T_L3);
  s = await stored('lab1');
  assert('an employee picked (the rate blanked), under a level 3: Dale at the list\'s 30, not $0', r.statusCode === 200 && s.employee === 'Dale' && s.rate === 30,
    show(r) + ' ' + JSON.stringify(s));
  r = await call('PUT', { division: 'turf', id: 'eq1' }, { projectId: JOB, row: Object.assign({}, read.eq1,
    { employee: 'Dale', rate: '', equipment: 'Tri-Axle 12', equip_unit_cost: '' }) }, U.T_L3);
  s = await stored('eq1');
  assert('…an employee and a machine picked (both blanked): the list\'s 30 and 95, not $0', r.statusCode === 200 && s.rate === 30 && s.equip === 95,
    show(r) + ' ' + JSON.stringify(s));
  // A price above 0 on such a row is someone's at level 3: taken as sent.
  r = await call('PUT', { division: 'turf', id: 'lab1' }, { projectId: JOB, row: Object.assign({}, read.lab1, { employee: 'Dale', rate: '44' }) }, U.T_L3);
  s = await stored('lab1');
  assert('…a rate of 44 typed on it under a level 3 (its flags still on it): 44, as sent', r.statusCode === 200 && s.rate === 44 && !('noPrice' in r.body),
    show(r) + ' ' + JSON.stringify(s));

  console.log('\n[a level 3\'s own rows (each carries a rate and a machine price, blank on a new row): as before]');
  r = await call('POST', { division: 'turf' }, { projectId: JOB, row: { id: 'own1', date: '2026-12-10', field_type: 'Labor', employee: 'Ann', cost_code: '01',
    sub_code: '100', job_class: 'Laborer', rate: '50', labor_hours: '8', equipment: 'Excavator 320', equip_unit_cost: '99', equip_hours: '4',
    material: '', supplier: '', po_num: '', units_purchased: '', unit_cost: '', material_cost: '', quantity: '' } }, U.T_L3);
  s = await stored('own1');
  assert('a level 3 copy that carries its money: as sent (50, 99), the twin not consulted', r.statusCode === 200 && s.rate === 50 && s.equip === 99, show(r) + ' ' + JSON.stringify(s));
  r = await call('POST', { division: 'turf' }, { projectId: JOB, row: { id: 'own2', date: '2026-12-10', field_type: '', employee: 'Ann', cost_code: '', sub_code: '',
    job_class: '', rate: '', labor_hours: '8', equipment: 'Excavator 320', equip_unit_cost: '', equip_hours: '1', material: '', supplier: '', po_num: '',
    units_purchased: '', unit_cost: '', material_cost: '', quantity: '' } }, U.T_L3);
  s = await stored('own2');
  assert('a level 3 row with its prices blank: stored 0, as before (not priced from the list)', r.statusCode === 200 && s.rate === 0 && s.equip === 0 && !('noPrice' in r.body),
    show(r) + ' ' + JSON.stringify(s));

  console.log('\n[a level 3 write from outside the pages that leaves out the rate and the machine price but carries a price]');
  await insertRow('mx1', JOB, 'turf', { field_type: 'Material', employee: '', rate: 0, labor_hours: 0, material: 'Sand' });
  r = await call('PUT', { division: 'turf', id: 'mx1' }, { projectId: JOB, row: { id: 'mx1', date: '2026-12-10', field_type: 'Material', material: 'Sand',
    units_purchased: '10', unit_cost: '12', material_cost: '120' } }, U.T_L3);
  s = await stored('mx1');
  assert('a material price of 12 (10 units, 120) with no rate or machine price sent: stored as sent, no flags answered',
    r.statusCode === 200 && s.uc === 12 && s.mc === 120 && !('noPrice' in r.body), show(r) + ' ' + JSON.stringify(s));
  r = await call('POST', { division: 'turf' }, { projectId: JOB, row: { id: 'mx2', date: '2026-12-10', field_type: 'Material', material: 'Sand',
    units_purchased: '4', unit_cost: '9', material_cost: '36' } }, U.T_L3);
  s = await stored('mx2');
  assert('…a new row so: the 9 and 36 as sent', r.statusCode === 200 && s && s.uc === 9 && s.mc === 36, show(r) + ' ' + JSON.stringify(s));
  r = await call('PUT', { division: 'turf', id: 'mx1' }, { row: { id: 'mx1', date: '2026-12-10', field_type: 'Material', material: 'Sand',
    units_purchased: '5', unit_cost: '14', material_cost: '70' } }, U.T_L3);
  s = await stored('mx1');
  assert('…with no job sent (the plain update), 5 at 14: the 14 and 70 as sent', r.statusCode === 200 && s.uc === 14 && s.mc === 70 && !('noPrice' in r.body),
    show(r) + ' ' + JSON.stringify(s));
}

async function testIntercompany() {
  console.log('\n[intercompany.html\'s reads: money hidden where the reader is below level 3 in the division]');
  await seed();
  // Reports → Job Summary: each division since a day (Turf with no division named).
  const reads = [
    ['turf (no division named)', null, { since: '2026-12-01', limit: '50000' }, true],
    ['paving', 'paving', { since: '2026-12-01', limit: '50000' }, false],
    ['kiewit', 'kiewit', { since: '2026-12-01', limit: '50000' }, true],
    ['mansio', 'mansio', { since: '2026-12-01', limit: '50000' }, false],
    // Company Info → Kiewit Pinetree / Mansio labor (fetchKiewitDivLabor).
    ['kiewit labor', 'kiewit', { limit: '50000' }, true],
    ['mansio labor', 'mansio', { limit: '50000' }, false],
  ];
  for (const [label, division, extra, hidden] of reads) {
    const r = await daily(U.IC, division, extra);
    const rows = (r.body && r.body.rows) || [];
    // The page's own test (intercompany.html): hidden when the answer says
    // moneyHidden or a row has no `rate`.
    const pageHides = r.body && (r.body.moneyHidden === true || rows.some(x => !('rate' in x)));
    const hours = rows.reduce((s, x) => s + (n(x.labor_hours) || 0), 0);
    assert(`${label}: ${hidden ? 'drawn hidden (no rate on any row, moneyHidden), the hours sent' : 'its money, as before'}`,
      r.statusCode === 200 && rows.length > 0 && hours > 0 && (hidden ? pageHides && !anyKey(rows, MONEY) : !pageHides && rows.every(x => 'rate' in x)), show(r));
  }
}

(async () => {
  try {
    await setup();
    await testReads();
    await testNoPrice();
    await testTruckingHauls();
    await testKeeperAnswers();
    await testSavedBack();
    await testSentLaterUnderLevel3();
    await testIntercompany();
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
