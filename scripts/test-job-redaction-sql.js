#!/usr/bin/env node
'use strict';
/**
 * What a job's bid is priced at is not sent below level 3 (R1), against a
 * real Postgres: the real api/data/[key].js, api/bid-items.js and
 * api/projects.js, real sign-in tokens, the real requireAuth reading each
 * users row.
 *
 *   GET /api/data/fct_[div_]project_<id>   below level 3 in the key's division
 *   GET /api/data/fct_[div_]projects       (level 1, level 2, sales; each
 *   GET /api/data/_batch                   division by its own level, checked
 *                                          after the caller's access to it):
 *                                          no price key anywhere in the answer;
 *                                          each bid line marked `priced` where
 *                                          it has a price, and with its weight
 *                                          in percent complete (`pctWeight`:
 *                                          each cost code's share of the bid
 *                                          dollars in tenths of a percent, a
 *                                          line's its whole tenths and an even
 *                                          part of its cost code's rest, one
 *                                          with no dollars 0.001: none worked
 *                                          from what the bid comes to;
 *                                          weighed at the quantity level 3
 *                                          left it at); no year's bid
 *                                          budget in the split by year; the
 *                                          Daily Tracking rows it carries
 *                                          without their money; the contract,
 *                                          the invoices and the rest as stored
 *                                          (the sales level: none of the
 *                                          contract, the invoices, the
 *                                          retention or the split by year, the
 *                                          job's identity as stored);
 *                                          updated_at as stored. Level 3, admin
 *                                          and a platform admin: the record
 *                                          byte for byte as stored.
 *                                          Cache-Control: private, no-store,
 *                                          for every caller.
 *   PUT /api/data/fct_[div_]project_<id>   where the job's money is kept (below
 *   PUT /api/bid-items                     level 3, or costFree): the answer
 *                                          carries each line's weight
 *                                          (`weights`, by id), the weights a
 *                                          fresh read then gives; never a price.
 *                                          A level 3 saving as before: { ok: true }.
 *                                          A quantity or change order level 2
 *                                          sets never moves a weight (the line
 *                                          keeps the quantity it had for it,
 *                                          pctBasis), until level 3 sets it.
 *   a level 2 round trip                   the record read below level 3, a
 *                                          quantity and a year's amount
 *                                          changed, saved from a page of the
 *                                          current build (costFree): the
 *                                          stored prices as they were, the
 *                                          changed year's bid budget worked out
 *                                          from them, the other year's kept, no
 *                                          read marker stored. The same save
 *                                          from a page of build 3: 409 Reload,
 *                                          nothing stored.
 *   GET /api/projects                      a bid line's unit_cost to Turf
 *                                          admin and level 3 (and a platform
 *                                          admin) only; no-store.
 *
 * Every check of a read fails on the code before (it sent the prices to
 * level 1 and 2); the answers' weights did not exist; /api/projects sent
 * unit_cost to anyone. The weights then moved with level 2's quantities (so
 * one line's price could be worked out against another's), read percent
 * complete up to seven points off level 3's (a priced line floored at 0.1),
 * and an old job list stored as one job was sent with its prices. A weight
 * worked from the bid's whole dollars (one dollar's share for a line with
 * none, 100 over the bid to three figures) said what the bid comes to, and so
 * beside the contract what the job is to make: every weight is now a share
 * alone, alike at any scale of the prices.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-job-redaction-sql.js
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'job-redaction-test-secret';

const CO = 'R15REDACT';
const pool = new Pool({ connectionString: URL, max: 10 });

// The driver the handlers get: each statement as the neon driver sends it.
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
  data: require(path.join(ROOT, 'api/data/[key].js')),
  bid: require(path.join(ROOT, 'api/bid-items.js')),
  projects: require(path.join(ROOT, 'api/projects.js')),
};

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
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
// roles: a division_roles map, null for a platform admin, or { legacy: role }
// for an account with no map (its level everywhere is users.role).
const PEOPLE = {
  T_SALES: { turf: 'sales' }, T_L1: { turf: 'level1' }, T_L2: { turf: 'level2' }, T_L3: { turf: 'level3' }, T_ADMIN: { turf: 'admin' },
  PLAT: null,
  P_SALES: { paving: 'sales' }, P_L1: { paving: 'level1' }, P_L2: { paving: 'level2' }, P_L3: { paving: 'level3' },
  K_L1: { kiewit: 'level1' }, K_L2: { kiewit: 'level2' }, K_L3: { kiewit: 'level3' },
  M_L2: { mansio: 'level2' }, M_ADMIN: { mansio: 'admin' },
  // Level 3 in Turf, level 2 in Paving: each division by its own level.
  MIXED: { turf: 'level3', paving: 'level2' },
  // Level 3 in Paving only, users.role level 3: no Turf access, so not
  // Turf's level 3 (levelFor falls back to users.role).
  P_L3_ROLE3: { paving: 'level3' },
  LEGACY_L2: { legacy: 'level2' }, LEGACY_L3: { legacy: 'level3' },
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
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Job Redaction Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  for (const [name, spec] of Object.entries(PEOPLE)) {
    const plat = spec === null, legacy = Boolean(spec && spec.legacy);
    const roles = plat || legacy ? null : spec;
    const role = plat ? 'admin' : legacy ? spec.legacy : name === 'P_L3_ROLE3' ? 'level3' : 'level1';
    const username = ('r15red_' + name).toLowerCase();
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
const stored = async key => {
  const r = await q(`SELECT value, updated_at FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return r.length ? r[0] : undefined;
};

const PRICE_KEYS = ['unit_cost', 'unitCost', 'bid_item_cost', 'bidItemCost'];
const ROW_MONEY = ['rate', 'equip_unit_cost', 'unit_cost', 'material_cost', 'total_cost', 'equip_total_override'];
// Every key anywhere in a value, at any depth.
function keysDeep(v, out = new Set()) {
  if (Array.isArray(v)) v.forEach(x => keysDeep(x, out));
  else if (isObj(v)) Object.keys(v).forEach(k => { out.add(k); keysDeep(v[k], out); });
  return out;
}
const noPriceKey = v => !PRICE_KEYS.some(k => keysDeep(v).has(k));

// A job: lines priced each way the pages store a price, a line with no price,
// a priced line with no quantity, a credit line, a line whose share is under
// 0.1%, a line priced by a change order's quantity.
//   b1  1,000 SY + 200 (change order) at 50     60,000
//   b2  100 AC at unitCost 300 (no unit_cost)        0 dollars as the pages
//                                                     weigh one (unit_cost), priced
//   b3  10 LF at 1                                  10  (0.014%: its cost
//                                                     code, 02, under 0.05%)
//   b4  5 LS, no price                               0
//   b5  0 EA at 75                                   0  (priced)
//   b6  -100 SY at 100 (a credit)              -10,000  (its size counts)
//   b7  40 TON at "25.00"                        1,000
// Dollars 71,010. Cost codes, in tenths of a percent: 01 844.95, 02 0.14,
// 03 140.83, 04 14.08; whole 844 + 0 + 140 + 14 = 998, the two left to the
// largest remainders (01, 03): 84.5, 0, 14.1, 1.4. b3, in a cost code with
// no tenth, and the lines with no dollars (b2, b4, b5) 0.001, never a figure
// worked from the 71,010 (100 / 71,010 would say what the bid comes to).
const JOB_ID = 'redjob';
const JOB = () => ({
  id: JOB_ID, 'project-name': 'Redacted Job', 'job-number': '26-100', status: 'In Progress',
  'contract-amount': '100000', 'revised-amount': '120000', retention: '5', client: 'County',
  invoices: [{ id: 'inv1', number: '1001', amount: '25000', date: '2026-11-30' }],
  'contract-years': { rest: '2027', years: [{ year: '2026', amount: '60000', bid: '35505' }] },
  bidItems: [
    { id: 'b1', cost_code: '01', sub_code: '100', description: 'Sod', quantity: '1000', unit: 'SY', unit_cost: '50', status: 'Active',
      change_orders: [{ id: 'co1', qty_delta: '200', date: '2026-10-01' }], planned_rate: '200' },
    { id: 'b2', cost_code: '01', sub_code: '200', description: 'Seed', quantity: '100', unit: 'AC', unitCost: 300 },
    { id: 'b3', cost_code: '02', sub_code: '100', description: 'Edging', quantity: '10', unit: 'LF', unit_cost: '1' },
    { id: 'b4', cost_code: '02', sub_code: '200', description: 'Cleanup', quantity: '5', unit: 'LS', unit_cost: '' },
    { id: 'b5', cost_code: '03', sub_code: '100', description: 'Allowance', quantity: '0', unit: 'EA', unit_cost: '75', bid_item_cost: '75' },
    { id: 'b6', cost_code: '03', sub_code: '200', description: 'Credit', quantity: '-100', unit: 'SY', unit_cost: '100' },
    { id: 'b7', cost_code: '04', sub_code: '100', description: 'Stone', quantity: '40', unit: 'TON', unit_cost: '25.00', bidItemCost: '25' },
  ],
  dailyRows: [{ id: 'emb1', date: '2026-11-02', employee: 'Ann', labor_hours: '8', rate: '33', equip_unit_cost: '77', unit_cost: '4',
    material_cost: '40', total_cost: '250', equip_total_override: '60', equipment: 'Excavator 320', equip_hours: '1', cost_code: '01', sub_code: '100' }],
});
const WEIGHTS = { b1: 84.5, b2: 0.001, b3: 0.001, b4: 0.001, b5: 0.001, b6: 14.1, b7: 1.4 };
const PRICED = { b1: true, b2: true, b3: true, b4: false, b5: true, b6: true, b7: true };

const DIVS = [
  { d: 'turf',   p: 'fct_',        below: ['T_SALES', 'T_L1', 'T_L2', 'LEGACY_L2'], top: ['T_L3', 'T_ADMIN', 'PLAT', 'MIXED', 'LEGACY_L3'] },
  { d: 'paving', p: 'fct_paving_', below: ['P_SALES', 'P_L1', 'P_L2', 'MIXED', 'LEGACY_L2'], top: ['P_L3', 'P_L3_ROLE3', 'PLAT', 'LEGACY_L3'] },
  { d: 'kiewit', p: 'fct_kiewit_', below: ['K_L1', 'K_L2'], top: ['K_L3', 'PLAT'] },
  { d: 'mansio', p: 'fct_mansio_', below: ['M_L2'], top: ['M_ADMIN', 'PLAT'] },
];

// The sales level, which is sent a job's identity alone: none of its
// contract, invoices, retention or split by year (api/lib/money-redact.js
// salesJobShown).
const SALES_PEOPLE = new Set(['T_SALES', 'P_SALES']);
const SALES_HIDDEN = ['contract-amount', 'contract_amount', 'contract-value', 'contract_value', 'revised-amount', 'revised_amount',
  'contract-cos', 'contract-years', 'retention', 'invoices', 'invoiced', 'invoiceCombosGone'];

// The record as read below level 3, checked line by line. `sales`: read by
// the sales level.
function checkRedacted(label, v, job, sales) {
  const lines = isObj(v) && Array.isArray(v.bidItems) ? v.bidItems : [];
  const byId = Object.fromEntries(lines.map(b => [b.id, b]));
  assert(`${label}: no price key anywhere`, noPriceKey(v), JSON.stringify(v));
  assert(`${label}: every line, in its order`, lines.map(b => b.id).join() === job.bidItems.map(b => b.id).join(), JSON.stringify(lines.map(b => b.id)));
  assert(`${label}: priced where the line has a price, and only there`,
    Object.keys(PRICED).every(id => byId[id] && (byId[id].priced === true) === PRICED[id] && (PRICED[id] || !('priced' in byId[id]))),
    JSON.stringify(lines.map(b => [b.id, b.priced])));
  assert(`${label}: each line's weight (84.5, 0.001, 0.001, 0.001, 0.001, 14.1, 1.4)`,
    Object.keys(WEIGHTS).every(id => byId[id] && byId[id].pctWeight === WEIGHTS[id]), JSON.stringify(lines.map(b => [b.id, b.pctWeight])));
  const sum = ['b1', 'b6', 'b7'].reduce((s, id) => s + (byId[id] ? byId[id].pctWeight : 0), 0);
  assert(`${label}: the cost codes with a tenth of the bid add up to 100`, Math.abs(sum - 100) < 1e-9, sum);
  const priced = lines.filter(b => b.priced === true), unpriced = lines.filter(b => b.priced !== true);
  assert(`${label}: a priced line never weighs less than one with no price`,
    priced.every(a => unpriced.every(b => a.pctWeight >= b.pctWeight)), JSON.stringify(lines.map(b => [b.id, b.priced, b.pctWeight])));
  assert(`${label}: no line carries the quantity it is weighed at`, lines.every(b => !('pctBasis' in b)), JSON.stringify(lines));
  // To the sales level each line's change orders as one net entry, not each
  // one (money-redact.js salesBidLineShown: the owner's call of 2026-12-22).
  // One whose change orders come to nothing carries the entry at 0.
  const salesCos = cos => { const n = Math.round(cos.reduce((t, c) => t + (parseFloat(c.qty_delta) || 0), 0) * 1e6) / 1e6; return cos.length ? [{ id: 'net', qty_delta: n === 0 ? 0 : n, net: true }] : []; };
  const plain = (b, j) => {
    const o = Object.assign({}, b); delete o.priced; delete o.pctWeight;
    const s = Object.assign({}, j); PRICE_KEYS.forEach(k => delete s[k]);
    if (sales && Array.isArray(s.change_orders)) s.change_orders = salesCos(s.change_orders);
    return J(o) === J(s);
  };
  assert(`${label}: the rest of each line as stored (codes, quantity, ${sales ? 'the net of its change orders' : 'change orders'}, plan)`,
    job.bidItems.every(j => byId[j.id] && plain(byId[j.id], j)), JSON.stringify(lines));
  const years = isObj(v) && isObj(v['contract-years']) ? v['contract-years'] : {};
  if (!sales) assert(`${label}: the split by year without a year's bid budget, its amounts and rest as stored`,
    years.rest === '2027' && Array.isArray(years.years) && years.years.length === 1 && years.years[0].year === '2026'
    && years.years[0].amount === '60000' && !('bid' in years.years[0]), JSON.stringify(years));
  const rows = (isObj(v) && v.dailyRows) || [];
  // To the sales level, nor who worked (scripts/test-hidden-records-sql.js).
  if (sales) assert(`${label}: its carried Daily Tracking row without money or who worked, the rest as stored`,
    rows.length === 1 && !ROW_MONEY.some(k => k in rows[0]) && !['employee', 'labor_hours', 'equipment', 'equip_hours'].some(k => k in rows[0])
    && rows[0].cost_code === '01' && rows[0].date === '2026-11-02', JSON.stringify(rows));
  else assert(`${label}: its carried Daily Tracking row without money, the rest as stored`,
    rows.length === 1 && !ROW_MONEY.some(k => k in rows[0]) && rows[0].employee === 'Ann' && rows[0].labor_hours === '8' && rows[0].equip_hours === '1',
    JSON.stringify(rows));
  if (sales) {
    assert(`${label}: none of the contract, the invoices, the retention or the split by year`,
      isObj(v) && SALES_HIDDEN.every(k => !(k in v)), JSON.stringify(v));
    assert(`${label}: the job's identity as stored`, isObj(v) && v['project-name'] === 'Redacted Job' && v['job-number'] === '26-100'
      && v.status === 'In Progress' && v.client === 'County', JSON.stringify(v));
    return;
  }
  assert(`${label}: the contract, the invoices, the retention as stored`,
    v && v['contract-amount'] === '100000' && v['revised-amount'] === '120000' && v.retention === '5'
    && J(v.invoices) === J(job.invoices) && v['project-name'] === 'Redacted Job', JSON.stringify(v));
}

async function testUnits() {
  console.log('\n[redactJob and the weights, on their own]');
  const { redactJob, bidWeights, bidWeightsById } = require(path.join(ROOT, 'api/lib/money-redact.js'));
  assert('a deleted job\'s null, a list, a string: as they are', redactJob(null) === null && redactJob('x') === 'x'
    && JSON.stringify(redactJob([1])) === '[1]');
  const bare = { id: 'j', 'project-name': 'No bid', 'contract-amount': '5' };
  assert('a record with no bid, no split, no rows: as stored', JSON.stringify(redactJob(bare)) === JSON.stringify(bare));
  const job = JOB();
  const before = JSON.stringify(job);
  redactJob(job);
  assert('the stored record is not changed by reading it', JSON.stringify(job) === before);
  assert('no line priced: each weighs 0.001', JSON.stringify(bidWeights([{ quantity: 5 }, { quantity: 2, unit_cost: '' }])) === '[0.001,0.001]');
  assert('one line priced (10 dollars): 100; the other, with none, 0.001 (level 3 weighs it a dollar, which would say the bid is 10)',
    JSON.stringify(bidWeights([{ quantity: 5, unit_cost: 2 }, { quantity: 2 }])) === '[100,0.001]');
  assert('a change order that takes a line to 0: no dollars, 0.001; the other line the whole bid',
    JSON.stringify(bidWeights([{ quantity: 5, unit_cost: 2, change_orders: [{ qty_delta: '-5' }] }, { quantity: 1, unit_cost: 1 }])) === '[0.001,100]');

  // What the bid comes to is a bid budget, not sent below level 3: beside the
  // contract it says what the job is to make. No weight may be worked from
  // it. The same bid at other prices, scaled alike, weighs every line alike:
  // the fixture job (lines with no dollars, a line in a cost code with no
  // tenth), a bid of lines with no quantity yet, and the $980,000 bid below.
  // At the code before, a line with no dollars weighed 100 over the bid's
  // dollars to three figures (0.00141 here: the bid is about $71,000).
  const scaled = (lines, k) => lines.map(b => {
    const o = Object.assign({}, b);
    for (const key of ['unit_cost', 'unitCost', 'bid_item_cost', 'bidItemCost']) {
      if (key in o && o[key] !== '' && Number.isFinite(parseFloat(o[key]))) o[key] = String(parseFloat(o[key]) * k);
    }
    return o;
  });
  const bids = [
    ['the fixture job', JOB().bidItems],
    ['a bid of three priced lines and four with no quantity yet', [1200, 340, 56].map((c, i) => ({ id: 'p' + i, cost_code: 'A' + (i % 2), quantity: '10', unit_cost: String(c) }))
      .concat([0, 1, 2, 3].map(i => ({ id: 'z' + i, cost_code: 'A0', quantity: '0', unit_cost: '75' })))],
    ['the $980,000 bid with 100 lines of $200', [{ cost_code: '01', quantity: '1', unit_cost: '980000' }]
      .concat(Array.from({ length: 100 }, () => ({ cost_code: '02', quantity: '1', unit_cost: '200' })))],
  ];
  for (const [what, lines] of bids) {
    const base = JSON.stringify(bidWeights(lines));
    const others = [2, 10, 0.37, 1234.5].filter(k => JSON.stringify(bidWeights(scaled(lines, k))) !== base);
    assert(`no weight says what the bid comes to: ${what} at 2, 10, 0.37 and 1,234.5 times its prices weighs each line as at its own`,
      others.length === 0, `differs at ${others.join(', ')}: ${base.slice(0, 120)} vs ${others.length ? JSON.stringify(bidWeights(scaled(lines, others[0]))).slice(0, 120) : ''}`);
    const read = redactJob({ bidItems: lines }), readScaled = redactJob({ bidItems: scaled(lines, 3) });
    assert(`  …nor does the record as read below level 3 (${what}, at three times its prices)`,
      JSON.stringify(read) === JSON.stringify(readScaled), JSON.stringify(read.bidItems.map(b => b.pctWeight)).slice(0, 120));
  }
  assert('an id two lines share, and a line with no id: left out of the weights by id',
    JSON.stringify(bidWeightsById([{ id: 'a', quantity: 1, unit_cost: 1 }, { id: 'a', quantity: 1, unit_cost: 1 }, { quantity: 1, unit_cost: 2 }, { id: 'c', quantity: 1, unit_cost: 1 }]))
      === JSON.stringify({ c: 20 }));
  const marked = redactJob({ bidItems: [{ id: 'x', quantity: 1, unit_cost: 3, priced: false, pctWeight: 77 }, 'junk', null] });
  assert('markers the record carries are not passed on as stored: worked out again', marked.bidItems[0].priced === true && marked.bidItems[0].pctWeight === 100
    && marked.bidItems[1] === 'junk' && marked.bidItems[2] === null, JSON.stringify(marked));

  // Percent complete as the job pages work it out (bidGroupPct, bidProjectPct):
  // each cost code by its lines' weights, the job by its cost codes' sums.
  // Level 3 weighs a line |quantity x unit_cost| || 1; below it, pctWeight.
  const pagePct = (lines, weightOf) => {
    const groups = new Map();
    lines.forEach((b, i) => { const cc = b.cost_code || ''; if (!groups.has(cc)) groups.set(cc, []); groups.get(cc).push(i); });
    const out = { groups: {}, job: 0 };
    let wd = 0, wa = 0;
    groups.forEach((idx, cc) => {
      let gd = 0, ga = 0;
      idx.forEach(i => { const w = weightOf(lines[i], i); gd += w * lines[i].run; ga += w; });
      const pct = Math.min(ga ? gd / ga : 0, 99.9);
      out.groups[cc] = pct; wd += ga * pct; wa += ga;
    });
    out.job = Math.min(wa ? wd / wa : 0, 99.9);
    return out;
  };
  const atL3 = b => Math.abs((parseFloat(b.quantity) || 0) * (parseFloat(b.unit_cost) || 0)) || 1;
  const agree = (label, lines) => {
    const w = bidWeights(lines);
    const l3 = pagePct(lines, atL3), below = pagePct(lines, (b, i) => (w[i] > 0 ? w[i] : 0.001));
    const off = Object.keys(l3.groups).filter(cc => !(Math.abs(l3.groups[cc] - below.groups[cc]) <= 0.1));
    assert(`${label}: the job reads within 0.1 of level 3 (${below.job.toFixed(2)} against ${l3.job.toFixed(2)}), and each cost code`,
      Math.abs(l3.job - below.job) <= 0.1 && off.length === 0, JSON.stringify({ l3, below }));
  };
  // A $20,000 bid: its line half run, and twenty lines with no price, none
  // begun (level 3 weighs each a dollar, this 0.001).
  agree('a $20,000 line half done and 20 lines with no price, none begun (level 3: 49.95)',
    [{ quantity: '1', unit_cost: '20000', run: 50 }].concat(Array.from({ length: 20 }, () => ({ quantity: '10', unit_cost: '', run: 0 }))));
  // Where level 3's dollar is a large part of a bid, the two part: the price
  // of not saying what the bid comes to. A $50 line run whole beside twenty
  // lines with no price reads 71.43 at level 3 (50 of 70 dollars) and 99.9
  // below it (the page's most short of done).
  {
    const lines = [{ quantity: '1', unit_cost: '50', run: 100 }].concat(Array.from({ length: 20 }, () => ({ quantity: '10', unit_cost: '', run: 0 })));
    const w = bidWeights(lines);
    const l3 = pagePct(lines, atL3), below = pagePct(lines, (b, i) => (w[i] > 0 ? w[i] : 0.001));
    assert('a $50 bid beside twenty lines with no price: level 3 reads 71.43, below it 99.9 (a dollar is no share of so small a bid)',
      Math.abs(l3.job - 71.43) < 0.01 && below.job === 99.9, JSON.stringify({ l3: l3.job, below: below.job }));
  }
  // A big line run whole, and a cost code of 100 lines each 0.02% of the bid.
  agree('a $980,000 line done, and 100 lines of $200 in a cost code of their own, none begun (level 3: 97.9)',
    [{ cost_code: '01', quantity: '1', unit_cost: '980000', run: 100 }]
      .concat(Array.from({ length: 100 }, () => ({ cost_code: '02', quantity: '1', unit_cost: '200', run: 0 }))));
  // The same lines in one cost code.
  agree('the same 101 lines in one cost code',
    [{ cost_code: '01', quantity: '1', unit_cost: '980000', run: 100 }]
      .concat(Array.from({ length: 100 }, () => ({ cost_code: '01', quantity: '1', unit_cost: '200', run: 0 }))));
  const tiny = bidWeights([{ cost_code: '01', quantity: '1', unit_cost: '980000' }].concat(Array.from({ length: 100 }, () => ({ cost_code: '02', quantity: '1', unit_cost: '200' }))));
  assert('  each $200 line weighs 0.02: its cost code\'s 2.0, spread evenly, not floored at 0.1', tiny[0] === 98 && tiny.slice(1).every(w => w === 0.02), JSON.stringify(tiny.slice(0, 3)));
  const sixths = bidWeights([1, 2, 3].map(n => ({ cost_code: 'A', quantity: '1', unit_cost: String(n) })));
  assert('a line\'s share to 0.1% and no closer: 1, 2 and 3 dollars weigh 16.6, 33.3 and 50.0 plus an even part of the 0.1 left',
    JSON.stringify(sixths) === JSON.stringify([16.633333, 33.333333, 50.033333]), JSON.stringify(sixths));

  // The quantity a line is weighed at: where it has one (pctBasis), that one.
  const based = bidWeights([
    { id: 'a', quantity: '1000', unit_cost: '50', change_orders: [{ qty_delta: '500' }], pctBasis: { quantity: '10', change_orders: [] } },
    { id: 'b', quantity: '10', unit_cost: '50' },
  ]);
  assert('a line with a weighing basis weighs at it (10 at 50, as the other: 50 each), not at its quantity now', JSON.stringify(based) === '[50,50]', JSON.stringify(based));
  const shown = redactJob({ bidItems: [{ id: 'a', quantity: '1000', unit_cost: '50', pctBasis: { quantity: '10', change_orders: [] } }] });
  assert('  read below level 3 without it, its quantity as stored', !('pctBasis' in shown.bidItems[0]) && shown.bidItems[0].quantity === '1000' && shown.bidItems[0].pctWeight === 100,
    JSON.stringify(shown));
}

async function testReads() {
  console.log('\n[a job\'s record read in each division: below level 3 without its prices; level 3 and up as stored]');
  await setup();
  for (const { d, p, below, top } of DIVS) {
    const key = p + 'project_' + JOB_ID;
    await put(key, JOB());
    const s = await stored(key);
    for (const who of below) {
      const r = await call(H.data, 'GET', { key }, undefined, U[who]);
      assert(`${d}: ${who} reads the record: 200, no-store`, r.statusCode === 200 && NO_STORE(r), show(r));
      checkRedacted(`${d}: ${who}`, r.body && r.body.value, JOB(), SALES_PEOPLE.has(who));
      assert(`${d}: ${who}: updated_at as stored`, r.body && new Date(r.body.updated_at).getTime() === new Date(s.updated_at).getTime(), show(r));
    }
    for (const who of top) {
      const r = await call(H.data, 'GET', { key }, undefined, U[who]);
      assert(`${d}: ${who} reads the record byte for byte as stored, no-store`, r.statusCode === 200 && NO_STORE(r)
        && JSON.stringify(r.body.value) === JSON.stringify(s.value), show(r));
    }
    // Through _batch, with the division's old single job list.
    const list = p + 'projects';
    await put(list, [JOB(), { id: 'other', 'project-name': 'Other', bidItems: [{ id: 'z1', quantity: '2', unit_cost: '10' }] }]);
    for (const who of below) {
      const r = await call(H.data, 'GET', { key: '_batch', keys: `${key},${list}` }, undefined, U[who]);
      const vs = (r.body && r.body.values) || {};
      assert(`${d}: ${who} through _batch: no-store`, r.statusCode === 200 && NO_STORE(r), show(r));
      checkRedacted(`${d}: ${who} through _batch, the record`, vs[key], JOB(), SALES_PEOPLE.has(who));
      const l = Array.isArray(vs[list]) ? vs[list] : [];
      checkRedacted(`${d}: ${who} through _batch, the old list's job`, l[0], JOB(), SALES_PEOPLE.has(who));
      assert(`${d}: ${who} through _batch: the old list's other job without its price, weighing 100`,
        l[1] && noPriceKey(l[1]) && l[1].bidItems[0].priced === true && l[1].bidItems[0].pctWeight === 100, JSON.stringify(l[1]));
      const one = await call(H.data, 'GET', { key: list }, undefined, U[who]);
      const ol = (one.body && one.body.value) || [];
      assert(`${d}: ${who} reads the old list: each job without its prices, no-store`, one.statusCode === 200 && NO_STORE(one)
        && Array.isArray(ol) && ol.length === 2 && noPriceKey(ol) && ol[0].bidItems[0].pctWeight === 84.5, show(one));
    }
    const sl = await stored(list);
    for (const who of top) {
      const r = await call(H.data, 'GET', { key: '_batch', keys: `${key},${list}` }, undefined, U[who]);
      const vs = (r.body && r.body.values) || {};
      assert(`${d}: ${who} through _batch: both as stored`, r.statusCode === 200
        && JSON.stringify(vs[key]) === JSON.stringify(s.value) && JSON.stringify(vs[list]) === JSON.stringify(sl.value), show(r));
    }
  }
  // A caller with no role in the division: refused before any level is read.
  const r = await call(H.data, 'GET', { key: 'fct_project_' + JOB_ID }, undefined, U.P_L3_ROLE3);
  assert('level 3 in Paving only, users.role level 3, reading Turf\'s job: refused (403), not read as Turf\'s level 3', r.statusCode === 403, show(r));
  // MIXED in one batch: Turf's as stored, Paving's without prices.
  const b = await call(H.data, 'GET', { key: '_batch', keys: `fct_project_${JOB_ID},fct_paving_project_${JOB_ID}` }, undefined, U.MIXED);
  const vs = (b.body && b.body.values) || {};
  assert('level 3 in Turf and level 2 in Paving, one batch: Turf\'s with its prices, Paving\'s without',
    b.statusCode === 200 && vs['fct_project_' + JOB_ID].bidItems[0].unit_cost === '50' && noPriceKey(vs['fct_paving_project_' + JOB_ID]), show(b));
  // An old single list stored as one job alone, not a list of them (the shape
  // api/lib/sync-normalized.js reads too): read as a job is.
  for (const { d, p, below, top } of DIVS) {
    const list = p + 'projects';
    await put(list, JOB());
    const sl = await stored(list);
    for (const who of below) {
      const one = await call(H.data, 'GET', { key: list }, undefined, U[who]);
      assert(`${d}: ${who} reads an old list stored as one job: 200, no-store`, one.statusCode === 200 && NO_STORE(one), show(one));
      checkRedacted(`${d}: ${who}, an old list stored as one job`, one.body && one.body.value, JOB(), SALES_PEOPLE.has(who));
      const b = await call(H.data, 'GET', { key: '_batch', keys: list }, undefined, U[who]);
      checkRedacted(`${d}: ${who} through _batch, an old list stored as one job`, b.body && b.body.values && b.body.values[list], JOB(), SALES_PEOPLE.has(who));
    }
    for (const who of top) {
      const one = await call(H.data, 'GET', { key: list }, undefined, U[who]);
      assert(`${d}: ${who} reads an old list stored as one job as stored`, one.statusCode === 200
        && JSON.stringify(one.body.value) === JSON.stringify(sl.value), show(one));
    }
  }
  // A deleted job: its null, as before.
  await put('fct_project_gone', null);
  const g = await call(H.data, 'GET', { key: 'fct_project_gone' }, undefined, U.T_L2);
  assert('a deleted job\'s null read below level 3: null, as before', g.statusCode === 200 && g.body.value === null, show(g));
}

async function testAnswers() {
  console.log('\n[the answers of a save that keeps the money: each line\'s weight, as a fresh read gives it]');
  await setup();
  const key = 'fct_project_' + JOB_ID;
  await put(key, JOB());
  await q(`INSERT INTO projects (id, company_code, name) VALUES ($1, $2, 'Redacted Job') ON CONFLICT (id) DO NOTHING`, [JOB_ID, CO]);
  const readL2 = async () => (await call(H.data, 'GET', { key }, undefined, U.T_L2)).body.value;
  const weightsOf = v => Object.fromEntries(v.bidItems.map(b => [b.id, b.pctWeight]));

  // A bid line, from Turf level 2's Bid Items view: a change order on b1.
  let v = await readL2();
  const b1 = Object.assign({}, v.bidItems.find(b => b.id === 'b1'));
  b1.change_orders = b1.change_orders.concat([{ id: 'co2', qty_delta: '800', date: '2026-12-01' }]);
  let r = await call(H.bid, 'PUT', { id: 'b1', projectId: JOB_ID, projectKey: key }, { bidItem: b1, costFree: true }, U.T_L2);
  assert('level 2 saves a change order on b1 (2,000 SY at 50): 200, prices kept, b1 priced', r.statusCode === 200
    && r.body.pricesKept === true && r.body.priced === true, show(r));
  assert('  the answer carries no price', noPriceKey(r.body), show(r));
  v = await readL2();
  assert('  its weights are those a fresh read gives', isObj(r.body.weights) && JSON.stringify(r.body.weights) === JSON.stringify(weightsOf(v)),
    JSON.stringify(r.body.weights) + ' vs ' + JSON.stringify(weightsOf(v)));
  assert('  b1 still weighs 84.5: at the quantity level 3 left it at, not the one level 2 set', r.body.weights && r.body.weights.b1 === 84.5
    && JSON.stringify(r.body.weights) === JSON.stringify(WEIGHTS), JSON.stringify(r.body.weights));
  const s1 = (await stored(key)).value;
  assert('  stored: b1 at 50 with both change orders, no marker, weighed at its quantity and change order before (pctBasis)',
    s1.bidItems[0].unit_cost === '50' && s1.bidItems[0].change_orders.length === 2
    && !('priced' in s1.bidItems[0]) && !('pctWeight' in s1.bidItems[0])
    && J(s1.bidItems[0].pctBasis) === J({ quantity: '1000', change_orders: JOB().bidItems[0].change_orders }), JSON.stringify(s1.bidItems[0]));

  // The job saved whole, by level 2's page (costFree): b7's quantity changed.
  v = await readL2();
  v.bidItems = v.bidItems.map(b => (b.id === 'b7' ? Object.assign({}, b, { quantity: '4000' }) : b));
  r = await call(H.data, 'PUT', { key }, { value: v, costFree: true }, U.T_L2);
  v = await readL2();
  assert('level 2 saves the job whole (b7 now 4,000 TON): 200, the weights a fresh read gives', r.statusCode === 200 && r.body.ok === true
    && JSON.stringify(r.body.weights) === JSON.stringify(weightsOf(v)), show(r) + ' vs ' + JSON.stringify(weightsOf(v)));
  assert('  every weight as before: b7 at its 40 TON, b1 at its 1,200 SY', JSON.stringify(r.body.weights) === JSON.stringify(WEIGHTS), JSON.stringify(r.body.weights));
  assert('  the answer carries no price', noPriceKey(r.body), show(r));
  const s2 = (await stored(key)).value;
  assert('  stored: b7 at 4,000 weighed at 40, b1 still at its 1,000 and one change order', s2.bidItems[6].quantity === '4000'
    && J(s2.bidItems[6].pctBasis) === J({ quantity: '40', change_orders: [] }) && J(s2.bidItems[0].pctBasis) === J(s1.bidItems[0].pctBasis),
    JSON.stringify(s2.bidItems));

  // What the weights used to give away: level 2 sets b7 and b3 to quantities
  // of its choosing, over and over, by a line's save and a whole one, and
  // reads the weights each time (at the code before, a search over b7's
  // quantity found where it weighed as b1, and so its price against b1's).
  const seen = new Set();
  for (const qty of ['1', '2400', '1200', '1800', '1500', '0', '-5000', '999999']) {
    v = await readL2();
    const b7 = Object.assign({}, v.bidItems.find(b => b.id === 'b7'), { quantity: qty });
    r = await call(H.bid, 'PUT', { id: 'b7', projectId: JOB_ID, projectKey: key }, { bidItem: b7, costFree: true }, U.T_L2);
    seen.add(JSON.stringify(r.body.weights));
    v = await readL2();
    seen.add(JSON.stringify(weightsOf(v)));
    v.bidItems = v.bidItems.map(b => (b.id === 'b3' ? Object.assign({}, b, { quantity: qty, change_orders: [{ id: 'x', qty_delta: qty }] }) : b));
    r = await call(H.data, 'PUT', { key }, { value: v, costFree: true }, U.T_L2);
    seen.add(JSON.stringify(r.body.weights));
    seen.add(JSON.stringify(weightsOf(await readL2())));
  }
  assert('level 2 sets b7 and b3 to eight quantities each, by a line\'s save and a whole one: every answer and every read weighs as before',
    seen.size === 1 && seen.has(JSON.stringify(WEIGHTS)), [...seen].join(' | '));
  // Nor a weighing basis level 2 sends itself.
  v = await readL2();
  const forged = Object.assign({}, v.bidItems.find(b => b.id === 'b6'), { quantity: '-1', pctBasis: { quantity: '-1', change_orders: [] } });
  r = await call(H.bid, 'PUT', { id: 'b6', projectId: JOB_ID, projectKey: key }, { bidItem: forged, costFree: true }, U.T_L2);
  const s3 = (await stored(key)).value;
  assert('level 2 sends b6 with a weighing basis of its own: not taken (b6 weighed at its -100), the weights as before',
    J(s3.bidItems[5].pctBasis) === J({ quantity: '-100', change_orders: [] }) && JSON.stringify(r.body.weights) === JSON.stringify(WEIGHTS), show(r) + ' ' + JSON.stringify(s3.bidItems[5]));
  v = await readL2();
  v.bidItems = v.bidItems.map(b => (b.id === 'b7' ? Object.assign({}, b, { pctBasis: { quantity: '999999', change_orders: [] } }) : b));
  r = await call(H.data, 'PUT', { key }, { value: v, costFree: true }, U.T_L2);
  assert('  nor through a whole save (b7 still weighed at its 40)', J((await stored(key)).value.bidItems[6].pctBasis) === J({ quantity: '40', change_orders: [] })
    && JSON.stringify(r.body.weights) === JSON.stringify(WEIGHTS), show(r));
  // Level 3, on a page that draws the money, saving the job as read: the
  // bases go back as its page holds them, and nothing moves.
  const l3copy = (await stored(key)).value;
  r = await call(H.data, 'PUT', { key }, { value: l3copy }, U.T_L3);
  assert('level 3 saves the job as read, bases and all: the weights below level 3 as before', r.statusCode === 200
    && JSON.stringify(weightsOf(await readL2())) === JSON.stringify(WEIGHTS), show(r));
  // Level 3 sets b7's quantity: its page drops the basis (updateBidItem), and the weight follows.
  const l3b7 = Object.assign({}, l3copy.bidItems[6], { quantity: '1000' });
  delete l3b7.pctBasis;
  r = await call(H.bid, 'PUT', { id: 'b7', projectId: JOB_ID, projectKey: key }, { bidItem: l3b7 }, U.T_L3);
  v = await readL2();
  assert('level 3 sets b7 to 1,000 TON (25,000 of 95,010): b7 now weighs 26.3, b1 63.2', r.statusCode === 200
    && weightsOf(v).b7 === 26.3 && weightsOf(v).b1 === 63.2 && !('pctBasis' in (await stored(key)).value.bidItems[6]), JSON.stringify(weightsOf(v)));
  // And a level 3 line save that leaves the quantity as it was: the basis as the page sends it.
  const l3b1 = Object.assign({}, (await stored(key)).value.bidItems[0], { description: 'Sod, big roll' });
  r = await call(H.bid, 'PUT', { id: 'b1', projectId: JOB_ID, projectKey: key }, { bidItem: l3b1 }, U.T_L3);
  assert('level 3 renames b1 in its line\'s save: its basis kept as its page sends it, b1 still 63.2', r.statusCode === 200
    && J((await stored(key)).value.bidItems[0].pctBasis) === J(s1.bidItems[0].pctBasis) && weightsOf(await readL2()).b1 === 63.2, show(r));
  await put(key, JOB());

  // Level 3 on a page that draws the money: as before.
  const s = (await stored(key)).value;
  r = await call(H.data, 'PUT', { key }, { value: s }, U.T_L3);
  assert('level 3 saves the job as stored, no costFree: { ok: true }, as before', r.statusCode === 200 && JSON.stringify(r.body) === '{"ok":true}', show(r));
  const line = Object.assign({}, s.bidItems.find(b => b.id === 'b3'), { quantity: '20' });
  r = await call(H.bid, 'PUT', { id: 'b3', projectId: JOB_ID, projectKey: key }, { bidItem: line }, U.T_L3);
  assert('level 3 saves a line, no costFree: { ok: true }, as before', r.statusCode === 200 && JSON.stringify(r.body) === '{"ok":true}', show(r));
  // Level 3 on a page that says it draws no money: the answer says what it weighs too.
  r = await call(H.data, 'PUT', { key }, { value: (await stored(key)).value, costFree: true }, U.T_L3);
  assert('level 3 saves with costFree: the weights, no price', r.statusCode === 200 && isObj(r.body.weights) && noPriceKey(r.body), show(r));

  // A record with no bid: { ok: true } alone.
  await put('fct_project_nobid', { id: 'nobid', 'project-name': 'No bid' });
  r = await call(H.data, 'PUT', { key: 'fct_project_nobid' }, { value: { id: 'nobid', 'project-name': 'No bid, renamed' }, costFree: true }, U.T_L2);
  assert('a job with no bid lines saved below level 3: { ok: true }', r.statusCode === 200 && JSON.stringify(r.body) === '{"ok":true}', show(r));

  // Paving's level 2 saving its job's record (no Bid Items view there): the weights too.
  await put('fct_paving_project_' + JOB_ID, JOB());
  const pv = (await call(H.data, 'GET', { key: 'fct_paving_project_' + JOB_ID }, undefined, U.P_L2)).body.value;
  pv.notes = 'paving note';
  r = await call(H.data, 'PUT', { key: 'fct_paving_project_' + JOB_ID }, { value: pv, costFree: true }, U.P_L2);
  assert('Paving level 2 saves its job\'s note: the weights as read', r.statusCode === 200 && JSON.stringify(r.body.weights) === JSON.stringify(WEIGHTS), show(r));
  const ps = (await stored('fct_paving_project_' + JOB_ID)).value;
  assert('  stored: the note, every price as it was', ps.notes === 'paving note'
    && J(ps.bidItems) === J(JOB().bidItems), JSON.stringify(ps.bidItems));
}

async function testRoundTrip() {
  console.log('\n[level 2 reads the job, changes a quantity and a year\'s amount, saves it: the prices as stored, the year\'s bid worked out]');
  await setup();
  const key = 'fct_project_' + JOB_ID;
  const job = JOB();
  job['contract-years'] = { rest: '2028', years: [{ year: '2026', amount: '60000', bid: '35505' }, { year: '2027', amount: '30000', bid: '17000' }] };
  await put(key, job);
  const before = (await stored(key)).value;
  const read = await call(H.data, 'GET', { key }, undefined, U.T_L2);
  const v = JSON.parse(JSON.stringify(read.body.value));
  assert('read: no price key, no year bid', noPriceKey(v) && v['contract-years'].years.every(y => !('bid' in y)), JSON.stringify(v));
  v.bidItems = v.bidItems.map(b => (b.id === 'b3' ? Object.assign({}, b, { quantity: '12' }) : b));
  v['contract-years'].years = v['contract-years'].years.map(y => (y.year === '2027' ? Object.assign({}, y, { amount: '36000' }) : y));

  // From a page of build 3 (its read now without prices): told to reload, nothing stored.
  let r = await call(H.data, 'PUT', { key }, { value: v }, U.T_L2, '3');
  assert('from a page of build 3: 409 Reload', r.statusCode === 409 && r.body && r.body.error === 'Reload', show(r));
  assert('  nothing stored', JSON.stringify((await stored(key)).value) === JSON.stringify(before));
  r = await call(H.data, 'PUT', { key }, { value: v, costFree: true }, U.T_L2, '3');
  assert('from a page of build 3 saying costFree: 409 Reload, nothing stored', r.statusCode === 409 && r.body.error === 'Reload'
    && JSON.stringify((await stored(key)).value) === JSON.stringify(before), show(r));
  r = await call(H.bid, 'PUT', { id: 'b3', projectId: JOB_ID, projectKey: key }, { bidItem: v.bidItems[2] }, U.T_L2, '3');
  assert('a bid line from a page of build 3: refused, nothing stored', r.statusCode === 409
    && JSON.stringify((await stored(key)).value) === JSON.stringify(before), show(r));

  // From a page of the current build, which says it draws no money.
  r = await call(H.data, 'PUT', { key }, { value: v, costFree: true }, U.T_L2);
  assert('from the current build (costFree): 200', r.statusCode === 200 && r.body.ok === true, show(r));
  const after = (await stored(key)).value;
  const by = Object.fromEntries(after.bidItems.map(b => [b.id, b]));
  const was = Object.fromEntries(JOB().bidItems.map(b => [b.id, b]));
  assert('  every line\'s price as stored, under each key it was stored under',
    Object.keys(was).every(id => PRICE_KEYS.every(k => J(by[id][k]) === J(was[id][k]))),
    JSON.stringify(after.bidItems));
  assert('  b3\'s quantity taken (12)', by.b3.quantity === '12');
  assert('  no read marker stored', !keysDeep(after).has('priced') && !keysDeep(after).has('pctWeight'), JSON.stringify(after.bidItems));
  const years = after['contract-years'].years;
  const y26 = years.find(y => y.year === '2026'), y27 = years.find(y => y.year === '2027');
  // The kept bid budget: 60,000 + 12 + 0 - 10,000 + 1,000 = 51,012; of a 120,000 contract, 36,000 is 15,303.60.
  assert('  2026 (its amount as stored): its bid as stored (35505)', y26 && y26.bid === '35505', JSON.stringify(years));
  assert('  2027 (its amount changed to 36,000): its share of the bid budget (15303.6)', y27 && y27.amount === '36000' && y27.bid === '15303.6', JSON.stringify(years));
  assert('  the carried row\'s money as stored', J(after.dailyRows) === J(JOB().dailyRows), JSON.stringify(after.dailyRows));
  assert('  the contract and invoices as stored', after['revised-amount'] === '120000' && J(after.invoices) === J(JOB().invoices));

  // Read again below level 3 and saved back unchanged: nothing moves.
  const again = (await call(H.data, 'GET', { key }, undefined, U.T_L2)).body.value;
  r = await call(H.data, 'PUT', { key }, { value: again, costFree: true }, U.T_L2);
  assert('read again and saved back as read: the record as it was', r.statusCode === 200
    && JSON.stringify((await stored(key)).value) === JSON.stringify(after), show(r));

  // Level 3, on a page of build 3 (its read unredacted): out of date at every
  // level since build 5 (G1b), told to reload; on the current build it saves.
  const l3 = (await call(H.data, 'GET', { key }, undefined, U.T_L3, '3')).body.value;
  assert('level 3 on a page of build 3: reads the prices', l3.bidItems[0].unit_cost === '50');
  l3.bidItems[0] = Object.assign({}, l3.bidItems[0], { unit_cost: '55' });
  r = await call(H.data, 'PUT', { key }, { value: l3 }, U.T_L3, '3');
  assert('  and saves a new price: 409 Reload (build 3 is out of date at level 3 too), nothing stored', r.statusCode === 409 && r.body.error === 'Reload'
    && JSON.stringify((await stored(key)).value) === JSON.stringify(after), show(r));
  r = await call(H.data, 'PUT', { key }, { value: l3 }, U.T_L3);
  assert('  the same from the current build: 200, stored', r.statusCode === 200 && (await stored(key)).value.bidItems[0].unit_cost === '55', show(r));
}

async function testProjectsTable() {
  console.log('\n[GET /api/projects: a bid line\'s unit_cost to Turf admin and level 3 only]');
  await setup();
  await q(`INSERT INTO projects (id, company_code, name, contract_amount) VALUES ('tp1', $1, 'Table Job', 5000)`, [CO]).catch(async () => {
    await q(`INSERT INTO projects (id, company_code, name) VALUES ('tp1', $1, 'Table Job')`, [CO]);
  });
  await q(`INSERT INTO bid_items (id, project_id, company_code, cost_code, sub_code, quantity, unit, unit_cost)
           VALUES ('tb1', 'tp1', $1, '01', '100', 10, 'SY', 12.5)`, [CO]);
  const lineOf = r => (r.body && r.body.projects && r.body.projects[0] && r.body.projects[0].bidItems[0]) || {};
  for (const who of ['T_L3', 'T_ADMIN', 'PLAT', 'MIXED', 'LEGACY_L3']) {
    const r = await call(H.projects, 'GET', {}, undefined, U[who]);
    assert(`${who}: the line's unit_cost (12.5), no-store`, r.statusCode === 200 && parseFloat(lineOf(r).unit_cost) === 12.5 && NO_STORE(r), show(r));
  }
  for (const who of ['T_SALES', 'T_L1', 'T_L2', 'LEGACY_L2']) {
    const r = await call(H.projects, 'GET', {}, undefined, U[who]);
    const line = lineOf(r);
    assert(`${who}: the line without unit_cost, its codes and quantity as stored, no-store`, r.statusCode === 200 && line.id === 'tb1'
      && !('unit_cost' in line) && parseFloat(line.quantity) === 10 && line.cost_code === '01' && r.body.projects[0]['project-name'] === 'Table Job'
      && noPriceKey(r.body) && NO_STORE(r), show(r));
  }
  // The jobs table is Turf's: a caller with no Turf access is sent no job.
  for (const who of ['P_L3', 'P_L3_ROLE3', 'K_L3', 'M_ADMIN']) {
    const r = await call(H.projects, 'GET', {}, undefined, U[who]);
    assert(`${who} (no Turf access): no job, no-store`, r.statusCode === 200 && Array.isArray(r.body.projects) && r.body.projects.length === 0
      && NO_STORE(r), show(r));
  }
}

(async () => {
  // Each part on its own: one that throws is counted, and the rest still run.
  for (const part of [testUnits, testReads, testAnswers, testRoundTrip, testProjectsTable]) {
    try { await part(); }
    catch (err) { failed++; console.error(`  ✗ ${part.name} threw:`, err && err.message || err); }
  }
  await teardown().catch(() => {});
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
