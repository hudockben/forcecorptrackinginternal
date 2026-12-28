#!/usr/bin/env node
'use strict';
/**
 * Tests for the server side of the Mathis page's site plan (mathis-neurons.js):
 *
 *   GET  /api/ai/mathis-module?catalog=1   each division's `narrows` and `short`
 *   GET  /api/ai/mathis-module?pulse=1     the map's figures, per held division
 *   POST /api/ai/mathis  { focus }         a question narrowed on the map
 *
 * Run: node scripts/test-mathis-neurons-server.js
 *
 * What these hold the server to, worst first:
 *
 *   1. The map never shows more than Mathis would answer. Every figure is
 *      read through the data engine with the caller's own levels; a level 1
 *      or 2 login's pulse carries no job money and reads none; a sales login's
 *      carries no dollars at all; a division the login does not hold is never
 *      in the answer and never read.
 *   2. Unknown is not zero. A figure this level cannot read is left out; one
 *      that failed, timed out or came back part-read is named unreadable; all
 *      of them failing is a 503 — never a map of zeros.
 *   3. A kept answer is shared only by logins that would read exactly the
 *      same figures: never across companies, roles, division levels, platform
 *      admin or the payroll grant.
 *   4. A focus only narrows. A division the login does not hold, or that no
 *      dataset it reads can be narrowed to, is dropped; the filter goes only
 *      into reads of datasets that cover a kept division; a result says it
 *      was narrowed only when it was.
 *
 * No database and no network: the driver and the model are replaced in the
 * require cache, and every dataset's loader is replaced with fixed rows (so
 * the engine itself — reach, levels, tabs, filters, metrics — is the real one).
 */

const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test/test';
process.env.JWT_SECRET   = process.env.JWT_SECRET   || 'test-secret-for-mathis-neurons';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const jwt = require('jsonwebtoken');
const COMPANY = 'FC';
const USER_ID = 7;

// ── The stubbed database: only the account row is read from it ────────────
let dbOpts = {};
function makeSql() {
  return (strings, ...values) => {
    const text = strings.join('?');
    const o = dbOpts;
    if (/FROM\s+users u\s+JOIN\s+companies c/.test(text)) {
      return Promise.resolve([{
        division_roles: o.divisionRoles === undefined ? { turf: 'level3' } : o.divisionRoles,
        divisions: o.divisions || null, role: o.role || 'level1', is_platform_admin: !!o.isPlatformAdmin,
        company_code: o.company || COMPANY, allowed_divisions: o.allowedDivisions || null,
      }]);
    }
    if (/INSERT INTO mathis_usage/.test(text)) return Promise.resolve([{ turns: 1 }]);
    if (/INSERT INTO mathis_threads/.test(text)) return Promise.resolve([{ id: '501' }]);
    return Promise.resolve([]);
  };
}
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { neon: () => (...args) => makeSql()(...args) },
};

// ── The stubbed model, for the question endpoint ──────────────────────────
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key';
const modelCalls = [];
let modelScript = null;
function* modelEvents(turn) {
  yield { type: 'message_start', message: {} };
  let index = 0;
  if (turn.text) {
    yield { type: 'content_block_start', index, content_block: { type: 'text' } };
    yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: turn.text } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  for (const t of turn.tools || []) {
    yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `tu_${index}`, name: t.name } };
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(t.input || {}) } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  yield { type: 'message_delta', delta: { stop_reason: turn.stop || 'end_turn' } };
  yield { type: 'message_stop' };
}
function FakeAnthropic() {
  this.messages = {
    create: body => {
      const i = modelCalls.length;
      modelCalls.push(JSON.parse(JSON.stringify(body)));
      const turn = (modelScript && modelScript[i]) || { text: 'Hello there.', stop: 'end_turn' };
      const gen = modelEvents(turn);
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
const sdkPath = require.resolve('@anthropic-ai/sdk');
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const handler = require(root('api/ai/mathis-module.js'));
const askApi  = require(root('api/ai/mathis.js'));
const tools_  = require(root('api/lib/mathis-tools.js'));
const data    = require(root('api/lib/mathis-data'));
const mctx    = require(root('api/lib/mathis-context.js'));
const P = handler.pulse;

// ── The office's day: Wednesday 16 December 2026 ──────────────────────────
// Monday is the 14th; last week to the same weekday is the 7th to the 9th;
// the fortnight the pulse looks back over starts on the 3rd.
const NOW = Date.parse('2026-12-16T15:00:00Z');
P.clock.now = () => NOW;
const TODAY = '2026-12-16';

// ── Fixed rows for every dataset the pulse reads ──────────────────────────
// Money is in odd, recognisable amounts, so an answer that carries any of it
// is caught by value, not only by name.
const job = (division, jobName, job_number, status, bid, proj, cost, contract) => ({
  division, job: jobName, job_number, status, complete: status === 'Complete', start_date: '2026-06-01',
  bid_budget: bid, projected_final_cost: proj, cost_to_date: cost, contract,
  variance: bid == null ? null : bid - proj, projected_profit: contract == null ? null : contract - proj,
  gp_earned_to_date: 31337.17,
});
const daily = (division, jobName, job_number, date, cost_code, sub_code, quantity) => ({
  division, job: jobName, job_number, date, cost_code, sub_code, quantity, field_type: 'Production',
  labor_hours: 8, site_hours: 8, crew_size: 2, labor_cost: 98765.43, total_cost: 98765.43, rate: 61.73, employee: 'Pat Doe',
});
const bidLine = (division, jobName, job_number, cost_code, sub_code, planned_rate, complete) => ({
  division, job: jobName, job_number, cost_code, sub_code, planned_rate, complete: Boolean(complete),
  description: 'Line', unit: 'SY', quantity: 1000, unit_cost: 77.77, budget: 55555.55,
});
const po = (division, po_number, status, deliveries) => ({
  division, po_number, status, deliveries, date: '2026-12-01', supplier: 'Supply Co', title: 'Stone',
  running_total: 4321.09, running_amount: 4000.01, running_tax: 321.08,
});
const MONEY = ['123457', '150001', '250001', '60001', '777777', '98765', '55555', '31337', '4321.09', '4000.01', '77.77', '61.73', '999999'];

const FIX = {
  jobs: [
    job('turf',   'Field 3 renovation', '101', 'In Progress', 100000, 123457, 60000, 150001),
    job('turf',   'Stadium sod',        '102', 'In Progress', 200000, 180000, 99000, 250001),
    job('turf',   'Park lighting',      '103', 'Awarded',      50000,  40000,     0,  60001),
    job('turf',   'Old job',            '104', 'Complete',        10, 999999,     5,     20),
    job('paving', 'Route 9 overlay',    '201', 'In Progress', 300000, 350000, 250000, 400000),
    job('paving', 'Lot resurfacing',    '202', 'In Progress',  80000,  70000,  20000, 90000),
    job('kiewit', 'Secret Kiewit job',  '301', 'In Progress',      1, 777777,      2, 3),
    job('mansio', 'Mansio estate',      '401', 'Awarded',     10000,  20000,   5000, 30000),
  ],
  daily_entries: [
    daily('turf',   'Field 3 renovation', '101', '2026-12-16', 'C1', 'A', 50),
    daily('turf',   'Field 3 renovation', '101', '2026-12-15', 'C1', 'A', 50),
    daily('turf',   'Stadium sod',        '102', '2026-12-10', 'C2', 'B', 200),
    daily('turf',   'Field 3 renovation', '101', '2026-11-01', 'C1', 'A', 1),
    daily('paving', 'Route 9 overlay',    '201', '2026-12-16', 'C9', 'A', 10),
    daily('paving', 'Lot resurfacing',    '202', '2026-12-12', 'C8', 'A', 40),
    daily('kiewit', 'Secret Kiewit job',  '301', '2026-12-16', 'K1', 'A', 999),
  ],
  bid_lines: [
    bidLine('turf',   'Field 3 renovation', '101', 'C1', 'A', 80),
    bidLine('turf',   'Stadium sod',        '102', 'C2', 'B', 100),
    bidLine('turf',   'Stadium sod',        '102', 'C3', 'A', 500, true),
    bidLine('paving', 'Route 9 overlay',    '201', 'C9', 'A', 5),
    bidLine('paving', 'Lot resurfacing',    '202', 'C8', 'A', 100),
    bidLine('kiewit', 'Secret Kiewit job',  '301', 'K1', 'A', 5000),
  ],
  purchase_orders: [
    po('turf', 'PO-1', 'pending', 0), po('turf', 'PO-2', 'approved', 1), po('turf', 'PO-3', 'closed', 0),
    po('purchase_orders', 'PO-9', 'pending', 0), po('quarry', 'PO-8', 'approved', 0), po('kiewit', 'PO-7', 'pending', 0),
  ],
  po_deliveries: [
    { division: 'purchase_orders', po_number: 'PO-9', date: '2026-12-15', quantity: 5, total: 4321.09 },
    { division: 'purchase_orders', po_number: 'PO-9', date: '2026-12-08', quantity: 5, total: 4321.09 },
  ],
  quarry_sales: ['2026-12-14', '2026-12-15', '2026-12-15', '2026-12-08', '2026-12-10']
    .map(date => ({ division: 'quarry', date, customer: 'Acme', product: '2A', tons: 20, amount: 4321.09 })),
  quarry_production: ['2026-12-14', '2026-12-14', '2026-12-16', '2026-12-07']
    .map(date => ({ division: 'quarry', date, product: '2A', hours: 8, labor_cost: 98765.43 })),
  dust_billing: ['2026-12-01', '2026-12-05', '2026-12-16']
    .map(date => ({ division: 'dust', date, customer: 'Acme', invoice_total: 4321.09 })),
  intercompany_billing: [
    { division: 'intercompany', date: '2026-12-10', ic_status: 'Not invoiced', aged: false },
    { division: 'intercompany', date: '2026-12-11', ic_status: 'Not invoiced', aged: false },
    { division: 'intercompany', date: '2026-10-01', ic_status: 'Awaiting payment', aged: true },
    { division: 'intercompany', date: '2026-12-12', ic_status: 'Paid', aged: false },
  ],
  truck_hauls: ['2026-12-14', '2026-12-16', '2026-12-08'].map(date => ({ date, driver: 'Sam', revenue: 4321.09 })),
  job_trucks: [
    { division: 'turf', date: TODAY, truck: 'T-1' }, { division: 'turf', date: TODAY, truck: 'T-2' },
    { division: 'turf', date: TODAY, truck: 'T-1' }, { division: 'turf', date: '2026-12-15', truck: 'T-3' },
  ],
  timesheets: ['2026-12-14', '2026-12-15', '2026-12-15', '2026-12-08'].map(date => ({ date, division: 'turf', total_hours: 8 })),
  scheduler_assignments: ['2026-12-14', '2026-12-18', '2026-12-21', '2026-12-04'].map(date => ({ date, resource: 'Dozer 4', job: 'Stadium sod' })),
  schedule_tasks: [
    { division: 'turf', job: 'Stadium sod', job_status: 'In Progress', row_type: 'task', task: 'Grade', complete: false, start_date: '2026-12-01', end_date: '2026-12-10' },
    { division: 'turf', job: 'Stadium sod', job_status: 'In Progress', row_type: 'task', task: 'Seed', complete: true, start_date: '2026-12-01', end_date: '2026-12-10' },
    { division: 'turf', job: 'Stadium sod', job_status: 'In Progress', row_type: 'task', task: 'Roll', complete: false, start_date: '2026-12-11', end_date: '2026-12-20' },
  ],
  fuel: ['2026-12-15', '2026-12-16', '2026-12-09'].map(date => ({ date, truck_number: '12', gallons: 30 })),
};

// Every loader in the registry answers from FIX (or with no rows), only for
// the divisions the engine asks it for — and every ask is recorded.
let loads = [];
let loadHook = null;
for (const ds of data.registry.values()) {
  ds.load = async (c, opts) => {
    loads.push({ key: ds.key, divisions: opts.divisions ? opts.divisions.slice() : null, from: opts.from, to: opts.to });
    if (loadHook) { const r = await loadHook(ds.key, opts); if (r !== undefined) return r; }
    const rows = (FIX[ds.key] || []).map(r => Object.assign({}, r));
    return opts.divisions ? rows.filter(r => opts.divisions.includes(r.division)) : rows;
  };
}

// Every engine call, as asked.
let runs = [];
let runHook = null;
const realRunQuery = data.runQuery;
data.runQuery = (c, input) => {
  runs.push({ authz: c.authz, input: JSON.parse(JSON.stringify(input || {})) });
  return runHook ? runHook(c, input, realRunQuery) : realRunQuery(c, input);
};

function tokenFor(over = {}) {
  return jwt.sign(Object.assign({
    userId: USER_ID, username: 'jsmith', companyCode: COMPANY,
    role: 'level1', divisionRoles: { turf: 'level3' }, isPlatformAdmin: false,
  }, over), process.env.JWT_SECRET);
}
function mkRes() {
  const res = { statusCode: null, body: null, headers: {}, ended: false };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = () => { res.ended = true; return res; };
  return res;
}
const logged = { error: [], log: [] };
// The real console, kept once: two calls running at once must not leave the
// other's stand-in in place.
const realError = console.error, realLog = console.log;
async function call(fn, { method = 'GET', query = {}, body, token, db = {} } = {}) {
  dbOpts = db;
  const headers = token === null ? {} : { authorization: `Bearer ${token || tokenFor({ companyCode: db.company || COMPANY })}` };
  const req = { method, headers, query, body };
  const res = mkRes();
  logged.error = []; logged.log = [];
  console.error = (...a) => { logged.error.push(a.join(' ')); };
  console.log = (...a) => { logged.log.push(a.join(' ')); };
  try { await fn(req, res); } finally { console.error = realError; console.log = realLog; }
  return res;
}
/** The pulse for a login with these division roles (a fresh read unless keep). */
const ALL_PULSES = [];
async function pulse(divisionRoles, opts = {}) {
  if (!opts.keep) P.cache.clear();
  runs = []; loads = [];
  const res = await call(handler, { query: { pulse: '1' }, db: Object.assign({ divisionRoles }, opts.db || {}) });
  ALL_PULSES.push(res);
  return res;
}
const entry = (res, d) => ((res.body && res.body.divisions) || []).find(e => e.division === d);
const keys = e => (e ? e.figures.map(f => f.key) : []);
const fig = (e, k) => (e ? e.figures.find(f => f.key === k) : undefined);
const MONEY_FIELDS = new Set(['bid_budget', 'cost_to_date', 'projected_final_cost', 'contract', 'variance', 'projected_profit',
  'projected_margin_pct', 'gp_earned_to_date', 'percent_complete', 'labor_cost', 'equip_cost', 'material_cost', 'total_cost',
  'rate', 'unit_cost', 'budget', 'running_total', 'running_amount', 'running_tax', 'amount', 'tax', 'total', 'price_per_ton',
  'revenue', 'invoice_total', 'ic_amount', 'customer_total', 'haul_fee']);
/** Every field name an engine call touched: filters, groups, metrics, columns, sort. */
function fieldsOf(input) {
  const out = new Set();
  for (const f of input.filters || []) out.add(f.field);
  for (const g of input.group_by || []) out.add(String(g).split(':')[0]);
  for (const m of input.metrics || []) { if (m.field) out.add(m.field); if (m.per) out.add(m.per); }
  for (const c of input.columns || []) out.add(c);
  if (input.sort && input.sort.by) out.add(input.sort.by.replace(/^(sum|max|min|avg|count_distinct)_/, ''));
  return out;
}
const moneyTouched = () => runs.filter(r => [...fieldsOf(r.input)].some(f => MONEY_FIELDS.has(f)));
const moneyInBody = body => MONEY.filter(m => JSON.stringify(body).includes(m));

(async () => {

const L13 = { turf: 'level3', paving: 'level1' };
const DEPTS = { payroll: 'level3', scheduler: 'level2', trucking: 'level2', fuel_admin: 'level2', dust: 'level2',
  intercompany: 'level2', executive: 'level3', quarry: 'level1', purchase_orders: 'level2' };
// The owner's rule: level 1 and 2 see counts and quantities, never job money.
const BASIC_KEYS = new Set(['behindBid', 'dailiesMissing', 'activeJobs']);
const JOB_MONEY_FIGURES = new Set(['overBudget', 'costVsBudget']);

// ── 1. The catalogue: narrows and short ───────────────────────────────────
console.log('\n══════════ the catalogue: narrows and short ══════════');
{
  const res = await call(handler, { query: { catalog: '1' }, db: { divisionRoles: L13 } });
  const turf = (res.body.divisions || []).find(d => d.division === 'turf');
  const paving = (res.body.divisions || []).find(d => d.division === 'paving');
  assert('each job division the login holds says it narrows, with its short name',
    turf && turf.narrows === true && turf.short === 'Turf' && paving && paving.narrows === true && paving.short === 'Paving',
    JSON.stringify(res.body.divisions));
  assert('  and a division it does not hold is still never listed',
    (res.body.divisions || []).every(d => ['turf', 'paving'].includes(d.division)));

  const dep = await call(handler, { query: { catalog: '1' }, db: { divisionRoles: DEPTS } });
  const by = d => (dep.body.divisions || []).find(x => x.division === d) || {};
  assert('payroll, scheduler, executive and fuel administration narrow nothing (no dataset is divided by them)',
    ['payroll', 'scheduler', 'executive', 'fuel_admin'].every(d => by(d).narrows === false),
    JSON.stringify((dep.body.divisions || []).map(d => [d.division, d.narrows])));
  assert('  while quarry, dust, intercompany, trucking and purchase orders do',
    ['quarry', 'dust', 'intercompany', 'trucking', 'purchase_orders'].every(d => by(d).narrows === true));
  assert('  and every one carries the same answer the question endpoint uses for a focus',
    (dep.body.divisions || []).every(d => d.narrows === tools_.narrows(mctx.authzFrom(Object.assign(
      { userId: USER_ID, username: 'jsmith', companyCode: COMPANY, role: 'level1', isPlatformAdmin: false },
      { divisionRoles: DEPTS, allowedDivisions: Object.keys(DEPTS) })), d.division)));
  assert('short names are the map\'s own (Pinetree, Fuel, POs)',
    handler.SHORT.kiewit === 'Pinetree' && handler.SHORT.fuel_admin === 'Fuel' && handler.SHORT.purchase_orders === 'POs');
  assert('the sales wording is unchanged (the owner\'s call)',
    handler.TIER_WORDS.sales === 'job names and details — no contract values, job cost or profit', handler.TIER_WORDS.sales);
}

// ── 2. The pulse at full level ────────────────────────────────────────────
console.log('\n══════════ the pulse: full level ══════════');
{
  const res = await pulse(L13);
  assert('the pulse answers', res.statusCode === 200, `${res.statusCode} ${JSON.stringify(res.body)}`);
  assert('  as of the office clock', res.body.asOf === new Date(NOW).toISOString(), res.body.asOf);
  // REGRESSION (verifier, 2026-12-16): `last` is a day (`on`), and the map
  // needs the day the figures were counted on to say "today"/"yesterday".
  assert('  and says the office day it counted by', res.body.today === TODAY, res.body.today);
  assert('  with exactly the divisions this login holds',
    JSON.stringify(res.body.divisions.map(e => e.division).sort()) === '["paving","turf"]',
    JSON.stringify(res.body.divisions.map(e => e.division)));
  const turf = entry(res, 'turf');
  assert('turf at level 3 is full, with its four figures in order',
    turf.level === 'full' && keys(turf).join() === 'overBudget,costVsBudget,behindBid,dailiesMissing', keys(turf).join());
  assert('  jobs trending over budget: projected final cost over bid budget, active jobs only (a complete job is not counted)',
    fig(turf, 'overBudget').value === 1, JSON.stringify(fig(turf, 'overBudget')));
  assert('  cost to date vs bid budget over jobs in progress, as a percentage',
    fig(turf, 'costVsBudget').value === 53 && fig(turf, 'costVsBudget').unit === '%', JSON.stringify(fig(turf, 'costVsBudget')));
  assert('  behind bid: the fortnight\'s units per day under the bid\'s Plan / Day on an open line',
    fig(turf, 'behindBid').value === 1, JSON.stringify(fig(turf, 'behindBid')));
  assert('  dailies missing today, of the jobs in progress',
    fig(turf, 'dailiesMissing').value === 1 && fig(turf, 'dailiesMissing').of === 2, JSON.stringify(fig(turf, 'dailiesMissing')));
  assert('  each with a label, a short label and a question to ask',
    turf.figures.every(f => f.label && f.short && /\?$/.test(f.ask)));
  assert('  what needs attention, from figures this level reads',
    JSON.stringify(turf.attention) === JSON.stringify(['1 job trending over budget', '1 job behind bid production']), JSON.stringify(turf.attention));
  assert('  the busiest division is at 1, the other by its share',
    turf.activity === 1 && entry(res, 'paving').activity === 0.67, `${turf.activity} ${entry(res, 'paving').activity}`);
  assert('  the newest entry, by day — never a made-up time',
    JSON.stringify(turf.last) === JSON.stringify({ what: 'Daily', where: 'Field 3 renovation', on: TODAY }), JSON.stringify(turf.last));
  assert('  nothing unreadable', turf.unreadable.length === 0 && entry(res, 'paving').unreadable.length === 0);
  assert('every engine call carried this login\'s own levels',
    runs.length > 0 && runs.every(r => r.authz.userId === USER_ID && JSON.stringify(r.authz.divisionRoles) === JSON.stringify(L13)));
  assert(`  and there were no more than ${P.PULSE.MAX_CALLS} of them`, runs.length <= P.PULSE.MAX_CALLS, String(runs.length));
  assert('the partial flag is the server\'s own, never sent', !('partial' in res.body));

  // The same login's level 1 division: counts only, and no job money read.
  const paving = entry(res, 'paving');
  // Behind the bid's plan sets output against each line's Plan / Day, which
  // Paving shows in its Bid Items view at level 3 and up only: level 1 is
  // not given it (the 'bid' view, api/lib/mathis-context.js).
  assert('paving at level 1 has the level 1 figures only',
    paving.level === 'basic' && keys(paving).join() === 'dailiesMissing,activeJobs', keys(paving).join());
  const pavingMoney = runs.filter(r => (r.input.filters || []).some(f => f.field === 'division' && f.value === 'paving'))
    .filter(r => [...fieldsOf(r.input)].some(f => MONEY_FIELDS.has(f)));
  assert('  and no read for paving touched a money field, though the same login reads turf\'s',
    pavingMoney.length === 0, JSON.stringify(pavingMoney.map(r => r.input)));
  assert('  while turf\'s did (so the check above is looking at the right reads)',
    runs.some(r => (r.input.filters || []).some(f => f.value === 'turf') && fieldsOf(r.input).has('projected_final_cost')));
  for (const n of ['350000', '400000', '250000', '300000']) {
    assert(`  paving's job money (${n}) is nowhere in the answer`, !JSON.stringify(res.body).includes(n));
  }
}

// ── 3. Level 1 and 2: never job money ─────────────────────────────────────
console.log('\n══════════ level 1 and 2: never job money ══════════');
for (const [dr, d] of [[{ turf: 'level1' }, 'turf'], [{ paving: 'level2' }, 'paving'], [{ kiewit: 'level1' }, 'kiewit'], [{ mansio: 'level2' }, 'mansio']]) {
  const res = await pulse(dr);
  const e = entry(res, d);
  const name = JSON.stringify(dr);
  assert(`${name}: answered`, res.statusCode === 200 && e, `${res.statusCode} ${JSON.stringify(res.body)}`);
  assert(`${name}: every figure is a level 1/2 figure`, keys(e).every(k => BASIC_KEYS.has(k)), keys(e).join());
  assert(`${name}: no money figure, by key or by unit`,
    !keys(e).some(k => JOB_MONEY_FIGURES.has(k)) && !e.figures.some(f => f.unit === '%' || f.unit === '$'));
  assert(`${name}: no engine call touched a money field`, moneyTouched().length === 0, JSON.stringify(moneyTouched().map(r => r.input)));
  assert(`${name}: no money amount from the records is in the answer`, moneyInBody(res.body).length === 0, moneyInBody(res.body).join());
  assert(`${name}: no money is named unreadable either (it is not this level's to be told about)`,
    !e.unreadable.some(u => /budget|cost|profit/i.test(u)), e.unreadable.join());
}
{
  // Behind bid sets output against each line's Plan / Day, which Turf shows
  // in its Bid Items view from level 2 (cost-free): level 2 gets it, level 1
  // does not (the 'bid' view, api/lib/mathis-context.js).
  const res = await pulse({ turf: 'level2' });
  const e = entry(res, 'turf');
  assert('turf level 2: behind bid, dailies missing and active jobs read right',
    fig(e, 'behindBid').value === 1 && fig(e, 'dailiesMissing').value === 1 && fig(e, 'activeJobs').value === 3,
    JSON.stringify(e.figures));
  assert('  with its pace and newest entry (it reads the dailies)', e.activity === 1 && e.last && e.last.on === TODAY);
  const r1 = await pulse({ turf: 'level1' });
  const e1 = entry(r1, 'turf');
  assert('turf level 1: no behind bid (no Plan / Day on its page); dailies missing and active jobs read right',
    !keys(e1).includes('behindBid') && fig(e1, 'dailiesMissing').value === 1 && fig(e1, 'activeJobs').value === 3,
    JSON.stringify(e1.figures));
  assert('  with its pace and newest entry (it reads the dailies)', e1.activity === 1 && e1.last && e1.last.on === TODAY);
}

// ── 4. Sales: counts, never dollars ───────────────────────────────────────
console.log('\n══════════ sales: counts, never dollars ══════════');
{
  const res = await pulse({ turf: 'sales' });
  const e = entry(res, 'turf');
  assert('a sales login gets active jobs and POs awaiting delivery only',
    e && e.level === 'sales' && keys(e).join() === 'activeJobs,posAwaiting', keys(e).join());
  assert('  read right (3 active jobs; 1 order open with no delivery)',
    fig(e, 'activeJobs').value === 3 && fig(e, 'posAwaiting').value === 1, JSON.stringify(e.figures));
  assert('  a count of one reads singular ("1 PO awaiting", "1 PO awaiting delivery"), three stay plural ("3 active jobs")',
    fig(e, 'posAwaiting').short === 'PO awaiting' && fig(e, 'posAwaiting').label === 'PO awaiting delivery'
      && fig(e, 'activeJobs').short === 'active jobs' && fig(e, 'activeJobs').label === 'Active jobs', JSON.stringify(e.figures));
  assert('  with no pace and no newest entry (sales reads no dailies)', !('activity' in e) && !('last' in e));
  assert('  no daily entries or bid lines were read at all',
    !runs.some(r => ['daily_entries', 'bid_lines'].includes(r.input.dataset)), runs.map(r => r.input.dataset).join());
  assert('  no engine call touched a money field', moneyTouched().length === 0, JSON.stringify(moneyTouched().map(r => r.input)));
  assert('  and no amount at all is in the answer', moneyInBody(res.body).length === 0 && !/\$/.test(JSON.stringify(res.body)),
    moneyInBody(res.body).join());

  // The sales level is Turf's and Paving's alone: a sales value set by hand
  // on any other department counts as no access there (api/lib/auth.js
  // accessFromRow), so the pulse leaves that department out.
  const po = await pulse({ turf: 'sales', purchase_orders: 'sales' });
  assert('a sales value set by hand on Purchase Orders: no entry for it, Turf\'s as above',
    po.statusCode === 200 && !entry(po, 'purchase_orders') && entry(po, 'turf')
      && po.body.divisions.map(e => e.division).join() === 'turf', JSON.stringify(po.body));
  assert('  no deliveries read', !runs.some(r => r.input.dataset === 'po_deliveries'));

  const q = await pulse({ quarry: 'sales' });
  assert('a sales value set by hand on the Quarry, and nothing else: an empty pulse, not an error',
    q.statusCode === 200 && Array.isArray(q.body.divisions) && q.body.divisions.length === 0, JSON.stringify(q.body));
}

// ── 5. A division the login does not hold ─────────────────────────────────
console.log('\n══════════ a division the login does not hold ══════════');
{
  const res = await pulse({ turf: 'level3' });
  const text = JSON.stringify(res.body);
  assert('a turf-only login\'s pulse names turf only',
    res.body.divisions.length === 1 && res.body.divisions[0].division === 'turf', text.slice(0, 200));
  for (const w of ['paving', 'kiewit', 'mansio', 'Pinetree', 'Route 9', 'Secret Kiewit', 'Mansio estate', '777777']) {
    assert(`  "${w}" is nowhere in it`, !text.toLowerCase().includes(w.toLowerCase()));
  }
  const wide = loads.filter(l => l.divisions && l.divisions.some(d => d !== 'turf'));
  assert('  and no loader was ever asked for another division\'s rows', wide.length === 0, JSON.stringify(wide));
  assert('  nor did any engine call name one',
    !runs.some(r => JSON.stringify(r.input.filters || []).match(/paving|kiewit|mansio/)), JSON.stringify(runs.map(r => r.input.filters)));

  // Asking for another division in the URL changes nothing: the levels are re-read.
  P.cache.clear(); runs = []; loads = [];
  const asked = await call(handler, { query: { pulse: '1', division: 'kiewit', divisions: 'kiewit,paving' }, db: { divisionRoles: { turf: 'level3' } } });
  assert('naming other divisions in the request changes nothing',
    JSON.stringify(asked.body.divisions) === JSON.stringify(res.body.divisions), JSON.stringify(asked.body).slice(0, 200));
  const forged = await call(handler, { query: { pulse: '1' }, token: tokenFor({ divisionRoles: { kiewit: 'admin' }, isPlatformAdmin: true }), db: { divisionRoles: { turf: 'level1' } } });
  assert('  nor does a token claiming more: the account row decides',
    forged.body.divisions.length === 1 && forged.body.divisions[0].division === 'turf' && forged.body.divisions[0].level === 'basic',
    JSON.stringify(forged.body).slice(0, 200));
  const post = await call(handler, { method: 'POST', query: { pulse: '1' }, db: { divisionRoles: { turf: 'level3' } } });
  assert('the pulse is GET only', post.statusCode === 405, String(post.statusCode));
  const anon = await call(handler, { query: { pulse: '1' }, token: null });
  assert('  and needs a login', anon.statusCode === 401, String(anon.statusCode));
  runs = [];
  const field = await call(handler, { query: { pulse: '1' }, db: { divisionRoles: { timesheet: 'level1' } } });
  assert('a field-only login holds no division to show: an empty map, and nothing read',
    field.statusCode === 200 && Array.isArray(field.body.divisions) && field.body.divisions.length === 0 && runs.length === 0,
    JSON.stringify(field.body));
}

// ── 6. Departments ────────────────────────────────────────────────────────
console.log('\n══════════ departments ══════════');
{
  const res = await pulse(DEPTS);
  const v = (d, k) => { const f = fig(entry(res, d), k); return f ? [f.value, f.prev] : null; };
  assert('the pulse answers for every department held', res.statusCode === 200
    && Object.keys(DEPTS).every(d => entry(res, d)), JSON.stringify(res.body).slice(0, 300));
  assert('quarry: loads sold this week, with last week to the same weekday', JSON.stringify(v('quarry', 'loadsWeek')) === '[3,1]', JSON.stringify(v('quarry', 'loadsWeek')));
  assert('  and production days', JSON.stringify(v('quarry', 'prodDays')) === '[2,1]', JSON.stringify(v('quarry', 'prodDays')));
  assert('dust: billing entries this month', fig(entry(res, 'dust'), 'billingMonth').value === 3);
  // Decision 9 (PR 7C): an entry's status is level 3 and admin only, so at
  // Intercompany level 2 there is no open-billing figure and no aged warning,
  // and the card still answers (its pace and newest entry).
  assert('intercompany level 2: no open billing figure, no aged warning, nothing unreadable',
    !fig(entry(res, 'intercompany'), 'openBilling') && entry(res, 'intercompany').attention.length === 0
      && entry(res, 'intercompany').unreadable.length === 0 && entry(res, 'intercompany').activity, JSON.stringify(entry(res, 'intercompany')));
  const ic3 = await pulse({ intercompany: 'level3' });
  assert('intercompany level 3: open billing (not invoiced or awaiting payment)', fig(entry(ic3, 'intercompany'), 'openBilling').value === 3,
    JSON.stringify(entry(ic3, 'intercompany')));
  assert('  with what is aged as attention',
    JSON.stringify(entry(ic3, 'intercompany').attention) === '["1 intercompany invoice unpaid over 30 days"]', JSON.stringify(entry(ic3, 'intercompany').attention));
  // Intercompany level 1 with Trucking level 3: the status of an entry Dust
  // Control sent is not shown (the loader holds it, with heldFigures), so a
  // count of the rest is not the whole: neither figure nor warning, and not
  // a failure. With nothing held, the figure is there.
  const mixed = { intercompany: 'level1', trucking: 'level3' };
  loadHook = (key, opts) => (key === 'intercompany_billing' && (opts.fields || []).includes('ic_status')
    ? { rows: FIX.intercompany_billing.map(r => Object.assign({}, r, r.date === '2026-12-11' ? { ic_status: null, aged: null } : {})),
      heldFigures: ['IC status, on 1 entry sent from Dust Control: not shown at this login\'s level'] } : undefined);
  const mh = await pulse(mixed);
  loadHook = null;
  assert('intercompany level 1 + trucking level 3, one dust entry held: no open billing, no warning, no failure',
    mh.statusCode === 200 && !fig(entry(mh, 'intercompany'), 'openBilling') && entry(mh, 'intercompany').attention.length === 0
      && entry(mh, 'intercompany').unreadable.length === 0, JSON.stringify(entry(mh, 'intercompany')));
  const mt = await pulse(mixed);
  assert('  the same login, nothing held: open billing shown', fig(entry(mt, 'intercompany'), 'openBilling') && fig(entry(mt, 'intercompany'), 'openBilling').value === 3,
    JSON.stringify(entry(mt, 'intercompany')));
  assert('trucking: hauls this week', JSON.stringify(v('trucking', 'haulsWeek')) === '[2,1]', JSON.stringify(v('trucking', 'haulsWeek')));
  assert('  and no trucks-on-jobs figure where this login reads no job trucks (omitted, not 0)',
    !fig(entry(res, 'trucking'), 'trucksOnJobs') && !entry(res, 'trucking').unreadable.length);
  assert('purchase orders: awaiting delivery first, then deliveries this week',
    keys(entry(res, 'purchase_orders')).join() === 'posAwaiting,deliveriesWeek'
      && fig(entry(res, 'purchase_orders'), 'posAwaiting').value === 4 && JSON.stringify(v('purchase_orders', 'deliveriesWeek')) === '[1,1]',
    JSON.stringify(entry(res, 'purchase_orders').figures));
  assert('payroll: timesheet entries this week', JSON.stringify(v('payroll', 'sheetsWeek')) === '[3,1]', JSON.stringify(v('payroll', 'sheetsWeek')));
  assert('scheduler: bookings this week, Monday to Sunday', fig(entry(res, 'scheduler'), 'bookingsWeek').value === 2);
  assert('fuel administration: fill-ups this week', JSON.stringify(v('fuel_admin', 'fillsWeek')) === '[2,1]', JSON.stringify(v('fuel_admin', 'fillsWeek')));
  const ex = entry(res, 'executive');
  assert('executive: its level only — no figures, no pace, no newest entry',
    ex.level === 'full' && ex.figures.length === 0 && ex.unreadable.length === 0 && ex.attention.length === 0
      && !('activity' in ex) && !('last' in ex), JSON.stringify(ex));
  const dept = runs.filter(r => !['jobs', 'daily_entries', 'bid_lines'].includes(r.input.dataset));
  assert('department figures are counted with no division filter (a job dataset\'s division is the job\'s)',
    dept.length > 0 && dept.every(r => !(r.input.filters || []).some(f => f.field === 'division')),
    JSON.stringify(dept.filter(r => (r.input.filters || []).some(f => f.field === 'division')).map(r => r.input)));
  assert('  and no department read touched a money field', moneyTouched().length === 0, JSON.stringify(moneyTouched().map(r => r.input)));
  assert('every figure with a week has last week beside it, and only those',
    res.body.divisions.every(e => e.figures.every(f => ['billingMonth', 'bookingsWeek', 'openBilling', 'posAwaiting', 'tasksLate', 'trucksOnJobs'].includes(f.key) ? !('prev' in f) : typeof f.prev === 'number')));

  const sch = await pulse({ scheduler: 'level2', turf: 'level1' });
  const se = entry(sch, 'scheduler');
  assert('scheduler with a job division held: schedule tasks past their end date on jobs in progress, too',
    keys(se).join() === 'bookingsWeek,tasksLate' && fig(se, 'tasksLate').value === 1, JSON.stringify(se.figures));
  assert('  worded for one task', JSON.stringify(se.attention) === '["1 schedule task past its end date"]', JSON.stringify(se.attention));
}

// ── 7. Unknown is not zero ────────────────────────────────────────────────
console.log('\n══════════ unknown is not zero ══════════');
try {
  loadHook = key => { if (key === 'daily_entries') throw new Error('connection lost'); };
  const res = await pulse({ turf: 'level3' });
  const e = entry(res, 'turf');
  assert('a read that fails names its figures unreadable', res.statusCode === 200
    && JSON.stringify(e.unreadable.slice().sort()) === JSON.stringify(['Dailies missing today', 'Jobs behind bid production']),
    JSON.stringify(e));
  assert('  and never carries them as 0', !fig(e, 'behindBid') && !fig(e, 'dailiesMissing'));
  assert('  while the figures that read are still there', fig(e, 'overBudget').value === 1 && fig(e, 'costVsBudget').value === 53);
  assert('  with no pace or newest entry made up from nothing', !('activity' in e) && !('last' in e));
  runs = [];
  await call(handler, { query: { pulse: '1' }, db: { divisionRoles: { turf: 'level3' } } });
  assert('  and an answer with a failed part is not kept: the next asks again', runs.length > 0, String(runs.length));

  loadHook = key => (key === 'jobs' ? { rows: FIX.jobs.filter(r => r.division === 'turf'), capped: true } : undefined);
  const cap = await pulse({ turf: 'level3' });
  const ce = entry(cap, 'turf');
  assert('a read cut at its row ceiling is a failed read, not a smaller count',
    ['Jobs trending over budget', 'Cost to date vs bid budget', 'Dailies missing today'].every(l => ce.unreadable.includes(l))
      && !fig(ce, 'overBudget') && !fig(ce, 'costVsBudget'), JSON.stringify(ce));

  // Level 2, whose behind-bid figure reads from the dailies and the bid lines
  // alone, so one figure still stands beside the failed ones.
  loadHook = key => (key === 'jobs' ? { rows: [], unreadable: ['turf'] } : undefined);
  const un = await pulse({ turf: 'level2' });
  const ue = entry(un, 'turf');
  assert('a division that could not be read is named unreadable, not counted as no jobs',
    ue.unreadable.includes('Active jobs') && !fig(ue, 'activeJobs'), JSON.stringify(ue));

  loadHook = key => { if (key === 'purchase_orders') throw new Error('timeout'); };
  const pf = await pulse({ turf: 'sales' });
  assert('a sales login\'s failed PO read is named, not 0', JSON.stringify(entry(pf, 'turf').unreadable) === '["POs awaiting delivery"]'
    && !fig(entry(pf, 'turf'), 'posAwaiting'), JSON.stringify(pf.body));

  loadHook = () => { throw new Error('database down'); };
  const all = await pulse(L13);
  assert('every figure failing is a 503, never a map of empty divisions', all.statusCode === 503
    && /could not be read/.test(all.body.error) && !all.body.divisions, `${all.statusCode} ${JSON.stringify(all.body)}`);
  loadHook = null;
  runs = [];
  const after = await pulse(L13, { keep: true });
  assert('  and the failure is not kept: once the database is back the next ask reads',
    after.statusCode === 200 && runs.length > 0, `${after.statusCode} ${runs.length}`);

  const deptDown = key => { if (key !== 'jobs') throw new Error('down'); };
  loadHook = deptDown;
  const dd = await pulse({ quarry: 'level1' });
  assert('a department whose reads all fail is a 503 too', dd.statusCode === 503, `${dd.statusCode} ${JSON.stringify(dd.body)}`);
} finally { loadHook = null; }

// ── 8. Bounded: time and calls ────────────────────────────────────────────
console.log('\n══════════ bounded: time and calls ══════════');
{
  const saved = Object.assign({}, P.PULSE);
  try {
    P.PULSE.CALL_MS = 40;
    loadHook = key => (key === 'jobs' ? new Promise(resolve => setTimeout(() => resolve(FIX.jobs.filter(r => r.division === 'turf')), 400)) : undefined);
    const t0 = Date.now();
    const res = await pulse({ turf: 'level3' });
    const ms = Date.now() - t0;
    const e = entry(res, 'turf');
    assert('a read past its time is a failed read: named unreadable', res.statusCode === 200
      && e.unreadable.includes('Jobs trending over budget') && !fig(e, 'overBudget'), JSON.stringify(e));
    assert('  and the answer does not wait for it', ms < 350, `${ms} ms`);
    assert('  while the reads that came back in time are there', fig(e, 'behindBid') && fig(e, 'behindBid').value === 1, JSON.stringify(e.figures));
    loadHook = null;
    Object.assign(P.PULSE, saved);

    P.PULSE.MAX_CALLS = 2;
    const few = await pulse(L13);
    assert('no more engine calls than the budget', runs.length <= 2, String(runs.length));
    const named = few.body.divisions ? few.body.divisions.reduce((n, e) => n + e.unreadable.length, 0) : 0;
    assert('  and what the budget left unread is named unreadable, not 0',
      few.statusCode === 200 && named > 0 && few.body.divisions.every(e => e.figures.every(f => f.value !== 0 || f.key === 'dailiesMissing')),
      JSON.stringify(few.body));
    Object.assign(P.PULSE, saved);

    P.PULSE.DEADLINE_MS = 0;
    const late = await pulse(L13);
    assert('past the whole answer\'s deadline nothing more is read, and that is a 503', late.statusCode === 503 && runs.length === 0,
      `${late.statusCode} ${runs.length}`);
  } finally { Object.assign(P.PULSE, saved); loadHook = null; }
}

{
  const res = await pulse({ turf: 'level3' }, { db: { isPlatformAdmin: true } });
  const all = res.body.divisions || [];
  assert('a platform admin\'s whole map is read within the call budget', res.statusCode === 200
    && runs.length <= P.PULSE.MAX_CALLS && all.length >= 13, `${res.statusCode} ${runs.length} calls, ${all.length} divisions`);
  assert('  with nothing left unread', all.every(e => !e.unreadable.length), JSON.stringify(all.filter(e => e.unreadable.length)));
  assert('  every job division at full, with its money figures',
    ['turf', 'paving', 'kiewit', 'mansio'].every(d => entry(res, d) && fig(entry(res, d), 'overBudget')));
  assert('  and kiewit\'s own job over budget counted there', fig(entry(res, 'kiewit'), 'overBudget').value === 1);
}

// ── 9. Kept answers ───────────────────────────────────────────────────────
console.log('\n══════════ kept answers ══════════');
{
  const first = await pulse({ turf: 'level3' });
  runs = [];
  const again = await pulse({ turf: 'level3' }, { keep: true });
  assert('the same access within a minute is answered from the kept answer, with no read',
    runs.length === 0 && JSON.stringify(again.body) === JSON.stringify(first.body), String(runs.length));
  runs = [];
  dbOpts = {};
  const other = await call(handler, { query: { pulse: '1' }, token: tokenFor({ userId: 8, username: 'other' }), db: { divisionRoles: { turf: 'level3' } } });
  assert('  another login with exactly the same access shares it (never keyed by user alone)',
    runs.length === 0 && JSON.stringify(other.body) === JSON.stringify(first.body));

  // The leak this guards: a level 1 login served a level 3 login's money.
  runs = [];
  const lower = await pulse({ turf: 'level1' }, { keep: true });
  assert('a level 1 login in the same company is NEVER served the level 3 answer',
    runs.length > 0 && keys(entry(lower, 'turf')).every(k => BASIC_KEYS.has(k)) && moneyInBody(lower.body).length === 0,
    JSON.stringify(lower.body).slice(0, 300));
  runs = [];
  const sales = await pulse({ turf: 'sales' }, { keep: true });
  assert('  nor is a sales login', runs.length > 0 && keys(entry(sales, 'turf')).join() === 'activeJobs,posAwaiting');
  runs = [];
  const more = await pulse({ turf: 'level3', paving: 'level1' }, { keep: true });
  assert('  and a login holding one more division reads its own', runs.length > 0 && entry(more, 'paving'));
  runs = [];
  const co = await pulse({ turf: 'level3' }, { keep: true, db: { company: 'XY' } });
  assert('  and another company never shares one', runs.length > 0 && co.statusCode === 200, `${co.statusCode} ${runs.length}`);
  runs = [];
  const adm = await pulse({ turf: 'level3' }, { keep: true, db: { isPlatformAdmin: true } });
  assert('  nor does a platform admin with the same division roles', runs.length > 0 && adm.body.divisions.length > 1,
    JSON.stringify(adm.body.divisions.map(e => e.division)));

  // Legacy accounts: no role map, divisions from their own list.
  runs = [];
  const leg1 = await pulse(null, { db: { divisions: ['turf'], role: 'level3' } });
  runs = [];
  const leg2 = await pulse(null, { keep: true, db: { divisions: ['turf', 'paving'], role: 'level3' } });
  assert('  nor do two legacy logins with different division lists', runs.length > 0
    && leg1.body.divisions.length === 1 && leg2.body.divisions.length === 2,
    `${JSON.stringify(leg1.body.divisions.map(e => e.division))} ${JSON.stringify(leg2.body.divisions.map(e => e.division))}`);

  const base = mctx.authzFrom({ userId: 1, username: 'a', companyCode: COMPANY, role: 'level3', isPlatformAdmin: false,
    divisionRoles: { turf: 'level3' }, allowedDivisions: ['turf'] });
  const coder = mctx.authzFrom({ userId: 1, username: 'a', companyCode: COMPANY, role: 'level3', isPlatformAdmin: false,
    divisionRoles: { turf: 'level3', payroll: 'level2' }, allowedDivisions: ['turf', 'payroll'] });
  const otherUser = mctx.authzFrom({ userId: 2, username: 'b', companyCode: COMPANY, role: 'level3', isPlatformAdmin: false,
    divisionRoles: { turf: 'level3' }, allowedDivisions: ['turf'] });
  assert('the key holds the payroll grant (a coder reads timesheets as no one else does)',
    P.keyFor(base, TODAY) !== P.keyFor(coder, TODAY));
  assert('  and the office day', P.keyFor(base, TODAY) !== P.keyFor(base, '2026-12-17'));
  assert('  and not the user', P.keyFor(base, TODAY) === P.keyFor(otherUser, TODAY));
  assert('  and the role map whatever order it was saved in',
    P.keyFor(mctx.authzFrom({ userId: 1, username: 'a', companyCode: COMPANY, role: 'level3', isPlatformAdmin: false,
      divisionRoles: { paving: 'level1', turf: 'level3' }, allowedDivisions: ['paving', 'turf'] }), TODAY)
    === P.keyFor(mctx.authzFrom({ userId: 1, username: 'a', companyCode: COMPANY, role: 'level3', isPlatformAdmin: false,
      divisionRoles: { turf: 'level3', paving: 'level1' }, allowedDivisions: ['turf', 'paving'] }), TODAY));

  // A minute on, it is read again.
  await pulse({ turf: 'level3' });
  P.clock.now = () => NOW + P.PULSE.TTL_MS + 1000;
  runs = [];
  await pulse({ turf: 'level3' }, { keep: true });
  assert('a kept answer older than a minute is read again', runs.length > 0, String(runs.length));
  P.clock.now = () => NOW;

  // Two asks at once read once.
  P.cache.clear(); runs = [];
  const [a, b] = await Promise.all([
    call(handler, { query: { pulse: '1' }, db: { divisionRoles: { turf: 'level3' } } }),
    call(handler, { query: { pulse: '1' }, db: { divisionRoles: { turf: 'level3' } } }),
  ]);
  const once = runs.length;
  P.cache.clear(); runs = [];
  await pulse({ turf: 'level3' });
  assert('two asks for the same access at once share one read', a.statusCode === 200 && b.statusCode === 200 && once === runs.length,
    `${once} vs ${runs.length}`);

  const saved = P.PULSE.CACHE_MAX;
  P.PULSE.CACHE_MAX = 2;
  P.cache.clear();
  for (const dr of [{ turf: 'level3' }, { turf: 'level1' }, { turf: 'sales' }, { paving: 'level2' }]) await pulse(dr, { keep: true });
  assert('the kept answers are bounded', P.cache.size <= 2, String(P.cache.size));
  P.PULSE.CACHE_MAX = saved;
  P.cache.clear();
}

// ── 10. Focus: narrowing a question on the map ────────────────────────────
console.log('\n══════════ focus: narrowing a question ══════════');
async function askCall(body, { db = { divisionRoles: L13 }, script = null } = {}) {
  modelCalls.length = 0;
  modelScript = script;
  runs = []; loads = [];
  try { return await call(askApi, { method: 'POST', body, db }); }
  finally { modelScript = null; }
}
const queryTurn = input => [{ tools: [{ name: 'query_data', input }], stop: 'tool_use' }, { text: 'Here it is.', stop: 'end_turn' }];
const JOBS_BY_DIV = { dataset: 'jobs', group_by: ['division'], metrics: [{ fn: 'count' }] };
const ask = (focus, extra = {}) => Object.assign({ message: 'How many jobs?', division: 'all', renders: ['query', 'library'] },
  focus === undefined ? {} : { focus }, extra);
// The OUTSIDE MATERIAL fence code is fresh on every request; the rest is compared as sent.
const firstText = () => JSON.stringify(modelCalls[0] && modelCalls[0].messages).replace(/fences carry the code [0-9a-f]+/g, 'fences carry the code <code>');
const toolResult = () => JSON.stringify(modelCalls[1] && modelCalls[1].messages);
const queryRuns = () => runs.filter(r => r.input.dataset);
{
  const none = await askCall(ask(undefined), { script: queryTurn(JOBS_BY_DIV) });
  const noneRuns = JSON.stringify(queryRuns().map(r => r.input));
  const noneText = firstText();
  assert('with no focus, a question reads every division the login holds',
    none.statusCode === 200 && (none.body.digests[0] || {}).divisions.join() === 'Turf Management,Paving',
    JSON.stringify(none.body.digests));
  assert('  and the digest says nothing about a focus', !('focus' in none.body.digests[0]));
  assert('  and the model is told of none', !/narrowed this question/.test(noneText) && !/look in the document library first/.test(noneText));
  assert('  and nothing is logged for one', !logged.log.some(l => /\[mathis\] focus/.test(l)));

  const unheld = await askCall(ask({ divisions: ['kiewit'] }), { script: queryTurn(JOBS_BY_DIV) });
  assert('a focus on a division the login does not hold is dropped: the reads are exactly as with none',
    unheld.statusCode === 200 && JSON.stringify(queryRuns().map(r => r.input)) === noneRuns, JSON.stringify(queryRuns().map(r => r.input)));
  assert('  as is what the model is told', firstText() === noneText);
  assert('  and the division is never named back', !/kiewit|pinetree/i.test(JSON.stringify(unheld.body)) && !/kiewit/i.test(firstText()));
  assert('  and no loader is asked for it', !loads.some(l => l.divisions && l.divisions.includes('kiewit')));

  // A purchasing login reads every division's orders (central purchasing),
  // so a dataset WOULD narrow to kiewit for it — but kiewit is not its
  // division, and a focus is only ever one of the login's own.
  const poLogin = { purchase_orders: 'level2' };
  const PO_COUNT = { dataset: 'purchase_orders', metrics: [{ fn: 'count' }] };
  await askCall(ask(undefined), { db: { divisionRoles: poLogin }, script: queryTurn(PO_COUNT) });
  const poNone = JSON.stringify(queryRuns().map(r => r.input));
  const poNoneText = firstText();
  assert('(a purchasing login does read kiewit\'s orders, so only the scope check keeps a focus off it)',
    tools_.narrows(mctx.authzFrom({ userId: USER_ID, username: 'jsmith', companyCode: COMPANY, role: 'level1', isPlatformAdmin: false,
      divisionRoles: poLogin, allowedDivisions: ['purchase_orders'] }), 'kiewit') === true);
  const poK = await askCall(ask({ divisions: ['kiewit'] }), { db: { divisionRoles: poLogin }, script: queryTurn(PO_COUNT) });
  assert('a focus on a division the login reads orders in but does not hold is dropped',
    JSON.stringify(queryRuns().map(r => r.input)) === poNone && firstText() === poNoneText
      && !('focus' in (poK.body.digests[0] || {})) && !/Pinetree/.test(firstText()), JSON.stringify(queryRuns().map(r => r.input)));

  const turf = await askCall(ask({ divisions: ['turf'] }), { script: queryTurn(JOBS_BY_DIV) });
  const tin = queryRuns()[0] && queryRuns()[0].input;
  assert('a focus on turf puts division in (turf) first in the read of a dataset that covers it',
    tin && JSON.stringify(tin.filters[0]) === JSON.stringify({ field: 'division', op: 'in', value: ['turf'] }), JSON.stringify(tin));
  assert('  the read covers turf only', (turf.body.digests[0] || {}).divisions.join() === 'Turf Management', JSON.stringify(turf.body.digests[0]));
  assert('  and its digest says it was narrowed', JSON.stringify(turf.body.digests[0].focus) === '["Turf Management"]');
  assert('  the model is told the focus, and that it is no permission',
    /narrowed this question to Turf Management/.test(firstText()) && /not a permission/.test(firstText()));
  assert('  and the library line is there only when the library was asked for', !/look in the document library first/.test(firstText()));
  const line = logged.log.find(l => /\[mathis\] focus/.test(l));
  assert('  the kept focus is logged with the question\'s thread',
    line && /"divisions":\["turf"\]/.test(line) && /"narrowed":true/.test(line) && /"threadId":501/.test(line), line);
  assert('  and the log has no question text in it', line && !/How many jobs/.test(line));

  await askCall(ask({ divisions: ['turf', 'paving', 'kiewit'] }), { db: { divisionRoles: { turf: 'level3' } }, script: queryTurn(JOBS_BY_DIV) });
  const nin = queryRuns()[0] && queryRuns()[0].input;
  assert('focus never widens: of turf, paving and kiewit a turf-only login keeps turf',
    nin && JSON.stringify(nin.filters) === JSON.stringify([{ field: 'division', op: 'in', value: ['turf'] }]), JSON.stringify(nin));
  assert('  and is told of turf alone', /narrowed this question to Turf Management\./.test(firstText()) && !/Paving|Pinetree/.test(firstText()));
  assert('  and no loader is asked for anything else', !loads.some(l => l.divisions && l.divisions.some(d => d !== 'turf')),
    JSON.stringify(loads));

  // The model's own division filter, inside and outside the focus.
  await askCall(ask({ divisions: ['turf'] }), { script: queryTurn(Object.assign({}, JOBS_BY_DIV,
    { filters: [{ field: 'division', op: 'eq', value: 'Paving' }] })) });
  assert('a read the model aims only outside the focus is not run',
    queryRuns().length === 0, JSON.stringify(queryRuns().map(r => r.input)));
  assert('  and the model is told why, and never to call it none',
    /narrowed this question to Turf Management on the Mathis page/.test(toolResult()) && /Never report it as none/.test(toolResult()),
    toolResult().slice(-400));
  await askCall(ask({ divisions: ['turf'] }), { script: queryTurn(Object.assign({}, JOBS_BY_DIV,
    { filters: [{ field: 'division', op: 'in', value: ['turf', 'paving'] }, { field: 'status', op: 'eq', value: 'In Progress' }] })) });
  const fin = queryRuns()[0] && queryRuns()[0].input;
  assert('a model filter that names the focus and more is held to the focus, its other filters kept',
    fin && JSON.stringify(fin.filters) === JSON.stringify([{ field: 'division', op: 'in', value: ['turf'] }, { field: 'status', op: 'eq', value: 'In Progress' }]),
    JSON.stringify(fin));
  await askCall(ask({ divisions: ['turf', 'paving'] }), { script: queryTurn(Object.assign({}, JOBS_BY_DIV,
    { filters: [{ field: 'division', op: 'ne', value: 'Turf Management' }] })) });
  const xin = queryRuns()[0] && queryRuns()[0].input;
  assert('a model filter leaving a division out still holds inside the focus',
    xin && JSON.stringify(xin.filters) === JSON.stringify([{ field: 'division', op: 'in', value: ['paving'] }]), JSON.stringify(xin));

  // Datasets that do not cover the focus are read as usual, and say nothing.
  const both = { turf: 'level3', trucking: 'level2', quarry: 'level1' };
  const th = await askCall(ask({ divisions: ['turf'] }), { db: { divisionRoles: both },
    script: queryTurn({ dataset: 'truck_hauls', metrics: [{ fn: 'count' }] }) });
  const thin = queryRuns()[0] && queryRuns()[0].input;
  assert('a dataset with no division field is never filtered by a focus',
    thin && !(thin.filters || []).length && th.body.digests[0] && !('focus' in th.body.digests[0]), JSON.stringify([thin, th.body.digests[0]]));
  const qj = await askCall(ask({ divisions: ['quarry'] }), { db: { divisionRoles: both }, script: queryTurn(JOBS_BY_DIV) });
  const qin = queryRuns()[0] && queryRuns()[0].input;
  assert('a dataset whose divisions do not include the focus is read as usual, and says nothing of it',
    qin && !(qin.filters || []).length && qj.body.digests[0] && !('focus' in qj.body.digests[0])
      && qj.body.digests[0].divisions.join() === 'Turf Management', JSON.stringify([qin, qj.body.digests[0]]));

  // Dropped: a division that narrows nothing, shapes that are not a focus.
  const ex = await askCall(ask({ divisions: ['executive'] }), { db: { divisionRoles: { turf: 'level3', executive: 'level3' } }, script: queryTurn(JOBS_BY_DIV) });
  assert('a division no dataset can be narrowed to is dropped (no line, no filter, no log)',
    ex.statusCode === 200 && !/narrowed this question/.test(firstText()) && !(queryRuns()[0].input.filters || []).length
      && !logged.log.some(l => /\[mathis\] focus/.test(l)), firstText().slice(0, 200));
  const authz = mctx.authzFrom({ userId: 1, username: 'a', companyCode: COMPANY, role: 'admin', isPlatformAdmin: true, divisionRoles: null, allowedDivisions: [] });
  const scope = mctx.divisionScope(authz);
  const f = raw => tools_.focusFrom(raw, authz, scope, { library: true });
  assert('at most three are read, in order', JSON.stringify(f({ divisions: ['turf', 'paving', 'mansio', 'kiewit'] })) === '{"divisions":["turf","paving","mansio"],"library":false}',
    JSON.stringify(f({ divisions: ['turf', 'paving', 'mansio', 'kiewit'] })));
  assert('  each once', JSON.stringify(f({ divisions: ['turf', 'turf', 'paving'] }).divisions) === '["turf","paving"]');
  for (const junk of ['turf', ['turf'], { divisions: 'turf' }, { divisions: [{ key: 'turf' }] }, { divisions: ['TURF'] },
    { divisions: ['turf; drop table'] }, { divisions: ['t'] }, { divisions: ['x'.repeat(33)] }, { divisions: [7] }, null, 0, { library: 'true' }, { library: 1 }]) {
    assert(`  ${JSON.stringify(junk).slice(0, 40)} is no focus`, f(junk) === null, JSON.stringify(f(junk)));
  }
  assert('  a bad key does not push a good one past the three',
    JSON.stringify(f({ divisions: ['TURF', 'x y', 'paving', 'turf', 'mansio', 'kiewit'] }).divisions) === '["paving","turf","mansio"]');
  assert('  and the library is kept only where the library is offered',
    f({ library: true }).library === true && tools_.focusFrom({ library: true }, authz, scope, { library: false }) === null);

  const lib = await askCall(ask({ divisions: ['turf'], library: true }));
  const offeredLib = ((modelCalls[0] && modelCalls[0].tools) || []).some(t => t.name === 'search_library');
  assert('library: true asks for the library first, where the library is offered',
    lib.statusCode === 200 && offeredLib && /look in the document library first: call search_library/.test(firstText()), firstText().slice(-600));
  await askCall(ask({ divisions: ['turf'], library: true }, { renders: ['query'] }));
  assert('  and says nothing of it to a widget that cannot show the library',
    !/look in the document library first/.test(firstText()) && /narrowed this question to Turf Management/.test(firstText()));

  // A division panel is not the map: a focus sent from one is ignored.
  await askCall({ message: 'How many jobs?', division: 'turf', renders: ['query'], focus: { divisions: ['turf'], library: true } },
    { script: queryTurn(JOBS_BY_DIV) });
  assert('a focus sent from a division panel is ignored entirely',
    !/narrowed this question|look in the document library first/.test(firstText()) && queryRuns()[0]
      && !(queryRuns()[0].input.filters || []).length && !logged.log.some(l => /\[mathis\] focus/.test(l)),
    JSON.stringify(queryRuns().map(r => r.input)));

  // focusQuery on its own.
  const q = tools_.focusQuery({ divisions: ['turf'] }, { dataset: 'fuel', metrics: [{ fn: 'count' }] });
  assert('focusQuery leaves a dataset without divisions exactly as asked', q.injected.length === 0 && q.input.dataset === 'fuel' && !q.input.filters);
  const q2 = tools_.focusQuery({ divisions: ['turf'] }, { dataset: 'jobs', filters: [{ field: 'division', op: 'eq', value: 'Turf Management' }] });
  assert('  and reads a division named by its label as its key', JSON.stringify(q2.input.filters) === '[{"field":"division","op":"in","value":["turf"]}]'
    && JSON.stringify(q2.names) === '["Turf Management"]', JSON.stringify(q2));

  // REGRESSION (verifier, 2026-12-16): the focus's filter counted against the
  // engine's ceiling of 12, so a read the model made with 12 filters of its
  // own ran with no focus and came back "At most 12 filters." with one — an
  // error the model could not act on, since it had sent 12.
  const ds = data.registry.get('jobs');
  const visible = Object.keys(ds.fields);
  const nes = n => Array.from({ length: n }, (_, i) => ({ field: 'job', op: 'ne', value: `No such job ${i}` }));
  let at12 = null, at13 = null;
  try { data.engine.normalise(ds, { filters: nes(12) }, visible); at12 = 'ran'; } catch (e) { at12 = e.message; }
  try { data.engine.normalise(ds, { filters: nes(13) }, visible); at13 = 'ran'; } catch (e) { at13 = e.message; }
  assert('(the engine takes 12 filters and refuses 13 — the ceiling focusQuery allows for)',
    at12 === 'ran' && /At most 12 filters/.test(String(at13)), `${at12} / ${at13}`);
  const COUNT_JOBS = filters => ({ dataset: 'jobs', metrics: [{ fn: 'count' }], filters });
  const full0 = await askCall(ask(undefined), { script: queryTurn(COUNT_JOBS(nes(12))) });
  assert('12 filters of the model\'s own, no focus: the read runs',
    full0.statusCode === 200 && (full0.body.digests || []).length === 1, JSON.stringify(full0.body.digests));
  const full1 = await askCall(ask({ divisions: ['turf'] }), { script: queryTurn(COUNT_JOBS(nes(12))) });
  assert('  with a focus: not run, and the model is told how many of its own it may use',
    queryRuns().length === 0 && (full1.body.digests || []).length === 0
      && /narrowed this question to Turf Management on the Mathis page/.test(toolResult())
      && /at most 11 filters of its own/.test(toolResult()) && /Never report it as none/.test(toolResult())
      && !/"At most 12 filters\."/.test(toolResult()),
    toolResult().slice(-500));
  const fit = await askCall(ask({ divisions: ['turf'] }), { script: queryTurn(COUNT_JOBS(nes(11))) });
  const fin11 = queryRuns()[0] && queryRuns()[0].input;
  assert('  11 of its own and the focus: the read runs with 12, narrowed',
    fin11 && fin11.filters.length === 12 && JSON.stringify(fin11.filters[0]) === '{"field":"division","op":"in","value":["turf"]}'
      && JSON.stringify((fit.body.digests[0] || {}).focus) === '["Turf Management"]', JSON.stringify(fin11));
  const own = await askCall(ask({ divisions: ['turf'] }), {
    script: queryTurn(COUNT_JOBS(nes(11).concat([{ field: 'division', op: 'in', value: ['turf', 'paving'] }]))) });
  const finOwn = queryRuns()[0] && queryRuns()[0].input;
  assert('  12 with a division filter of its own: folded into the focus\'s, so it still runs with 12',
    finOwn && finOwn.filters.length === 12 && JSON.stringify(finOwn.filters[0]) === '{"field":"division","op":"in","value":["turf"]}'
      && (own.body.digests || []).length === 1, JSON.stringify(finOwn));
  const tq = tools_.focusQuery({ divisions: ['turf'] }, COUNT_JOBS(nes(12)));
  assert('  focusQuery itself answers an error, never an input past the ceiling', tq.error && !tq.input, JSON.stringify(tq).slice(0, 200));
  const tf = tools_.focusQuery({ divisions: ['turf'] }, { dataset: 'fuel', metrics: [{ fn: 'count' }], filters: nes(12).map(f => Object.assign({}, f, { field: 'truck_number' })) });
  assert('  a dataset the focus does not narrow keeps all 12 of the model\'s filters', !tf.error && tf.injected.length === 0 && tf.input.filters.length === 12);
}

// ── 11. The map shows what the server sends ───────────────────────────────
// REGRESSION (verifier, 2026-12-16): the pulse sends the newest entry as a
// day (`last.on`; no dataset records a time of day), but the map read only
// `last.at`, so no card ever showed a last-entry line. The real pulse,
// rendered by the real mathis-neurons.js in a browser.
console.log('\n══════════ the map renders the pulse\'s newest entry ══════════');
{
  let chromium = null;
  try { ({ chromium } = require('playwright')); } catch (e) { /* not installed */ }
  if (!chromium) console.log('  (skipped: playwright is not installed — npm i --no-save playwright)');
  else {
    const res = await pulse({ turf: 'level1' });
    const body = res.body;
    assert('(the pulse gives turf\'s newest entry as a day)', entry(res, 'turf') && entry(res, 'turf').last
      && entry(res, 'turf').last.on === TODAY && !('at' in entry(res, 'turf').last), JSON.stringify(entry(res, 'turf')));
    const browser = await chromium.launch();
    try {
      // West of the office, where a day read as midnight UTC shows the day before.
      const context = await browser.newContext({ timezoneId: 'America/Los_Angeles', locale: 'en-US' });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.setContent('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>');
      await page.addScriptTag({ path: root('mathis-neurons.js') });
      const lineFor = async (pulseBody) => page.evaluate(async (p) => {
        if (!window.__map) {
          window.__map = window.MathisNeurons.mount(document.body, {});
          window.__map.setCatalog({ fieldOnly: false, datasets: [],
            divisions: [{ division: 'turf', name: 'Turf Management', level: 'basic', narrows: true }] });
        }
        window.__map.setFigures(p);
        for (let i = 0; i < 100; i++) {
          const d = document.getElementById('mn-d-div-turf');
          if (d && /Your access/.test(d.textContent)) return d.textContent;
          await new Promise(r => setTimeout(r, 30));
        }
        const d = document.getElementById('mn-d-div-turf');
        return d ? d.textContent : null;
      }, pulseBody);
      const shift = (p, on, today) => {
        const q = JSON.parse(JSON.stringify(p));
        q.divisions.find(e => e.division === 'turf').last.on = on;
        if (today === undefined) delete q.today; else q.today = today;
        return q;
      };
      const t0 = await lineFor(body);
      assert('the turf work area names its newest entry, on the day the figures were counted: today',
        /Last daily: Field 3 renovation, today\./.test(String(t0)), t0);
      const t1 = await lineFor(shift(body, '2026-12-15', TODAY));
      assert('  the day before: yesterday', /Last daily: Field 3 renovation, yesterday\./.test(String(t1)), t1);
      const t2 = await lineFor(shift(body, '2026-12-03', TODAY));
      assert('  earlier: its date, as that day (not the day before, whatever the time zone)',
        /Last daily: Field 3 renovation, Dec 3\./.test(String(t2)), t2);
      const t3 = await lineFor(shift(body, 'not a day', TODAY));
      assert('  a day it cannot read: no line, never a made-up time', t3 != null && !/Last daily/.test(t3), t3);
      assert('  and no page errors', errors.length === 0, errors.join(' | '));
    } finally { await browser.close(); }
  }
}

console.log('\n══════════ count words agree with the count ══════════');
{
  const one = handler.FIGURE_ONE || {}, label = handler.FIGURE_LABEL || {};
  const many = new Set(Object.keys(one)), ones = new Set(Object.values(one));
  // Words that read the same for one ("1 behind bid") or are not a count (a percent).
  const SAME = new Set(['Cost to date vs bid budget', 'of budget', 'over budget', 'behind bid', 'Open intercompany billing', 'open billing']);
  const listed = w => many.has(w) || SAME.has(w);
  const tableWords = Object.values(label).flat();
  const src = require('fs').readFileSync(root('api/ai/mathis-module.js'), 'utf8');
  const deptWords = [];
  for (const m of src.matchAll(/fig\('\w+', '([^']+)', '([^']+)'/g)) deptWords.push(m[1], m[2]);
  for (const m of src.matchAll(/\{ key: '\w+', label: '([^']+)', short: '([^']+)'/g)) deptWords.push(m[1], m[2]);
  assert(`every count word of the job figures' table (${tableWords.length}) has its one-form`, tableWords.length === 12 && tableWords.every(listed),
    tableWords.filter(w => !listed(w)).join(' | '));
  assert(`  and of the department figures (${deptWords.length})`, deptWords.length >= 20 && deptWords.every(listed),
    deptWords.filter(w => !listed(w)).join(' | '));
  assert('  and every one-form differs from its many-form', Object.entries(one).every(([a, b]) => a !== b && b.length));
  const figs = ALL_PULSES.flatMap(r => ((r.body && r.body.divisions) || []).flatMap(e => e.figures || []));
  const count = f => Number(f.of != null ? f.of : f.value);
  const wrong = figs.filter(f => [f.label, f.short].some(w => (count(f) === 1 ? many.has(w) : ones.has(w))));
  assert(`every figure this suite was answered (${figs.length}) reads singular for one and plural otherwise`, figs.length > 50 && !wrong.length,
    JSON.stringify(wrong.map(f => [f.key, f.value, f.of, f.short])));
  assert('  with counts of one among them, read singular', figs.some(f => count(f) === 1 && ones.has(f.short)),
    JSON.stringify(figs.filter(f => count(f) === 1).map(f => [f.key, f.short])));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
