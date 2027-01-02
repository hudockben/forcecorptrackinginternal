#!/usr/bin/env node
'use strict';
/**
 * The sales level is sent a job's identity alone, against a real Postgres:
 * the real api/data/[key].js and api/projects.js, real sign-in tokens, the
 * real requireAuth reading each users row, and Mathis's own reads.
 *
 * On the job pages the sales level sees a job's name, number, client, place,
 * dates and status, and none of its money; level 1 and 2 see the contract,
 * the invoices, what is invoiced to date and the retention; level 3 and admin
 * everything. So, each division by the caller's own level in it (its access
 * to the division checked first):
 *
 *   GET /api/data/fct_[paving_]project_<id>   the sales level: none of the
 *   GET /api/data/_batch                      contract (contract-amount,
 *   GET /api/data/fct_[paving_]projects       contract-value, revised-amount,
 *                                             their snake_case names), the
 *                                             change orders, the split by
 *                                             year, the retention, the
 *                                             invoices, what is invoiced, the
 *                                             combined invoices let go of; not
 *                                             one of the job's dollar figures
 *                                             anywhere in the answer; its
 *                                             identity and bid lines (without
 *                                             prices) as below level 3; marked
 *                                             as such a copy (contractHidden).
 *                                             Level 1 and 2: each of those as
 *                                             stored. Level 3, admin and a
 *                                             platform admin: byte for byte.
 *   GET /api/projects                         the contract and retention not
 *                                             to the sales level in Turf, nor
 *                                             to a caller with no Turf access
 *                                             (the jobs table is Turf's).
 *   PUT /api/data/fct_[paving_]project_<id>   a sales save keeps each of those
 *                                             exactly as stored, whether it
 *                                             leaves them out (what it now
 *                                             reads), blanks them, or sends an
 *                                             older copy of them (a tab that
 *                                             read before this); its other
 *                                             changes land (the carried daily
 *                                             rows moved out). Never refused
 *                                             for it. Level 2 still sets the
 *                                             contract. A page of build 3 is
 *                                             told to reload, as before, when
 *                                             its copy changes anything; one
 *                                             that changes nothing is answered
 *                                             ok, nothing written. A copy
 *                                             read by the sales level and saved
 *                                             by a login moved up since (level
 *                                             2, level 3) keeps them as stored
 *                                             too. The mark is never stored.
 *                                             Each of them a sales login's
 *                                             save sent is named (`kept`)
 *                                             with the line the pages show,
 *                                             whatever its value (a tab opened
 *                                             at level 2, its login moved down
 *                                             to sales since); of a sales
 *                                             tab's own copy, each put back on
 *                                             it but its Field Type and Scope
 *                                             of Work (SF-009).
 *   PUT, a job with no record                 not made by the sales level, nor
 *                                             from a copy read by it, by a
 *                                             login moved up since: refused
 *                                             (409 Refused), nothing stored.
 *                                             A job on the old single list,
 *                                             read and saved by the sales
 *                                             level as the pages' recovery
 *                                             does, is then made by level 1
 *                                             with the old list's contract and
 *                                             invoices. Level 1 and 2 still
 *                                             make a job's record.
 *   PATCH /api/data/fct_[paving_]project_<id> the sales level merging any of
 *                                             them: refused (403), nothing
 *                                             stored; its Home pin too (the
 *                                             owner's call of 2026-12-22). The
 *                                             mark, by anyone: refused (400).
 *   Mathis                                    a sales login's answers about
 *                                             jobs carry none of the job's
 *                                             money, and do not break (it reads
 *                                             the stored records itself); level
 *                                             1 is given the contract.
 *
 * Fails on the code before: every sales read carried the contract and the
 * invoices, /api/projects sent them to anyone signed in, and a sales PATCH
 * of the invoices was stored. And a sales save of a job with no record made
 * it, and one changing the contract was stored. The Mathis checks pass before and after: it
 * already gave the sales level a job's identity alone.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-sales-job-identity-sql.js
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'sales-job-identity-test-secret';

const CO = 'SALESID';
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
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return neonShim;
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const H = {
  data: require(path.join(ROOT, 'api/data/[key].js')),
  projects: require(path.join(ROOT, 'api/projects.js')),
};
const { requireAuth } = require(path.join(ROOT, 'api/lib/auth.js'));
const { SALES_HIDDEN_JOB_KEYS, SALES_CARD_JOB_KEYS } = require(path.join(ROOT, 'api/lib/money-redact.js'));
const { salesKeptDetail } = require(path.join(ROOT, 'api/lib/job-money-keep.js'));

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
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// JSON with each object's keys in order: Postgres keeps a jsonb object's keys
// in its own order, so a value is compared with the one written by what it holds.
const J = v => JSON.stringify(v, (k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));
const NO_STORE = r => /no-store/.test(String(r.headers['cache-control'] || ''));

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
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
async function call(handler, method, query, body, user, rev = PAGE_REV) {
  body = await withBase(handler, method, query, body);
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': rev, authorization: 'Bearer ' + user.token };
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) { res.statusCode = 599; res.body = { threw: err.message }; }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
// roles: a division_roles map, or null for a platform admin. `role`: the
// account's users.role where it is not level 1.
const PEOPLE = {
  T_SALES: { roles: { turf: 'sales' } },
  P_SALES: { roles: { paving: 'sales' } },
  // Each division by its own level.
  TS_PL2: { roles: { turf: 'sales', paving: 'level2' } },
  TL2_PS: { roles: { turf: 'level2', paving: 'sales' } },
  // Sales in Turf, the account's role level 3: Turf's level is read, not the role.
  T_SALES_ROLE3: { roles: { turf: 'sales' }, role: 'level3' },
  T_L1: { roles: { turf: 'level1' } }, T_L2: { roles: { turf: 'level2' } }, T_L3: { roles: { turf: 'level3' } }, T_ADMIN: { roles: { turf: 'admin' } },
  P_L1: { roles: { paving: 'level1' } }, P_L2: { roles: { paving: 'level2' } }, P_L3: { roles: { paving: 'level3' } },
  PLAT: { roles: null },
};
const U = {};
async function teardown() {
  await q(`DELETE FROM bid_items WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM projects WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sales Identity Test', $2)`, [CO, ['turf', 'paving']]);
  for (const [name, spec] of Object.entries(PEOPLE)) {
    const plat = spec.roles === null;
    const role = plat ? 'admin' : spec.role || 'level1';
    const username = ('salesid_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, role, plat, spec.roles ? JSON.stringify(spec.roles) : null]);
    U[name] = { id: row.id, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}

// ── Stored values ────────────────────────────────────────────────────────
const put = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const stored = async key => {
  const r = await q(`SELECT value, updated_at FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? r[0] : undefined;
};

// What the sales level is not sent, under every name it is stored by.
const HIDDEN = ['contract-amount', 'contract_amount', 'contract-value', 'contract_value', 'revised-amount', 'revised_amount',
  'contract-cos', 'contract-years', 'retention', 'invoices', 'invoiced', 'invoiceCombosGone',
  // and the job card beyond the job's identity (money-redact.js SALES_CARD_JOB_KEYS)
  'gc', 'pm', 'super', 'superintendent', 'estimator', 'client-contact', 'contract-type', 'contract_type',
  'prevailing_wage', 'contract-days', 'contract_days', 'assigned_employees', 'assigned_equipment',
  'address', 'scope', 'notes', 'sqft', 'site', 'home-year', 'exclude-from-executive', 'exclude_from_executive',
  'exclude-from-scheduler', 'ppSchedule', 'bid-group-measures', 'pinned'];
const PRICE_KEYS = ['unit_cost', 'unitCost', 'bid_item_cost', 'bidItemCost'];
// The job's dollar figures: its contract, its contract with the change order,
// the change order, what is invoiced, a year's part of the contract and of
// the bid, the bid line's price and its embedded row's rate.
const FIGURES = ['250000', '263000', '13000', '121000', '140000', '70000', '4321', '33.5'];
const figuresIn = v => FIGURES.filter(f => JSON.stringify(v === undefined ? null : v).includes(f));
function keysDeep(v, out = new Set()) {
  if (Array.isArray(v)) v.forEach(x => keysDeep(x, out));
  else if (isObj(v)) Object.keys(v).forEach(k => { out.add(k); keysDeep(v[k], out); });
  return out;
}

const JOB_ID = 'salesjob';
const JOB = () => ({
  id: JOB_ID, 'project-name': 'Northfield Fields', 'job-number': '26-410', status: 'In Progress',
  client: 'Northfield Schools', pm: 'Dana', address: '12 Field Rd', 'city-state': 'Northfield, MN',
  'start-date': '2026-09-01', 'end-date': '2027-05-30', scope: 'Sod and seed', sqft: '42000',
  'contract-amount': '250000', 'contract-value': '250000', contract_amount: '250000',
  'revised-amount': '263000', retention: '7',
  'contract-cos': [{ id: 'cco1', amount: '13000', note: 'Extra field', date: '2026-10-02' }],
  'contract-years': { rest: '2027', years: [{ year: '2026', amount: '140000', bid: '70000' }] },
  invoices: [{ id: 'inv1', number: '5001', amount: '121000', date: '2026-11-30' }],
  invoiced: '121000',
  invoiceCombosGone: { combo9: { rev: 2, at: '2026-11-01T00:00:00.000Z', from: 'otherjob' } },
  bidItems: [
    { id: 'b1', cost_code: '01', sub_code: '100', description: 'Sod', quantity: '1000', unit: 'SY', unit_cost: '4321' },
    { id: 'b2', cost_code: '02', sub_code: '100', description: 'Seed', quantity: '10', unit: 'AC', unit_cost: '' },
  ],
  dailyRows: [{ id: 'emb1', date: '2026-11-02', employee: 'Ann', labor_hours: '8', rate: '33.5', cost_code: '01', sub_code: '100' }],
});
const IDENTITY = ['id', 'project-name', 'job-number', 'status', 'client', 'city-state', 'start-date', 'end-date'];
const DIVS = [
  { d: 'turf', p: 'fct_', sales: ['T_SALES', 'TS_PL2', 'T_SALES_ROLE3'], basic: ['T_L1', 'T_L2', 'TL2_PS'], top: ['T_L3', 'T_ADMIN', 'PLAT'] },
  { d: 'paving', p: 'fct_paving_', sales: ['P_SALES', 'TL2_PS'], basic: ['P_L1', 'P_L2', 'TS_PL2'], top: ['P_L3', 'PLAT'] },
];

// A job as the sales level reads it.
function checkSales(label, v) {
  assert(`${label}: none of the contract, change orders, split by year, retention or invoices`,
    isObj(v) && HIDDEN.every(k => !(k in v)), JSON.stringify(v));
  assert(`${label}: not one of the job's dollar figures anywhere`, isObj(v) && figuresIn(v).length === 0, JSON.stringify(figuresIn(v)));
  assert(`${label}: no price key`, isObj(v) && !PRICE_KEYS.some(k => keysDeep(v).has(k)), JSON.stringify(v));
  const job = JOB();
  assert(`${label}: its identity as stored`, isObj(v) && IDENTITY.every(k => v[k] === job[k]), JSON.stringify(v));
  assert(`${label}: marked as a copy read without the contract (contractHidden)`, isObj(v) && v.contractHidden === true, JSON.stringify(v));
  const lines = isObj(v) && Array.isArray(v.bidItems) ? v.bidItems : [];
  assert(`${label}: its bid lines, quantities as stored, read as below level 3 (priced, weight)`,
    lines.length === 2 && lines[0].quantity === '1000' && lines[0].priced === true && lines[0].pctWeight === 100 && lines[1].description === 'Seed',
    JSON.stringify(lines));
}
// A job as level 1 and 2 read it: the contract and the invoices as stored.
function checkBasic(label, v) {
  const job = JOB();
  assert(`${label}: the contract, its change orders, the retention, the invoices and what is invoiced, as stored`,
    isObj(v) && ['contract-amount', 'contract-value', 'contract_amount', 'revised-amount', 'retention', 'invoiced'].every(k => v[k] === job[k])
    && J(v.invoices) === J(job.invoices) && J(v['contract-cos']) === J(job['contract-cos']) && J(v.invoiceCombosGone) === J(job.invoiceCombosGone),
    JSON.stringify(v));
  assert(`${label}: the split by year's amounts as stored, without a year's bid`,
    isObj(v) && isObj(v['contract-years']) && v['contract-years'].years[0].amount === '140000' && !('bid' in v['contract-years'].years[0]),
    JSON.stringify(v && v['contract-years']));
  assert(`${label}: no price key`, isObj(v) && !PRICE_KEYS.some(k => keysDeep(v).has(k)), JSON.stringify(v));
}

async function testUnits() {
  console.log('\n[salesJobShown and keepSalesHidden, on their own]');
  const { salesJobShown, redactJob } = require(path.join(ROOT, 'api/lib/money-redact.js'));
  const { keepSalesHidden } = require(path.join(ROOT, 'api/lib/job-money-keep.js'));
  assert('a deleted job\'s null, a string: as they are', salesJobShown(null) === null && salesJobShown('x') === 'x');
  const job = JOB();
  const before = JSON.stringify(job);
  const shown = salesJobShown(job);
  assert('the record is not changed in place', JSON.stringify(job) === before);
  checkSales('salesJobShown', shown);
  const below = redactJob(job);
  // The rows the record still carries without who worked, too
  // (scripts/test-hidden-records-sql.js).
  const PEOPLE = ['employee', 'job_class', 'labor_hours', 'equipment', 'equip_hours', 'num_laborers'];
  const rest = Object.fromEntries(Object.entries(below).filter(([k]) => !HIDDEN.includes(k)));
  if (Array.isArray(rest.dailyRows)) rest.dailyRows = rest.dailyRows.map(r => Object.fromEntries(Object.entries(r).filter(([k]) => !PEOPLE.includes(k))));
  assert('everything else as below level 3 (redactJob), the carried rows without who worked',
    J(Object.assign(rest, { contractHidden: true })) === J(shown) && Array.isArray(shown.dailyRows) && shown.dailyRows.length === 1
    && !('employee' in shown.dailyRows[0]) && !('labor_hours' in shown.dailyRows[0]), J(shown.dailyRows));

  const s = JOB();
  const kept = keepSalesHidden({ id: JOB_ID, 'project-name': 'Renamed', 'contract-amount': '', invoices: [], 'contract-value': '1', newKey: 'n' }, s);
  assert('keepSalesHidden: each one as stored, whatever is sent; the rest as sent',
    HIDDEN.every(k => J(kept[k]) === J(s[k])) && kept['project-name'] === 'Renamed' && kept.newKey === 'n', JSON.stringify(kept));
  const bare = keepSalesHidden({ id: 'x', 'contract-value': '999', invoices: [{ amount: '1' }] }, { id: 'x', 'contract-amount': '5' });
  assert('keepSalesHidden: one the stored record has not, not taken', J(bare) === J({ id: 'x', 'contract-amount': '5' }), JSON.stringify(bare));
  const none = { id: 'n', 'contract-amount': '9' };
  assert('keepSalesHidden: no stored record, or nothing that is one sent: as sent',
    keepSalesHidden(none, null) === none && keepSalesHidden(null, s) === null);
}

async function testReads() {
  console.log('\n[a job\'s record read in each division: the sales level its identity alone; level 1 and 2 the contract and invoices; level 3 and up as stored]');
  await setup();
  for (const { d, p, sales, basic, top } of DIVS) {
    const key = p + 'project_' + JOB_ID;
    const list = p + 'projects';
    await put(key, JOB());
    await put(list, [JOB()]);
    const s = await stored(key);
    const sl = await stored(list);
    for (const who of sales) {
      const r = await call(H.data, 'GET', { key }, undefined, U[who]);
      assert(`${d}: ${who} reads the record: 200, no-store`, r.statusCode === 200 && NO_STORE(r), show(r));
      checkSales(`${d}: ${who}`, r.body && r.body.value);
      const b = await call(H.data, 'GET', { key: '_batch', keys: `${key},${list}` }, undefined, U[who]);
      const vs = (b.body && b.body.values) || {};
      assert(`${d}: ${who} through _batch: 200, no-store`, b.statusCode === 200 && NO_STORE(b), show(b));
      checkSales(`${d}: ${who} through _batch, the record`, vs[key]);
      checkSales(`${d}: ${who} through _batch, the old list's job`, Array.isArray(vs[list]) ? vs[list][0] : null);
      const o = await call(H.data, 'GET', { key: list }, undefined, U[who]);
      checkSales(`${d}: ${who}, the old list's job`, o.body && Array.isArray(o.body.value) ? o.body.value[0] : null);
    }
    for (const who of basic) {
      const r = await call(H.data, 'GET', { key }, undefined, U[who]);
      assert(`${d}: ${who} reads the record: 200`, r.statusCode === 200, show(r));
      checkBasic(`${d}: ${who}`, r.body && r.body.value);
      const b = await call(H.data, 'GET', { key: '_batch', keys: `${key},${list}` }, undefined, U[who]);
      const vs = (b.body && b.body.values) || {};
      checkBasic(`${d}: ${who} through _batch, the record`, vs[key]);
      checkBasic(`${d}: ${who} through _batch, the old list's job`, Array.isArray(vs[list]) ? vs[list][0] : null);
    }
    for (const who of top) {
      const r = await call(H.data, 'GET', { key }, undefined, U[who]);
      const b = await call(H.data, 'GET', { key: '_batch', keys: `${key},${list}` }, undefined, U[who]);
      const vs = (b.body && b.body.values) || {};
      assert(`${d}: ${who} reads the record and the old list byte for byte as stored`, r.statusCode === 200
        && JSON.stringify(r.body.value) === JSON.stringify(s.value)
        && JSON.stringify(vs[key]) === JSON.stringify(s.value) && JSON.stringify(vs[list]) === JSON.stringify(sl.value), show(r));
    }
  }
  // An old list stored as one job alone (the shape api/lib/sync-normalized.js reads too).
  await put('fct_projects', JOB());
  const one = await call(H.data, 'GET', { key: 'fct_projects' }, undefined, U.T_SALES);
  checkSales('turf: T_SALES, an old list stored as one job', one.body && one.body.value);
  // One batch, two divisions, a level in each.
  const b = await call(H.data, 'GET', { key: '_batch', keys: `fct_project_${JOB_ID},fct_paving_project_${JOB_ID}` }, undefined, U.TS_PL2);
  const vs = (b.body && b.body.values) || {};
  checkSales('sales in Turf and level 2 in Paving, one batch: Turf\'s', vs['fct_project_' + JOB_ID]);
  checkBasic('sales in Turf and level 2 in Paving, one batch: Paving\'s', vs['fct_paving_project_' + JOB_ID]);
  // No Turf access at all: refused before any level is read.
  const r = await call(H.data, 'GET', { key: 'fct_project_' + JOB_ID }, undefined, U.P_SALES);
  assert('sales in Paving only, reading Turf\'s job: refused (403)', r.statusCode === 403, show(r));
}

async function testProjectsTable() {
  console.log('\n[GET /api/projects: the contract and retention to those with Turf access, level 1 and up]');
  await setup();
  await q(`INSERT INTO projects (id, company_code, name, job_number, contract_amount, revised_amount, retention)
           VALUES ('tp1', $1, 'Table Job', '26-411', 250000, 263000, 7)`, [CO]);
  const projOf = r => (r.body && r.body.projects && r.body.projects[0]) || {};
  for (const who of ['T_SALES', 'TS_PL2', 'T_SALES_ROLE3']) {
    const r = await call(H.projects, 'GET', {}, undefined, U[who]);
    const p = projOf(r);
    assert(`${who}: the job's name and number, no contract, revised amount or retention, no-store`, r.statusCode === 200 && NO_STORE(r)
      && p['project-name'] === 'Table Job' && p['job-number'] === '26-411'
      && !('contract-amount' in p) && !('revised-amount' in p) && !('retention' in p) && figuresIn(r.body).length === 0, show(r));
  }
  for (const who of ['T_L1', 'T_L2', 'TL2_PS', 'T_L3', 'T_ADMIN', 'PLAT']) {
    const r = await call(H.projects, 'GET', {}, undefined, U[who]);
    // (the jobs table is not marked: nothing saves it)
    const p = projOf(r);
    assert(`${who}: the contract, revised amount and retention`, r.statusCode === 200
      && parseFloat(p['contract-amount']) === 250000 && parseFloat(p['revised-amount']) === 263000 && parseFloat(p.retention) === 7, show(r));
  }
  // The jobs table is Turf's: a caller with no Turf access sees no Turf job
  // on the pages.
  for (const who of ['P_L2', 'P_SALES']) {
    const r = await call(H.projects, 'GET', {}, undefined, U[who]);
    assert(`${who} (no Turf access): no Turf job at all`, r.statusCode === 200 && Array.isArray(r.body.projects) && r.body.projects.length === 0, show(r));
  }
}

async function testSaves() {
  console.log('\n[a sales save keeps the contract and the invoices as stored; its other changes land]');
  await setup();
  for (const { d, p, sales } of DIVS) {
    const key = p + 'project_' + JOB_ID;
    const who = sales[0];

    // What a page of the current build does as it loads a job that still
    // carries Daily Tracking rows: posts them, then saves the record without
    // them (costFree: the page draws no job money).
    await put(key, JOB());
    const read = (await call(H.data, 'GET', { key }, undefined, U[who])).body.value;
    const moved = Object.assign({}, read, { dailyRows: [] });
    let r = await call(H.data, 'PUT', { key }, { value: moved, costFree: true }, U[who]);
    assert(`${d}: ${who} saves the record as read, its carried rows moved out: 200`, r.statusCode === 200 && r.body.ok === true, show(r));
    let after = (await stored(key)).value;
    assert(`${d}:   each of the contract, change orders, split by year, retention and invoices as stored`,
      HIDDEN.every(k => J(after[k]) === J(JOB()[k])), JSON.stringify(after));
    assert(`${d}:   the bid prices as stored, the carried rows moved out, no read marker stored`,
      J(after.bidItems) === J(JOB().bidItems) && Array.isArray(after.dailyRows) && after.dailyRows.length === 0
      && !keysDeep(after).has('priced') && !keysDeep(after).has('pctWeight'), JSON.stringify(after));
    assert(`${d}:   the answer carries the weights, never a figure`, r.body.weights && figuresIn(r.body).length === 0, show(r));

    // Saved with each of them blank or 0, and a change of its own.
    await put(key, JOB());
    const blank = Object.assign({}, read, {
      'contract-amount': '', 'contract-value': '0', contract_amount: 0, 'revised-amount': '', retention: '',
      'contract-cos': [], 'contract-years': null, invoices: [], invoiced: '0', invoiceCombosGone: {}, pinned: true,
    });
    r = await call(H.data, 'PUT', { key }, { value: blank, costFree: true }, U[who]);
    after = (await stored(key)).value;
    // The job's Home pin is the card's, not the sales level's (owner's call,
    // 2026-12-22): kept as stored (none here), and named kept. Named by what
    // was sent, never by the stored value (SF-009, owner's call of
    // 2026-12-29): of its own copy (read as sales), every one it sends but
    // the Field Type and Scope of Work, which the pages say of themselves.
    const sentHidden = SALES_HIDDEN_JOB_KEYS.filter(k => Object.prototype.hasOwnProperty.call(blank, k) && k !== 'field-type' && k !== 'scope-of-work');
    assert(`${d}: ${who} saves them blank or 0: 200, each as stored, its pin kept as stored; the contract, invoices and pin it sent named kept`,
      r.statusCode === 200 && HIDDEN.every(k => J(after[k]) === J(JOB()[k])) && !('pinned' in after)
      && J(r.body.kept) === J(sentHidden) && r.body.kept.includes('pinned') && sentHidden.some(k => !SALES_CARD_JOB_KEYS.includes(k))
      && r.body.detail === salesKeptDetail(sentHidden),
    `${show(r)} ${JSON.stringify(after)}`);

    // A copy from before this rule, as a tab open since then holds it: the
    // contract and invoices it read then, changed since by the office.
    const office = Object.assign(JOB(), { 'revised-amount': '270000', invoices: JOB().invoices.concat([{ id: 'inv2', number: '5002', amount: '9000', date: '2026-12-15' }]), invoiced: '130000' });
    await put(key, office);
    const oldCopy = Object.assign(JOB(), { dailyRows: [] });
    oldCopy.bidItems = oldCopy.bidItems.map(b => Object.assign({}, b, { unit_cost: undefined }));   // read without prices, as since S6
    r = await call(H.data, 'PUT', { key }, { value: JSON.parse(JSON.stringify(oldCopy)), costFree: true }, U[who]);
    after = (await stored(key)).value;
    assert(`${d}: ${who} saves an older copy holding the contract and invoices it read then: 200, the office's as stored`,
      r.statusCode === 200 && HIDDEN.every(k => J(after[k]) === J(office[k])) && J(after.bidItems) === J(office.bidItems),
      `${show(r)} ${JSON.stringify(after)}`);

    // Keys the stored record does not have are not taken from a sales save.
    const plain = JOB();
    delete plain['contract-value']; delete plain.contract_amount; delete plain.invoiceCombosGone;
    await put(key, plain);
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, read, { 'contract-value': '999999', invoiceCombosGone: { x: { rev: 1 } } }), costFree: true }, U[who]);
    after = (await stored(key)).value;
    assert(`${d}: ${who} sends ones the stored record has not: not taken`, r.statusCode === 200
      && !('contract-value' in after) && !('contract_amount' in after) && !('invoiceCombosGone' in after) && after['contract-amount'] === '250000',
      `${show(r)} ${JSON.stringify(after)}`);

    assert(`${d}:   the mark of a sales copy is never stored`, !('contractHidden' in after) && !('contractHidden' in (await stored(key)).value));

    // A page of build 3: told to reload, as before, when its copy changes
    // anything; nothing stored. Its copy as read, changing nothing: answered
    // ok, nothing written (what such a page saves after an Inventory edit).
    await put(key, JOB());
    const was = JSON.stringify((await stored(key)).value);
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, moved, { notes: 'from an old page' }), costFree: true }, U[who], '3');
    assert(`${d}: ${who} on a page of build 3, changing its note: 409 Reload, nothing stored (as before)`, r.statusCode === 409 && r.body.error === 'Reload'
      && JSON.stringify((await stored(key)).value) === was, show(r));
    r = await call(H.data, 'PUT', { key }, { value: moved, costFree: true }, U[who], '3');
    assert(`${d}: ${who} on a page of build 3, its copy as read: 200, nothing written`, r.statusCode === 200 && r.body.ok === true
      && JSON.stringify((await stored(key)).value) === was, show(r));
  }

  // A copy read as sales, saved by a login moved up since: level 2 (the
  // copy's bid carries its read markers) and level 3 on a job with no bid
  // lines (nothing but the mark says what the copy was read without).
  const key = 'fct_project_' + JOB_ID;
  for (const [who, bid] of [['T_L2', true], ['T_L3', false], ['T_ADMIN', false]]) {
    const job = JOB();
    if (!bid) delete job.bidItems;
    await put(key, job);
    const copy = (await call(H.data, 'GET', { key }, undefined, U.T_SALES)).body.value;
    await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [JSON.stringify({ turf: who === 'T_L2' ? 'level2' : who === 'T_L3' ? 'level3' : 'admin' }), U.T_SALES.id]);
    const r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, copy, { dailyRows: [], 'end-date': '2027-06-01' }) }, U.T_SALES);
    const after = (await stored(key)).value;
    assert(`a sales copy${bid ? '' : ' of a job with no bid lines'}, saved by its login moved up to ${who.slice(2)}: 200, the contract and invoices as stored, its end date taken, no mark stored`,
      r.statusCode === 200 && HIDDEN.every(k => J(after[k]) === J(job[k])) && after['end-date'] === '2027-06-01' && !('contractHidden' in after)
      && J(after.bidItems) === J(job.bidItems), `${show(r)} ${JSON.stringify(after)}`);
    await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [JSON.stringify({ turf: 'sales' }), U.T_SALES.id]);
  }

  // Level 2 still sets the contract and invoices; level 3 as before.
  await put(key, JOB());
  const l2 = (await call(H.data, 'GET', { key }, undefined, U.T_L2)).body.value;
  let r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, l2, { 'contract-amount': '255000', invoiced: '125000' }), costFree: true }, U.T_L2);
  let after = (await stored(key)).value;
  assert('Turf level 2 changes the contract and what is invoiced: stored', r.statusCode === 200
    && after['contract-amount'] === '255000' && after.invoiced === '125000', show(r));
  // Level 2 in Paving, sales in Turf: Paving's contract is theirs to set, Turf's is kept.
  await put('fct_paving_project_' + JOB_ID, JOB());
  const pv = (await call(H.data, 'GET', { key: 'fct_paving_project_' + JOB_ID }, undefined, U.TS_PL2)).body.value;
  r = await call(H.data, 'PUT', { key: 'fct_paving_project_' + JOB_ID }, { value: Object.assign({}, pv, { retention: '10' }), costFree: true }, U.TS_PL2);
  assert('sales in Turf, level 2 in Paving: Paving\'s retention change stored', r.statusCode === 200
    && (await stored('fct_paving_project_' + JOB_ID)).value.retention === '10', show(r));
  await put(key, JOB());
  r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, pv, { retention: '10' }), costFree: true }, U.TS_PL2);
  assert('  and Turf\'s kept as stored', r.statusCode === 200 && (await stored(key)).value.retention === '7', show(r));
  await put(key, JOB());
  const l3 = (await call(H.data, 'GET', { key }, undefined, U.T_L3)).body.value;
  r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, l3, { 'contract-amount': '1', invoices: [] }) }, U.T_L3);
  after = (await stored(key)).value;
  assert('Turf level 3 saves as before: its contract and invoices stored', r.statusCode === 200 && after['contract-amount'] === '1'
    && Array.isArray(after.invoices) && after.invoices.length === 0, show(r));
}

async function testInserts() {
  console.log('\n[a job with no record: not made by the sales level, nor from a copy read by it]');
  await setup();
  const { REFUSALS } = require(path.join(ROOT, 'api/lib/job-money-keep.js'));
  const refused = r => r.statusCode === 409 && r.body && r.body.error === 'Refused' && r.body.detail === REFUSALS['insert-sales'].detail;
  // A job on the division's old single list with no record of its own, its
  // bid lines unpriced (a priced one is refused 'insert-priced', as before).
  const OLD = () => Object.assign(JOB(), { id: 'oldjob', bidItems: [{ id: 'ob1', cost_code: '03', sub_code: '100', description: 'Paint', quantity: '4', unit: 'EA' }] });
  for (const { d, p, sales, basic } of DIVS) {
    const key = p + 'project_oldjob';
    const list = p + 'projects';
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
    await put(list, [OLD()]);
    // Pass 1 of the pages' load: the old list read, its job given a record
    // from the copy read, without its Daily Tracking rows (_projBlob).
    const copy = (await call(H.data, 'GET', { key: list }, undefined, U[sales[0]])).body.value[0];
    delete copy.dailyRows;
    let r = await call(H.data, 'PUT', { key }, { value: copy, costFree: true }, U[sales[0]]);
    assert(`${d}: ${sales[0]} saves the old list's job, which has no record, from the copy it read: refused (409 Refused), nothing stored`,
      refused(r) && (await stored(key)) === undefined, `${show(r)} ${JSON.stringify(await stored(key))}`);
    // Level 1 loads the jobs next: the record made with the old list's money.
    const full = (await call(H.data, 'GET', { key: list }, undefined, U[basic[0]])).body.value[0];
    delete full.dailyRows;
    r = await call(H.data, 'PUT', { key }, { value: full, costFree: true }, U[basic[0]]);
    const made = (await stored(key) || {}).value;
    assert(`${d}:   then ${basic[0]} does the same: 200, the record made with the old list's contract, change orders, retention and invoices`,
      r.statusCode === 200 && isObj(made) && ['contract-amount', 'revised-amount', 'retention', 'invoiced'].every(k => made[k] === OLD()[k])
      && J(made.invoices) === J(OLD().invoices) && J(made['contract-cos']) === J(OLD()['contract-cos']) && !('contractHidden' in made),
      `${show(r)} ${JSON.stringify(made)}`);
  }

  // A copy read as sales, saved by its login moved up since (level 3: its
  // page draws the money, nothing but the mark says what the copy lacks).
  const key = 'fct_project_oldjob';
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await put('fct_projects', [OLD()]);
  const copy = (await call(H.data, 'GET', { key: 'fct_projects' }, undefined, U.T_SALES)).body.value[0];
  delete copy.dailyRows;
  await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [JSON.stringify({ turf: 'level3' }), U.T_SALES.id]);
  let r = await call(H.data, 'PUT', { key }, { value: copy }, U.T_SALES);
  assert('a sales copy of a job with no record, saved by its login moved up to level 3: refused (409 Refused), nothing stored',
    refused(r) && (await stored(key)) === undefined, show(r));
  await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [JSON.stringify({ turf: 'sales' }), U.T_SALES.id]);

  // The sales level sending a record of its own: one carrying a contract and
  // invoices (a browser's copy from before this rule, or a script), and one
  // with none of them.
  const own = Object.assign(OLD(), { id: 'newjob' });
  delete own.dailyRows;
  r = await call(H.data, 'PUT', { key: 'fct_project_newjob' }, { value: own, costFree: true }, U.T_SALES);
  assert('the sales level sends a job with no record, with its contract and invoices: refused (409 Refused), nothing stored',
    refused(r) && (await stored('fct_project_newjob')) === undefined, show(r));
  const bare = Object.fromEntries(Object.entries(own).filter(([k]) => !HIDDEN.includes(k)));
  r = await call(H.data, 'PUT', { key: 'fct_project_newjob' }, { value: bare, costFree: true }, U.T_SALES);
  assert('  and with none of them: refused too, nothing stored', refused(r) && (await stored('fct_project_newjob')) === undefined, show(r));
  // Sales in Turf, level 2 in Paving: Paving's job is theirs to make.
  r = await call(H.data, 'PUT', { key: 'fct_paving_project_newjob' }, { value: own, costFree: true }, U.TS_PL2);
  const pv = (await stored('fct_paving_project_newjob') || {}).value;
  assert('sales in Turf, level 2 in Paving: Paving\'s job made, its contract and invoices as sent', r.statusCode === 200
    && isObj(pv) && pv['contract-amount'] === '250000' && J(pv.invoices) === J(own.invoices), `${show(r)} ${JSON.stringify(pv)}`);
  // Not vacuous: level 1 and 2 still make a job's record, as sent.
  for (const who of ['T_L1', 'T_L2']) {
    const id = 'made' + who.toLowerCase().replace('_', '');
    r = await call(H.data, 'PUT', { key: 'fct_project_' + id }, { value: Object.assign({}, own, { id }), costFree: true }, U[who]);
    const v = (await stored('fct_project_' + id) || {}).value;
    assert(`${who} makes a job's record: 200, its contract and invoices as sent`, r.statusCode === 200 && isObj(v)
      && v['contract-amount'] === '250000' && v.retention === '7' && J(v.invoices) === J(own.invoices), `${show(r)} ${JSON.stringify(v)}`);
  }
}

async function testKeptSaid() {
  console.log('\n[a sales save that sent the contract or invoices other than as stored: saved, and told which were kept]');
  await setup();
  for (const { d, p, sales, basic } of DIVS) {
    const key = p + 'project_' + JOB_ID;
    // A tab opened at level 2, its login moved down to sales since: it still
    // holds the contract, and changes it (and the retention) on the job card.
    await put(key, JOB());
    const l2 = (await call(H.data, 'GET', { key }, undefined, U[basic[1]])).body.value;
    const moved = basic[1];
    const roles = (PEOPLE[moved].roles || {});
    await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [JSON.stringify(Object.assign({}, roles, { [d]: 'sales' })), U[moved].id]);
    let r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, l2, { 'contract-amount': '300000', retention: '9', 'end-date': '2027-06-02', dailyRows: [] }), costFree: true }, U[moved]);
    let after = (await stored(key)).value;
    assert(`${d}: a level 2 tab, its login moved down to sales, changes the contract and retention: 200, both kept as stored, its end date taken`,
      r.statusCode === 200 && after['contract-amount'] === '250000' && after.retention === '7' && after['end-date'] === '2027-06-02', `${show(r)} ${JSON.stringify(after)}`);
    // Named by what the copy sent, never by the stored value (SF-009): every
    // hidden key the level 2 copy carries, the two changed among them.
    const sentHidden = SALES_HIDDEN_JOB_KEYS.filter(k => Object.prototype.hasOwnProperty.call(l2, k));
    assert(`${d}:   the answer names every hidden key the copy sent, the two among them, with the line the pages show`, r.body
      && J(r.body.kept) === J(sentHidden) && r.body.kept.includes('contract-amount') && r.body.kept.includes('retention')
      && r.body.detail === salesKeptDetail(sentHidden), show(r));
    const changedAnswer = J(r.body);
    // The same tab, nothing of the money changed: the same answer, so a
    // change is not told from the job's own value (before: nothing named).
    await put(key, JOB());
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, l2, { 'end-date': '2027-06-03', dailyRows: [] }), costFree: true }, U[moved]);
    assert(`${d}:   its save that changes none of them: 200, the same answer as the one that changed two (regression: before, nothing named)`,
      r.statusCode === 200 && J(r.body) === changedAnswer && (await stored(key)).value['end-date'] === '2027-06-03', `${show(r)} vs ${changedAnswer}`);
    await q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [JSON.stringify(roles), U[moved].id]);

    // A sales tab's own copy, read without them: nothing named kept.
    await put(key, JOB());
    const own = (await call(H.data, 'GET', { key }, undefined, U[sales[0]])).body.value;
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, own, { 'end-date': '2027-06-04', dailyRows: [] }), costFree: true }, U[sales[0]]);
    assert(`${d}: ${sales[0]} saves its own copy: 200, nothing named kept, its end date taken`, r.statusCode === 200 && !('kept' in r.body)
      && (await stored(key)).value['end-date'] === '2027-06-04', show(r));
    // One put on its own copy (a change put back after a Conflict): named
    // whatever it is, blank where the stored record has none too, so the
    // answer never tells a guess from the job's value (before: not named).
    const plain = JOB();
    delete plain['contract-value'];
    const answers = [];
    for (const [rec, sent] of [[plain, ''], [plain, '250000'], [JOB(), '250000'], [JOB(), '1']]) {
      await put(key, rec);
      r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, own, { 'contract-value': sent, dailyRows: [] }), costFree: true }, U[sales[0]]);
      answers.push(r.statusCode + ' ' + J(r.body));
      assert(`${d}: ${sales[0]}'s own copy sends contract-value ${sent ? `"${sent}"` : 'blank'}${rec === plain ? ', none stored' : ''}: 200, named kept, stored as it was`,
        r.statusCode === 200 && J(r.body.kept) === J(['contract-value']) && J((await stored(key)).value['contract-value']) === J(rec['contract-value']), show(r));
    }
    assert(`${d}:   one answer for all four`, new Set(answers).size === 1, answers);
    // Level 2 changing the contract is stored, and nothing named kept.
    await put(key, JOB());
    r = await call(H.data, 'PUT', { key }, { value: Object.assign({}, l2, { 'contract-amount': '300000', dailyRows: [] }), costFree: true }, U[basic[1]]);
    assert(`${d}: ${basic[1]} changes the contract: 200, stored, nothing named kept`, r.statusCode === 200 && !('kept' in r.body)
      && (await stored(key)).value['contract-amount'] === '300000', show(r));
  }
}

async function testMerges() {
  console.log('\n[a partial save: the sales level does not merge in the contract or the invoices]');
  await setup();
  for (const { d, p, sales, basic } of DIVS) {
    const key = p + 'project_' + JOB_ID;
    await put(key, JOB());
    const was = JSON.stringify((await stored(key)).value);
    for (const fields of [{ invoices: [] }, { 'contract-amount': '1' }, { invoiced: '0', retention: '' }, { 'contract-cos': [] }]) {
      const r = await call(H.data, 'PATCH', { key }, { fields }, U[sales[0]]);
      assert(`${d}: ${sales[0]} merges ${Object.keys(fields).join(', ')}: refused (403), nothing stored`, r.statusCode === 403
        && JSON.stringify((await stored(key)).value) === was, show(r));
    }
    const unpinned = JSON.stringify((await stored(key)).value);
    let r = await call(H.data, 'PATCH', { key }, { fields: { pinned: true } }, U[sales[0]]);
    assert(`${d}: ${sales[0]} merges its pin: refused (403, the job's card), nothing stored`, r.statusCode === 403
      && (r.body && r.body.error) === "Your level in this division cannot change a job's card."
      && JSON.stringify((await stored(key)).value) === unpinned, show(r));
    r = await call(H.data, 'PATCH', { key }, { fields: { invoiced: '122000' } }, U[basic[1]]);
    assert(`${d}: ${basic[1]} merges what is invoiced: 200, stored (as before)`, r.statusCode === 200 && (await stored(key)).value.invoiced === '122000', show(r));
    const before = JSON.stringify((await stored(key)).value);
    r = await call(H.data, 'PATCH', { key }, { fields: { contractHidden: true } }, U.PLAT);
    assert(`${d}: the mark of a sales copy merged in, by a platform admin: refused (400), nothing stored`, r.statusCode === 400
      && JSON.stringify((await stored(key)).value) === before, show(r));
  }
}

async function testMathis() {
  console.log('\n[Mathis: a sales login\'s answers about jobs carry none of the job\'s money, and do not break]');
  await setup();
  for (const { p } of DIVS) {
    await put(p + 'project_' + JOB_ID, JOB());
    await put(p + 'projects_index', { ids: [JOB_ID], _ts: Date.now() });
  }
  const tools = require(path.join(ROOT, 'api/lib/mathis-tools.js'));
  const data = require(path.join(ROOT, 'api/lib/mathis-data'));
  const { authzFrom } = require(path.join(ROOT, 'api/lib/mathis-context.js'));
  const authzOf = async who => {
    const res = fakeRes();
    const payload = await quiet(() => requireAuth({ headers: { authorization: 'Bearer ' + U[who].token }, query: {} }, res));
    return authzFrom(payload);
  };
  const ask = async (who, fn) => {
    const authz = await authzOf(who);
    const c = { sql: sqlTag, companyCode: authz.companyCode, authz, division: null };
    try { return { out: await quiet(() => fn(c)) }; } catch (err) { return { threw: err && err.message }; }
  };
  const money = v => JSON.stringify(v === undefined ? null : v).match(/250,?000|263,?000|121,?000|13,?000\b|140,?000/g) || [];
  for (const [who, d] of [['T_SALES', 'turf'], ['P_SALES', 'paving'], ['TS_PL2', 'turf'], ['TL2_PS', 'paving']]) {
    const fig = await ask(who, c => tools.runTool(c, 'get_division_figures', { division: d }));
    assert(`${who} asks for ${d}'s figures: answered, the job named, none of its money`, !fig.threw && fig.out && !fig.out.error
      && JSON.stringify(fig.out).includes('Northfield Fields') && money(fig.out).length === 0, JSON.stringify(fig).slice(0, 600));
    const named = await ask(who, c => tools.runTool(c, 'get_division_figures', { division: d, job: '26-410' }));
    assert(`${who} asks for the job by number: none of its money`, !named.threw && money(named.out).length === 0, JSON.stringify(named).slice(0, 600));
    const only = [{ field: 'division', op: 'eq', value: d }];
    const jobs = await ask(who, c => data.runQuery(c, { dataset: 'jobs', filters: only }));
    assert(`${who} asks for ${d}'s job list: answered, none of its money`, !jobs.threw && money(jobs.out).length === 0
      && JSON.stringify(jobs.out).includes('Northfield Fields'), JSON.stringify(jobs).slice(0, 600));
    const cos = await ask(who, c => data.runQuery(c, { dataset: 'change_orders', filters: only }));
    assert(`${who} asks for ${d}'s change orders: none of their money`, !cos.threw && money(cos.out).length === 0, JSON.stringify(cos).slice(0, 600));
  }
  // Not vacuous: level 1 is given the contract, and its change orders.
  const l1 = await ask('T_L1', c => tools.runTool(c, 'get_division_figures', { division: 'turf', job: '26-410' }));
  assert('T_L1 asks for the job by number: its contract is in the answer', !l1.threw && money(l1.out).length > 0, JSON.stringify(l1).slice(0, 600));
  // Paving keeps contract change orders (Turf's are read off the job card alone).
  const l1cos = await ask('P_L1', c => data.runQuery(c, { dataset: 'change_orders', filters: [{ field: 'division', op: 'eq', value: 'paving' }] }));
  assert('P_L1 asks for Paving\'s change orders: the contract change order\'s amount is in the answer', !l1cos.threw && money(l1cos.out).length > 0,
    JSON.stringify(l1cos).slice(0, 600));
}

(async () => {
  // Each part on its own: one that throws is counted, and the rest still run.
  for (const part of [testUnits, testReads, testProjectsTable, testSaves, testInserts, testKeptSaid, testMerges, testMathis]) {
    try { await part(); }
    catch (err) { failed++; console.error(`  ✗ ${part.name} threw:`, err && err.stack || err); }
  }
  await teardown().catch(() => {});
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
