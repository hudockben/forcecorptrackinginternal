#!/usr/bin/env node
'use strict';
/**
 * A sales value set by hand outside Turf and Paving counts as no access in
 * that division, against a real Postgres: the real handlers, real sign-in
 * tokens, the real requireAuth reading each users row, and Mathis's own
 * scope and dataset checks.
 *
 * The sales level exists in Turf and Paving only. No screen offers it
 * anywhere else (divisions.html) and api/company/users.js refuses to store
 * it anywhere else, so one in Trucking, Dust Control, Intercompany or any
 * other division was put on the account by hand. Before, it counted as access
 * there: full read and write of the haul log, the dust rows and the
 * intercompany billing and rates (their pages have no level), Kiewit opened
 * as level 1, the whole Executive report, and a payroll approver. Now
 * api/lib/auth.js accessFromRow reads it as no_access, so:
 *
 *   accessFromRow / currentAccess   no_access there, the division left out of
 *                                   allowedDivisions, the row never changed;
 *                                   every division but Turf and Paving
 *   sign-in and /api/auth/verify    the answer and the token say no_access
 *   Trucking                        /api/trucking?division=trucking,
 *                                   /api/truck-division (and ?lists=1),
 *                                   /api/trucking-driver-reports,
 *                                   /api/driver/logins, fct_truck_division:
 *                                   403, nothing stored changes
 *   Dust Control                    /api/dust-rows, /api/dust-config,
 *                                   dust_other_billing: 403
 *   Intercompany                    fct_intercompany_rates, fct_quarry_daily,
 *                                   /api/executive/financials,
 *                                   /api/dust-config GET: 403
 *   the three IC lists              403 on read, save and a forced empty
 *                                   save; left out of a batch read; the
 *                                   lists as stored
 *   Kiewit, Executive, Payroll      403 / no payroll access at all
 *   Mathis                          not in its scope, no digest, no tier, no
 *                                   dataset offered, a query refused without
 *                                   naming the division
 *
 * And what does not change: Turf and Paving sales (still sales, isSalesIn,
 * trucking without rates, a job's record without its contract, Custom
 * Reporting refused with the sales message), level 1, 2 and 3 in Trucking,
 * Dust Control and Intercompany, sales in Turf beside level 2 in Trucking
 * (keeps Trucking), sales in Trucking beside level 1 in Dust Control (reads
 * and sends the IC lists through Dust Control), a platform admin's map, and
 * Manage Users still refusing to store one.
 *
 * Fails on the code before: every one of the refusals above was answered 200.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-sales-outside-divisions-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'sales-outside-divisions-test-secret';

const CO = 'SALESNA';
const pool = new Pool({ connectionString: URL, max: 10 });

// The driver the handlers get: each statement as the neon driver sends it.
const origLoad = Module._load;
const ROOT = path.resolve(__dirname, '..');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
const neonShim = { neon: () => async (strings, ...values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return (await pool.query(text, values)).rows;
} };
const sqlTag = neonShim.neon();
const noop = async () => {};
const SYNC_STUB = { syncForKey: noop, syncProjects: noop, syncLists: noop, syncPurchaseOrders: noop, syncInventory: noop };
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return neonShim;
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return SYNC_STUB;
  return origLoad.apply(this, arguments);
};

const jwt    = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const auth = require(path.join(ROOT, 'api/lib/auth.js'));
const safety = require(path.join(ROOT, 'api/lib/safety.js'));
const H = {
  data:          require(path.join(ROOT, 'api/data/[key].js')),
  trucking:      require(path.join(ROOT, 'api/trucking.js')),
  truckDivision: require(path.join(ROOT, 'api/truck-division.js')),
  driverReports: require(path.join(ROOT, 'api/trucking-driver-reports.js')),
  driverLogins:  require(path.join(ROOT, 'api/driver/logins.js')),
  dustRows:      require(path.join(ROOT, 'api/dust-rows.js')),
  dustConfig:    require(path.join(ROOT, 'api/dust-config.js')),
  financials:    require(path.join(ROOT, 'api/executive/financials.js')),
  execReport:    require(path.join(ROOT, 'api/executive/report.js')),
  customReports: require(path.join(ROOT, 'api/custom-reports.js')),
  users:         require(path.join(ROOT, 'api/company/users.js')),
  login:         require(path.join(ROOT, 'api/auth/login.js')),
  verify:        require(path.join(ROOT, 'api/auth/verify.js')),
};
const mathisData = require(path.join(ROOT, 'api/lib/mathis-data'));
const mctx       = require(path.join(ROOT, 'api/lib/mathis-context.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body).slice(0, 400)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const quiet = async fn => {
  const w = console.warn, e = console.error, l = console.log;
  console.warn = () => {}; console.error = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; console.log = l; }
};
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// Compared with each object's keys sorted: jsonb keeps its own key order.
const stable = v => JSON.stringify(v, (k, x) => (isObj(x) && !(x instanceof Date)
  ? Object.keys(x).sort().reduce((o, kk) => { o[kk] = x[kk]; return o; }, {})
  : x));
const same = (a, b) => stable(a) === stable(b);

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(handler, method, query, body, user) {
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': PAGE_REV };
  if (user) headers.authorization = 'Bearer ' + user.token;
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) { res.statusCode = 599; res.body = { threw: err.message }; }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
// roles: the division_roles map as stored. plat: a platform admin. pw: a
// real password, for the sign-in checks.
const PW = 'sales-outside-pw-1';
const PEOPLE = {
  // A sales value set by hand outside Turf and Paving.
  TRK_SALES:  { roles: { trucking: 'sales' }, pw: true },
  DUST_SALES: { roles: { dust: 'sales' } },
  IC_SALES:   { roles: { intercompany: 'sales' } },
  KIEWIT_SALES: { roles: { kiewit: 'sales' } },
  EXEC_SALES: { roles: { executive: 'sales' } },
  PAYROLL_SALES: { roles: { payroll: 'sales' } },
  SIX_SALES:  { roles: { trucking: 'sales', dust: 'sales', intercompany: 'sales', kiewit: 'sales', executive: 'sales', payroll: 'sales' }, pw: true },
  // Turf and Paving sales: unchanged.
  T_SALES:    { roles: { turf: 'sales' }, pw: true },
  P_SALES:    { roles: { paving: 'sales' } },
  // The other levels in the three divisions: unchanged.
  TRK_L1: { roles: { trucking: 'level1' } }, TRK_L2: { roles: { trucking: 'level2' } }, TRK_L3: { roles: { trucking: 'level3' } },
  DUST_L1: { roles: { dust: 'level1' } }, DUST_L2: { roles: { dust: 'level2' } }, DUST_L3: { roles: { dust: 'level3' } },
  IC_L1: { roles: { intercompany: 'level1' } }, IC_L2: { roles: { intercompany: 'level2' } }, IC_L3: { roles: { intercompany: 'level3' } },
  // Sales in Turf beside level 2 in Trucking: keeps Trucking.
  TS_TRK_L2: { roles: { turf: 'sales', trucking: 'level2' } },
  // Sales in Trucking beside level 1 in Dust Control: Dust Control answers.
  TRKS_DUST_L1: { roles: { trucking: 'sales', dust: 'level1' } },
  // Manage Users is a Turf admin's.
  T_ADMIN: { roles: { turf: 'admin' } },
  // A platform admin whose map carries hand-set sales values: left as stored.
  PLAT_SALES: { roles: { trucking: 'sales', safety: 'sales' }, plat: true },
};
const U = {};
async function teardown() {
  await q(`DELETE FROM truck_division_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM dust_control_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sales Outside Test', $2)`,
    [CO, ['turf', 'paving', 'trucking', 'dust', 'intercompany', 'kiewit', 'executive', 'payroll']]);
  const hash = bcrypt.hashSync(PW, 4);
  for (const [name, spec] of Object.entries(PEOPLE)) {
    const username = ('salesna_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING id`,
      [username, CO, spec.pw ? hash : 'x', spec.plat ? 'admin' : 'level1', Boolean(spec.plat), JSON.stringify(spec.roles)]);
    U[name] = { id: row.id, name, username, roles: spec.roles,
      token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}
const rowOf = async name => (await q(
  `SELECT u.division_roles, u.divisions, u.role, u.is_platform_admin, c.allowed_divisions
   FROM users u JOIN companies c ON c.code = u.company_code WHERE u.id = $1`, [U[name].id]))[0];
// What requireAuth lays over the token, for the auth helpers and Mathis.
const payloadOf = async name => {
  const r = await quiet(() => auth.authenticate({ headers: { authorization: 'Bearer ' + U[name].token } }));
  return r.payload;
};
const authzOf = async name => mctx.authzFrom(await payloadOf(name));

// ── Stored values ────────────────────────────────────────────────────────
const put = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const read = async key => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]); return r.length ? r[0].value : undefined; };

const BILL = 'fct_intercompany_billing_entries';
const COS = 'fct_intercompany_companies';
const REMOVED = 'fct_intercompany_removed_entries';
const IC_LISTS = [BILL, COS, REMOVED];
const BILLING = () => [
  { id: 'b1', source: 'trucking', source_id: 'th1', company_id: 'c1', company_name: 'EES', task_number: 'T-1',
    actual_date: '2026-12-10', total_hours: 8, haul_fee: 121, total: 968, sent_at: '2026-12-10T15:00:00.000Z' },
  { id: 'b2', source: 'dust', source_id: 'du1', company_id: 'c2', company_name: 'Hill Co', actual_date: '2026-12-11',
    total_hours: 6, total: 1440, v1_rate: 140, sent_at: '2026-12-11T15:00:00.000Z' },
];
const COMPANIES = () => [{ id: 'c1', name: 'EES', divisions: ['trucking', 'dust'] }, { id: 'c2', name: 'Hill Co', divisions: ['dust'] }];
const REMOVED_LIST = () => [{ source: 'trucking', source_id: 'th9', company_name: 'EES', actual_date: '2026-12-01', removed_at: '2026-12-02T12:00:00.000Z' }];
const HAULS = () => [
  { id: 'th1', task_number: 'T-1', actual_date: '2026-12-10', driver: 'Driver A', unit: '12', total_hours: '8', haul_fee: '121', customer: 'EES', invoice_status: 'Unpaid' },
  { id: 'th2', task_number: 'T-2', actual_date: '2026-12-11', driver: 'Driver B', unit: '14', total_hours: '6', haul_fee: '121', customer: 'EES', invoice_status: 'Unpaid' },
];
const TRUCK_LISTS = () => ({ drivers: ['Driver A', 'Driver B'], customers: ['EES'], units: [{ name: 'Tri-axle', number: '12', type: 'tri' }], rates: { EES: 121 } });
const RATES = () => ({ EES: { trucking: 121, dust: 140 } });
const TURF_TRUCKING = () => [{ id: 'tt1', tr_number: 'TR-1', driver: 'Driver A', truck_type: 'Tri-axle', project_id: 'pj1', date: '2026-12-10', loads: '3', rate: '95', hours: '8', status: 'approved' }];
const PAVING_TRUCKING = () => [{ id: 'pt1', tr_number: 'TR-9', driver: 'Driver B', truck_type: 'Quad', project_id: 'pv1', date: '2026-12-11', loads: '2', rate: '105', hours: '6', status: 'approved' }];
const PAVING_JOB_ID = 'pvjob';
const PAVING_JOB = () => ({ id: PAVING_JOB_ID, 'project-name': 'Route 9 Overlay', 'job-number': '26-901', status: 'In Progress',
  'contract-amount': '480000', 'contract-value': '480000', invoices: [{ id: 'i1', number: '9001', amount: '120000', date: '2026-11-30' }], invoiced: '120000' });

async function seed() {
  await q(`DELETE FROM truck_division_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM dust_control_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await put(BILL, BILLING());
  await put(COS, COMPANIES());
  await put(REMOVED, REMOVED_LIST());
  await put('fct_intercompany_rates', RATES());
  await put('fct_truck_division', HAULS());
  await put('fct_truck_division_lists', TRUCK_LISTS());
  await put('fct_trucking:turf', TURF_TRUCKING());
  await put('fct_trucking:paving', PAVING_TRUCKING());
  await put('fct_trucking:trucking', TURF_TRUCKING());
  await put('fct_quarry_daily', [{ id: 'qd1', date: '2026-12-10', tons: 400 }]);
  await put('dust_other_billing', [{ id: 'ob1', date: '2026-12-12', total: 2210 }]);
  await put('fct_paving_project_' + PAVING_JOB_ID, PAVING_JOB());
  // The haul log's table rows match its blob, so a read never resyncs them.
  for (const h of HAULS()) {
    await q(`INSERT INTO truck_division_entries (id, company_code, task_number, actual_date, driver, unit, total_hours, haul_fee, customer)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [h.id, CO, h.task_number, h.actual_date, h.driver, h.unit, h.total_hours, h.haul_fee, h.customer]);
  }
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company, location, vehicle1, v1_unit, v1_rate)
           VALUES ('du1', $1, '2026-12-11', 'Hill Co', 'Pad 4', 'Water Truck', 'hr', 140)`, [CO]);
}
// Everything this company has stored, but the stamp sign-in leaves.
async function snapshot() {
  const a = await q(`SELECT key, value FROM app_data WHERE key LIKE $1 AND key <> $2 ORDER BY key`, [CO + ':%', CO + ':fct_last_sync']);
  const t = await q(`SELECT id, task_number, actual_date::text, driver, unit, total_hours::text, haul_fee::text, customer FROM truck_division_entries WHERE company_code = $1 ORDER BY id`, [CO]);
  const d = await q(`SELECT id, date::text, company, location, vehicle1, v1_rate::text FROM dust_control_entries WHERE company_code = $1 ORDER BY id`, [CO]);
  return stable({ a, t, d });
}

// Every division but Turf and Paving: where no screen offers the sales level.
const NOT_SOLD = auth.ALL_DIVISIONS.filter(d => !auth.SALES_DIVISIONS.includes(d));

async function main() {
  await setup();
  await seed();

  console.log('\n[accessFromRow: a sales value outside Turf and Paving reads as no access, nothing else moves]');
  {
    assert('the sales level is Turf\'s and Paving\'s alone', same(auth.SALES_DIVISIONS, ['turf', 'paving']), JSON.stringify(auth.SALES_DIVISIONS));
    assert('sixteen divisions where it is not', NOT_SOLD.length === 16 && NOT_SOLD.includes('quarry_sales'), NOT_SOLD.join(','));
    for (const d of NOT_SOLD) {
      const a = auth.accessFromRow({ role: 'level1', division_roles: { [d]: 'sales' } });
      assert(`${d}: 'sales' reads as no_access, the key kept`, a.divisionRoles && a.divisionRoles[d] === 'no_access', JSON.stringify(a.divisionRoles));
      assert(`${d}:   left out of allowedDivisions, no access there`,
        !a.allowedDivisions.includes(d) && !auth.hasDivisionAccess(a, d), JSON.stringify(a.allowedDivisions));
    }
    const mixedRow = { role: 'level1', division_roles: { turf: 'sales', paving: 'sales', trucking: 'sales', dust: 'level2', payroll: 'sales', quarry_sales: 'level1' } };
    const before = JSON.stringify(mixedRow);
    const m = auth.accessFromRow(mixedRow);
    assert('a mixed map: Turf and Paving stay sales, the account\'s role is sales',
      m.divisionRoles.turf === 'sales' && m.divisionRoles.paving === 'sales' && m.role === 'sales', JSON.stringify(m));
    assert('  isSalesIn Turf and Paving', auth.isSalesIn(m, 'turf') && auth.isSalesIn(m, 'paving'));
    assert('  Dust Control level 2 and Quarry Sales level 1 as stored',
      m.divisionRoles.dust === 'level2' && m.divisionRoles.quarry_sales === 'level1' && auth.levelFor(m, 'dust') === 'level2');
    assert('  Trucking and Payroll no_access', m.divisionRoles.trucking === 'no_access' && m.divisionRoles.payroll === 'no_access');
    assert('  allowedDivisions: turf, paving, dust, quarry_sales',
      same(m.allowedDivisions.slice().sort(), ['dust', 'paving', 'quarry_sales', 'turf']), JSON.stringify(m.allowedDivisions));
    assert('  no payroll access at all (before: a payroll approver)',
      same(auth.payrollAccess(m), { canCode: false, canApprove: false, isCoder: false }), JSON.stringify(auth.payrollAccess(m)));
    assert('  the row it was read from is not changed', JSON.stringify(mixedRow) === before);
    const plain = { turf: 'level3', trucking: 'level2', dust: 'level1', intercompany: 'admin' };
    assert('a map with nothing to change is handed back as it is', auth.accessFromRow({ division_roles: plain }).divisionRoles === plain);
    const legacy = auth.accessFromRow({ role: 'level2', divisions: ['turf', 'paving'], division_roles: null });
    assert('an account with no map: unchanged', legacy.divisionRoles === null && legacy.role === 'level2'
      && same(legacy.allowedDivisions, ['turf', 'paving']), JSON.stringify(legacy));
    const platMap = { trucking: 'sales', safety: 'sales' };
    const plat = auth.accessFromRow({ role: 'admin', is_platform_admin: true, division_roles: platMap });
    assert('a platform admin\'s map is left as stored', plat.divisionRoles === platMap && plat.isPlatformAdmin, JSON.stringify(plat));
    assert('  its Safety Center level is still the one set (view and sign)',
      same(safety.safetyCapabilities(plat), { level: 'sales', canView: true, canManage: false }), JSON.stringify(safety.safetyCapabilities(plat)));
  }

  console.log('\n[currentAccess: the account as stored, read the same way]');
  {
    const sixRow = await rowOf('SIX_SALES');
    const a = await auth.currentAccess(sqlTag, { userId: U.SIX_SALES.id, companyCode: CO });
    for (const d of Object.keys(PEOPLE.SIX_SALES.roles)) {
      assert(`SIX_SALES: ${d} no_access`, a.divisionRoles[d] === 'no_access' && !a.allowedDivisions.includes(d), JSON.stringify(a));
    }
    assert('SIX_SALES: the stored row still says sales (Manage Users shows what is stored)',
      Object.values((await rowOf('SIX_SALES')).division_roles).every(v => v === 'sales') && same(sixRow, await rowOf('SIX_SALES')));
    const t = await auth.currentAccess(sqlTag, { userId: U.TS_TRK_L2.id, companyCode: CO });
    assert('TS_TRK_L2: sales in Turf, level 2 in Trucking, both kept',
      t.divisionRoles.turf === 'sales' && t.divisionRoles.trucking === 'level2' && t.role === 'sales'
        && same(t.allowedDivisions.slice().sort(), ['trucking', 'turf']), JSON.stringify(t));
    for (const name of ['TRK_L1', 'TRK_L2', 'TRK_L3', 'DUST_L1', 'DUST_L2', 'DUST_L3', 'IC_L1', 'IC_L2', 'IC_L3']) {
      const x = await auth.currentAccess(sqlTag, { userId: U[name].id, companyCode: CO });
      assert(`${name}: its level as stored`, same(x.divisionRoles, PEOPLE[name].roles), JSON.stringify(x.divisionRoles));
    }
  }

  console.log('\n[sign-in and /api/auth/verify say no_access there]');
  {
    const login = async name => call(H.login, 'POST', {}, { companyCode: CO, username: U[name].username, password: PW });
    for (const name of ['TRK_SALES', 'SIX_SALES']) {
      const r = await login(name);
      const u = r.body && r.body.user;
      const held = Object.keys(PEOPLE[name].roles);
      assert(`${name}: signs in`, r.statusCode === 200 && u && r.body.token, show(r));
      assert(`${name}:   the sign-in answer says no_access in ${held.join(', ')}`,
        u && held.every(d => u.divisionRoles[d] === 'no_access') && held.every(d => !u.allowedDivisions.includes(d)), JSON.stringify(u));
      const claims = r.body && r.body.token ? jwt.verify(r.body.token, process.env.JWT_SECRET) : {};
      assert(`${name}:   and so does the token`,
        claims.divisionRoles && held.every(d => claims.divisionRoles[d] === 'no_access') && held.every(d => !claims.allowedDivisions.includes(d)),
        JSON.stringify(claims));
      const v = await call(H.verify, 'GET', {}, undefined, U[name]);
      assert(`${name}:   /api/auth/verify the same`,
        v.statusCode === 200 && held.every(d => v.body.user.divisionRoles[d] === 'no_access') && held.every(d => !v.body.user.allowedDivisions.includes(d)),
        show(v));
    }
    const r = await login('T_SALES');
    assert('T_SALES: signs in as sales in Turf, as before',
      r.statusCode === 200 && r.body.user.role === 'sales' && r.body.user.divisionRoles.turf === 'sales'
        && same(r.body.user.allowedDivisions, ['turf']), show(r));
  }

  console.log('\n[Trucking: a sales value there is refused everything]');
  for (const name of ['TRK_SALES', 'SIX_SALES']) {
    await seed();
    const u = U[name];
    const was = await snapshot();
    const checks = [
      ['/api/trucking?division=trucking GET', await call(H.trucking, 'GET', { division: 'trucking' }, undefined, u)],
      ['/api/trucking?division=trucking PUT', await call(H.trucking, 'PUT', { division: 'trucking', force: '1' }, { truckingEntries: [] }, u)],
      ['/api/truck-division GET', await call(H.truckDivision, 'GET', {}, undefined, u)],
      ['/api/truck-division?lists=1', await call(H.truckDivision, 'GET', { lists: '1' }, undefined, u)],
      ['/api/truck-division PUT', await call(H.truckDivision, 'PUT', { force: '1' }, { entries: [], lists: { drivers: [], customers: [], units: [] } }, u)],
      ['/api/trucking-driver-reports GET', await call(H.driverReports, 'GET', {}, undefined, u)],
      ['/api/driver/logins GET', await call(H.driverLogins, 'GET', {}, undefined, u)],
      ['fct_truck_division GET', await call(H.data, 'GET', { key: 'fct_truck_division' }, undefined, u)],
      ['fct_truck_division PUT', await call(H.data, 'PUT', { key: 'fct_truck_division', force: '1' }, { value: [] }, u)],
    ];
    for (const [what, r] of checks) assert(`${name}: ${what} refused`, r.statusCode === 403, show(r));
    assert(`${name}: the haul log, its rosters and everything else stored as they were`, (await snapshot()) === was);
  }
  await seed();
  for (const name of ['TRK_L1', 'TRK_L2', 'TRK_L3', 'TS_TRK_L2']) {
    const u = U[name];
    const g = await call(H.truckDivision, 'GET', {}, undefined, u);
    assert(`${name}: reads the haul log as before`,
      g.statusCode === 200 && Array.isArray(g.body.entries) && same(g.body.entries.map(e => e.id), ['th1', 'th2'])
        && g.body.entries[0].haul_fee === '121', show(g));
    const t = await call(H.trucking, 'GET', { division: 'trucking' }, undefined, u);
    assert(`${name}:   /api/trucking?division=trucking with its rates`,
      t.statusCode === 200 && !t.body.moneyHidden && Array.isArray(t.body.truckingEntries)
        && t.body.truckingEntries.length === 1 && t.body.truckingEntries[0].rate === '95', show(t));
  }

  console.log('\n[Dust Control: a sales value there is refused everything]');
  for (const name of ['DUST_SALES', 'SIX_SALES']) {
    await seed();
    const u = U[name];
    const was = await snapshot();
    const checks = [
      ['/api/dust-rows GET', await call(H.dustRows, 'GET', {}, undefined, u)],
      ['/api/dust-rows PUT', await call(H.dustRows, 'PUT', {}, { dustRows: [], deletedIds: ['du1'] }, u)],
      ['/api/dust-config GET', await call(H.dustConfig, 'GET', {}, undefined, u)],
      ['/api/dust-config PUT', await call(H.dustConfig, 'PUT', {}, { ub_rate: 9 }, u)],
      ['dust_other_billing GET', await call(H.data, 'GET', { key: 'dust_other_billing' }, undefined, u)],
      ['dust_other_billing PUT', await call(H.data, 'PUT', { key: 'dust_other_billing', force: '1' }, { value: [] }, u)],
    ];
    for (const [what, r] of checks) assert(`${name}: ${what} refused`, r.statusCode === 403, show(r));
    assert(`${name}: the dust rows and everything else stored as they were`, (await snapshot()) === was);
  }
  await seed();
  for (const name of ['DUST_L1', 'DUST_L2', 'DUST_L3', 'TRKS_DUST_L1']) {
    const g = await call(H.dustRows, 'GET', {}, undefined, U[name]);
    assert(`${name}: reads the dust rows as before`,
      g.statusCode === 200 && Array.isArray(g.body.dustRows) && g.body.dustRows.some(r => r.id === 'du1' && Number(r.v1_rate) === 140), show(g));
  }

  console.log('\n[Intercompany: a sales value there is refused everything]');
  for (const name of ['IC_SALES', 'SIX_SALES']) {
    await seed();
    const u = U[name];
    const was = await snapshot();
    const checks = [
      ['fct_intercompany_rates GET', await call(H.data, 'GET', { key: 'fct_intercompany_rates' }, undefined, u)],
      ['fct_intercompany_rates PUT', await call(H.data, 'PUT', { key: 'fct_intercompany_rates', force: '1' }, { value: { EES: { trucking: 1 } } }, u)],
      ['fct_quarry_daily GET', await call(H.data, 'GET', { key: 'fct_quarry_daily' }, undefined, u)],
      ['/api/executive/financials GET', await call(H.financials, 'GET', {}, undefined, u)],
      ['/api/dust-config GET', await call(H.dustConfig, 'GET', {}, undefined, u)],
    ];
    for (const [what, r] of checks) assert(`${name}: ${what} refused`, r.statusCode === 403, show(r));
    assert(`${name}: the rates and everything else stored as they were`, (await snapshot()) === was && same(await read('fct_intercompany_rates'), RATES()));
  }
  await seed();
  for (const name of ['IC_L1', 'IC_L2', 'IC_L3']) {
    const g = await call(H.data, 'GET', { key: 'fct_intercompany_rates' }, undefined, U[name]);
    assert(`${name}: reads the rates as before`, g.statusCode === 200 && same(g.body.value, RATES()), show(g));
    const qd = await call(H.data, 'GET', { key: 'fct_quarry_daily' }, undefined, U[name]);
    assert(`${name}:   and the quarry's daily log (read-only)`, qd.statusCode === 200 && Array.isArray(qd.body.value), show(qd));
  }

  console.log('\n[the three intercompany lists: refused to a sales value in Trucking, Dust Control or Intercompany]');
  for (const name of ['TRK_SALES', 'DUST_SALES', 'IC_SALES', 'SIX_SALES']) {
    await seed();
    const u = U[name];
    const was = await snapshot();
    for (const key of IC_LISTS) {
      const g = await call(H.data, 'GET', { key }, undefined, u);
      assert(`${name}: GET ${key} refused`, g.statusCode === 403 && !JSON.stringify(g.body).includes('968'), show(g));
      const p = await call(H.data, 'PUT', { key }, { value: [{ id: 'x1', source: 'trucking', source_id: 'zz', total: 1 }] }, u);
      assert(`${name}: PUT ${key} refused`, p.statusCode === 403, show(p));
      const f = await call(H.data, 'PUT', { key, force: '1' }, { value: [] }, u);
      assert(`${name}: a forced empty PUT of ${key} refused`, f.statusCode === 403, show(f));
    }
    const b = await call(H.data, 'GET', { key: '_batch', keys: IC_LISTS.join(',') }, undefined, u);
    const vals = (b.body && b.body.values) || {};
    assert(`${name}: a batch read leaves the three out and names them refused`,
      b.statusCode === 200 && IC_LISTS.every(k => !(k in vals)) && IC_LISTS.every(k => (b.body.refused || []).includes(k)), show(b));
    assert(`${name}: the three lists as stored`,
      (await snapshot()) === was && same(await read(BILL), BILLING()) && same(await read(COS), COMPANIES()) && same(await read(REMOVED), REMOVED_LIST()));
  }
  for (const name of ['TRK_L1', 'TRK_L2', 'DUST_L2', 'IC_L1', 'IC_L3', 'TS_TRK_L2', 'TRKS_DUST_L1']) {
    await seed();
    const u = U[name];
    const g = await call(H.data, 'GET', { key: BILL }, undefined, u);
    assert(`${name}: reads the billing list, amounts as stored`, g.statusCode === 200 && same(g.body.value, BILLING()), show(g));
    const entry = { id: 'n-' + name, source: 'trucking', source_id: 'new-' + name, company_id: 'c1', company_name: 'EES',
      actual_date: '2026-12-18', total_hours: 4, haul_fee: 121, total: 484, sent_at: '2026-12-18T15:00:00.000Z' };
    const w = await call(H.data, 'PUT', { key: BILL }, { value: [entry].concat(g.body.value || []), baseUpdatedAt: g.body.updated_at }, u);
    const after = await read(BILL);
    assert(`${name}:   and sends a row into it`, w.statusCode === 200 && Array.isArray(after) && after.length === 3 && same(after[0], entry), show(w));
  }
  await seed();

  console.log('\n[Kiewit, Executive and Payroll: a sales value there is no access either]');
  {
    for (const name of ['KIEWIT_SALES', 'SIX_SALES']) {
      const r = await call(H.trucking, 'GET', { division: 'kiewit' }, undefined, U[name]);
      assert(`${name}: Kiewit's trucking refused (before: opened as level 1)`, r.statusCode === 403, show(r));
    }
    for (const name of ['EXEC_SALES', 'SIX_SALES']) {
      const r = await call(H.execReport, 'GET', {}, undefined, U[name]);
      assert(`${name}: the Executive report refused (before: every division's profit)`, r.statusCode === 403, show(r));
    }
    for (const name of ['PAYROLL_SALES', 'SIX_SALES']) {
      const p = await payloadOf(name);
      assert(`${name}: no payroll access (before: a payroll approver)`,
        same(auth.payrollAccess(p), { canCode: false, canApprove: false, isCoder: false }), JSON.stringify(auth.payrollAccess(p)));
    }
  }

  console.log('\n[Mathis: the division is out of its scope, its digest and its datasets]');
  {
    const DIV_DATASET = { trucking: 'truck_hauls', dust: 'dust_billing', intercompany: 'intercompany_billing' };
    const offered = (authz, key) => mathisData.catalogFor(authz).some(d => d && d.key === key);
    const cases = [['TRK_SALES', ['trucking']], ['DUST_SALES', ['dust']], ['IC_SALES', ['intercompany']],
      ['SIX_SALES', ['trucking', 'dust', 'intercompany', 'kiewit', 'executive', 'payroll']]];
    for (const [name, divs] of cases) {
      const a = await authzOf(name);
      const scope = mctx.divisionScope(a);
      for (const d of divs) {
        assert(`${name}: ${d} not in Mathis's scope`, !scope.includes(d), scope.join(','));
        assert(`${name}:   no ${d} digest (resolveDivision is null)`, mctx.resolveDivision(d, a) === null);
        assert(`${name}:   no tier there`, mathisData.engine.tierIn(a, d) === null, String(mathisData.engine.tierIn(a, d)));
        if (DIV_DATASET[d]) {
          assert(`${name}:   ${DIV_DATASET[d]} not offered`, !offered(a, DIV_DATASET[d]));
          const r = await quiet(() => mathisData.runQuery({ authz: a, sql: sqlTag, companyCode: CO }, { dataset: DIV_DATASET[d] }));
          assert(`${name}:   a query of ${DIV_DATASET[d]} refused without naming the division`,
            r && r.error && !r.digest && !new RegExp(d, 'i').test(r.error.replace(DIV_DATASET[d], '')), JSON.stringify(r));
        }
      }
    }
    const want = { TRK_L1: ['trucking', 'basic'], TRK_L3: ['trucking', 'full'], DUST_L2: ['dust', 'basic'], IC_L1: ['intercompany', 'basic'],
      TS_TRK_L2: ['trucking', 'basic'], TRKS_DUST_L1: ['dust', 'basic'] };
    for (const [name, [d, tier]] of Object.entries(want)) {
      const a = await authzOf(name);
      assert(`${name}: ${d} in Mathis's scope at ${tier}, as before`,
        mctx.resolveDivision(d, a) === d && mathisData.engine.tierIn(a, d) === tier && offered(a, DIV_DATASET[d]),
        `${mctx.resolveDivision(d, a)} ${mathisData.engine.tierIn(a, d)}`);
    }
    const ts = await authzOf('TS_TRK_L2');
    assert('TS_TRK_L2: Turf at the sales tier, as before', mathisData.engine.tierIn(ts, 'turf') === 'sales');
    const t = await authzOf('T_SALES');
    assert('T_SALES: Turf at the sales tier, as before', mathisData.engine.tierIn(t, 'turf') === 'sales' && mctx.divisionScope(t).includes('turf'));
    const p = await authzOf('P_SALES');
    assert('P_SALES: Paving at the sales tier, as before', mathisData.engine.tierIn(p, 'paving') === 'sales' && mctx.divisionScope(p).includes('paving'));
    const trks = await authzOf('TRKS_DUST_L1');
    assert('TRKS_DUST_L1: Trucking out of scope, Dust Control in', !mctx.divisionScope(trks).includes('trucking') && mctx.divisionScope(trks).includes('dust'));
  }

  console.log('\n[Turf and Paving sales: unchanged]');
  {
    const t = await payloadOf('T_SALES');
    assert('T_SALES: sales in Turf, role sales, isSalesIn', t.divisionRoles.turf === 'sales' && t.role === 'sales' && auth.isSalesIn(t, 'turf'), JSON.stringify(t));
    const p = await payloadOf('P_SALES');
    assert('P_SALES: sales in Paving, isSalesIn', p.divisionRoles.paving === 'sales' && auth.isSalesIn(p, 'paving') && auth.hasDivisionAccess(p, 'paving'), JSON.stringify(p));
    for (const [name, d, entryId] of [['T_SALES', 'turf', 'tt1'], ['P_SALES', 'paving', 'pt1'], ['TS_TRK_L2', 'turf', 'tt1']]) {
      const r = await call(H.trucking, 'GET', { division: d }, undefined, U[name]);
      const e = r.body && Array.isArray(r.body.truckingEntries) ? r.body.truckingEntries.find(x => x.id === entryId) : null;
      assert(`${name}: ${d}'s trucking without its rates, as before`, r.statusCode === 200 && r.body.moneyHidden === true && e && !('rate' in e), show(r));
      const c = await call(H.customReports, 'GET', { division: d }, undefined, U[name]);
      assert(`${name}:   Custom Reporting refused with the sales message, as before`,
        c.statusCode === 403 && /a sales login cannot open/.test(c.body && c.body.error), show(c));
    }
    const j = await call(H.data, 'GET', { key: 'fct_paving_project_' + PAVING_JOB_ID }, undefined, U.P_SALES);
    assert('P_SALES: a Paving job\'s record without its contract or invoices, as before',
      j.statusCode === 200 && j.body.value && j.body.value.contractHidden === true && !('contract-amount' in j.body.value)
        && !('invoices' in j.body.value) && j.body.value['project-name'] === 'Route 9 Overlay', show(j));
    const tts = await call(H.truckDivision, 'GET', {}, undefined, U.T_SALES);
    assert('T_SALES: the Trucking division\'s haul log is not Turf\'s (refused, as before)', tts.statusCode === 403, show(tts));
  }

  console.log('\n[a platform admin\'s map is left as stored]');
  {
    const p = await payloadOf('PLAT_SALES');
    assert('PLAT_SALES: its map as stored', same(p.divisionRoles, PEOPLE.PLAT_SALES.roles) && p.isPlatformAdmin, JSON.stringify(p));
    assert('  the Safety Center still answers at the level set there',
      same(safety.safetyCapabilities(p), { level: 'sales', canView: true, canManage: false }), JSON.stringify(safety.safetyCapabilities(p)));
    const g = await call(H.truckDivision, 'GET', {}, undefined, U.PLAT_SALES);
    assert('  and it reads the haul log, as before', g.statusCode === 200 && Array.isArray(g.body.entries) && g.body.entries.length === 2, show(g));
  }

  console.log('\n[Manage Users still refuses to store one]');
  {
    const r = await call(H.users, 'POST', {}, { username: 'salesna_new', password: 'long-enough-1', division_roles: { trucking: 'sales' } }, U.T_ADMIN);
    assert('a sales value in Trucking is refused (400)', r.statusCode === 400 && /only available for turf and paving/.test(r.body && r.body.error), show(r));
    const none = await q(`SELECT 1 FROM users WHERE company_code = $1 AND username = 'salesna_new'`, [CO]);
    assert('  and no account is stored', none.length === 0);
    const src = fs.readFileSync(path.join(ROOT, 'api/company/users.js'), 'utf8');
    const m = src.match(/const SALES_DIVISIONS\s*=\s*(\[[^\]]*\])/);
    const theirs = m ? JSON.parse(m[1].replace(/'/g, '"')) : null;
    assert('users.js\'s copy of the sales divisions is auth.js\'s', same(theirs, auth.SALES_DIVISIONS), m && m[1]);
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
