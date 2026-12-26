#!/usr/bin/env node
'use strict';
/**
 * Quarry pay rates and labor dollars are level 3 and admin only, against a
 * real Postgres: the real api/data/[key].js, api/timesheet-entries.js and
 * Mathis's quarry digest, real sign-in tokens, the real requireAuth reading
 * each users row (api/lib/quarry-pay.js has the rules, api/lib/page-money.js
 * the hooks).
 *
 *   reads        Quarry level 1 and 2 are sent fct_quarry_lists,
 *                fct_quarry_daily, fct_quarry_crushing and
 *                fct_quarry_benchmarks without employees' rates, rows' rates
 *                and the labor benchmark, and every answer says moneyHidden,
 *                an empty one too; level 3, admin and platform admins get
 *                them; every answer is no-store; the same through _batch
 *   Intercompany a login reading the daily and crushing rows through its
 *                read-only hatch gets them without rates unless it is Quarry
 *                level 3
 *   saves        below level 3 a stored rate is kept by row id, a new row or
 *                a changed employee takes the list rate, the list's rates and
 *                the labor benchmark are kept; a copy read without pay keeps
 *                them at level 3 too (a login promoted while its tab was
 *                open), and so does a level 3 save that says neither how it
 *                read the record (a page from before: each stored rate it
 *                sends blank is kept, one typed is taken); a save from a copy
 *                read with pay (payShown) is taken, blanks too; a row named
 *                like another record's injected rows (qss-) is kept like any
 *                other; a save the server cannot check is refused (503) and
 *                writes nothing, and so is one whose payroll rows could not
 *                be read; one that changes nothing writes nothing; one that
 *                lands between a save's read and its write is not written
 *                over, and one whose retry keeps nothing any more is still
 *                written; a benchmark that is not a record is refused below
 *                level 3; a rate typed below level 3 from a copy read with
 *                pay is answered payKept
 *   PATCH        of those records below Quarry level 3: refused
 *   Payroll      level 3 is sent the list's rates (still moneyHidden); an
 *                approver below it is not, nor a re-split's row rate (the
 *                answer says quarryRatesHidden), and its quarry approval or
 *                re-split stores the employee's list rate whatever its modal
 *                sent, or when it sends no quarry fields; an ambiguous
 *                surname takes the default; a re-split keeps the rate the day
 *                was posted at while its employee is the same
 *   turf rows    a turf day's split rows sent to the quarry: below Payroll
 *                level 3 none of GET ?action=split (which says
 *                quarryRatesHidden), the entry list's proposed_split and the
 *                audit log's copies carries their rate; that approver's
 *                approval or re-split sending no rate (or a typed one) is
 *                priced from the list, or keeps the posted rate; so is one
 *                from a window opened there whose login was promoted since
 *                (moneyHidden); the rates level 3 typed are kept row by row
 *                from the entry's own stored split, after an un-approve and
 *                for rows at different rates, until the rows would name
 *                another employee; Payroll level 3 reads and types the rate
 *                as before
 *   stamped rows a quarry day payroll approved, its row stamped by the
 *                injection's write: read below level 3 without its rate or
 *                the stamps; a level 2 save of that copy, unchanged or with an
 *                edit, keeps the stored rates and the payroll row whole
 *   Mathis       the quarry digest holds every figure with labor in it below
 *                Quarry level 3
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db> node scripts/test-quarry-pay-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own. Invented names only.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'quarry-pay-test-secret';
process.env.DATABASE_URL = URL;

const CO = 'QPAYTEST';
const pool = new Pool({ connectionString: URL, max: 8 });

// The driver the handlers get: each statement as the neon driver sends it.
// `failOn(text, values)` (when set) makes a statement it answers true for
// throw, as a dropped connection would. `holdAfter(text, values)` (when set)
// holds a statement's answer that many milliseconds, as a slow network does.
let failOn = null;
let holdAfter = null;
const origLoad = Module._load;
Module._load = function (request) {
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
  return origLoad.apply(this, arguments);
};

const ROOT = path.resolve(__dirname, '..');
const jwt = require('jsonwebtoken');
const { MIN_PAGE_REV } = require(path.join(ROOT, 'api/lib/page-rev.js'));
const { accessFromRow } = require(path.join(ROOT, 'api/lib/auth.js'));
const H = {
  data:  require(path.join(ROOT, 'api/data/[key].js')),
  ts:    require(path.join(ROOT, 'api/timesheet-entries.js')),
  audit: require(path.join(ROOT, 'api/timesheet-audit-log.js')),
};
const digests = require(path.join(ROOT, 'api/lib/mathis-digests.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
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
const get   = (key, u) => call(H.data, 'GET', { key }, undefined, u);
const batch = (keys, u) => call(H.data, 'GET', { key: '_batch', keys: keys.join(',') }, undefined, u);
const put   = (key, value, u, extra) => call(H.data, 'PUT', { key }, Object.assign({ value }, extra || {}), u);
const patch = (key, fields, u) => call(H.data, 'PATCH', { key }, { fields }, u);
const show  = r => `${r.statusCode} ${J(r.body)}`;
const noStoreOf = r => /no-store/.test(String(r.headers['cache-control'] || ''));

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  Q_ADMIN: { quarry: 'admin' }, Q_L3: { quarry: 'level3' }, Q_L2: { quarry: 'level2' }, Q_L1: { quarry: 'level1' },
  IC_ONLY: { intercompany: 'level3' }, IC_Q3: { intercompany: 'level2', quarry: 'level3' }, IC_Q2: { intercompany: 'admin', quarry: 'level2' },
  PR3_Q1: { payroll: 'level3', quarry: 'level1' }, PR1_Q1: { payroll: 'level1', quarry: 'level1' },
  PR_UP: { payroll: 'level1', quarry: 'level1' },
  T_ADMIN_Q2: { turf: 'admin', quarry: 'level2' },
  PROMOTED: { quarry: 'level2' },
  WORKER: { timesheet: 'level1' },
  PLAT: null,
};
const U = {};
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Quarry Pay Test', $2)`,
    [CO, ['turf', 'quarry', 'intercompany', 'payroll', 'timesheet']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const plat = roles === null;
    // Logins are last names, as on the timesheets (WORKER is "two").
    const username = name === 'WORKER' ? 'two' : ('qp_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, plat ? 'admin' : 'level1', plat, plat ? null : J(roles)]);
    const token = jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' },
      process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, token, username, roles };
  }
}
async function teardown() {
  try { await q(`DELETE FROM timesheet_entries WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  for (const t of ['quarry_daily_entries', 'quarry_crushing_entries', 'quarry_employees', 'quarry_locations', 'quarry_products', 'quarry_customers', 'quarry_equipment', 'quarry_tasks']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  }
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  try { await q(`DELETE FROM timesheet_audit WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
const setRoles = (u, roles) => q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [J(roles), u.id]);

// ── Records (invented) ───────────────────────────────────────────────────
const E1 = { id: 'emp-1', name: 'Test Employee One',   rate: 20 };
const E2 = { id: 'emp-2', name: 'Test Employee Two',   rate: 30 };
const E3 = { id: 'emp-3', name: 'Test Employee Three', rate: 40 };
const LISTS = () => ({ location: [{ id: 'loc-1', name: 'Pit 10' }], product: [{ id: 'prod-1', name: 'Product 7A' }],
  customer: [], equipment: [{ id: 'eq-1', name: 'Test Machine' }], tasks: [{ id: 'task-1', name: 'Loading' }],
  employees: [E1, E2, E3].map(e => Object.assign({}, e)) });
const day = (id, e, extra) => Object.assign({ id, date: '2026-06-01', locationId: 'loc-1', locationName: 'Pit 10',
  employeeId: e.id, employeeName: e.name, equipmentId: 'eq-1', equipmentName: 'Test Machine', taskId: 'task-1', taskName: 'Loading',
  hours: 8, rate: e.rate, fuelGallons: 10, ppg: 4 }, extra || {});
const crush = (id, e, extra) => Object.assign({ id, date: '2026-06-01', locationId: 'loc-1', locationName: 'Pit 10',
  employeeId: e.id, employeeName: e.name, productId: 'prod-1', productName: 'Product 7A', comments: '',
  hourlyRate: e.rate, hours: 8, fuelGallons: 10, fuelCost: 4, loadsToCrusher: 20, tonsPerLoad: 25, hoursCrushing: 6 }, extra || {});
const DAILY = () => [day('d-1', E1), day('d-2', E2), day('d-3', E3)];
const CRUSH = () => [crush('c-1', E1), crush('c-2', E2), crush('c-3', E3)];
const BENCH = () => ({ laborRate: 32, ranges: { price: { lo: 11, hi: 17 }, labor: { lo: 25, hi: 35 } } });

async function seed(key, value) {
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 minute')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [CO + ':' + key, J(value)]);
}
const rowOf = async key => (await q(`SELECT value, updated_at FROM app_data WHERE key = $1`, [CO + ':' + key]))[0];
const blob  = async key => { const r = await rowOf(key); return r ? r.value : undefined; };
async function seedAll() {
  await seed('fct_quarry_lists', LISTS());
  await seed('fct_quarry_daily', DAILY());
  await seed('fct_quarry_crushing', CRUSH());
  await seed('fct_quarry_benchmarks', BENCH());
}
const PAY_KEYS = ['fct_quarry_lists', 'fct_quarry_daily', 'fct_quarry_crushing', 'fct_quarry_benchmarks'];
const rateOf = (rows, id, f) => { const r = (rows || []).find(x => x && x.id === id); return r ? r[f] : 'missing'; };
const empRate = (lists, id) => { const e = ((lists && lists.employees) || []).find(x => x && x.id === id); return e ? e.rate : 'missing'; };
// Whether any pay field is in a value as sent.
function carriesPay(key, v) {
  if (key === 'fct_quarry_lists') return ((v && v.employees) || []).some(e => e && Object.prototype.hasOwnProperty.call(e, 'rate'));
  if (key === 'fct_quarry_daily') return (v || []).some(r => r && Object.prototype.hasOwnProperty.call(r, 'rate'));
  if (key === 'fct_quarry_crushing') return (v || []).some(r => r && Object.prototype.hasOwnProperty.call(r, 'hourlyRate'));
  return Boolean(v) && (Object.prototype.hasOwnProperty.call(v, 'laborRate') || Boolean(v.ranges && v.ranges.labor));
}

async function main() {
  await setup();
  await seedAll();

  console.log('\nReads: level 1 and 2 are sent no pay; level 3, admin and platform admins are');
  for (const who of ['Q_L2', 'Q_L1', 'T_ADMIN_Q2']) {
    for (const key of PAY_KEYS) {
      const r = await get(key, U[who]);
      assert(`${who} GET ${key}: 200, no pay in it, moneyHidden, no-store`,
        r.statusCode === 200 && !carriesPay(key, r.body.value) && r.body.moneyHidden === true && noStoreOf(r), show(r));
    }
  }
  {
    const r = await get('fct_quarry_daily', U.Q_L2);
    const d1 = (r.body.value || []).find(x => x.id === 'd-1') || {};
    assert('  the rest of a row comes as stored (hours, fuel, employee)', d1.hours === 8 && d1.fuelGallons === 10 && d1.employeeName === E1.name, J(d1));
    const l = await get('fct_quarry_lists', U.Q_L2);
    assert('  the employees are listed by name, without rates', ((l.body.value || {}).employees || []).map(e => e.name).join('|') === [E1, E2, E3].map(e => e.name).join('|'), J(l.body));
    const b = await get('fct_quarry_benchmarks', U.Q_L2);
    assert('  the other benchmark ranges come as stored', b.body.value && b.body.value.ranges && b.body.value.ranges.price && b.body.value.ranges.price.hi === 17, J(b.body));
  }
  for (const who of ['Q_L3', 'Q_ADMIN', 'PLAT', 'IC_Q3']) {
    for (const key of PAY_KEYS) {
      const r = await get(key, U[who]);
      assert(`${who} GET ${key}: pay as stored, no moneyHidden, no-store`,
        r.statusCode === 200 && carriesPay(key, r.body.value) && !r.body.moneyHidden && noStoreOf(r), show(r));
    }
  }
  {
    const r = await get('fct_quarry_daily', U.Q_ADMIN);
    assert('a Quarry admin is not taken for below level 3 (the rates are the stored ones)', rateOf(r.body.value, 'd-3', 'rate') === 40, show(r));
  }
  {
    await q(`DELETE FROM app_data WHERE key = $1`, [CO + ':fct_quarry_benchmarks']);
    const r = await get('fct_quarry_benchmarks', U.Q_L2);
    assert('level 2 GET of a record not saved yet: still says moneyHidden', r.statusCode === 200 && r.body.value === null && r.body.moneyHidden === true, show(r));
    const r3 = await get('fct_quarry_benchmarks', U.Q_L3);
    assert('  level 3: no moneyHidden', r3.statusCode === 200 && !r3.body.moneyHidden, show(r3));
    await seed('fct_quarry_benchmarks', BENCH());
  }
  {
    const r = await batch(PAY_KEYS.concat(['fct_quarry_sales']), U.Q_L2);
    const v = r.body.values || {};
    assert('level 2 _batch: no pay in any of the four, each named under moneyHidden, no-store',
      r.statusCode === 200 && PAY_KEYS.every(k => k in v && !carriesPay(k, v[k]))
        && PAY_KEYS.every(k => (r.body.moneyHidden || []).includes(k)) && !(r.body.moneyHidden || []).includes('fct_quarry_sales') && noStoreOf(r), show(r));
    const r3 = await batch(PAY_KEYS, U.Q_L3);
    const v3 = r3.body.values || {};
    assert('level 3 _batch: pay as stored, nothing named under moneyHidden',
      r3.statusCode === 200 && PAY_KEYS.every(k => carriesPay(k, v3[k])) && !(r3.body.moneyHidden || []).length, show(r3));
  }

  console.log('\nIntercompany logins reading the quarry rows through the read-only hatch');
  for (const who of ['IC_ONLY', 'IC_Q2']) {
    for (const key of ['fct_quarry_daily', 'fct_quarry_crushing']) {
      const r = await get(key, U[who]);
      assert(`${who} GET ${key}: rows with their hours, no rates, moneyHidden`,
        r.statusCode === 200 && (r.body.value || []).length === 3 && !carriesPay(key, r.body.value)
          && (r.body.value || []).every(x => x.hours === 8) && r.body.moneyHidden === true, show(r));
    }
  }
  {
    const r = await get('fct_quarry_daily', U.IC_Q3);
    assert('an Intercompany login that is Quarry level 3: the rates', rateOf(r.body.value, 'd-2', 'rate') === 30, show(r));
    const w = await put('fct_quarry_daily', [], U.IC_ONLY);
    assert('  the hatch stays read-only (a save from an Intercompany-only login: 403)', w.statusCode === 403, show(w));
  }

  console.log('\nSaves below level 3 keep the stored pay');
  {
    const sent = [
      day('d-1', E1, { rate: '', hours: 9 }),          // rate blanked, hours edited
      day('d-2', E2, { rate: 99 }),                    // rate changed
      day('d-3', E1, { rate: '' }),                    // employee changed to One
      day('d-4', E2, { rate: '' }),                    // a new row for Two
      day('d-5', { id: '', name: '' }, { rate: 77 }),  // a new row with no employee
    ];
    const r = await put('fct_quarry_daily', sent, U.Q_L2);
    const v = await blob('fct_quarry_daily');
    assert('level 2 PUT of daily: 200', r.statusCode === 200, show(r));
    assert('  a blanked rate: the stored one kept, the hours edit taken', rateOf(v, 'd-1', 'rate') === 20 && v.find(x => x.id === 'd-1').hours === 9, J(v));
    assert('  a changed rate: the stored one kept', rateOf(v, 'd-2', 'rate') === 30, J(v));
    assert('  an employee changed: that employee\'s list rate', rateOf(v, 'd-3', 'rate') === 20, J(v));
    assert('  a new row: its employee\'s list rate', rateOf(v, 'd-4', 'rate') === 30, J(v));
    assert('  a new row with no employee: blank, whatever was sent', rateOf(v, 'd-5', 'rate') === '', J(v));
    const mirror = await q(`SELECT id, rate::float AS rate FROM quarry_daily_entries WHERE company_code = $1 ORDER BY id`, [CO]);
    assert('  the mirror table holds the kept rates', mirror.find(m => m.id === 'd-2') && mirror.find(m => m.id === 'd-2').rate === 30, J(mirror));
  }
  {
    await seed('fct_quarry_crushing', CRUSH());
    const sent = [crush('c-1', E1, { hourlyRate: '' }), crush('c-2', E3, { hourlyRate: 5 }), crush('c-3', E3, { hourlyRate: 1 }), crush('c-4', E1, { hourlyRate: 500 })];
    const r = await put('fct_quarry_crushing', sent, U.Q_L1);
    const v = await blob('fct_quarry_crushing');
    assert('level 1 PUT of crushing: stored kept by id, a changed employee and a new row priced from the list',
      r.statusCode === 200 && rateOf(v, 'c-1', 'hourlyRate') === 20 && rateOf(v, 'c-2', 'hourlyRate') === 40
        && rateOf(v, 'c-3', 'hourlyRate') === 40 && rateOf(v, 'c-4', 'hourlyRate') === 20, `${show(r)} ${J(v)}`);
  }
  {
    const sent = LISTS();
    sent.employees[0].rate = 99;                               // changed
    delete sent.employees[1].rate;                             // left out
    sent.employees[2].rate = '';                               // blanked
    sent.employees.push({ id: 'emp-4', name: 'Test Employee Four', rate: 50 });   // added
    const r = await put('fct_quarry_lists', sent, U.Q_L2);
    const v = await blob('fct_quarry_lists');
    assert('level 2 PUT of the lists: every stored rate kept, one added at this level has none',
      r.statusCode === 200 && empRate(v, 'emp-1') === 20 && empRate(v, 'emp-2') === 30 && empRate(v, 'emp-3') === 40 && empRate(v, 'emp-4') === null,
      `${show(r)} ${J(v && v.employees)}`);
    const m = await q(`SELECT id, rate::float AS rate FROM quarry_employees WHERE company_code = $1 ORDER BY id`, [CO]);
    assert('  the mirror table too', J(m.map(x => x.rate)) === J([20, 30, 40, null]), J(m));
    await seed('fct_quarry_lists', LISTS());
  }
  {
    const r = await put('fct_quarry_benchmarks', { laborRate: 30, ranges: { price: { lo: 12, hi: 18 }, labor: { lo: 24, hi: 36 } } }, U.Q_L2);
    const v = await blob('fct_quarry_benchmarks');
    assert('level 2 PUT of the benchmarks: the labor rate and range kept, another range taken',
      r.statusCode === 200 && v.laborRate === 32 && v.ranges.labor.lo === 25 && v.ranges.labor.hi === 35 && v.ranges.price.lo === 12, `${show(r)} ${J(v)}`);
  }
  {
    // Payroll injects a row while the tab is open: the guard keeps it whole.
    await seed('fct_quarry_daily', DAILY().concat([day('tsq-7-1', E2, { rate: 30 })]));
    const r = await put('fct_quarry_daily', DAILY().map(x => Object.assign({}, x, { rate: '' })), U.Q_L2);
    const v = await blob('fct_quarry_daily');
    assert('a payroll row the save left out is kept whole, its rate with it', r.statusCode === 200 && rateOf(v, 'tsq-7-1', 'rate') === 30 && rateOf(v, 'd-3', 'rate') === 40, J(v));
  }
  {
    await seed('fct_quarry_daily', DAILY());
    const before = await rowOf('fct_quarry_daily');
    const r = await put('fct_quarry_daily', DAILY().map(x => Object.assign({}, x, { rate: '' })), U.Q_L2);
    const after = await rowOf('fct_quarry_daily');
    assert('a level 2 save that changes nothing: 200, nothing written (updated_at as stored)',
      r.statusCode === 200 && new Date(after.updated_at).getTime() === new Date(before.updated_at).getTime()
        && r.body.updated_at === new Date(before.updated_at).toISOString(), `${show(r)} ${before.updated_at} ${after.updated_at}`);
  }

  console.log('\nA copy read without pay, saved at level 3 (a login promoted while its tab was open)');
  for (const [key, rows, f] of [['fct_quarry_daily', DAILY, 'rate'], ['fct_quarry_crushing', CRUSH, 'hourlyRate']]) {
    for (const flagged of [true, false]) {
      await setRoles(U.PROMOTED, { quarry: 'level2' });
      await seed(key, rows());
      const read = await get(key, U.PROMOTED);
      await setRoles(U.PROMOTED, { quarry: 'level3' });
      const copy = (read.body.value || []).map(x => Object.assign({}, x, { [f]: '', hours: 7 }));
      const r = await put(key, copy, U.PROMOTED, flagged ? { moneyHidden: true } : {});
      const v = await blob(key);
      assert(`${key}, ${flagged ? 'the new page (moneyHidden: true)' : 'a page from before (no flag, every rate blank)'}: every stored rate kept, the hours taken`,
        r.statusCode === 200 && rateOf(v, rows()[0].id, f) === 20 && rateOf(v, rows()[1].id, f) === 30 && rateOf(v, rows()[2].id, f) === 40
          && v.every(x => x.hours === 7), `${show(r)} ${J(v)}`);
    }
  }
  {
    await seed('fct_quarry_lists', LISTS());
    const sent = LISTS(); sent.employees.forEach(e => { e.rate = ''; });
    const r = await put('fct_quarry_lists', sent, U.Q_L3);
    const v = await blob('fct_quarry_lists');
    assert('level 3 PUT of the lists with every rate blank, no flag: kept', r.statusCode === 200 && empRate(v, 'emp-1') === 20 && empRate(v, 'emp-3') === 40, J(v));
    const one = LISTS(); one.employees[1].rate = '';
    const r1 = await put('fct_quarry_lists', one, U.Q_L3, { payShown: true });
    const v1 = await blob('fct_quarry_lists');
    assert('  one rate blanked among three from a copy read with pay (payShown): taken', r1.statusCode === 200 && empRate(v1, 'emp-2') === '' && empRate(v1, 'emp-1') === 20, J(v1));
    await seed('fct_quarry_lists', LISTS());
  }
  {
    await seed('fct_quarry_daily', DAILY());
    const sent = DAILY(); sent[0].rate = '';
    const r = await put('fct_quarry_daily', sent, U.Q_L3, { payShown: true });
    const v = await blob('fct_quarry_daily');
    assert('level 3 PUT of daily blanking one rate among three, payShown: taken', r.statusCode === 200 && rateOf(v, 'd-1', 'rate') === '' && rateOf(v, 'd-2', 'rate') === 30, J(v));
    const ch = DAILY(); ch[1].rate = 33; ch.push(day('d-9', E3, { rate: 41 }));
    const r2 = await put('fct_quarry_daily', ch, U.Q_L3);
    const v2 = await blob('fct_quarry_daily');
    assert('  level 3 changing a rate and adding a row with its own: taken as sent', r2.statusCode === 200 && rateOf(v2, 'd-2', 'rate') === 33 && rateOf(v2, 'd-9', 'rate') === 41, J(v2));
    const bm = await put('fct_quarry_benchmarks', { laborRate: 28, ranges: { labor: { lo: 20, hi: 30 } } }, U.Q_ADMIN);
    const vb = await blob('fct_quarry_benchmarks');
    assert('  a Quarry admin sets the labor benchmark', bm.statusCode === 200 && vb.laborRate === 28 && vb.ranges.labor.hi === 30, J(vb));
    await seed('fct_quarry_benchmarks', BENCH());
  }

  console.log('\nA page from before this change, read at level 2, its login then promoted to level 3 (no flag)');
  {
    // Its copy holds every rate blank (the server sent none); one rate typed.
    await seed('fct_quarry_daily', DAILY());
    const sent = DAILY().map(x => Object.assign({}, x, { rate: '' })); sent[0].rate = 25;
    const r = await put('fct_quarry_daily', sent, U.Q_L3);
    const v = await blob('fct_quarry_daily');
    assert('daily: the rate typed is taken, the rows nobody touched keep theirs',
      r.statusCode === 200 && rateOf(v, 'd-1', 'rate') === 25 && rateOf(v, 'd-2', 'rate') === 30 && rateOf(v, 'd-3', 'rate') === 40, `${show(r)} ${J(v)}`);
    await seed('fct_quarry_lists', LISTS());
    const l = LISTS(); l.employees.forEach(e => { e.rate = ''; }); l.employees[0].rate = 22;
    const rl = await put('fct_quarry_lists', l, U.Q_L3);
    const vl = await blob('fct_quarry_lists');
    assert('the lists: the rate typed is taken, the others kept',
      rl.statusCode === 200 && empRate(vl, 'emp-1') === 22 && empRate(vl, 'emp-2') === 30 && empRate(vl, 'emp-3') === 40, `${show(rl)} ${J(vl && vl.employees)}`);
    await seed('fct_quarry_lists', LISTS());
    // Only one row has a rate stored: an hours edit keeps it.
    await seed('fct_quarry_crushing', [crush('c-1', E1), crush('c-2', E2, { hourlyRate: '' }), crush('c-3', E3, { hourlyRate: '' })]);
    const rc = await put('fct_quarry_crushing', CRUSH().map(x => Object.assign({}, x, { hourlyRate: '', hours: 6 })), U.Q_L3);
    const vc = await blob('fct_quarry_crushing');
    assert('crushing with one rated row: an hours edit keeps that rate',
      rc.statusCode === 200 && rateOf(vc, 'c-1', 'hourlyRate') === 20 && vc.every(x => x.hours === 6), `${show(rc)} ${J(vc)}`);
    await seed('fct_quarry_crushing', CRUSH());
  }
  {
    // The flag, not the blanks: a promoted tab's own save (moneyHidden).
    await seed('fct_quarry_benchmarks', BENCH());
    const rb = await put('fct_quarry_benchmarks', { laborRate: 30, ranges: { price: { lo: 12, hi: 18 }, labor: { lo: 24, hi: 36 } } }, U.Q_L3, { moneyHidden: true });
    const vb = await blob('fct_quarry_benchmarks');
    assert('a level 3 save flagged moneyHidden: the labor benchmark as stored (the page\'s defaults are not taken)',
      rb.statusCode === 200 && vb.laborRate === 32 && vb.ranges.labor.lo === 25 && vb.ranges.labor.hi === 35 && vb.ranges.price.lo === 12, `${show(rb)} ${J(vb)}`);
    await seed('fct_quarry_daily', DAILY());
    const rd = await put('fct_quarry_daily', [day('d-1', E3, { rate: '' }), day('d-2', E2, { rate: '' }), day('d-3', E3, { rate: '' })], U.Q_L3, { moneyHidden: true });
    const vd = await blob('fct_quarry_daily');
    assert('  flagged, a row whose employee changed takes the new employee\'s list rate',
      rd.statusCode === 200 && rateOf(vd, 'd-1', 'rate') === 40 && rateOf(vd, 'd-2', 'rate') === 30, `${show(rd)} ${J(vd)}`);
    await seed('fct_quarry_benchmarks', BENCH());
    await seed('fct_quarry_daily', DAILY());
  }

  console.log('\nEdges of the keep');
  {
    // A row named like Quarry Sales' injected rows (qss-) in Daily or Crushing
    // is an ordinary row there: the guard does not cover the prefix in them.
    await seed('fct_quarry_daily', DAILY().concat([day('tsq-77-0', E2, { rate: 30 })]));
    const sent = DAILY().slice(0, 2).map(x => Object.assign({}, x, { rate: '' })).concat([day('qss-x', E3, { rate: 500 })]);
    const r = await put('fct_quarry_daily', sent, U.Q_L2, { moneyHidden: true });
    const v = await blob('fct_quarry_daily');
    assert('level 2 PUT of daily with a row named qss-x typed at 500: priced from the list (40)',
      r.statusCode === 200 && rateOf(v, 'qss-x', 'rate') === 40 && rateOf(v, 'tsq-77-0', 'rate') === 30, `${show(r)} ${J(v)}`);
    await seed('fct_quarry_crushing', CRUSH());
    const rc = await put('fct_quarry_crushing', CRUSH().map(x => Object.assign({}, x, { hourlyRate: '' })).concat([crush('qss-y', E1, { hourlyRate: 400 })]), U.Q_L2, { moneyHidden: true });
    const vc = await blob('fct_quarry_crushing');
    assert('  crushing qss-y typed at 400: priced from the list (20)', rc.statusCode === 200 && rateOf(vc, 'qss-y', 'hourlyRate') === 20, `${show(rc)} ${J(vc)}`);
    await seed('fct_quarry_crushing', CRUSH());
  }
  {
    // A new row matched to the list by id, else by name.
    await seed('fct_quarry_daily', DAILY());
    const sent = DAILY().map(x => Object.assign({}, x, { rate: '' })).concat([
      day('d-n1', { id: '', name: 'Test Employee Three' }, { rate: '' }),
      day('d-n2', { id: 'emp-3', name: 'Someone Renamed' }, { rate: '' }),
    ]);
    const r = await put('fct_quarry_daily', sent, U.Q_L2, { moneyHidden: true });
    const v = await blob('fct_quarry_daily');
    assert('a new row naming its employee only by name: that list rate (40)', r.statusCode === 200 && rateOf(v, 'd-n1', 'rate') === 40, `${show(r)} ${J(v)}`);
    assert('  a new row whose employee id is on the list under another name: the id\'s rate (40)', rateOf(v, 'd-n2', 'rate') === 40, J(v));
    await seed('fct_quarry_daily', DAILY());
  }
  {
    // A labor range sent below level 3 where none is stored: not taken.
    await seed('fct_quarry_benchmarks', { laborRate: 32, ranges: { price: { lo: 11, hi: 17 } } });
    const r = await put('fct_quarry_benchmarks', { laborRate: 30, ranges: { price: { lo: 12, hi: 18 }, labor: { lo: 1, hi: 2 } } }, U.Q_L2, { moneyHidden: true });
    const v = await blob('fct_quarry_benchmarks');
    assert('level 2 PUT of the benchmarks with a labor range where none is stored: none stored',
      r.statusCode === 200 && v.laborRate === 32 && !(v.ranges && v.ranges.labor) && v.ranges.price.lo === 12, `${show(r)} ${J(v)}`);
    await seed('fct_quarry_benchmarks', BENCH());
    for (const bad of [null, [], 'x']) {
      const rb = await put('fct_quarry_benchmarks', bad, U.Q_L2, { moneyHidden: true });
      const vb = await blob('fct_quarry_benchmarks');
      assert(`level 2 PUT of the benchmarks as ${J(bad)}: refused (403), the labor benchmark as stored`,
        rb.statusCode === 403 && vb && vb.laborRate === 32 && vb.ranges.labor.hi === 35, `${show(rb)} ${J(vb)}`);
    }
    const r3 = await put('fct_quarry_benchmarks', null, U.Q_L3, { payShown: true });
    assert('  level 3 may still save it as it likes (a guard)', r3.statusCode === 200, show(r3));
    await seed('fct_quarry_benchmarks', BENCH());
  }
  {
    // A login moved below level 3 while its page (read with pay) was open.
    await seed('fct_quarry_daily', DAILY());
    const sent = DAILY(); sent[0].rate = 99;
    const r = await put('fct_quarry_daily', sent, U.Q_L2, { payShown: true });
    const v = await blob('fct_quarry_daily');
    assert('level 2 save from a copy read with pay, a rate typed: not stored, the answer says payKept',
      r.statusCode === 200 && r.body.payKept === true && rateOf(v, 'd-1', 'rate') === 20, `${show(r)} ${J(v)}`);
    const sent2 = DAILY(); sent2[1].hours = 9;
    const r2 = await put('fct_quarry_daily', sent2, U.Q_L2, { payShown: true });
    assert('  the same copy with its rates as read and an hours edit: taken, no payKept', r2.statusCode === 200 && !r2.body.payKept && (await blob('fct_quarry_daily')).find(x => x.id === 'd-2').hours === 9, show(r2));
    const hid = DAILY().map(x => { const y = Object.assign({}, x); delete y.rate; return y; });
    const r3 = await put('fct_quarry_daily', hid, U.Q_L2, { moneyHidden: true });
    assert('  a copy read without pay: never payKept', r3.statusCode === 200 && !r3.body.payKept, show(r3));
    await seed('fct_quarry_daily', DAILY());
  }

  console.log('\nA save the server cannot check writes nothing');
  {
    await seed('fct_quarry_daily', DAILY());
    const before = await rowOf('fct_quarry_daily');
    failOn = text => /SELECT value, updated_at[^;]*FROM app_data/.test(text);
    const r = await put('fct_quarry_daily', DAILY().map(x => Object.assign({}, x, { rate: '' })), U.Q_L2);
    failOn = null;
    const after = await rowOf('fct_quarry_daily');
    assert('the stored daily rows unreadable: 503, nothing written', r.statusCode === 503 && J(after.value) === J(before.value), `${show(r)} ${J(after.value)}`);
    failOn = (text, values) => /SELECT value FROM app_data WHERE key/.test(text) && values.some(v => String(v) === CO + ':fct_quarry_lists');
    const r2 = await put('fct_quarry_crushing', CRUSH().map(x => Object.assign({}, x, { hourlyRate: '' })), U.Q_L2);
    failOn = null;
    assert('the list a new row is priced from unreadable: 503', r2.statusCode === 503, show(r2));
  }
  {
    // The payroll rows' guard cannot read what is stored (its own read, after
    // the keep's): refused, not stored as sent (the copy holds no payroll rate).
    await seed('fct_quarry_daily', DAILY().concat([day('tsq-77-0', E2, { rate: 30 })]));
    let sawKeep = false;
    failOn = (text, values) => {
      if (/SELECT value, updated_at/.test(text)) { sawKeep = true; return false; }
      return sawKeep && /^SELECT value FROM app_data WHERE key = \$1$/.test(text.trim()) && String(values[0]) === CO + ':fct_quarry_daily';
    };
    const sent = DAILY().map(x => Object.assign({}, x, { rate: '' })).concat([Object.assign(day('tsq-77-0', E2), { rate: '' })]);
    sent[0].hours = 9;
    const r = await put('fct_quarry_daily', sent, U.Q_L2, { moneyHidden: true });
    failOn = null;
    const v = await blob('fct_quarry_daily');
    assert('the payroll rows unreadable on a level 2 save: 503, the payroll row keeps its rate, nothing written',
      r.statusCode === 503 && rateOf(v, 'tsq-77-0', 'rate') === 30 && v.find(x => x.id === 'd-1').hours === 8, `${show(r)} ${J(v)}`);
  }
  {
    // A level 3 save lands between a level 2 save's read and its write.
    await seed('fct_quarry_daily', DAILY());
    let held = false;
    holdAfter = text => { if (!held && /SELECT value, updated_at/.test(text)) { held = true; return 300; } return 0; };
    const hidden = DAILY().map(x => { const y = Object.assign({}, x); delete y.rate; return y; });
    hidden[1].hours = 9;
    const slow = put('fct_quarry_daily', hidden, U.Q_L2, { moneyHidden: true });
    await new Promise(r => setTimeout(r, 60));
    const l3 = DAILY(); l3[0].rate = 25;
    const fast = await put('fct_quarry_daily', l3, U.Q_L3, { payShown: true });
    const r = await slow;
    holdAfter = null;
    const v = await blob('fct_quarry_daily');
    assert('level 3 changes a rate while a level 2 save is between its read and its write: both land',
      fast.statusCode === 200 && r.statusCode === 200 && rateOf(v, 'd-1', 'rate') === 25 && v.find(x => x.id === 'd-2').hours === 9 && rateOf(v, 'd-2', 'rate') === 30,
      `${show(fast)} ${show(r)} ${J(v)}`);
    await seed('fct_quarry_daily', DAILY());
  }
  {
    // A level 3 save from a page built before this change (it says neither
    // moneyHidden nor payShown) sends d-1's stored rate blank, which is kept,
    // and types d-2's hours. Between its read and its write a level 3 save
    // clears d-1's rate. Its retry keeps nothing then: it is written on the
    // value it read again, not refused (never a 503 for that), the clear
    // stands and the hours land.
    await seed('fct_quarry_daily', DAILY());
    let raced = null;
    holdAfter = (text, values) => {
      if (raced || !/updated_at::text AS stamp/.test(text) || String(values[0]) !== CO + ':fct_quarry_daily') return 0;
      const cleared = DAILY(); cleared[0].rate = '';
      raced = pool.query(`UPDATE app_data SET value = $2::jsonb, updated_at = NOW() WHERE key = $1`, [CO + ':fct_quarry_daily', J(cleared)]);
      return 200;
    };
    const sent = DAILY(); sent[0].rate = ''; sent[1].hours = 9;
    const r = await put('fct_quarry_daily', sent, U.Q_L3);
    holdAfter = null;
    if (raced) await raced;
    const v = await blob('fct_quarry_daily');
    assert('a page from before this change keeps a blank rate, and level 3 clears that rate between its read and its write: 200, the clear stands and the hours land',
      raced && r.statusCode === 200 && rateOf(v, 'd-1', 'rate') === '' && v.find(x => x.id === 'd-2').hours === 9 && rateOf(v, 'd-2', 'rate') === 30 && rateOf(v, 'd-3', 'rate') === 40,
      `${show(r)} ${J(v)}`);
    await seed('fct_quarry_daily', DAILY());
  }

  console.log('\nPartial updates (PATCH)');
  {
    const r = await patch('fct_quarry_lists', { employees: [] }, U.Q_L2);
    const v = await blob('fct_quarry_lists');
    assert('level 2 PATCH of the lists: 403, nothing changed', r.statusCode === 403 && empRate(v, 'emp-1') === 20, show(r));
    const r1 = await patch('fct_quarry_benchmarks', { laborRate: 1 }, U.Q_L1);
    assert('level 1 PATCH of the benchmarks: 403', r1.statusCode === 403, show(r1));
    const r3 = await patch('fct_quarry_benchmarks', { laborRate: 31 }, U.Q_L3);
    assert('level 3 PATCH of the benchmarks: lands (a guard)', r3.statusCode === 200 && (await blob('fct_quarry_benchmarks')).laborRate === 31, show(r3));
    await seed('fct_quarry_benchmarks', BENCH());
  }

  console.log('\nPayroll');
  {
    const r = await get('fct_quarry_lists', U.PR3_Q1);
    assert('Payroll level 3 + Quarry level 1: the list\'s rates (for the approve modal), and moneyHidden by its Quarry level',
      r.statusCode === 200 && empRate(r.body.value, 'emp-2') === 30 && r.body.moneyHidden === true, show(r));
    const r2 = await get('fct_quarry_daily', U.PR3_Q1);
    assert('  never the rows\' rates', r2.statusCode === 200 && !carriesPay('fct_quarry_daily', r2.body.value), show(r2));
    const r1 = await get('fct_quarry_lists', U.PR1_Q1);
    assert('an approver below Payroll level 3 + Quarry level 1: no rates', r1.statusCode === 200 && !carriesPay('fct_quarry_lists', r1.body.value) && r1.body.moneyHidden === true, show(r1));
  }
  for (const [who, want] of [['PR1_Q1', 30], ['PR3_Q1', 99]]) {
    await seed('fct_quarry_daily', DAILY());
    const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division, job_id, job_label, computed_hours, start_time, end_time, submitted_at)
      VALUES ($1, $2, 'two', 'daily', '2026-06-02', 'submitted', 'quarry', 'daily:loc-1', 'Daily — Pit 10', 8, '07:00', '15:00', NOW()) RETURNING id`, [CO, U.WORKER.id]);
    const r = await call(H.ts, 'POST', { action: 'approve', id: String(e.id) },
      { quarry: { rate: 99, fuelGallons: 0, ppg: 0, equipmentName: 'Test Machine', taskName: 'Loading' } }, U[who]);
    const v = await blob('fct_quarry_daily');
    const row = (v || []).find(x => String(x.id).startsWith(`tsq-${e.id}-`));
    assert(`${who} approves a quarry day with 99 typed in the modal: the row stores ${want}`,
      r.statusCode === 200 && row && row.rate === want, `${show(r)} ${J(row)}`);
  }
  {
    // No rate on the list for the employee: the modal's default, whatever was sent.
    await seed('fct_quarry_lists', Object.assign(LISTS(), { employees: [E1, E3] }));
    const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division, job_id, job_label, computed_hours, start_time, end_time, submitted_at)
      VALUES ($1, $2, 'two', 'daily', '2026-06-03', 'submitted', 'quarry', 'crushing:loc-1', 'Crushing — Pit 10', 8, '07:00', '15:00', NOW()) RETURNING id`, [CO, U.WORKER.id]);
    const r = await call(H.ts, 'POST', { action: 'approve', id: String(e.id) },
      { quarry: { hourlyRate: 99, productId: 'prod-1', productName: 'Product 7A' } }, U.PR1_Q1);
    const v = await blob('fct_quarry_crushing');
    const row = (v || []).find(x => String(x.id).startsWith(`tsq-${e.id}-`));
    assert('  an employee with no rate on the list: the approve modal\'s default (26), not the typed 99',
      r.statusCode === 200 && row && row.hourlyRate === 26, `${show(r)} ${J(row)}`);
    await seed('fct_quarry_lists', LISTS());
  }
  {
    // Two employees on the list whose names end in the login: the default.
    await seed('fct_quarry_lists', Object.assign(LISTS(), { employees: [E1, E2, { id: 'emp-5', name: 'Spare Hand Two', rate: 45 }] }));
    await seed('fct_quarry_daily', DAILY());
    const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division, job_id, job_label, computed_hours, start_time, end_time, submitted_at)
      VALUES ($1, $2, 'two', 'daily', '2026-06-04', 'submitted', 'quarry', 'daily:loc-1', 'Daily — Pit 10', 8, '07:00', '15:00', NOW()) RETURNING id`, [CO, U.WORKER.id]);
    const r = await call(H.ts, 'POST', { action: 'approve', id: String(e.id) },
      { quarry: { rate: 99, fuelGallons: 0, ppg: 0, equipmentName: 'Test Machine', taskName: 'Loading' } }, U.PR1_Q1);
    const row = ((await blob('fct_quarry_daily')) || []).find(x => String(x.id).startsWith(`tsq-${e.id}-`));
    assert('  two employees\' names end in the login: the default (26), neither one\'s rate',
      r.statusCode === 200 && row && row.rate === 26, `${show(r)} ${J(row)}`);
    await seed('fct_quarry_lists', LISTS());
  }
  {
    // An approver below Payroll level 3 sends no quarry fields, or not an object.
    await seed('fct_quarry_daily', DAILY());
    const mk = async date => (await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division, job_id, job_label, computed_hours, start_time, end_time, submitted_at)
      VALUES ($1, $2, 'two', 'daily', $3, 'submitted', 'quarry', 'daily:loc-1', 'Daily — Pit 10', 8, '07:00', '15:00', NOW()) RETURNING id`, [CO, U.WORKER.id, date]))[0].id;
    const rowFor = async id => ((await blob('fct_quarry_daily')) || []).find(x => String(x.id).startsWith(`tsq-${id}-`));
    const id1 = await mk('2026-06-05');
    const a = await call(H.ts, 'POST', { action: 'approve', id: String(id1) }, {}, U.PR1_Q1);
    assert('approve with no quarry fields: the row takes the list rate (30), not $0', a.statusCode === 200 && (await rowFor(id1) || {}).rate === 30, `${show(a)} ${J(await rowFor(id1))}`);
    const rs = await call(H.ts, 'POST', { action: 'resplit', id: String(id1) }, {}, U.PR1_Q1);
    assert('  re-split with an empty body: still 30', rs.statusCode === 200 && (await rowFor(id1) || {}).rate === 30, `${show(rs)} ${J(await rowFor(id1))}`);
    const rs2 = await call(H.ts, 'POST', { action: 'resplit', id: String(id1) }, { quarry: '500' }, U.PR1_Q1);
    assert('  re-split with the quarry fields sent as text: still 30', rs2.statusCode === 200 && (await rowFor(id1) || {}).rate === 30, `${show(rs2)} ${J(await rowFor(id1))}`);
    // GET ?action=split: the row's rate for Payroll level 3, none below it.
    const g1 = await call(H.ts, 'GET', { action: 'split', id: String(id1) }, undefined, U.PR1_Q1);
    const row1 = g1.body && g1.body.quarry && g1.body.quarry.row;
    assert('GET ?action=split by an approver below Payroll level 3: the row without its rate',
      g1.statusCode === 200 && row1 && !('rate' in row1) && !('hourlyRate' in row1) && row1.hours === 8 && noStoreOf(g1), show(g1));
    assert('  and says quarryRatesHidden (a payroll page opened at level 3 whose login was lowered since greys its rate box)',
      g1.statusCode === 200 && g1.body.quarryRatesHidden === true, show(g1));
    const g3 = await call(H.ts, 'GET', { action: 'split', id: String(id1) }, undefined, U.PR3_Q1);
    assert('  Payroll level 3: the rate', g3.statusCode === 200 && g3.body.quarry && g3.body.quarry.row && g3.body.quarry.row.rate === 30, show(g3));
    assert('  …and no quarryRatesHidden', g3.statusCode === 200 && !('quarryRatesHidden' in g3.body), show(g3));
  }
  {
    // Payroll level 3 approves a quarry day at a typed rate that is not the
    // list's; an approver below Payroll level 3 (not sent that rate) re-splits
    // it: the posted rate stays, on Daily and on Crushing, whatever its modal
    // sent. Once the row would name another employee (the roster changed),
    // that employee's list rate.
    await seed('fct_quarry_daily', DAILY());
    await seed('fct_quarry_crushing', CRUSH());
    // The roster as the saves above mirrored it, put back at the end; empty
    // here, so the rows posted name the login itself.
    const roster = await q(`SELECT id, name, rate, sort_order FROM quarry_employees WHERE company_code = $1`, [CO]);
    await q(`DELETE FROM quarry_employees WHERE company_code = $1`, [CO]);
    const mk = async (date, job) => (await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division, job_id, job_label, computed_hours, start_time, end_time, submitted_at)
      VALUES ($1, $2, 'two', 'daily', $3, 'submitted', 'quarry', $4, 'Pit 10', 8, '07:00', '15:00', NOW()) RETURNING id`, [CO, U.WORKER.id, date, job]))[0].id;
    const rowIn = async (key, id) => ((await blob(key)) || []).find(x => String(x.id).startsWith(`tsq-${id}-`));
    const dId = await mk('2026-06-08', 'daily:loc-1');
    const a = await call(H.ts, 'POST', { action: 'approve', id: String(dId) },
      { quarry: { rate: 32, fuelGallons: 0, ppg: 0, equipmentName: 'Test Machine', taskName: 'Loading' } }, U.PR3_Q1);
    const before = await rowIn('fct_quarry_daily', dId);
    const rs = await call(H.ts, 'POST', { action: 'resplit', id: String(dId) },
      { quarry: { rate: 26, fuelGallons: 5, ppg: 4, equipmentName: 'Test Machine', taskName: 'Loading' } }, U.PR1_Q1);
    const after = await rowIn('fct_quarry_daily', dId);
    assert('Payroll level 3 posts a quarry Daily day at a typed 32 (the list has 30); a re-split below Payroll level 3 sending 26 keeps 32, and its edit lands',
      a.statusCode === 200 && before && before.rate === 32 && rs.statusCode === 200 && after && after.rate === 32 && after.fuelGallons === 5,
      `${show(a)} ${show(rs)} ${J(before)} ${J(after)}`);
    const rs2 = await call(H.ts, 'POST', { action: 'resplit', id: String(dId) }, {}, U.PR1_Q1);
    assert('  …and one sending no quarry fields keeps it too', rs2.statusCode === 200 && (await rowIn('fct_quarry_daily', dId) || {}).rate === 32,
      `${show(rs2)} ${J(await rowIn('fct_quarry_daily', dId))}`);
    const cId = await mk('2026-06-09', 'crushing:loc-1');
    const ac = await call(H.ts, 'POST', { action: 'approve', id: String(cId) },
      { quarry: { hourlyRate: 33, productId: 'prod-1', productName: 'Product 7A' } }, U.PR3_Q1);
    const rc = await call(H.ts, 'POST', { action: 'resplit', id: String(cId) },
      { quarry: { hourlyRate: 26, productId: 'prod-1', productName: 'Product 7A' } }, U.PR1_Q1);
    const crow = await rowIn('fct_quarry_crushing', cId);
    assert('  the same on Crushing: posted at 33, re-split below Payroll level 3, still 33',
      ac.statusCode === 200 && rc.statusCode === 200 && crow && crow.hourlyRate === 33, `${show(ac)} ${show(rc)} ${J(crow)}`);
    // The roster now names the login's employee: the re-split's row names
    // another employee than the posted one, so it takes that one's list rate.
    await q(`INSERT INTO quarry_employees (id, company_code, name, rate) VALUES ('emp-2', $1, 'Test Employee Two', 30)`, [CO]);
    const rs3 = await call(H.ts, 'POST', { action: 'resplit', id: String(dId) }, { quarry: { rate: 99 } }, U.PR1_Q1);
    const moved = await rowIn('fct_quarry_daily', dId);
    assert('  once the row names another employee (the roster changed), that employee\'s list rate (30), never the typed 99',
      rs3.statusCode === 200 && moved && moved.employeeId === 'emp-2' && moved.rate === 30, `${show(rs3)} ${J(moved)}`);
    await q(`DELETE FROM quarry_employees WHERE company_code = $1`, [CO]);
    for (const r of roster) {
      await q(`INSERT INTO quarry_employees (id, company_code, name, rate, sort_order) VALUES ($1, $2, $3, $4, $5)`, [r.id, CO, r.name, r.rate, r.sort_order]);
    }
    await seed('fct_quarry_daily', DAILY());
    await seed('fct_quarry_crushing', CRUSH());
  }

  console.log('\nA turf day\'s rows sent to the quarry: their pay rate only at Payroll level 3');
  {
    await seed('fct_quarry_lists', LISTS());
    await seed('fct_quarry_daily', DAILY());
    await seed('fct_quarry_crushing', CRUSH());
    // The library on its own.
    let QP = null;
    try { QP = require(path.join(ROOT, 'api/lib/quarry-pay.js')); } catch { QP = null; }
    const hasFn = !!QP && typeof QP.splitDestsForCaller === 'function';
    assert('api/lib/quarry-pay.js has splitDestsForCaller', hasFn);
    if (hasFn) {
      const below = { companyCode: CO, divisionRoles: { payroll: 'level1' }, allowedDivisions: ['payroll'] };
      const l3 = { companyCode: CO, divisionRoles: { payroll: 'level3' }, allowedDivisions: ['payroll'] };
      const rows = [
        { labor_hours: 3, dest: { division: 'quarry', job_id: 'crushing:loc-1', extras: { hourlyRate: 77.77, productName: 'Product 7A' } } },
        { labor_hours: 5, dest: { division: 'quarry', job_id: 'daily:loc-1', extras: { rate: 77.77, fuelGallons: 0 } } },
        { labor_hours: 1, dest: { division: 'trucking', job_id: 'Hauler', extras: { start_time: '06:00', rate: 'kept' } } },
        { labor_hours: 1, cost_code: 'Earthwork' },
      ];
      const out = QP.splitDestsForCaller(rows, below);
      assert('below Payroll level 3: a row sent to the quarry without its rate (rate, hourlyRate), the rest of it as stored; other rows as they are',
        !J(out).includes('77.77') && out[0].dest.extras.productName === 'Product 7A' && out[1].dest.extras.fuelGallons === 0
        && out[2] === rows[2] && out[3] === rows[3] && J(rows).includes('77.77'), J(out));
      assert('  and as stored at level 3', QP.splitDestsForCaller(rows, l3) === rows);
    }

    // Payroll level 3 approves a turf day, 3 hours to Crushing and 5 to Daily,
    // each at a typed 77.77 (the list has 30 for this employee).
    const mk = async date => (await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division, job_id, job_label, computed_hours, start_time, end_time, submitted_at)
      VALUES ($1, $2, 'two', 'daily', $3, 'submitted', 'turf', 'p-turf-1', 'Example Field', 8, '07:00', '15:00', NOW()) RETURNING id`, [CO, U.WORKER.id, date]))[0].id;
    const splitBody = (rate, extra) => Object.assign({ haul_type: '', split: [
      { cost_code: '', sub_code: '', labor_hours: 3, equip_hours: 0, quantity: 0, is_travel: false, is_haul: false,
        dest: { division: 'quarry', job_id: 'crushing:loc-1', job_label: 'Crushing — Pit 10',
          quarry: Object.assign({ productId: 'prod-1', productName: 'Product 7A' }, rate == null ? {} : { hourlyRate: rate }) } },
      { cost_code: '', sub_code: '', labor_hours: 5, equip_hours: 0, quantity: 0, is_travel: false, is_haul: false,
        dest: { division: 'quarry', job_id: 'daily:loc-1', job_label: 'Daily — Pit 10', quarry: rate == null ? {} : { rate } } },
    ] }, extra || {});
    const posted = async id => {
      const c = ((await blob('fct_quarry_crushing')) || []).filter(x => String(x.id).startsWith(`tsq-${id}-`));
      const d = ((await blob('fct_quarry_daily')) || []).filter(x => String(x.id).startsWith(`tsq-${id}-`));
      return J([c.map(x => x.hourlyRate), d.map(x => x.rate)]);
    };
    const tId = await mk('2026-06-15');
    const a = await call(H.ts, 'POST', { action: 'approve', id: String(tId) }, splitBody(77.77), U.PR3_Q1);
    assert('(guard) Payroll level 3 approves it: both quarry rows posted at 77.77',
      a.statusCode === 200 && (await posted(tId)) === J([[77.77], [77.77]]), `${show(a)} ${await posted(tId)}`);

    // The three answers that carry the split.
    const g1 = await call(H.ts, 'GET', { action: 'split', id: String(tId) }, undefined, U.PR1_Q1);
    const sp1 = (g1.body && g1.body.split) || [];
    assert('GET ?action=split below Payroll level 3: the two rows sent to the quarry, without their rate (77.77), says quarryRatesHidden, no-store',
      g1.statusCode === 200 && sp1.length === 2 && !J(g1.body).includes('77.77') && g1.body.quarryRatesHidden === true && noStoreOf(g1)
      && sp1.every(r => r.dest && r.dest.division === 'quarry' && r.dest.extras && !('rate' in r.dest.extras) && !('hourlyRate' in r.dest.extras))
      && (sp1.find(r => /^crushing/.test(r.dest.job_id)) || { dest: { extras: {} } }).dest.extras.productName === 'Product 7A', show(g1));
    const g3 = await call(H.ts, 'GET', { action: 'split', id: String(tId) }, undefined, U.PR3_Q1);
    assert('  Payroll level 3: the rate on each, no quarryRatesHidden',
      g3.statusCode === 200 && (J(g3.body).match(/77\.77/g) || []).length === 2 && !g3.body.quarryRatesHidden, show(g3));
    const list = who => call(H.ts, 'GET', { scope: 'all', status: 'submitted_approved', from: '2026-06-01', to: '2026-06-30' }, undefined, U[who]);
    const mine = r => ((r.body && r.body.entries) || []).find(x => String(x.id) === String(tId));
    const l1 = await list('PR1_Q1'), l3 = await list('PR3_Q1');
    const ps1 = (mine(l1) || {}).proposed_split || [];
    assert('the entry list below Payroll level 3: the split the day was approved with (proposed_split), without the rate',
      l1.statusCode === 200 && ps1.length === 2 && !J(mine(l1)).includes('77.77')
      && ps1.every(r => r.dest && r.dest.extras && !('rate' in r.dest.extras) && !('hourlyRate' in r.dest.extras)), `${l1.statusCode} ${J(mine(l1))}`);
    assert('  Payroll level 3: with it', l3.statusCode === 200 && J(mine(l3)).includes('77.77'), J(mine(l3)));
    const audit = who => call(H.audit, 'GET', { entry_id: String(tId) }, undefined, U[who]);
    const a1 = await audit('PR1_Q1'), a3 = await audit('PR3_Q1');
    const snaps1 = ((a1.body && a1.body.events) || []).filter(ev => ev.snapshot && Array.isArray(ev.snapshot.proposed_split));
    assert('the audit log below Payroll level 3: its copies of the entry carry the split, without the rate',
      a1.statusCode === 200 && snaps1.length >= 1 && !J(a1.body).includes('77.77'), show(a1));
    assert('  Payroll level 3: with it', a3.statusCode === 200 && J(a3.body).includes('77.77'), show(a3).slice(0, 400));

    // Its re-split below Payroll level 3, as this page sends it (no rate,
    // moneyHidden) and as the page from before sends it (a typed rate): the
    // posted rate stays.
    const r1 = await call(H.ts, 'POST', { action: 'resplit', id: String(tId) }, splitBody(null, { moneyHidden: true }), U.PR1_Q1);
    assert('a re-split below Payroll level 3 sending no rate: 200, both rows keep 77.77',
      r1.statusCode === 200 && (await posted(tId)) === J([[77.77], [77.77]]), `${show(r1)} ${await posted(tId)}`);
    const r2 = await call(H.ts, 'POST', { action: 'resplit', id: String(tId) }, splitBody(999), U.PR1_Q1);
    assert('  one sending a typed 999 (the page from before): still 77.77',
      r2.statusCode === 200 && (await posted(tId)) === J([[77.77], [77.77]]), `${show(r2)} ${await posted(tId)}`);
    const re1 = (r1.body && r1.body.entry) || null;
    assert('  its answer\'s entry carries no rate either', !!re1 && !J(r1.body).includes('77.77'), J(r1.body).slice(0, 300));

    // A fresh turf day approved below Payroll level 3 with no rate: the list's (30).
    const fId = await mk('2026-06-16');
    const f1 = await call(H.ts, 'POST', { action: 'approve', id: String(fId) }, splitBody(null, { moneyHidden: true }), U.PR1_Q1);
    assert('a fresh turf day approved below Payroll level 3 sending no rate: each quarry row at the employee\'s list rate (30), never $0',
      f1.statusCode === 200 && (await posted(fId)) === J([[30], [30]]), `${show(f1)} ${await posted(fId)}`);

    // A window opened below Payroll level 3, the login promoted to level 3
    // since: it showed no rate box and sends none, but says moneyHidden.
    await setRoles(U.PR_UP, { payroll: 'level3', quarry: 'level1' });
    const uId = await mk('2026-06-17');
    const u1 = await call(H.ts, 'POST', { action: 'approve', id: String(uId) }, splitBody(null, { moneyHidden: true }), U.PR_UP);
    assert('a window opened below Payroll level 3 whose login was promoted since (moneyHidden, no rate): approved, each row at the list rate (30)',
      u1.statusCode === 200 && (await posted(uId)) === J([[30], [30]]), `${show(u1)} ${await posted(uId)}`);
    const u2 = await call(H.ts, 'POST', { action: 'resplit', id: String(tId) }, splitBody(null, { moneyHidden: true }), U.PR_UP);
    assert('  its re-split of the day level 3 posted at 77.77 keeps 77.77',
      u2.statusCode === 200 && (await posted(tId)) === J([[77.77], [77.77]]), `${show(u2)} ${await posted(tId)}`);

    // Payroll level 3 as before: a typed rate is stored; one sent blank is refused.
    const t3 = await call(H.ts, 'POST', { action: 'resplit', id: String(tId) }, splitBody(81.5), U.PR3_Q1);
    assert('Payroll level 3 re-splits at a typed 81.5: stored as typed',
      t3.statusCode === 200 && (await posted(tId)) === J([[81.5], [81.5]]), `${show(t3)} ${await posted(tId)}`);
    const zId = await mk('2026-06-18');
    const z3 = await call(H.ts, 'POST', { action: 'approve', id: String(zId) }, splitBody(null), U.PR3_Q1);
    assert('  and one sending no rate (and not moneyHidden) is still asked for one, nothing posted',
      z3.statusCode === 400 && /hourly rate/.test(J(z3.body)) && (await posted(zId)) === J([[], []]), `${show(z3)} ${await posted(zId)}`);
    await setRoles(U.PR_UP, PEOPLE.PR_UP);

    // The rates level 3 typed, kept row by row from the entry's own stored
    // split, as level 3's window pre-fills them: after an un-approve (the
    // posted rows are gone; the split the day was approved with keeps them)
    // and on a re-split of rows at different rates (no one posted rate).
    // The roster names the login's employee (Test Employee Two) here.
    const roster = await q(`SELECT id, name, rate, sort_order FROM quarry_employees WHERE company_code = $1`, [CO]);
    await q(`DELETE FROM quarry_employees WHERE company_code = $1`, [CO]);
    await q(`INSERT INTO quarry_employees (id, company_code, name, rate) VALUES ('emp-2', $1, 'Test Employee Two', 30)`, [CO]);
    const aId = await mk('2026-06-19');
    const ap3 = await call(H.ts, 'POST', { action: 'approve', id: String(aId) }, splitBody(77.77), U.PR3_Q1);
    const un3 = await call(H.ts, 'POST', { action: 'unapprove', id: String(aId) }, {}, U.PR3_Q1);
    assert('(guard) Payroll level 3 approves a turf day at 77.77 and un-approves it: its quarry rows are taken out',
      ap3.statusCode === 200 && un3.statusCode === 200 && (await posted(aId)) === J([[], []]), `${show(ap3)} ${show(un3)} ${await posted(aId)}`);
    const ra1 = await call(H.ts, 'POST', { action: 'approve', id: String(aId) }, splitBody(null, { moneyHidden: true }), U.PR1_Q1);
    assert('re-approved below Payroll level 3 with no rate: each row at the rate level 3 typed (77.77, from the split the day was approved with), not the list\'s 30',
      ra1.statusCode === 200 && (await posted(aId)) === J([[77.77], [77.77]]), `${show(ra1)} ${await posted(aId)}`);
    const un1 = await call(H.ts, 'POST', { action: 'unapprove', id: String(aId) }, {}, U.PR1_Q1);
    await setRoles(U.PR_UP, { payroll: 'level3', quarry: 'level1' });
    const ru = await call(H.ts, 'POST', { action: 'approve', id: String(aId) }, splitBody(null, { moneyHidden: true }), U.PR_UP);
    assert('  the same from a window opened below level 3 whose login was promoted since (moneyHidden): 77.77',
      un1.statusCode === 200 && ru.statusCode === 200 && (await posted(aId)) === J([[77.77], [77.77]]), `${show(un1)} ${show(ru)} ${await posted(aId)}`);
    await setRoles(U.PR_UP, PEOPLE.PR_UP);

    const twoDaily = (r1, r2, extra) => Object.assign({ haul_type: '', split: [r1, r2].map((rate, i) => ({
      cost_code: '', sub_code: '', labor_hours: i ? 5 : 3, equip_hours: 0, quantity: 0, is_travel: false, is_haul: false,
      dest: { division: 'quarry', job_id: 'daily:loc-1', job_label: 'Daily — Pit 10', quarry: rate == null ? {} : { rate } } })) }, extra || {});
    const bId = await mk('2026-06-20');
    const b3 = await call(H.ts, 'POST', { action: 'approve', id: String(bId) }, twoDaily(77.77, 50), U.PR3_Q1);
    assert('(guard) Payroll level 3 approves a turf day with two Daily rows, at 77.77 and 50',
      b3.statusCode === 200 && (await posted(bId)) === J([[], [77.77, 50]]), `${show(b3)} ${await posted(bId)}`);
    const b1 = await call(H.ts, 'POST', { action: 'resplit', id: String(bId) }, twoDaily(null, null, { moneyHidden: true }), U.PR1_Q1);
    assert('a re-split of it below Payroll level 3, the rows unchanged and no rate: each keeps its own rate (77.77, 50), not the list\'s 30',
      b1.statusCode === 200 && (await posted(bId)) === J([[], [77.77, 50]]), `${show(b1)} ${await posted(bId)}`);
    const b2 = await call(H.ts, 'POST', { action: 'resplit', id: String(bId) }, twoDaily(999, 999), U.PR1_Q1);
    assert('  one sending a typed 999 (the page from before): still 77.77 and 50',
      b2.statusCode === 200 && (await posted(bId)) === J([[], [77.77, 50]]), `${show(b2)} ${await posted(bId)}`);
    // The roster no longer names the login's employee: the rows would name
    // another one than the posted rows, so that one's list rate, as for a
    // quarry day's own row.
    await q(`DELETE FROM quarry_employees WHERE company_code = $1`, [CO]);
    const b4 = await call(H.ts, 'POST', { action: 'resplit', id: String(bId) }, twoDaily(null, null, { moneyHidden: true }), U.PR1_Q1);
    assert('  once the rows would name another employee (the roster changed), the list rate (30), not the rates stored for the posted one',
      b4.statusCode === 200 && (await posted(bId)) === J([[], [30, 30]]), `${show(b4)} ${await posted(bId)}`);
    for (const r of roster) {
      await q(`INSERT INTO quarry_employees (id, company_code, name, rate, sort_order) VALUES ($1, $2, $3, $4, $5)`, [r.id, CO, r.name, r.rate, r.sort_order]);
    }
    await seed('fct_quarry_daily', DAILY());
    await seed('fct_quarry_crushing', CRUSH());
  }

  console.log('\nA quarry day payroll approved, its row stamped by the injection\'s write (lib/injected-stores.js): the pay rules hold');
  {
    await seed('fct_quarry_lists', LISTS());
    await seed('fct_quarry_daily', DAILY());
    const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division, job_id, job_label, computed_hours, start_time, end_time, submitted_at)
      VALUES ($1, $2, 'two', 'daily', '2026-06-12', 'submitted', 'quarry', 'daily:loc-1', 'Daily — Pit 10', 8, '07:00', '15:00', NOW()) RETURNING id`, [CO, U.WORKER.id]);
    const a = await call(H.ts, 'POST', { action: 'approve', id: String(e.id) },
      { quarry: { rate: 32, fuelGallons: 0, ppg: 0, equipmentName: 'Test Machine', taskName: 'Loading' } }, U.PR3_Q1);
    const pr = ((await blob('fct_quarry_daily')) || []).find(x => String(x.id).startsWith(`tsq-${e.id}-`));
    const STAMP_KEYS = ['_c', '_t', '_l', '_r', '_a', '_ab'];
    const stamped = r => Boolean(r) && STAMP_KEYS.some(k => Object.prototype.hasOwnProperty.call(r, k));
    assert('Payroll level 3 approves a quarry day at 32: its row stored at 32 with the write\'s stamps',
      a.statusCode === 200 && pr && pr.rate === 32 && stamped(pr), `${show(a)} ${J(pr)}`);
    for (const who of ['Q_L1', 'Q_L2']) {
      const r = await get('fct_quarry_daily', U[who]);
      const b = await batch(['fct_quarry_daily'], U[who]);
      const bv = (b.body && b.body.values && b.body.values.fct_quarry_daily) || [];
      const prOf = v => (v || []).find(x => x && x.id === (pr && pr.id));
      assert(`${who} reads it, single and _batch: no row's rate (the payroll row's neither), no stamp, moneyHidden`,
        r.statusCode === 200 && b.statusCode === 200 && prOf(r.body.value) && prOf(bv)
          && !carriesPay('fct_quarry_daily', r.body.value) && !carriesPay('fct_quarry_daily', bv)
          && !(r.body.value || []).some(stamped) && !bv.some(stamped)
          && r.body.moneyHidden === true && (b.body.moneyHidden || []).includes('fct_quarry_daily'), `${show(r)} ${show(b)}`);
    }
    const read = await get('fct_quarry_daily', U.Q_L2);
    const before = await rowOf('fct_quarry_daily');
    const w = await put('fct_quarry_daily', read.body.value, U.Q_L2, { moneyHidden: true });
    const after = await rowOf('fct_quarry_daily');
    const bare = v => (v || []).map(x => Object.fromEntries(Object.entries(x).filter(([k]) => !STAMP_KEYS.includes(k))));
    assert('a level 2 save of that copy unchanged: 200, the list as stored (the payroll row whole at 32 with its stamps, the others\' rates)',
      w.statusCode === 200 && J(bare(after.value)) === J(bare(before.value)) && J(after.value.find(x => x.id === pr.id)) === J(pr)
        && rateOf(after.value, 'd-1', 'rate') === 20 && rateOf(after.value, 'd-3', 'rate') === 40, `${show(w)} ${J(before.value)} ${J(after.value)}`);
    const edited = read.body.value.map(x => (x.id === 'd-1' ? Object.assign({}, x, { hours: 9 }) : x));
    const w2 = await put('fct_quarry_daily', edited, U.Q_L2, { moneyHidden: true });
    const v2 = await blob('fct_quarry_daily');
    assert('a level 2 save with an hours edit: the edit lands, the stored labor rates kept (20, 30, 40), the payroll row whole at 32 with its stamps',
      w2.statusCode === 200 && (v2.find(x => x.id === 'd-1') || {}).hours === 9 && rateOf(v2, 'd-1', 'rate') === 20 && rateOf(v2, 'd-2', 'rate') === 30
        && rateOf(v2, 'd-3', 'rate') === 40 && J(v2.find(x => x.id === pr.id)) === J(pr), `${show(w2)} ${J(v2)}`);
    await seed('fct_quarry_daily', DAILY());
  }

  console.log('\nMathis: the quarry digest');
  {
    await seed('fct_quarry_daily', DAILY());
    await seed('fct_quarry_crushing', CRUSH());
    await seed('fct_quarry_sales', [{ id: 's-1', date: `${new Date().getFullYear()}-01-15`, locationId: 'loc-1', locationName: 'Pit 10',
      productId: 'prod-1', productName: 'Product 7A', customerName: 'Customer 100', tons: 100, pricePerTon: 15 }]);
    const yr = String(new Date().getFullYear());
    await seed('fct_quarry_daily', DAILY().map(x => Object.assign({}, x, { date: `${yr}-01-10` })));
    await seed('fct_quarry_crushing', CRUSH().map(x => Object.assign({}, x, { date: `${yr}-01-10` })));
    const sql = require('@neondatabase/serverless').neon();
    const authzOf = async u => {
      const [row] = await q(`SELECT u.division_roles, u.divisions, u.role, u.is_platform_admin, u.company_code, c.allowed_divisions
                               FROM users u JOIN companies c ON c.code = u.company_code WHERE u.id = $1`, [u.id]);
      return Object.assign({ userId: u.id, username: u.username, companyCode: CO }, accessFromRow(row));
    };
    const held = await quiet(async () => digests.quarryDigest({ sql, companyCode: CO, authz: await authzOf(U.Q_L2) }));
    const full = await quiet(async () => digests.quarryDigest({ sql, companyCode: CO, authz: await authzOf(U.Q_L3) }));
    const pitHeld = ((held.locations || {}).rows || [])[0] || {}, pitFull = ((full.locations || {}).rows || [])[0] || {};
    assert('level 2: each pit\'s daily and crushing cost (labor in them) null; sales and tons stand',
      pitHeld.dailyCost === null && pitHeld.crushCost === null && pitHeld.totalSales === pitFull.totalSales && pitHeld.tonsSold === 100, J(pitHeld));
    assert('  the totals too', held.total && held.total.dailyCost === null && held.total.crushCost === null, J(held.total));
    assert('  break-even: variable cost, contribution, break-even tons and status null; price, royalty and fixed cost stand',
      held.breakEven && held.breakEven.varCostPerTon === null && held.breakEven.contributionPerTon === null
        && held.breakEven.breakEvenTons === null && held.breakEven.status === null
        && held.breakEven.avgPricePerTon === (full.breakEven && full.breakEven.avgPricePerTon), J(held.breakEven));
    assert('  says so: payHeld and its limit (not shown at this level, never zero)',
      Array.isArray(held.payHeld) && held.payHeld.includes('varCostPerTon') && held.limits.some(l => /level 3 and admin only in Quarry/.test(l) && /never zero/.test(l)), J(held.payHeld));
    assert('level 3: the figures', typeof pitFull.dailyCost === 'number' && pitFull.dailyCost > 0 && typeof pitFull.crushCost === 'number' && pitFull.crushCost > 0
      && full.breakEven && typeof full.breakEven.varCostPerTon === 'number' && !full.payHeld && !full.limits.some(l => /level 3 and admin only in Quarry/.test(l)), J({ pitFull, be: full.breakEven }));
    const execHeld = await quiet(async () => digests.buildDigest({ sql, companyCode: CO, authz: Object.assign(await authzOf(U.Q_L2), {}) }, 'quarry'));
    assert('  (buildDigest at level 2 is the same held digest)', execHeld && execHeld.breakEven && execHeld.breakEven.contributionPerTon === null, J(execHeld && execHeld.breakEven));
  }
}

main()
  .catch(err => { failed++; console.error('crashed:', err && err.stack || err); })
  .finally(async () => {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
