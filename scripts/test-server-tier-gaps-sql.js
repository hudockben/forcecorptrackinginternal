#!/usr/bin/env node
'use strict';
/**
 * Server tier gaps, against a real Postgres: endpoints that took a save from
 * any level of a division although no page offers that level the action.
 * Each check asks the server as the page's own users do (real sign-in token,
 * real requireAuth reading the users row, real SQL), and asks it again as a
 * level the page never sends from.
 *
 *   /api/bid-items          Turf level 2 and up, Paving / Kiewit Pinetree /
 *                           Kiewit Mansio level 3 and up (the Bid Items view)
 *   /api/deadlines          POST at the levels the Home tab is shown to;
 *                           DELETE by an admin OF THAT DIVISION
 *   /api/truck-division     trucking users; ?lists=1 also payroll/timesheet;
 *                           a PUT that carries no lists, or lists without
 *                           the three rosters, is not stored
 *   /api/supplier-contacts  outside Turf, level 1 and 2 are refused, reads too
 *   /api/procurement        outside Turf, level 1 and 2 are refused, reads too
 *   /api/custom-reports     nothing written from Turf level 1 / level 2
 *   /api/data/fct_purchase_orders, fct_truck_division, fct_truck_division_lists
 *                           read, never written
 *   /api/data job records   a partial update of the bid only from admin and
 *                           level 3 (it replaces the bid, prices and all)
 *   /api/projects           no save of the jobs table at all (its writes
 *                           crossed companies); a job deleted only by admin
 *                           or level 3 of a job division
 *   /api/dust-*             dust users (dust-config GET: intercompany too)
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-server-tier-gaps-sql.js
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'tier-gaps-test-secret';

const CO = 'TIERGAPS';
// Another company, for the jobs table: its ids are keys across companies.
const CO2 = 'TIERGAPS2';
const pool = new Pool({ connectionString: URL, max: 8 });

const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => (strings, ...values) => {
      let text = '';
      strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      return pool.query(text, values).then(r => r.rows);
    } };
  }
  return origLoad.apply(this, arguments);
};

const ROOT = path.resolve(__dirname, '..');
const jwt = require('jsonwebtoken');
const { MIN_PAGE_REV } = require(path.join(ROOT, 'api/lib/page-rev.js'));
const H = {
  bid:       require(path.join(ROOT, 'api/bid-items.js')),
  deadlines: require(path.join(ROOT, 'api/deadlines.js')),
  truck:     require(path.join(ROOT, 'api/truck-division.js')),
  contacts:  require(path.join(ROOT, 'api/supplier-contacts.js')),
  reports:   require(path.join(ROOT, 'api/custom-reports.js')),
  data:      require(path.join(ROOT, 'api/data/[key].js')),
  dustRows:  require(path.join(ROOT, 'api/dust-rows.js')),
  dustCfg:   require(path.join(ROOT, 'api/dust-config.js')),
  dustAudit: require(path.join(ROOT, 'api/dust-audit.js')),
  projects:  require(path.join(ROOT, 'api/projects.js')),
  proc:      require(path.join(ROOT, 'api/procurement.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 400) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
// G1b: a save of a stored job record names the version the page read it at
// (baseVersion, without versions=1, so each answer is as it was). Each save
// here reads it just before, as a page holds the version of its last read.
const JV = require(path.join(ROOT, 'api/lib/job-version.js'));
async function withBase(handler, method, query, body) {
  if ((method !== 'PUT' && method !== 'PATCH') || !body || typeof body !== 'object' || 'baseVersion' in body) return body;
  const key = handler === H.bid ? (query || {}).projectKey : (query || {}).key;
  if (!key || !JV.isVersionedKey(key)) return body;
  const r = await q(`SELECT ${JV.VERSION_SQL} AS v FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? Object.assign({}, body, { baseVersion: r[0].v }) : body;
}
async function call(handler, method, query, body, user, extraHeaders = {}) {
  body = await withBase(handler, method, query, body);
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': String(MIN_PAGE_REV), ...extraHeaders };
  if (user) headers.authorization = 'Bearer ' + user.token;
  try {
    await handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res);
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
// Each a users row in CO, signed in the way login.js signs: the token names
// who; the row (read by requireAuth on every request) says what they may do.
const PEOPLE = {
  T_ADMIN: { turf: 'admin' },   T_L3: { turf: 'level3' },   T_L2: { turf: 'level2' },
  T_L1:    { turf: 'level1' },  T_SALES: { turf: 'sales' },
  P_ADMIN: { paving: 'admin' }, P_L3: { paving: 'level3' }, P_L2: { paving: 'level2' },
  P_L1:    { paving: 'level1' }, P_SALES: { paving: 'sales' },
  K_ADMIN: { kiewit: 'admin' }, K_L3: { kiewit: 'level3' }, K_L2: { kiewit: 'level2' },
  K_L1:    { kiewit: 'level1' }, K_SALES: { kiewit: 'sales' },
  M_ADMIN: { mansio: 'admin' }, M_L3: { mansio: 'level3' }, M_L2: { mansio: 'level2' },
  M_L1:    { mansio: 'level1' }, M_SALES: { mansio: 'sales' },
  // Levels that differ by division: what counts is the division's own.
  TA_PL3:  { turf: 'admin',  paving: 'level3' },
  TL2_PA:  { turf: 'level2', paving: 'admin' },
  TL3_PL2: { turf: 'level3', paving: 'level2' },
  TRUCK1:  { trucking: 'level1' }, TRUCK_A: { trucking: 'admin' },
  PAYROLL: { payroll: 'level3' },  TIMESHEET: { timesheet: 'level1' },
  DUST1:   { dust: 'level1' },     DUST_A: { dust: 'admin' },
  IC:      { intercompany: 'level3' },
  // Made reports at Turf level 3; moved to level 2 in the middle of the suite.
  T_DEMOTE: { turf: 'level3' },
  PLAT:    null, // platform admin
};
const U = {};
function legacyRole(roles) {
  if (roles.turf === 'sales') return 'level1';
  if (roles.turf && roles.turf !== 'no_access') return roles.turf;
  return ['admin', 'level3', 'level2', 'level1'].find(r => Object.values(roles).includes(r)) || 'level1';
}

async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Tier Gaps Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio', 'trucking', 'dust', 'intercompany']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const plat = roles === null;
    // users.role as api/company/users.js writes it (deriveLegacyRole): the
    // Turf role, level1 for Turf sales, and with no Turf role the highest
    // role held in any division — so a trucking admin's row says admin.
    const turfRole = plat ? 'admin' : legacyRole(roles);
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [name.toLowerCase(), CO, turfRole, plat, plat ? null : JSON.stringify(roles)]);
    // A token claims whatever it was signed with; requireAuth re-reads the row.
    const token = jwt.sign({ userId: row.id, username: name.toLowerCase(), companyCode: CO, role: 'admin' },
      process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, username: name.toLowerCase(), token };
  }
}
async function teardown() {
  try { await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  try { await q(`DELETE FROM bid_items WHERE company_code = $1`, [CO2]); } catch { /* ok */ }
  try { await q(`DELETE FROM projects WHERE company_code = ANY($1::text[])`, [[CO, CO2]]); } catch { /* ok */ }
  await q(`DELETE FROM companies WHERE code = $1`, [CO2]);
  const like = CO + ':%';
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [like]);
  for (const t of ['deadlines', 'custom_reports', 'supplier_contacts', 'truck_division_entries',
    'truck_division_units', 'dropdown_lists', 'bid_items', 'procurement_items', 'dust_control_entries',
    'dust_settings', 'dust_equipment', 'dust_companies', 'purchase_orders', 'intercompany_billing_entries']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* table absent: nothing of ours in it */ }
  }
  try { await q(`DELETE FROM dust_control_audit_log WHERE company_code = $1`, [CO]); } catch { /* created lazily */ }
  try { await q(`DELETE FROM custom_report_runs WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  try { await q(`DELETE FROM bid_items WHERE id = $1`, [LINE]); await q(`DELETE FROM projects WHERE id = $1 AND company_code = $2`, [JOB, CO]); } catch { /* ok */ }
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}

// ── /api/bid-items ───────────────────────────────────────────────────────
// Ids of this suite's own: projects.id and bid_items.id are keys across companies.
const JOB = 'tgj1', LINE = 'tgb1';
const JOB_KEY = { turf: 'fct_project_' + JOB, paving: 'fct_paving_project_' + JOB, kiewit: 'fct_kiewit_project_' + JOB, mansio: 'fct_mansio_project_' + JOB };
const blobOf = async key => ((await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]))[0] || {}).value;
async function seedJob(division) {
  const key = JOB_KEY[division];
  // Turf mirrors a line into bid_items, which wants the job's projects row.
  if (division === 'turf') {
    await q(`INSERT INTO projects (id, company_code, name) VALUES ($1, $2, 'Job One') ON CONFLICT (id) DO NOTHING`, [JOB, CO]);
  }
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [CO + ':' + key, JSON.stringify({ id: JOB, name: 'Job One', bidItems: [{ id: LINE, cost_code: '100', description: 'Sod', quantity: 10, unit: 'SY', unit_cost: 5 }] })]);
}
const bidPut = (user, division, qty) => call(H.bid, 'PUT',
  { id: LINE, projectId: JOB, projectKey: JOB_KEY[division] },
  { bidItem: { id: LINE, cost_code: '100', description: 'Sod', quantity: qty, unit: 'SY', unit_cost: 5 }, ts: Date.now() },
  user);
const qtyOf = async division => {
  const v = await blobOf(JOB_KEY[division]);
  const line = v && Array.isArray(v.bidItems) ? v.bidItems.find(b => b.id === LINE) : null;
  return line ? Number(line.quantity) : null;
};

async function testBidItems() {
  console.log('\n/api/bid-items — the levels each page opens the Bid Items view for');
  const cases = {
    turf:   { ok: ['T_ADMIN', 'T_L3', 'T_L2', 'TA_PL3', 'TL3_PL2', 'TL2_PA', 'PLAT'], no: ['T_L1', 'T_SALES'] },
    paving: { ok: ['P_ADMIN', 'P_L3', 'TL2_PA', 'TA_PL3', 'PLAT'],                 no: ['P_L2', 'P_L1', 'P_SALES', 'TL3_PL2'] },
    kiewit: { ok: ['K_ADMIN', 'K_L3', 'PLAT'],                          no: ['K_L2', 'K_L1', 'K_SALES'] },
    mansio: { ok: ['M_ADMIN', 'M_L3', 'PLAT'],                          no: ['M_L2', 'M_L1', 'M_SALES'] },
  };
  let n = 20;
  for (const [division, { ok, no }] of Object.entries(cases)) {
    await seedJob(division);
    for (const who of ok) {
      n++;
      const r = await bidPut(U[who], division, n);
      assert(`${division}: ${who} saves a bid line (200)`, r.statusCode === 200, show(r));
      assert(`${division}: ${who}'s quantity is on the job`, (await qtyOf(division)) === n, await qtyOf(division));
    }
    for (const who of no) {
      const before = JSON.stringify(await blobOf(JOB_KEY[division]));
      const r = await bidPut(U[who], division, 9999);
      assert(`${division}: ${who} is refused with a plain 403`, r.statusCode === 403 && r.body && typeof r.body.error === 'string', show(r));
      assert(`${division}: ${who}'s refused save left the job exactly as it was`,
        JSON.stringify(await blobOf(JOB_KEY[division])) === before);
    }
  }
  // An old build still gets its own answer (reload), not the level refusal.
  const old = await call(H.bid, 'PUT', { id: LINE, projectId: JOB, projectKey: JOB_KEY.paving },
    { bidItem: { id: LINE, cost_code: '100', quantity: 1 } }, U.P_L2, { 'x-fct-page-rev': '1' });
  assert('an out-of-date page is still told to reload, whatever its level', old.statusCode === 409 && old.body.error === 'Reload', show(old));
}

// ── /api/deadlines ───────────────────────────────────────────────────────
const dPost = (user, division, message) => call(H.deadlines, 'POST', { division }, { message, deadline_date: '2027-01-15', project_name: 'Job One' }, user);
const dDel  = (user, division, id) => call(H.deadlines, 'DELETE', { division, id: String(id) }, null, user);
const dRow  = async id => (await q(`SELECT * FROM deadlines WHERE id = $1`, [id]))[0];
const dCount = async division => Number((await q(`SELECT COUNT(*)::int AS n FROM deadlines WHERE company_code = $1 AND division = $2`, [CO, division]))[0].n);

async function testDeadlines() {
  console.log('\n/api/deadlines — POST from the levels the Home tab is shown to');
  const cases = {
    turf:   { ok: ['T_ADMIN', 'T_L3', 'TA_PL3', 'TL3_PL2', 'PLAT'], no: ['T_L2', 'T_L1', 'T_SALES', 'TL2_PA'] },
    paving: { ok: ['P_ADMIN', 'P_L3', 'P_L2', 'TL2_PA', 'TA_PL3', 'TL3_PL2', 'PLAT'], no: ['P_L1', 'P_SALES'] },
    kiewit: { ok: ['K_ADMIN', 'K_L3', 'K_L2', 'PLAT'], no: ['K_L1', 'K_SALES'] },
    mansio: { ok: ['M_ADMIN', 'M_L3', 'M_L2', 'PLAT'], no: ['M_L1', 'M_SALES'] },
  };
  const ids = {};
  for (const [division, { ok, no }] of Object.entries(cases)) {
    for (const who of ok) {
      const r = await dPost(U[who], division, `${who} posts`);
      assert(`${division}: ${who} posts a deadline (201)`, r.statusCode === 201 && r.body.deadline && r.body.deadline.id, show(r));
      if (r.body && r.body.deadline) ids[division] = (ids[division] || []).concat(r.body.deadline.id);
    }
    for (const who of no) {
      const before = await dCount(division);
      const r = await dPost(U[who], division, `${who} posts`);
      assert(`${division}: ${who} cannot post (plain 403)`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
      assert(`${division}: nothing was stored for ${who}`, (await dCount(division)) === before);
    }
  }
  for (const division of ['dust', 'trucking', 'intercompany']) {
    const r = await dPost(U.PLAT, division, 'no page posts here');
    assert(`${division}: no page posts a deadline there, so none is taken (403)`, r.statusCode === 403, show(r));
  }
  // Reading stays open to the division, whatever the level.
  for (const who of ['T_L1', 'T_SALES', 'P_L1', 'K_L1']) {
    const division = { T: 'turf', P: 'paving', K: 'kiewit' }[who[0]];
    const r = await call(H.deadlines, 'GET', { division }, null, U[who]);
    assert(`${division}: ${who} still reads the deadlines (200)`, r.statusCode === 200 && Array.isArray(r.body.deadlines), show(r));
  }

  console.log('\n/api/deadlines — DELETE by an admin of the division');
  const delCases = {
    turf:   { ok: ['T_ADMIN', 'TA_PL3', 'PLAT'], no: ['T_L3', 'T_L2', 'TL2_PA'] },
    paving: { ok: ['P_ADMIN', 'TL2_PA', 'PLAT'], no: ['P_L3', 'P_L2', 'TA_PL3'] },
    kiewit: { ok: ['K_ADMIN', 'PLAT'],           no: ['K_L3', 'K_L2'] },
    mansio: { ok: ['M_ADMIN', 'PLAT'],           no: ['M_L3', 'M_L2'] },
  };
  for (const [division, { ok, no }] of Object.entries(delCases)) {
    const pool = (ids[division] || []).slice();
    for (const who of no) {
      const id = pool[0];
      const r = await dDel(U[who], division, id);
      assert(`${division}: ${who} cannot delete (403)`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
      assert(`${division}: the deadline ${who} tried to delete is still there`, Boolean(await dRow(id)));
    }
    for (const who of ok) {
      const id = pool.shift();
      const r = await dDel(U[who], division, id);
      assert(`${division}: ${who} deletes a deadline (200)`, r.statusCode === 200 && r.body.ok === true, show(r));
      assert(`${division}: ${who}'s deadline is gone`, !(await dRow(id)));
    }
  }
}

// ── /api/truck-division ─────────────────────────────────────────────────
const ENTRIES = [
  { id: 'td-1', actual_date: '2026-12-01', driver: 'Dan', unit: 'Unit 7', customer: 'Acme', haul_fee: '120' },
  { id: 'td-2', actual_date: '2026-12-02', driver: 'Dan', unit: 'Unit 7', customer: 'Acme', haul_fee: '90' },
];
const LISTS = { drivers: ['Dan'], customers: ['Acme'], units: [{ name: 'Unit 7', number: '7', type: 'Tri-axle' }], deleted: { drivers: [] } };
const listsBlob = async () => ((await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':fct_truck_division_lists']))[0] || {}).value;
const entriesBlob = async () => ((await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':fct_truck_division']))[0] || {}).value;

async function testTruckDivision() {
  console.log('\n/api/truck-division — the trucking office; the rosters alone to payroll and timesheet');
  // Level 1 views the haul log (api/lib/haul-log-level.js): its lists are
  // stored, its rows are not, and it is told so.
  const logBefore = JSON.stringify(await entriesBlob());
  let r = await call(H.truck, 'PUT', {}, { entries: ENTRIES, lists: LISTS }, U.TRUCK1);
  assert('a trucking level 1 save: the lists stored, the haul log\'s rows kept as stored (409 Partly saved, haulLog view)',
    r.statusCode === 409 && r.body.saved === true && r.body.haulLog === 'view', show(r));
  assert('…no row of it stored', JSON.stringify(await entriesBlob()) === logBefore, JSON.stringify(await entriesBlob()));
  assert('…its lists stored', JSON.stringify((await listsBlob()) || {}).includes('Unit 7'));
  r = await call(H.truck, 'PUT', {}, { entries: ENTRIES, lists: LISTS }, U.TRUCK_A);
  assert('a trucking admin saves too (200)', r.statusCode === 200, show(r));
  r = await call(H.truck, 'PUT', {}, { entries: ENTRIES, lists: LISTS }, U.PLAT);
  assert('a platform admin saves too (200)', r.statusCode === 200, show(r));
  await sleep(300); // the table mirror is fire-and-forget
  assert('the lists are stored as sent', JSON.stringify((await listsBlob()) || {}).includes('Unit 7'));

  r = await call(H.truck, 'GET', {}, null, U.TRUCK1);
  assert('a trucking user reads the full log (200)', r.statusCode === 200 && Array.isArray(r.body.entries) && r.body.entries.length === 2, show(r));

  for (const who of ['TRUCK1', 'PAYROLL', 'TIMESHEET', 'PLAT']) {
    r = await call(H.truck, 'GET', { lists: '1' }, null, U[who]);
    assert(`${who} reads the rosters alone (?lists=1, 200)`, r.statusCode === 200 && r.body.lists
      && JSON.stringify(r.body.lists).includes('Unit 7') && !Array.isArray(r.body.entries), show(r));
  }
  for (const who of ['T_ADMIN', 'P_ADMIN', 'DUST_A', 'IC']) {
    r = await call(H.truck, 'GET', { lists: '1' }, null, U[who]);
    assert(`${who} (no trucking, payroll or timesheet) cannot read the rosters (403)`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
  }
  for (const who of ['PAYROLL', 'TIMESHEET', 'T_ADMIN', 'P_ADMIN']) {
    r = await call(H.truck, 'GET', {}, null, U[who]);
    assert(`${who} cannot read the full haul log (403)`, r.statusCode === 403, show(r));
    const before = JSON.stringify(await entriesBlob());
    r = await call(H.truck, 'PUT', {}, { entries: [{ id: 'x-1', driver: 'Mallory' }], lists: { drivers: ['Mallory'], customers: [], units: [] } }, U[who]);
    assert(`${who} cannot save the haul log (403)`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
    assert(`${who}'s refused save changed nothing`, JSON.stringify(await entriesBlob()) === before);
  }
  r = await call(H.truck, 'GET', { lists: 'true' }, null, U.PAYROLL);
  assert('?lists=true is not the roster read (a payroll user is refused the full log)', r.statusCode === 403, show(r));

  console.log('\n/api/truck-division — a save with no lists is not stored');
  const listsBefore = JSON.stringify(await listsBlob());
  for (const body of [{ entries: ENTRIES }, { entries: ENTRIES, lists: null }, { entries: ENTRIES, lists: [] }]) {
    r = await call(H.truck, 'PUT', {}, body, U.TRUCK_A);
    assert(`a PUT with lists ${JSON.stringify(body.lists)} is refused (409, says why)`, r.statusCode === 409 && /list/i.test(r.body.error) && typeof r.body.detail === 'string', show(r));
  }
  await sleep(200);
  assert('the stored lists are untouched by the refused saves', JSON.stringify(await listsBlob()) === listsBefore);
  r = await call(H.truck, 'PUT', { force: '1' }, { entries: ENTRIES }, U.TRUCK_A);
  assert('?force=1 still lets a deliberate replace through (200)', r.statusCode === 200, show(r));
  await sleep(300);
  // Put the rosters back for anything after.
  r = await call(H.truck, 'PUT', {}, { entries: ENTRIES, lists: LISTS }, U.TRUCK_A);
  assert('the trucking page\'s own save (entries + lists) is stored again (200)', r.statusCode === 200, show(r));
  await sleep(300);
}

// ── /api/supplier-contacts ───────────────────────────────────────────────
async function testSupplierContacts() {
  console.log('\n/api/supplier-contacts — off Turf only admin and level 3 write');
  const save = (user, division, supplier) => call(H.contacts, 'POST', { division }, { supplier_name: supplier, name: 'Pat', email: '' }, user);
  const okCases = [['turf', 'T_L2'], ['turf', 'T_L3'], ['turf', 'T_ADMIN'], ['paving', 'P_L3'], ['paving', 'P_ADMIN'],
    ['paving', 'TL2_PA'], ['kiewit', 'K_L3'], ['mansio', 'M_ADMIN'], ['paving', 'PLAT']];
  for (const [division, who] of okCases) {
    const r = await save(U[who], division, `Supply ${who}`);
    assert(`${division}: ${who} saves a contact (201)`, r.statusCode === 201, show(r));
  }
  const noCases = [['paving', 'P_L2'], ['paving', 'TL3_PL2'], ['kiewit', 'K_L2'], ['mansio', 'M_L2'], ['turf', 'T_L1'], ['paving', 'P_L1']];
  for (const [division, who] of noCases) {
    const before = (await q(`SELECT COUNT(*)::int AS n FROM supplier_contacts WHERE company_code = $1`, [CO]))[0].n;
    const r = await save(U[who], division, `Supply ${who}`);
    const turf = division === 'turf';
    assert(`${division}: ${who} cannot save a contact (403 ${turf ? 'read_only' : 'no_access'})`,
      r.statusCode === 403 && r.body && r.body.error === (turf ? 'read_only' : 'no_access'), show(r));
    const after = (await q(`SELECT COUNT(*)::int AS n FROM supplier_contacts WHERE company_code = $1`, [CO]))[0].n;
    assert(`${division}: nothing stored for ${who}`, after === before);
    const g = await call(H.contacts, 'GET', { division }, null, U[who]);
    // Turf's level 1 keeps reading them; outside Turf level 1 and 2 lose them.
    if (turf) assert(`${division}: ${who} still reads the contacts, told it cannot edit`, g.statusCode === 200 && g.body.canEdit === false, show(g));
    else assert(`${division}: ${who} is refused the contacts (403 no_access)`, g.statusCode === 403 && g.body.error === 'no_access' && !g.body.contacts, show(g));
  }
  const g = await call(H.contacts, 'GET', { division: 'turf' }, null, U.T_L2);
  assert('turf: a level 2 is still told it can edit', g.statusCode === 200 && g.body.canEdit === true, show(g));
}

// ── /api/custom-reports ──────────────────────────────────────────────────
const DEF = () => ({
  v: 1, title: '', jobs: { mode: 'pick', ids: [] }, layout: 'separate', pageBreakPerJob: false,
  dates: { preset: 'job_to_date', from: '', to: '' }, includeInternal: false, orientation: 'portrait',
  header: { preparedFor: '', preparedBy: '', intro: '', footer: '', showGenerated: true },
  sections: [{ id: 's1', type: 'bid_progress', title: 'Progress', columns: ['cost_code', 'bid_qty'], labels: {}, options: {} }],
});
async function testCustomReports() {
  console.log('\n/api/custom-reports — no create from Turf level 1 / level 2');
  const create = (user, division, name) => call(H.reports, 'POST', { division }, { name, definition: DEF() }, user);
  const count = async () => (await q(`SELECT COUNT(*)::int AS n FROM custom_reports WHERE company_code = $1`, [CO]))[0].n;
  for (const [division, who] of [['turf', 'T_L1'], ['turf', 'T_L2'], ['turf', 'TL2_PA']]) {
    const before = await count();
    const r = await create(U[who], division, `${who} report`);
    assert(`${division}: ${who} cannot create a report (plain 403)`, r.statusCode === 403 && r.body.ok === false && typeof r.body.error === 'string', show(r));
    assert(`${division}: nothing stored for ${who}`, (await count()) === before);
  }
  for (const [division, who] of [['turf', 'T_L3'], ['turf', 'T_ADMIN'], ['turf', 'PLAT'], ['turf', 'TL3_PL2'],
    ['paving', 'P_L1'], ['paving', 'P_L2'], ['paving', 'TL2_PA'], ['kiewit', 'K_L1'], ['kiewit', 'K_L2'], ['mansio', 'M_L1']]) {
    const r = await create(U[who], division, `${who} report`);
    assert(`${division}: ${who} creates a report (201)`, r.statusCode === 201 && r.body.ok === true, show(r));
  }
  const l = await call(H.reports, 'GET', { division: 'turf' }, null, U.T_L2);
  assert('turf: a level 2 still lists reports (GET unchanged, 200)', l.statusCode === 200, show(l));
}

// ── /api/data/fct_purchase_orders ────────────────────────────────────────
async function testLegacyPoKey() {
  console.log('\n/api/data/fct_purchase_orders — read, never written');
  const OLD = [{ id: 'po-old-1', po_number: 'PO-1', vendor: 'Acme', status: 'Open', items: [] }];
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())`, [CO + ':fct_purchase_orders', JSON.stringify(OLD)]);
  const stored = async () => JSON.stringify(((await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':fct_purchase_orders']))[0] || {}).value);
  const was = await stored();
  for (const who of ['T_ADMIN', 'T_L3', 'PLAT']) {
    let r = await call(H.data, 'PUT', { key: 'fct_purchase_orders' }, { value: [] }, U[who]);
    assert(`${who}: PUT is refused with a plain 403`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
    r = await call(H.data, 'PATCH', { key: 'fct_purchase_orders' }, { upsert: [{ id: 'po-new', po_number: 'PO-2' }] }, U[who]);
    assert(`${who}: PATCH is refused with a plain 403`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
    assert(`${who}: the stored list is unchanged`, (await stored()) === was);
    r = await call(H.data, 'GET', { key: 'fct_purchase_orders' }, null, U[who]);
    assert(`${who}: GET still reads it (200)`, r.statusCode === 200 && JSON.stringify(r.body).includes('po-old-1'), show(r));
  }
  // The per-division lists are other keys, and keep their writer.
  const r = await call(H.data, 'GET', { key: 'fct_projects_index' }, null, U.T_ADMIN);
  assert('another key still answers as before (200)', r.statusCode === 200, show(r));
}

// ── Dust ────────────────────────────────────────────────────────────────
async function testDust() {
  console.log('\n/api/dust-* — dust users; the UB rates to intercompany');
  const row = { id: 'dc-1', date: '2026-12-01', company: 'Acme', location: 'Pit 2', employee: 'Sam', hours: '4' };
  let r = await call(H.dustRows, 'PUT', {}, { dustRows: [row], deletedIds: [] }, U.DUST1);
  assert('a dust level 1 saves dust rows (200)', r.statusCode === 200 && r.body.ok === true, show(r));
  r = await call(H.dustRows, 'GET', {}, null, U.DUST1);
  assert('a dust user reads dust rows (200)', r.statusCode === 200, show(r));
  r = await call(H.dustCfg, 'PUT', {}, { settings: { ub_rate: 42 } }, U.DUST_A);
  assert('a dust admin saves the settings (200)', r.statusCode === 200, show(r));
  r = await call(H.dustCfg, 'GET', {}, null, U.IC);
  assert('an intercompany user reads the UB rate (200)', r.statusCode === 200 && r.body.settings && Number(r.body.settings.ub_rate) === 42, show(r));
  r = await call(H.dustAudit, 'GET', {}, null, U.DUST_A);
  assert('a dust admin reads the audit log (200)', r.statusCode === 200, show(r));
  for (const who of ['T_ADMIN', 'P_ADMIN', 'TRUCK_A']) {
    for (const [label, h, m, body] of [['read dust rows', H.dustRows, 'GET', null], ['save dust rows', H.dustRows, 'PUT', { dustRows: [{ ...row, id: 'dc-x', hours: '99' }], deletedIds: [] }],
      ['read the dust settings', H.dustCfg, 'GET', null], ['save the dust settings', H.dustCfg, 'PUT', { settings: { ub_rate: 1 } }],
      ['read the dust audit log', H.dustAudit, 'GET', null]]) {
      r = await call(h, m, {}, body, U[who]);
      assert(`${who} cannot ${label} (403)`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
    }
  }
  r = await call(H.dustCfg, 'PUT', {}, { settings: { ub_rate: 1 } }, U.IC);
  assert('an intercompany user cannot change the dust settings (403)', r.statusCode === 403, show(r));
  const n = (await q(`SELECT COUNT(*)::int AS n FROM dust_control_entries WHERE company_code = $1 AND id = 'dc-x'`, [CO]))[0].n;
  assert('no refused dust row was stored', n === 0);
}

// ── /api/projects ───────────────────────────────────────────────────────
// No page of any build that names one saves the jobs table: Turf's jobs reach
// it from their records. A job's delete is sent by the job pages' Delete
// Project and the archive's Delete for Good, which only admin and level 3 of
// the page's division are shown (perm.canDeleteProject).
const B_JOB = 'tgbjob';
async function testProjects() {
  console.log('\n/api/projects — the jobs table is not saved here; a job is deleted by admin / level 3');
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Tier Gaps Other', $2)`, [CO2, ['turf']]);
  await q(`INSERT INTO projects (id, company_code, name) VALUES ($1, $2, 'B real job')`, [B_JOB, CO2]);
  await q(`INSERT INTO bid_items (id, project_id, company_code, cost_code) VALUES ($1, $3, $4, '100'), ($2, $3, $4, '200')`,
    [B_JOB + '-l1', B_JOB + '-l2', B_JOB, CO2]);
  await q(`INSERT INTO projects (id, company_code, name) VALUES ('tgown1', $1, 'Own one'), ('tgown2', $1, 'Own two')`, [CO]);
  const bState = async () => JSON.stringify(await q(
    `SELECT p.name, p.company_code, (SELECT count(*)::int FROM bid_items b WHERE b.project_id = p.id) AS lines FROM projects p WHERE p.id = $1`, [B_JOB]));
  const own = async () => (await q(`SELECT id FROM projects WHERE company_code = $1 AND id LIKE 'tgown%' ORDER BY id`, [CO])).map(r => r.id).join(' ');
  const bBefore = await bState();
  for (const who of ['DUST1', 'T_L1', 'T_ADMIN', 'PLAT']) {
    let r = await call(H.projects, 'PUT', { id: B_JOB }, { id: B_JOB, 'project-name': 'overwritten by ' + who, bidItems: [{ id: 'tgx', cost_code: 'X' }] }, U[who]);
    assert(`${who}: a save of a job to the jobs table is refused (plain 403)`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
    assert(`${who}: another company's job keeps its name and its bid lines`, (await bState()) === bBefore, await bState());
    r = await call(H.projects, 'PUT', {}, { projects: [] }, U[who]);
    assert(`${who}: a save of the whole table is refused (403)`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
    assert(`${who}: and the company's own table is not emptied`, (await own()) === 'tgown1 tgown2', await own());
  }
  let r = await call(H.projects, 'PUT', {}, { projects: [] }, U.T_ADMIN, { 'x-fct-page-rev': '1' });
  assert('an out-of-date page is still told to reload (409)', r.statusCode === 409 && r.body.error === 'Reload', show(r));
  r = await call(H.projects, 'GET', {}, null, U.T_L1);
  assert('the table still reads (200)', r.statusCode === 200 && Array.isArray(r.body.projects)
    && ['tgown1', 'tgown2'].every(id => r.body.projects.some(p => p.id === id)), show(r));

  // DELETE ?id= — the job's daily entries go with it, in each job division
  // where the caller may delete a job (admin or level 3 there); a job's rows
  // are in its own division, and each job page deletes its own beside this.
  const seedJobRows = async id => {
    await q(`INSERT INTO projects (id, company_code, name) VALUES ($1, $2, 'Delete me')`, [id, CO]);
    await q(`INSERT INTO daily_tracking (date, project_id, company_code, division, row_id) VALUES
             ('2026-12-01', $1, $2, 'turf', $3), ('2026-12-02', $1, $2, 'paving', $4)`, [id, CO, id + '-r1', id + '-r2']);
  };
  const left = async id => {
    const [{ jobs }] = await q(`SELECT count(*)::int AS jobs FROM projects WHERE id = $1`, [id]);
    const [{ rows }] = await q(`SELECT count(*)::int AS rows FROM daily_tracking WHERE project_id = $1 AND company_code = $2`, [id, CO]);
    return `${jobs} job, ${rows} rows`;
  };
  // TRUCK_A, DUST_A, IC and PAYROLL hold no job division; their users.role
  // is admin or level3 (legacyRole), which a job division's level falls back
  // to — not enough to delete a job.
  const no = ['DUST1', 'DUST_A', 'TRUCK_A', 'IC', 'PAYROLL', 'T_L2', 'T_L1', 'T_SALES', 'P_L2', 'P_L1', 'P_SALES', 'K_L2', 'K_L1', 'M_L2', 'M_L1'];
  const ok = ['T_ADMIN', 'T_L3', 'P_ADMIN', 'P_L3', 'K_ADMIN', 'K_L3', 'M_ADMIN', 'M_L3', 'TL2_PA', 'TA_PL3', 'TL3_PL2', 'PLAT'];
  for (const who of no) {
    const id = 'tgdel-' + who.toLowerCase();
    await seedJobRows(id);
    r = await call(H.projects, 'DELETE', { id }, null, U[who]);
    assert(`${who} cannot delete a job (plain 403)`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
    assert(`${who}: the job and its daily entries are still there`, (await left(id)) === '1 job, 2 rows', await left(id));
  }
  // The divisions whose rows stay, per login: Turf's row and Paving's are seeded.
  const rowsStay = {
    T_ADMIN: 'paving', T_L3: 'paving', P_ADMIN: 'turf', P_L3: 'turf',
    K_ADMIN: 'paving turf', K_L3: 'paving turf', M_ADMIN: 'paving turf', M_L3: 'paving turf',
    TL2_PA: 'turf', TA_PL3: '', TL3_PL2: 'paving', PLAT: '',
  };
  const divsLeft = async id => (await q(`SELECT division FROM daily_tracking WHERE project_id = $1 AND company_code = $2 ORDER BY division`, [id, CO]))
    .map(x => x.division).join(' ');
  for (const who of ok) {
    const id = 'tgdel-' + who.toLowerCase();
    await seedJobRows(id);
    r = await call(H.projects, 'DELETE', { id }, null, U[who]);
    assert(`${who} deletes a job (200)`, r.statusCode === 200 && r.body.ok === true, show(r));
    const stay = rowsStay[who];
    assert(`${who}: the job goes, and its daily entries in the divisions where ${who} may delete a job (${stay ? stay + ' stays' : 'none stays'})`,
      (await left(id)).startsWith('0 job') && (await divsLeft(id)) === stay, `${await left(id)} / ${await divsLeft(id)}`);
  }
  r = await call(H.projects, 'DELETE', { id: 'tgdel-t_l2' }, null, U.T_ADMIN, { 'x-fct-page-rev': '1' });
  assert('an out-of-date page\'s delete is still told to reload (409)', r.statusCode === 409 && r.body.error === 'Reload', show(r));

  // The job's record made null — the page's own delete of it, beside the
  // DELETE above — by the same rule, in the record's own division: it takes
  // the bid and its prices with it.
  console.log('\n/api/data job records — a job deleted (its record made null) only by admin / level 3 of its division');
  const recordCases = {
    turf:   { no: ['T_L2', 'T_L1', 'T_SALES', 'TL2_PA', 'DUST_A', 'TRUCK_A'], ok: ['T_L3', 'T_ADMIN', 'TL3_PL2', 'PLAT'] },
    paving: { no: ['P_L2', 'P_L1', 'P_SALES', 'TL3_PL2'],                    ok: ['P_L3', 'TL2_PA'] },
    kiewit: { no: ['K_L2', 'K_L1', 'K_SALES'],                               ok: ['K_ADMIN'] },
    mansio: { no: ['M_L2', 'M_L1'],                                          ok: ['M_L3'] },
  };
  for (const [division, { no: refused, ok: allowed }] of Object.entries(recordCases)) {
    for (const who of refused) {
      await seedJob(division);
      const before = JSON.stringify(await blobOf(JOB_KEY[division]));
      r = await call(H.data, 'PUT', { key: JOB_KEY[division] }, { value: null }, U[who]);
      assert(`${division}: ${who} cannot make the job's record null (plain 403)`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
      assert(`${division}: ${who}: the record and its priced bid are as they were`, JSON.stringify(await blobOf(JOB_KEY[division])) === before);
    }
    for (const who of allowed) {
      await seedJob(division);
      r = await call(H.data, 'PUT', { key: JOB_KEY[division] }, { value: null }, U[who]);
      assert(`${division}: ${who} deletes the job's record (200, null)`, r.statusCode === 200 && (await blobOf(JOB_KEY[division])) === null, show(r));
    }
  }
}

// ── /api/truck-division: lists without the rosters; /api/data of its keys ─
async function testTruckListsShape() {
  console.log('\n/api/truck-division — lists without the three rosters are not stored');
  const listsBefore = JSON.stringify(await listsBlob());
  assert('(the rosters are stored to begin with)', listsBefore.includes('Unit 7'), listsBefore);
  for (const lists of [{}, { rates: { Acme: '100' } }, { drivers: ['Dan'] }, { drivers: ['Dan'], customers: ['Acme'] },
    { drivers: 'Dan', customers: [], units: [] }, { drivers: [], customers: [], units: {} }]) {
    const r = await call(H.truck, 'PUT', {}, { entries: ENTRIES, lists }, U.TRUCK1);
    assert(`a PUT with lists ${JSON.stringify(lists)} is refused (409, says why)`, r.statusCode === 409 && /list/i.test(r.body.error) && typeof r.body.detail === 'string', show(r));
  }
  await sleep(200);
  assert('the stored rosters are untouched by the refused saves', JSON.stringify(await listsBlob()) === listsBefore, JSON.stringify(await listsBlob()));
  // What trucking.html sends: divTruckLists, the three rosters and the rest.
  const PAGE_LISTS = { drivers: ['Dan', 'Eve'], customers: ['Acme'], units: [{ name: 'Unit 7', number: '7', type: 'Tri-axle' }], locations: [], materials: [], rates: { Acme: '100' }, removed: { drivers: ['Old'] } };
  let r = await call(H.truck, 'PUT', {}, { entries: ENTRIES, lists: PAGE_LISTS }, U.TRUCK1);
  assert('the trucking page\'s own save (its lists object) is stored (200)', r.statusCode === 200 && r.body.ok, show(r));
  await sleep(200);
  const canon = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
    ? Object.keys(x).sort().reduce((o, key) => { o[key] = x[key]; return o; }, {}) : x));
  assert('…its lists as sent', canon(await listsBlob()) === canon(PAGE_LISTS), JSON.stringify(await listsBlob()));

  console.log('\n/api/data/fct_truck_division(_lists) — read, never written');
  const entriesNow = JSON.stringify(await entriesBlob());
  const listsNow = JSON.stringify(await listsBlob());
  for (const who of ['TRUCK1', 'TRUCK_A', 'PLAT']) {
    for (const [key, value, fields] of [['fct_truck_division_lists', {}, { drivers: [] }], ['fct_truck_division', [], { 0: null }]]) {
      r = await call(H.data, 'PUT', { key }, { value }, U[who]);
      assert(`${who}: PUT of ${key} is refused (plain 403)`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
      r = await call(H.data, 'PATCH', { key }, { fields }, U[who]);
      assert(`${who}: PATCH of ${key} is refused (plain 403)`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
      r = await call(H.data, 'GET', { key }, null, U[who]);
      assert(`${who}: GET of ${key} still reads it (200)`, r.statusCode === 200 && r.body.value !== null, show(r));
    }
  }
  assert('the haul log is unchanged', JSON.stringify(await entriesBlob()) === entriesNow);
  assert('the rosters are unchanged', JSON.stringify(await listsBlob()) === listsNow);
}

// ── /api/data job records: a partial update of the bid ───────────────────
async function testDataBidPatch() {
  console.log('\n/api/data job records — a partial update of the bid only from admin and level 3');
  const patchBid = (user, division, qty) => call(H.data, 'PATCH', { key: JOB_KEY[division] },
    { fields: { bidItems: [{ id: LINE, cost_code: '100', description: 'Sod', quantity: qty, unit: 'SY', unit_cost: 5 }] } }, user);
  const cases = {
    // Turf level 2 edits bid lines through /api/bid-items, with the stored
    // prices kept; a partial update would replace them with its own.
    turf:   { ok: ['T_L3', 'TL3_PL2', 'T_ADMIN', 'PLAT'], no: ['T_L2', 'TL2_PA', 'T_L1', 'T_SALES'] },
    paving: { ok: ['P_L3', 'TL2_PA', 'PLAT'],  no: ['P_L2', 'P_L1', 'P_SALES', 'TL3_PL2'] },
    kiewit: { ok: ['K_L3'],                    no: ['K_L2', 'K_L1'] },
    mansio: { ok: ['M_ADMIN'],                 no: ['M_L2', 'M_L1'] },
  };
  let n = 500;
  for (const [division, { ok, no }] of Object.entries(cases)) {
    await seedJob(division);
    for (const who of no) {
      const before = JSON.stringify(await blobOf(JOB_KEY[division]));
      const r = await patchBid(U[who], division, 9999);
      assert(`${division}: ${who} cannot merge a bid into the job (plain 403)`, r.statusCode === 403 && typeof r.body.error === 'string', show(r));
      assert(`${division}: ${who}'s job is exactly as it was`, JSON.stringify(await blobOf(JOB_KEY[division])) === before);
    }
    for (const who of ok) {
      n++;
      const r = await patchBid(U[who], division, n);
      assert(`${division}: ${who} merges a bid in (200)`, r.statusCode === 200, show(r));
      assert(`${division}: ${who}'s quantity is on the job`, (await qtyOf(division)) === n, await qtyOf(division));
    }
    // Every other partial update goes as before, whatever the level: the
    // invoices one is the only one a page sends (tracker.html _invComboPatch).
    const lowest = { turf: 'T_L1', paving: 'P_L1', kiewit: 'K_L1', mansio: 'M_L1' }[division];
    const r = await call(H.data, 'PATCH', { key: JOB_KEY[division] }, { fields: { invoices: [{ id: 'inv1', amount: 10 }], invoiced: '10' } }, U[lowest]);
    assert(`${division}: a partial update without the bid goes as before, from ${lowest} too (200)`, r.statusCode === 200
      && JSON.stringify((await blobOf(JOB_KEY[division])).invoices) === JSON.stringify([{ id: 'inv1', amount: 10 }]), show(r));
  }
}

// ── /api/procurement off Turf ────────────────────────────────────────────
async function testProcurementOffTurf() {
  console.log('\n/api/procurement — off Turf only admin and level 3 write');
  let k = 0;
  const add = (user, division) => call(H.proc, 'POST', { division }, { item: { id: 'tgpr' + (++k), project_id: 'tgpj', vendor: 'Acme', contact: 'Ann', email: 'a@x' } }, user);
  const count = async () => (await q(`SELECT count(*)::int AS n FROM procurement_items WHERE company_code = $1`, [CO]))[0].n;
  for (const [division, who] of [['paving', 'P_L2'], ['paving', 'TL3_PL2'], ['kiewit', 'K_L2'], ['mansio', 'M_L2'], ['paving', 'P_L1']]) {
    const before = await count();
    let r = await add(U[who], division);
    assert(`${division}: ${who} cannot add a Procurement row (403 no_access)`, r.statusCode === 403 && r.body.error === 'no_access', show(r));
    r = await call(H.proc, 'PATCH', { division, id: 'tgpr-none' }, { fields: { vendor: 'X' } }, U[who]);
    assert(`${division}: ${who} cannot change one (403 no_access)`, r.statusCode === 403 && r.body.error === 'no_access', show(r));
    r = await call(H.proc, 'DELETE', { division, id: 'tgpr-none' }, null, U[who]);
    assert(`${division}: ${who} cannot delete one (403 no_access)`, r.statusCode === 403 && r.body.error === 'no_access', show(r));
    assert(`${division}: nothing stored for ${who}`, (await count()) === before);
    // Outside Turf level 1 and 2 lose Procurement: no read either.
    r = await call(H.proc, 'GET', { division, project_id: 'tgpj' }, null, U[who]);
    assert(`${division}: ${who} is refused the rows (403 no_access)`, r.statusCode === 403 && r.body.error === 'no_access' && !r.body.items, show(r));
  }
  for (const [division, who] of [['turf', 'T_L2'], ['turf', 'T_L3'], ['paving', 'P_L3'], ['paving', 'TL2_PA'], ['kiewit', 'K_L3'], ['mansio', 'M_ADMIN'], ['paving', 'PLAT']]) {
    const r = await add(U[who], division);
    assert(`${division}: ${who} adds a Procurement row (201)`, r.statusCode === 201 && r.body.ok === true, show(r));
  }
  const r = await call(H.proc, 'GET', { division: 'turf', project_id: 'tgpj' }, null, U.T_L2);
  assert('turf: a level 2 is still told it can edit', r.statusCode === 200 && r.body.canEdit === true, show(r));
}

// ── /api/deadlines DELETE with an id that is not a number ────────────────
async function testDeadlineIds() {
  console.log('\n/api/deadlines — a delete names a deadline by its number');
  const made = await dPost(U.T_ADMIN, 'turf', 'keep me');
  const id = made.body && made.body.deadline && made.body.deadline.id;
  assert('(a deadline to keep)', made.statusCode === 201 && id, show(made));
  for (const bad of ['abc', '12abc', '0', '-1', '1.5', '99999999999', ' ']) {
    const r = await dDel(U.T_ADMIN, 'turf', bad);
    assert(`id ${JSON.stringify(bad)} is a 400, never a 500`, r.statusCode === 400 && typeof r.body.error === 'string', show(r));
  }
  assert('the deadline is still there', Boolean(await dRow(id)));
  const r = await dDel(U.T_ADMIN, 'turf', String(id));
  assert('its own number deletes it (200)', r.statusCode === 200 && !(await dRow(id)), show(r));
}

// ── /api/custom-reports: nothing written from Turf level 1 / level 2 ────
async function testCustomReportsTurfLowLevels() {
  console.log('\n/api/custom-reports — Turf level 1 / level 2 change no report (one they made at level 3 included)');
  const mk = (user, division, name) => call(H.reports, 'POST', { division }, { name, definition: DEF() }, user);
  const runBody = name => ({ action: 'print', report_name: name, project_ids: [], project_names: [] });
  let r = await mk(U.T_DEMOTE, 'turf', 'Kept report');
  const kept = r.body && r.body.report;
  assert('(a Turf level 3 saves a report)', r.statusCode === 201 && kept, show(r));
  r = await mk(U.T_DEMOTE, 'turf', 'Binned report');
  const binned = r.body && r.body.report;
  r = await call(H.reports, 'DELETE', { division: 'turf', id: String(binned.id) }, null, U.T_DEMOTE);
  assert('(and deletes another)', r.statusCode === 200, show(r));
  r = await call(H.reports, 'POST', { division: 'turf', action: 'run' }, runBody('Kept report'), U.T_DEMOTE);
  assert('(and logs a print of it, 201)', r.statusCode === 201, show(r));
  // Moved to level 2: requireAuth reads the users row on every request.
  await q(`UPDATE users SET division_roles = $1::jsonb, role = 'level2' WHERE id = $2`, [JSON.stringify({ turf: 'level2' }), U.T_DEMOTE.id]);
  const row = async id => JSON.stringify((await q(`SELECT name, version, deleted_at IS NULL AS live FROM custom_reports WHERE id = $1`, [id]))[0]);
  const keptBefore = await row(kept.id), binnedBefore = await row(binned.id);
  const runs = async () => (await q(`SELECT count(*)::int AS n FROM custom_report_runs WHERE company_code = $1 AND run_by_user_id = $2`, [CO, U.T_DEMOTE.id]))[0].n;
  const runsBefore = await runs();
  for (const [what, go] of [
    ['save over it', () => call(H.reports, 'PUT', { division: 'turf', id: String(kept.id) }, { name: 'Changed', version: kept.version }, U.T_DEMOTE)],
    ['delete it', () => call(H.reports, 'DELETE', { division: 'turf', id: String(kept.id) }, null, U.T_DEMOTE)],
    ['restore one', () => call(H.reports, 'POST', { division: 'turf', action: 'restore', id: String(binned.id) }, {}, U.T_DEMOTE)],
    ['log a print', () => call(H.reports, 'POST', { division: 'turf', action: 'run' }, runBody('Kept report'), U.T_DEMOTE)],
    ['create one', () => mk(U.T_DEMOTE, 'turf', 'New one')],
  ]) {
    r = await go();
    assert(`a Turf level 2 cannot ${what} (plain 403)`, r.statusCode === 403 && r.body.ok === false && typeof r.body.error === 'string', show(r));
  }
  assert('…the report is as it was', (await row(kept.id)) === keptBefore, await row(kept.id));
  assert('…the deleted one is still deleted', (await row(binned.id)) === binnedBefore, await row(binned.id));
  assert('…and no run was logged', (await runs()) === runsBefore);
  r = await call(H.reports, 'GET', { division: 'turf' }, null, U.T_DEMOTE);
  assert('a Turf level 2 still lists the reports (200)', r.statusCode === 200 && Array.isArray(r.body.reports), show(r));
  r = await call(H.reports, 'PUT', { division: 'turf', id: String(kept.id) }, { name: 'Changed', version: kept.version }, U.T_L1);
  assert('a Turf level 1 cannot save over a report either (403)', r.statusCode === 403, show(r));
  // The levels the pages do open Custom Reporting to.
  for (const [division, who] of [['turf', 'T_L3'], ['turf', 'T_ADMIN'], ['paving', 'P_L2'], ['paving', 'P_L1'], ['kiewit', 'K_L2']]) {
    r = await mk(U[who], division, `${who} own`);
    const mine = r.body && r.body.report;
    assert(`${division}: ${who} saves a report (201)`, r.statusCode === 201 && mine, show(r));
    r = await call(H.reports, 'PUT', { division, id: String(mine.id) }, { name: `${who} renamed`, version: mine.version }, U[who]);
    assert(`${division}: ${who} saves over it (200)`, r.statusCode === 200 && r.body.report.name === `${who} renamed`, show(r));
    r = await call(H.reports, 'POST', { division, action: 'run' }, runBody(`${who} renamed`), U[who]);
    assert(`${division}: ${who} logs a print (201)`, r.statusCode === 201, show(r));
    r = await call(H.reports, 'DELETE', { division, id: String(mine.id) }, null, U[who]);
    assert(`${division}: ${who} deletes it (200)`, r.statusCode === 200, show(r));
    r = await call(H.reports, 'POST', { division, action: 'restore', id: String(mine.id) }, {}, U[who]);
    assert(`${division}: ${who} restores it (200)`, r.statusCode === 200 && r.body.ok === true, show(r));
  }
}

(async () => {
  try {
    await setup();
    await testBidItems();
    await testDeadlines();
    await testTruckDivision();
    await testSupplierContacts();
    await testCustomReports();
    await testLegacyPoKey();
    await testDust();
    await testProjects();
    await testTruckListsShape();
    await testDataBidPatch();
    await testProcurementOffTurf();
    await testDeadlineIds();
    await testCustomReportsTurfLowLevels();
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
