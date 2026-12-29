#!/usr/bin/env node
'use strict';
/**
 * Tests for "This morning" (GET /api/ai/mathis-module?briefing=1[&division=]),
 * built by api/lib/mathis-briefing.js on the pulse's helpers (api/lib/mathis-pulse.js).
 *
 * Run: node scripts/test-mathis-briefing.js
 *
 * What these hold the server to, worst first:
 *
 *   1. Never more than the login's own pages show. Engine lines are judged by
 *      readable() with this login's authz; a line it cannot read is left out
 *      and not named. No money for level 1, level 2 or sales; no
 *      intercompany line below Intercompany level 3; no Executive line.
 *   2. The chat's own gate on every digest line (T23): no builder is called
 *      directly; buildDigest and jobHistory only after ctx.resolveDivision
 *      passed for that very division and login; a payroll coder, a removed
 *      Scheduler grant, Intercompany L1/L2 and an Executive-only holder get no
 *      line from those divisions.
 *   3. Unknown is not zero. A failed, timed-out or part read is named under
 *      `unreadable`, never drawn as 0, and never kept.
 *   4. The office's day: Monday reads Friday, and 23:30 Eastern is still that
 *      day (the server's UTC one has turned over). The job pages' holidays
 *      are passed over too (api/lib/work-calendar.js): Monday 2026-12-28
 *      reads Thu Dec 24, a Tuesday after a Monday holiday reads the Friday,
 *      on the Mathis page's card and the floating window's. The driver's own
 *      hauls and the scheduler's board use the office day too.
 *   5. The two caches: the engine part shared only by logins that would read
 *      exactly the same; the digest part never shared, and missed after any
 *      level change (share.accessMark).
 *
 * No database and no network: the driver and the model are replaced in the
 * require cache, every dataset's loader answers from fixed rows (so the engine
 * itself — reach, levels, tabs, filters, metrics — is the real one), and the
 * digest builders are replaced with watchers.
 */

const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test/test';
process.env.JWT_SECRET   = process.env.JWT_SECRET   || 'test-secret-for-mathis-briefing';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const jwt = require('jsonwebtoken');
const COMPANY = 'FC';

// ── The stubbed database: the account row, and the saved scheduler board ──
let dbOpts = {};
let boardBlob = null;
// The real digest builders' own tables and records (section 14): [pattern,
// rows] tried in order against the query's text, and records by bare key.
let realDb = null;
function makeSql() {
  return (strings, ...values) => {
    const text = strings.join('?');
    const o = dbOpts;
    if (realDb) {
      const t = text.replace(/\s+/g, ' ');
      if (/SELECT value FROM app_data WHERE key/.test(t)) {
        const key = String(values[0]);
        const bare = key.slice(key.indexOf(':') + 1);
        if (realDb.blobs && Object.prototype.hasOwnProperty.call(realDb.blobs, bare)) {
          return Promise.resolve([{ value: JSON.parse(JSON.stringify(realDb.blobs[bare])) }]);
        }
      }
      for (const [re, rows] of realDb.tables || []) {
        if (re.test(t)) return Promise.resolve(rows.map(r => Object.assign({}, r)));
      }
    }
    if (/FROM\s+users u\s+JOIN\s+companies c/.test(text)) {
      return Promise.resolve([{
        division_roles: o.divisionRoles === undefined ? { turf: 'level3' } : o.divisionRoles,
        divisions: o.divisions || null, role: o.role || 'level1', is_platform_admin: !!o.isPlatformAdmin,
        company_code: o.company || COMPANY, allowed_divisions: o.allowedDivisions || null,
      }]);
    }
    if (/SELECT value FROM app_data WHERE key/.test(text) && String(values[0]).endsWith(':fct_scheduler_assignments')) {
      return Promise.resolve(boardBlob ? [{ value: boardBlob }] : []);
    }
    return Promise.resolve([]);
  };
}
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { neon: () => (...args) => makeSql()(...args) },
};
// No model is ever called here; a stand-in, so nothing could reach one.
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key';
let modelCalled = 0;
function FakeAnthropic() { this.messages = { create: () => { modelCalled++; throw new Error('no model in the briefing'); } }; }
const sdkPath = require.resolve('@anthropic-ai/sdk');
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const handler  = require(root('api/ai/mathis-module.js'));
const data     = require(root('api/lib/mathis-data'));
const mctx     = require(root('api/lib/mathis-context.js'));
const digests  = require(root('api/lib/mathis-digests.js'));
const share    = require(root('api/lib/mathis-share.js'));
const tags     = require(root('api/lib/mathis-tags.js'));
const library  = require(root('api/lib/mathis-library.js'));
const pulseLib = require(root('api/lib/mathis-pulse.js'));
const B = handler.briefing;
const P = handler.pulse;

// ── The office's day: Wednesday 16 December 2026, 10:00 Eastern ───────────
const WED = Date.parse('2026-12-16T15:00:00Z');
let NOW = WED;
B.clock.now = () => NOW;
P.clock.now = () => NOW;
const TODAY = '2026-12-16', PREV = '2026-12-15';

// ── Fixed rows (every name invented) ──────────────────────────────────────
const job = (division, name, job_number, status, bid, proj, contract) => ({
  division, job: name, job_number, status, complete: status === 'Complete', start_date: '2026-06-01',
  bid_budget: bid, projected_final_cost: proj, cost_to_date: 1000, contract,
  variance: bid - proj, projected_profit: contract - proj, gp_earned_to_date: 31337.17,
});
const daily = (division, name, job_number, date, cost_code, sub_code, quantity, total_cost) => ({
  division, job: name, job_number, date, cost_code, sub_code, quantity, field_type: 'Production',
  labor_hours: 8, crew_size: 2, labor_cost: 98765.43, total_cost, rate: 61.73, employee: 'Test Foreman One',
});
const bidLine = (division, name, job_number, cost_code, sub_code, planned_rate, complete) => ({
  division, job: name, job_number, cost_code, sub_code, planned_rate, complete: Boolean(complete),
  description: 'Line', unit: 'SY', quantity: 1000, unit_cost: 77.77, budget: 55555.55,
});
const po = (division, po_number, status, deliveries) => ({
  division, po_number, status, deliveries, date: '2026-12-01', supplier: 'Test Supply Co', title: 'Stone',
  running_total: 4321.09, running_amount: 4000.01, running_tax: 321.08,
});
const MONEY = ['123457', '150001', '250001', '98765', '55555', '31337', '4321.09', '4000.01', '77.77', '61.73', '8888.88', '7777.77'];

const FIX = {
  jobs: [
    job('turf',   'Sample Field Job A', '101', 'In Progress', 100000, 123457, 150001),
    job('turf',   'Sample Field Job B', '102', 'In Progress', 200000, 180000, 250001),
    job('turf',   'Sample Field Job C', '103', 'Awarded',      50000,  40000,  60001),
    job('paving', 'Sample Paving Job A', '201', 'In Progress', 300000, 350000, 400000),
    job('paving', 'Sample Paving Job B', '202', 'In Progress',  80000,  70000,  90000),
    job('kiewit', 'Sample Pinetree Job', '301', 'In Progress',      1, 777777,      3),
  ],
  daily_entries: [
    daily('turf',   'Sample Field Job A', '101', PREV,         'C1', 'A', 50, 18000),
    daily('turf',   'Sample Field Job A', '101', '2026-12-14', 'C1', 'A', 50, 500),
    daily('turf',   'Sample Field Job B', '102', '2026-12-10', 'C2', 'B', 200, 700),
    daily('turf',   'Sample Field Job A', '101', TODAY,        'C1', 'A', 50, 9000),   // today: not the previous weekday
    daily('paving', 'Sample Paving Job A', '201', PREV,        'C9', 'A', 10, 100),
    daily('paving', 'Sample Paving Job B', '202', '2026-12-11', 'C8', 'A', 40, 100),
    daily('kiewit', 'Sample Pinetree Job', '301', PREV,        'K1', 'A', 999, 100),
  ],
  bid_lines: [
    bidLine('turf',   'Sample Field Job A', '101', 'C1', 'A', 80),
    bidLine('turf',   'Sample Field Job B', '102', 'C2', 'B', 100),
    bidLine('paving', 'Sample Paving Job A', '201', 'C9', 'A', 5),
    bidLine('paving', 'Sample Paving Job B', '202', 'C8', 'A', 100),
  ],
  deadlines: [
    { division: 'turf', job: 'Sample Field Job A', deadline_date: '2026-12-18', title: 'Seed' },
    { division: 'turf', job: 'Sample Field Job B', deadline_date: '2026-12-22', title: 'Sod' },
    { division: 'turf', job: 'Sample Field Job B', deadline_date: '2027-01-30', title: 'Later' },
    { division: 'paving', job: 'Sample Paving Job A', deadline_date: '2026-12-17', title: 'Pave' },
  ],
  schedule_tasks: [
    { division: 'turf', job: 'Sample Field Job B', job_status: 'In Progress', row_type: 'task', task: 'Grade', complete: false, start_date: '2026-12-01', end_date: '2026-12-10' },
    { division: 'turf', job: 'Sample Field Job B', job_status: 'In Progress', row_type: 'task', task: 'Seed', complete: true, start_date: '2026-12-01', end_date: '2026-12-10' },
    { division: 'turf', job: 'Sample Field Job B', job_status: 'In Progress', row_type: 'task', task: 'Roll', complete: false, start_date: '2026-12-11', end_date: '2026-12-20' },
  ],
  purchase_orders: [
    po('turf', 'PO-1', 'pending', 0), po('turf', 'PO-2', 'approved', 1), po('turf', 'PO-3', 'closed', 0),
    po('paving', 'PO-4', 'pending', 0),
    po('purchase_orders', 'PO-9', 'pending', 0), po('quarry', 'PO-8', 'approved', 0),
  ],
  po_deliveries: [
    { division: 'purchase_orders', po_number: 'PO-9', date: PREV, quantity: 5, total: 4321.09 },
    { division: 'purchase_orders', po_number: 'PO-9', date: '2026-12-08', quantity: 5, total: 4321.09 },
  ],
  job_trucks: [
    { division: 'turf', date: TODAY, truck: 'T-1', status: 'pending', rate: 8888.88, total: 7777.77 },
    { division: 'turf', date: PREV, truck: 'T-2', status: 'pending', rate: 8888.88, total: 7777.77 },
    { division: 'turf', date: PREV, truck: 'T-3', status: 'approved', rate: 8888.88, total: 7777.77 },
    { division: 'paving', date: PREV, truck: 'T-4', status: 'pending', rate: 8888.88, total: 7777.77 },
  ],
  procurement: [
    { division: 'turf', job: 'Sample Field Job A', item: 'Infill', vendor: 'Test Supply Co', date_needed: '2026-12-20', date_ordered: null },
    { division: 'turf', job: 'Sample Field Job A', item: 'Seed', vendor: 'Test Supply Co', date_needed: '2026-12-20', date_ordered: '2026-12-10' },
    { division: 'turf', job: 'Sample Field Job B', item: 'Sod', vendor: 'Test Supply Co', date_needed: '2027-01-20', date_ordered: null },
  ],
  company_board: [
    { division: 'turf', title: 'Post one', posted: '2026-12-01', completed: false },
    { division: 'turf', title: 'Post two', posted: '2026-12-02', completed: false },
    { division: 'turf', title: 'Post three', posted: '2026-12-03', completed: true },
    { division: 'paving', title: 'Post four', posted: '2026-12-03', completed: false },
  ],
  driver_reports: [
    { date: '2026-12-10', driver: 'Test Driver One', submitted: false },
    { date: '2026-12-14', driver: 'Test Driver One', submitted: true },
    { date: '2026-11-01', driver: 'Test Driver One', submitted: false },
  ],
  quarry_sales: [
    { division: 'quarry', date: PREV, customer: 'Test Customer A', product: '2A', tons: 20, amount: 4321.09 },
    { division: 'quarry', date: PREV, customer: 'Test Customer A', product: '2A', tons: 20.4, amount: 4321.09 },
    { division: 'quarry', date: '2026-12-14', customer: 'Test Customer A', product: '2A', tons: 20, amount: 4321.09 },
  ],
  safety_documents: [
    { division: 'safety', title: 'Doc A', week_of: '2026-12-14', archived: false, outstanding: 2, expected_signers: 5 },
    { division: 'safety', title: 'Doc B', week_of: '2026-12-14', archived: false, outstanding: 0, expected_signers: 5 },
    { division: 'safety', title: 'Doc C', week_of: '2026-12-07', archived: true, outstanding: 3, expected_signers: 5 },
  ],
};

let loads = [];
let loadHook = null;
for (const ds of data.registry.values()) {
  ds.load = async (c, opts) => {
    loads.push({ key: ds.key, divisions: opts.divisions ? opts.divisions.slice() : null });
    if (loadHook) { const r = await loadHook(ds.key, opts); if (r !== undefined) return r; }
    const rows = (FIX[ds.key] || []).map(r => Object.assign({}, r));
    return opts.divisions ? rows.filter(r => opts.divisions.includes(r.division)) : rows;
  };
}

let runs = [];
let runHook = null;
const realRunQuery = data.runQuery;
data.runQuery = (c, input) => {
  runs.push({ authz: c.authz, input: JSON.parse(JSON.stringify(input || {})) });
  return runHook ? runHook(c, input, realRunQuery) : realRunQuery(c, input);
};

// ── The digest side, watched ──────────────────────────────────────────────
// Every resolveDivision answer the briefing itself asked for (not the
// engine's own), with the login it was for. Each digest read spends one.
const resolved = [];
const realResolve = mctx.resolveDivision;
mctx.resolveDivision = (d, authz) => {
  const r = realResolve(d, authz);
  // The caller's own frame (the line under this one), not anything further up.
  const caller = String(new Error().stack || '').split('\n')[2] || '';
  if (/mathis-briefing\.js/.test(caller)) resolved.push({ asked: d, r, authz, used: false });
  return r;
};
// buildDigest and jobHistory: refuse any call the chat's gate would not have
// let through first (T23), and answer from fixed digests.
const gateBreaks = [];
const digestCalls = [];
let digestHook = null;
const capList = digests.capList;
const passedFor = (d, authz) => {
  const hit = resolved.find(x => !x.used && x.r === d && x.authz === authz);
  if (hit) hit.used = true;
  return Boolean(hit);
};
const DIGESTS = {
  scheduler: () => ({ kind: 'scheduler', bookedToday: 3,
    conflicts: capList([{ resource: 'Dozer 4', date: TODAY }, { resource: 'Test Worker Two', date: '2026-12-18' }]),
    timeOff: capList([
      { name: 'Test Worker One', date: TODAY, status: 'approved', partial: false },
      { name: 'Test Worker Two', date: TODAY, status: 'pending', partial: false },
      { name: 'Test Worker Three', date: TODAY, status: 'approved', partial: true },
      { name: 'Test Worker Four', date: '2026-12-17', status: 'approved', partial: false },
    ]) }),
  payroll: () => ({ kind: 'payroll', totals: { pendingHours: 184.25, pendingOff: 2, approvedHours: 40 } }),
  trucking: () => ({ kind: 'trucking', invoices: { uninvoiced: { count: 12, amount: 4321.09 } } }),
  dust: () => ({ kind: 'dust', invoices: { needsSent: { count: 4, amount: 4321.09 }, overdue: { count: 1, amount: 4000.01 } } }),
  intercompany: () => ({ kind: 'intercompany', notInvoiced: { count: 2, amount: 4321.09 }, aged: { count: 1, amount: 4000.01 } }),
  fuel_admin: () => ({ kind: 'fuel_admin', unbalanced: 5 }),
  executive: () => ({ kind: 'executive', totals: { contract: 4321.09 } }),
  timesheet: () => ({ kind: 'personal', byStatus: { draft: { entries: 1, hours: 8 }, submitted: { entries: 3, hours: 24 } } }),
  fuel: () => ({ kind: 'own_fuel', byStatus: { draft: 2, approved: 4 } }),
  driver: () => ({ kind: 'own_driver', assignments: capList([{ date: TODAY }, { date: TODAY }, { date: '2026-12-17' }]) }),
  safety: () => ({ kind: 'own_safety', outstanding: 1 }),
  quarry_sales: () => ({ kind: 'own_quarry_sales', byStatus: { draft: 3 } }),
};
const realBuildDigest = digests.buildDigest;
digests.buildDigest = async (c, division, opts) => {
  digestCalls.push({ division, opts: JSON.parse(JSON.stringify(opts || {})), authz: c.authz });
  if (division !== 'timesheet' && !passedFor(division, c.authz)) gateBreaks.push(`buildDigest(${division})`);
  if (digestHook) { const r = await digestHook(division, opts, c); if (r !== undefined) return r; }
  return DIGESTS[division] ? DIGESTS[division]() : { error: true };
};
const historyCalls = [];
let historyHook = null;
const realJobHistory = digests.jobHistory;
digests.jobHistory = async (c, division, opts) => {
  historyCalls.push({ division, opts });
  if (!passedFor(division, c.authz)) gateBreaks.push(`jobHistory(${division})`);
  if (historyHook) return historyHook(division, opts, c);
  return { kind: 'job_history', division, enough: true,
    rows: capList([
      { job: 'Sample Field Job A', partialWindow: false, change: { projectedProfit: -2500 } },
      { job: 'Sample Field Job B', partialWindow: false, change: { projectedProfit: 0 } },
      { job: 'Sample Field Job C', partialWindow: true, change: { projectedProfit: 900 } },
      { job: 'Sample Field Job D', partialWindow: false, change: { projectedProfit: 40 } },
    ]) };
};
// The named builders: never called by the briefing, which goes through buildDigest.
const builderCalls = [];
for (const k of ['schedulerDigest', 'executiveDigest', 'fuelAdminDigest', 'fuelOwnDigest', 'driverOwnDigest', 'quarryDigest',
  'personalDigest', 'jobDigest', 'payrollDigest', 'truckingDigest', 'dustDigest', 'icDigest', 'safetyOwnDigest',
  'quarrySalesOwnDigest', 'purchaseOrders']) {
  if (typeof digests[k] !== 'function') continue;
  const real = digests[k];
  digests[k] = (...a) => { builderCalls.push(k); return real(...a); };
  digests[k].real = real;
}
// The Mathis page's own lists.
let sharedN = 2, taggedN = 1;
share.sharingHere = () => true;
share.sharedCount = async () => sharedN;
tags.taggedCount = async () => taggedN;
const realHasLibrary = library.hasLibrary;

function tokenFor(over = {}) {
  return jwt.sign(Object.assign({
    userId: 7, username: 'testuser7', companyCode: COMPANY,
    role: 'level1', divisionRoles: { turf: 'level3' }, isPlatformAdmin: false,
  }, over), process.env.JWT_SECRET);
}
function mkRes() {
  const res = { statusCode: null, body: null, headers: {} };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = () => res;
  return res;
}
const realError = console.error;
const logged = [];
async function call({ method = 'GET', query = {}, db = {}, token } = {}) {
  dbOpts = db;
  const req = { method, headers: { authorization: `Bearer ${token || tokenFor()}` }, query };
  const res = mkRes();
  console.error = (...a) => { logged.push(a.join(' ')); };
  try { await handler(req, res); } finally { console.error = realError; }
  return res;
}
const clearAll = () => { B.engineCache.clear(); B.digestCache.clear(); };
/** A fresh briefing for a login with these division roles. */
async function brief(divisionRoles, opts = {}) {
  if (!opts.keep) clearAll();
  runs = []; loads = []; digestCalls.length = 0; historyCalls.length = 0;
  const query = Object.assign({ briefing: '1' }, opts.query || {});
  return call({ query, db: Object.assign({ divisionRoles }, opts.db || {}), token: opts.token });
}
const section = (res, d) => ((res.body && res.body.briefing && res.body.briefing.sections) || []).find(s => s.division === d);
const keysOf = s => (s ? s.lines.map(l => l.key) : []);
const ownKeys = res => ((res.body && res.body.briefing && res.body.briefing.own.lines) || []).map(l => l.key);
const line = (s, k) => (s ? s.lines.find(l => l.key === k) : undefined);
const moneyIn = body => MONEY.filter(m => JSON.stringify(body).includes(m));
const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x));

(async () => {

// ── 1. The route ──────────────────────────────────────────────────────────
console.log('\n══════════ the route ══════════');
{
  const res = await brief({ turf: 'level1' });
  assert('GET ?briefing=1 answers 200 with a briefing field', res.statusCode === 200 && res.body && typeof res.body.briefing === 'object',
    `${res.statusCode} ${JSON.stringify(res.body).slice(0, 200)}`);
  assert('  marked private, no-store', res.headers['Cache-Control'] === 'private, no-store', JSON.stringify(res.headers));
  assert('  and names the office day and the previous weekday', res.body.briefing.today === TODAY && res.body.briefing.prev === PREV
    && res.body.briefing.prevLabel === 'Tue Dec 15', JSON.stringify(res.body.briefing).slice(0, 300));
  assert('  with an as-of time', typeof res.body.briefing.asOf === 'string' && !Number.isNaN(Date.parse(res.body.briefing.asOf)));
  for (const method of ['POST', 'DELETE', 'PUT', 'PATCH']) {
    const r = await call({ method, query: { briefing: '1' }, db: { divisionRoles: { turf: 'level1' } } });
    assert(`${method} ?briefing=1 is 405`, r.statusCode === 405, String(r.statusCode));
  }
  assert('no model is ever called', modelCalled === 0);
}

// ── 2. Job divisions, per level ───────────────────────────────────────────
console.log('\n══════════ job divisions, per level ══════════');
{
  const l1 = await brief({ turf: 'level1' });
  const t1 = section(l1, 'turf');
  assert('Turf L1: dailies, deadlines, schedule tasks, POs, truck tickets, procurement — and nothing else',
    sameSet(keysOf(t1), ['noDaily', 'deadlines', 'tasksLate', 'posAwaiting', 'ticketsPending', 'procurementDue']), JSON.stringify(keysOf(t1)));
  assert('  "No daily entry for Tue Dec 15 on 1 of 2 jobs in progress" (named day, never "missing")',
    line(t1, 'noDaily') && line(t1, 'noDaily').text === 'No daily entry for Tue Dec 15 on 1 of 2 jobs in progress'
      && !/missing/i.test(JSON.stringify(l1.body)), JSON.stringify(line(t1, 'noDaily')));
  assert('  the counts are right (deadlines 2, tasks 1, POs 1, tickets 2, procurement 1)',
    /: 2$/.test(line(t1, 'deadlines').text) && /: 1$/.test(line(t1, 'tasksLate').text) && /: 1$/.test(line(t1, 'posAwaiting').text)
      && /: 2$/.test(line(t1, 'ticketsPending').text) && /: 1$/.test(line(t1, 'procurementDue').text),
    JSON.stringify(t1.lines.map(l => l.text)));
  assert('  every line carries an Ask prompt', t1.lines.every(l => typeof l.ask === 'string' && l.ask.length > 10));
  assert('  no dollar sign and no money value anywhere in the reply', !JSON.stringify(l1.body).includes('$') && !moneyIn(l1.body).length,
    moneyIn(l1.body).join(','));
  assert('  no engine call touched a money field or Plan / Day', runs.every(r => !/total_cost|bid_budget|projected|contract|planned_rate|rate"|total"/.test(JSON.stringify(r.input))),
    JSON.stringify(runs.map(r => r.input)).slice(0, 400));
  assert('  nothing named unreadable (a line this level cannot read is left out, not named)', t1.unreadable.length === 0, JSON.stringify(t1.unreadable));
  assert('  and no history read below level 3', historyCalls.length === 0);

  const l2 = await brief({ turf: 'level2' });
  const t2 = section(l2, 'turf');
  assert('Turf L2: L1\'s lines plus cost codes below bid Plan / Day (the cost-free Bid Items view)',
    sameSet(keysOf(t2), ['noDaily', 'deadlines', 'tasksLate', 'posAwaiting', 'ticketsPending', 'procurementDue', 'behindBid']), JSON.stringify(keysOf(t2)));
  assert('  "Cost codes below bid Plan / Day over 14 days: 1 on 1 job"', line(t2, 'behindBid') && line(t2, 'behindBid').text === 'Cost codes below bid Plan / Day over 14 days: 1 on 1 job',
    JSON.stringify(line(t2, 'behindBid')));
  assert('  still no money', !JSON.stringify(l2.body).includes('$') && !moneyIn(l2.body).length);

  const l3 = await brief({ turf: 'level3' });
  const t3 = section(l3, 'turf');
  assert('Turf L3: plus board posts, over budget, cost booked and profit moved',
    sameSet(keysOf(t3), ['noDaily', 'deadlines', 'tasksLate', 'posAwaiting', 'ticketsPending', 'procurementDue', 'behindBid',
      'boardPosts', 'overBudget', 'costBooked', 'profitMoved']), JSON.stringify(keysOf(t3)));
  assert('  "Cost booked Tue Dec 15: $18,000" (the previous weekday only, not today)', line(t3, 'costBooked') && line(t3, 'costBooked').text === 'Cost booked Tue Dec 15: $18,000',
    JSON.stringify(line(t3, 'costBooked')));
  assert('  over budget counts 1 job', line(t3, 'overBudget') && line(t3, 'overBudget').text === 'Jobs trending over budget: 1');
  assert('  profit moved overnight on 2 jobs (a part window and no change are not counted)',
    line(t3, 'profitMoved') && line(t3, 'profitMoved').text === 'Projected profit moved overnight on 2 jobs', JSON.stringify(line(t3, 'profitMoved')));
  assert('  the history read for one day, after resolveDivision', historyCalls.length === 1 && historyCalls[0].opts.days === 1 && !gateBreaks.length);
  assert('  buildFinancials at most once for the division (one jobs load)', loads.filter(l => l.key === 'jobs').length === 1,
    JSON.stringify(loads.filter(l => l.key === 'jobs')));
  assert('  no other money value in the reply', !moneyIn(l3.body).length, moneyIn(l3.body).join(','));

  const ls = await brief({ turf: 'sales' });
  const ts = section(ls, 'turf');
  assert('Turf sales: active jobs, deadlines, tasks, POs, truck tickets (counts) — no dailies, procurement or pace',
    sameSet(keysOf(ts), ['activeJobs', 'deadlines', 'tasksLate', 'posAwaiting', 'ticketsPending']), JSON.stringify(keysOf(ts)));
  assert('  active jobs 3', line(ts, 'activeJobs') && line(ts, 'activeJobs').text === 'Active jobs: 3');
  assert('  no money, and no rate or total read', !JSON.stringify(ls.body).includes('$') && !moneyIn(ls.body).length
    && runs.every(r => !/"(rate|total|total_cost|projected_final_cost|bid_budget)"/.test(JSON.stringify(r.input))));

  const p1 = await brief({ paving: 'level1' });
  assert('Paving L1: dailies, deadlines, POs, truck tickets only (no procurement, no Plan / Day, no board)',
    sameSet(keysOf(section(p1, 'paving')), ['noDaily', 'deadlines', 'posAwaiting', 'ticketsPending']), JSON.stringify(keysOf(section(p1, 'paving'))));
  const p2 = await brief({ paving: 'level2' });
  assert('Paving L2: adds Home board posts not marked done',
    sameSet(keysOf(section(p2, 'paving')), ['noDaily', 'deadlines', 'posAwaiting', 'ticketsPending', 'boardPosts']), JSON.stringify(keysOf(section(p2, 'paving'))));

  const ks = await brief({ kiewit: 'sales' });
  assert('a sales setting outside Turf and Paving is no access: no Kiewit section, nothing named',
    ks.statusCode === 200 && !section(ks, 'kiewit') && !/kiewit|pinetree/i.test(JSON.stringify(ks.body)), JSON.stringify(ks.body).slice(0, 300));

  const two = await brief({ turf: 'level1', paving: 'level3' });
  assert('two divisions at two levels: each at its own (Turf no money, Paving its L3 lines)',
    !line(section(two, 'turf'), 'costBooked') && !line(section(two, 'turf'), 'overBudget') && line(section(two, 'paving'), 'overBudget'),
    JSON.stringify((two.body.briefing.sections || []).map(s => [s.division, keysOf(s)])));
  assert('  a shared read only asks for the divisions whose fields this login reads (board posts: Paving, not Turf L1)',
    line(section(two, 'paving'), 'boardPosts') && !line(section(two, 'turf'), 'boardPosts')
      && runs.filter(r => r.input.dataset === 'company_board').every(r => JSON.stringify(r.input.filters[0].value) === '["paving"]'),
    JSON.stringify(runs.filter(r => r.input.dataset === 'company_board').map(r => r.input.filters)));
  assert('  and nothing named unreadable', two.body.briefing.sections.every(s => !s.unreadable.length));
}

// ── 3. Departments ────────────────────────────────────────────────────────
console.log('\n══════════ departments ══════════');
{
  const res = await brief({ payroll: 'level3', scheduler: 'level2', trucking: 'level2', dust: 'level2', fuel_admin: 'level2',
    quarry: 'level1', purchase_orders: 'level2', intercompany: 'level3', safety: 'level3', executive: 'level3' });
  const k = d => keysOf(section(res, d));
  assert('Payroll approver: hours and days off awaiting approval', sameSet(k('payroll'), ['pendingHours', 'pendingOff']), JSON.stringify(k('payroll')));
  assert('  hours, never rates or dollars', line(section(res, 'payroll'), 'pendingHours').text === 'Hours awaiting approval this pay period: 184.3 h'
    && line(section(res, 'payroll'), 'pendingOff').text === '2 days off awaiting approval this pay period', JSON.stringify(section(res, 'payroll')));
  assert('Scheduler: jobs crewed today, double-bookings, people off (approved, whole days, today)',
    sameSet(k('scheduler'), ['crewedToday', 'doubleBooked', 'offToday']) && line(section(res, 'scheduler'), 'offToday').text === 'People off today, approved: 1',
    JSON.stringify(section(res, 'scheduler')));
  assert('  the scheduler read for the office day', digestCalls.some(c => c.division === 'scheduler' && c.opts.today === TODAY),
    JSON.stringify(digestCalls.filter(c => c.division === 'scheduler')));
  assert('Trucking: hauls not invoiced and driver reports not submitted (14 days)',
    sameSet(k('trucking'), ['haulsUninvoiced', 'driverReports']) && /: 1$/.test(line(section(res, 'trucking'), 'driverReports').text), JSON.stringify(section(res, 'trucking')));
  assert('Dust: invoices to send and overdue (counts)', sameSet(k('dust'), ['dustToSend', 'dustOverdue']));
  assert('Fuel Admin: fill-ups not balanced', sameSet(k('fuel_admin'), ['fillsUnbalanced']));
  assert('Quarry: loads and tons sold the previous weekday', sameSet(k('quarry'), ['loadsPrev'])
    && line(section(res, 'quarry'), 'loadsPrev').text === 'Loads sold Tue Dec 15: 2 (40 tons)', JSON.stringify(section(res, 'quarry')));
  assert('Purchasing: POs awaiting delivery, deliveries logged the previous weekday', sameSet(k('purchase_orders'), ['posAwaiting', 'deliveriesPrev']),
    JSON.stringify(section(res, 'purchase_orders')));
  assert('Intercompany L3: not invoiced and aged (counts)', sameSet(k('intercompany'), ['icNotInvoiced', 'icAged']));
  assert('Safety L3: documents with signatures outstanding', sameSet(k('safety'), ['signaturesOutstanding'])
    && /: 1$/.test(line(section(res, 'safety'), 'signaturesOutstanding').text), JSON.stringify(section(res, 'safety')));
  assert('Executive: no line at all, and its digest never read', !section(res, 'executive') && !digestCalls.some(c => c.division === 'executive'));
  assert('no dollar sign and no money value in any department line', !JSON.stringify(res.body).includes('$') && !moneyIn(res.body).length, moneyIn(res.body).join(','));
  assert('every digest read went through resolveDivision first, and no builder was called directly', !gateBreaks.length && !builderCalls.length,
    `${gateBreaks.join(',')} ${builderCalls.join(',')}`);

  const held = await brief({ dust: 'level2' }, {});
  digestHook = d => (d === 'dust' ? { kind: 'dust', heldForIntercompany: true, invoices: { needsSent: null, overdue: null } } : undefined);
  const heldRes = await brief({ dust: 'level2' });
  digestHook = null;
  assert('Dust held for Intercompany: left out, not named', held.statusCode === 200 && !section(heldRes, 'dust'), JSON.stringify(heldRes.body.briefing));
}

// ── 4. T23: the chat's gate on every digest line ──────────────────────────
console.log('\n══════════ T23: the chat\'s gate on every digest line ══════════');
{
  gateBreaks.length = 0;
  const coder = await brief({ payroll: 'level2' });
  assert('a payroll coder gets no payroll line, and payroll is never read', !section(coder, 'payroll')
    && !digestCalls.some(c => c.division === 'payroll') && !/payroll/i.test(JSON.stringify(coder.body.briefing.sections)),
    JSON.stringify(coder.body.briefing));
  assert('  their own timesheet line still shows', ownKeys(coder).includes('timesheetDrafts'), JSON.stringify(ownKeys(coder)));

  const removed = await brief({ turf: 'level1' }, { token: tokenFor({ divisionRoles: { turf: 'level1', scheduler: 'level2' } }) });
  assert('a login whose Scheduler grant was removed (still in the old token) gets no Scheduler line',
    !section(removed, 'scheduler') && !digestCalls.some(c => c.division === 'scheduler'), JSON.stringify(removed.body.briefing.sections.map(s => s.division)));
  const asked = await brief({ turf: 'level1' }, { token: tokenFor({ divisionRoles: { turf: 'level1', scheduler: 'level2' } }), query: { division: 'scheduler' } });
  assert('  nor when it asks for the Scheduler by name: an empty card that names nothing',
    asked.statusCode === 200 && !asked.body.briefing.sections.length && asked.body.briefing.division === null
      && !/scheduler/i.test(JSON.stringify(asked.body)), JSON.stringify(asked.body));

  for (const lv of ['level1', 'level2']) {
    const ic = await brief({ intercompany: lv });
    assert(`Intercompany ${lv}: no Intercompany line, no money, and its digest never read`,
      !section(ic, 'intercompany') && !moneyIn(ic.body).length && !digestCalls.some(c => c.division === 'intercompany'),
      JSON.stringify(ic.body.briefing));
  }
  const exec = await brief({ executive: 'level3' });
  assert('an Executive-only holder gets personal lines only', exec.statusCode === 200 && !exec.body.briefing.sections.length
    && ownKeys(exec).includes('timesheetDrafts') && !digestCalls.some(c => c.division === 'executive'), JSON.stringify(exec.body.briefing));
  assert('no builder was called without resolveDivision passing first (watcher)', !gateBreaks.length, gateBreaks.join(','));

  // The watcher itself: a call with no resolveDivision before it is caught.
  const before = gateBreaks.length;
  await digests.buildDigest({ authz: { userId: 999 } }, 'payroll', {});
  assert('  (the watcher catches a builder called without the gate)', gateBreaks.length === before + 1);
  gateBreaks.length = before;
}

// ── 5. Personal lines and field-only logins ───────────────────────────────
console.log('\n══════════ personal lines ══════════');
{
  const fo = await brief({ timesheet: 'level1', fuel: 'level1', driver: 'level1', quarry_sales: 'level1', safety: 'level1' });
  assert('a field login: own lines only (drafts, hauls today, documents to sign), no division section',
    fo.statusCode === 200 && !fo.body.briefing.sections.length
      && ['timesheetDrafts', 'fuelDrafts', 'haulsToday', 'safetyToSign', 'loadDrafts'].every(k => ownKeys(fo).includes(k)),
    JSON.stringify(fo.body.briefing));
  assert('  with no engine read at all', runs.length === 0, String(runs.length));
  const own = k => fo.body.briefing.own.lines.find(l => l.key === k);
  assert('  "1 timesheet draft not sent", "2 fill-ups still in draft", "2 hauls on the board for you today"',
    own('timesheetDrafts').text === '1 timesheet draft not sent' && own('fuelDrafts').text === '2 fill-ups still in draft'
      && own('haulsToday').text === '2 hauls on the board for you today', JSON.stringify(fo.body.briefing.own.lines));
  assert('  every personal read through get_my_records\' gate', !gateBreaks.length);
  assert('  the Mathis page adds shared and tagged counts, with no Ask (nothing to ask)',
    own('sharedNew') && own('sharedNew').text === '2 conversations newly shared with you' && !own('sharedNew').ask,
    JSON.stringify(fo.body.briefing.own.lines));

  const win = await brief({ turf: 'level1' }, { query: { division: 'turf' } });
  assert('the window (one division): that division and own lines, no shared or tagged count',
    win.body.briefing.division === 'turf' && win.body.briefing.sections.length === 1
      && !ownKeys(win).includes('sharedNew') && !ownKeys(win).includes('taggedNew'), JSON.stringify(win.body.briefing));

  const noFuel = await brief({ turf: 'level1' });
  assert('an area the login does not hold is never read (fuel, driver, sales)', !digestCalls.some(c => ['fuel', 'driver', 'quarry_sales'].includes(c.division)),
    JSON.stringify(digestCalls.map(c => c.division)));
  assert('  and no division-wide personal read: timesheet only', sameSet(digestCalls.map(c => c.division), ['timesheet']), JSON.stringify(digestCalls.map(c => c.division)));
  void noFuel;

  digestHook = d => (d === 'driver' ? { kind: 'own_driver', unlinked: true, assignments: capList([]) } : undefined);
  const unl = await brief({ driver: 'level1' });
  digestHook = null;
  assert('a login not linked to a driver: no hauls line and nothing unreadable', !ownKeys(unl).includes('haulsToday')
    && !unl.body.briefing.own.unreadable.length, JSON.stringify(unl.body.briefing.own));

  sharedN = 0; taggedN = 0;
  digestHook = d => (d === 'timesheet' ? { kind: 'personal', byStatus: {} } : undefined);
  const none = await brief({ executive: 'level3' });
  digestHook = null; sharedN = 2; taggedN = 1;
  assert('nothing at all: an empty briefing (the card says "Nothing waiting on you this morning.")', none.body.briefing.empty === true,
    JSON.stringify(none.body.briefing));
}

// ── 6. Unknown is not zero ────────────────────────────────────────────────
console.log('\n══════════ unknown is not zero ══════════');
{
  runHook = (c, input, real) => (input.dataset === 'daily_entries' ? Promise.reject(new Error('read failed')) : real(c, input));
  const res = await brief({ turf: 'level2' });
  runHook = null;
  const t = section(res, 'turf');
  assert('a failed daily read: no dailies or pace line, each named under unreadable',
    !line(t, 'noDaily') && !line(t, 'behindBid') && t.unreadable.includes('daily entries for Tue Dec 15') && t.unreadable.includes('production against the bid'),
    JSON.stringify(t));
  assert('  never drawn as 0', !t.lines.some(l => /: 0$|^0 | 0 of /.test(l.text)), JSON.stringify(t.lines));
  assert('  the other lines still show', line(t, 'deadlines') && line(t, 'posAwaiting'));
  assert('  and the part with a failure is not kept', B.engineCache.size === 0, String(B.engineCache.size));
  runs = [];
  await brief({ turf: 'level2' }, { keep: true });
  assert('  so the next ask reads again', runs.some(r => r.input.dataset === 'daily_entries'));

  digestHook = d => (d === 'payroll' ? { error: true } : d === 'timesheet' ? Promise.reject(new Error('down')) : undefined);
  const pr = await brief({ payroll: 'level3' });
  digestHook = null;
  assert('a payroll digest that failed: named, not 0', section(pr, 'payroll') && !section(pr, 'payroll').lines.length
    && section(pr, 'payroll').unreadable.includes('timesheets awaiting approval'), JSON.stringify(section(pr, 'payroll')));
  assert('  a personal read that threw: named', pr.body.briefing.own.unreadable.includes('your timesheet entries'), JSON.stringify(pr.body.briefing.own));
  assert('  and the digest part is not kept', B.digestCache.size === 0);

  digestHook = d => (d === 'scheduler' ? { kind: 'scheduler', bookedToday: null, conflicts: null, timeOff: null } : undefined);
  const sc = await brief({ scheduler: 'level2' });
  digestHook = null;
  assert('a scheduler board unread: each figure named, none 0', section(sc, 'scheduler') && !section(sc, 'scheduler').lines.length
    && sameSet(section(sc, 'scheduler').unreadable, ['jobs crewed today', 'double-bookings', 'time off today']), JSON.stringify(section(sc, 'scheduler')));

  historyHook = () => null;
  const hf = await brief({ turf: 'level3' });
  historyHook = null;
  assert('a history read that failed: named, not 0', section(hf, 'turf').unreadable.includes('projected profit since yesterday'));

  // A truncated jobs list is not the list.
  runHook = (c, input, real) => real(c, input).then(out => {
    if (input.dataset === 'jobs' && out && out.digest) out.digest.truncated = true;
    return out;
  });
  const tr = await brief({ turf: 'level3' });
  runHook = null;
  assert('a jobs list cut at its ceiling: dailies and over budget named, not counted',
    !line(section(tr, 'turf'), 'noDaily') && !line(section(tr, 'turf'), 'overBudget')
      && section(tr, 'turf').unreadable.includes('jobs over budget'), JSON.stringify(section(tr, 'turf')));
}

// ── 7. Bounds ─────────────────────────────────────────────────────────────
console.log('\n══════════ bounds ══════════');
{
  const all = { turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3', purchase_orders: 'level3', trucking: 'level3',
    quarry: 'level3', safety: 'level3', payroll: 'level3', scheduler: 'level3' };
  const res = await brief(all);
  assert(`the Mathis page: at most 40 engine calls (${runs.length})`, runs.length <= 40, String(runs.length));
  assert('  buildFinancials at most once per division (one jobs load each)',
    ['turf', 'paving', 'kiewit', 'mansio'].every(d => loads.filter(l => l.key === 'jobs' && (l.divisions || []).includes(d)).length <= 1),
    JSON.stringify(loads.filter(l => l.key === 'jobs')));
  assert('  every held division drawn', ['turf', 'paving', 'kiewit', 'purchase_orders', 'trucking', 'quarry', 'safety', 'payroll', 'scheduler']
    .every(d => section(res, d)), JSON.stringify(res.body.briefing.sections.map(s => s.division)));
  assert('  and nothing named unreadable for want of calls (the simple counts are one read per line for every job division)',
    res.body.briefing.sections.every(s => !s.unreadable.length), JSON.stringify(res.body.briefing.sections.map(s => [s.division, s.unreadable])));
  assert('  one deadlines read for all four job divisions', runs.filter(r => r.input.dataset === 'deadlines').length === 1
    && JSON.stringify(runs.find(r => r.input.dataset === 'deadlines').input.filters[0]) === JSON.stringify({ field: 'division', op: 'in', value: ['turf', 'paving', 'kiewit', 'mansio'] }),
    JSON.stringify(runs.filter(r => r.input.dataset === 'deadlines').map(r => r.input.filters)));

  const one = await brief(all, { query: { division: 'turf' } });
  const paceOf = list => list.filter(r => r.input.dataset === 'bid_lines' || (r.input.metrics || []).some(m => m.fn === 'per_day'));
  assert(`the window (one division): at most 12 engine calls for the lines and 6 for Plan / Day (${runs.length - paceOf(runs).length} + ${paceOf(runs).length})`,
    runs.length - paceOf(runs).length <= 12 && paceOf(runs).length <= 6 && section(one, 'turf'), String(runs.length));
  assert('  and only that division read', runs.every(r => !JSON.stringify(r.input.filters || []).match(/"(paving|kiewit|mansio)"/)));

  const saveMax = B.BRIEF.ONE.MAX_CALLS, savePace = B.BRIEF.ONE.PACE_CALLS;
  B.BRIEF.ONE.MAX_CALLS = 3; B.BRIEF.ONE.PACE_CALLS = 0;
  const capped = await brief({ turf: 'level3' }, { query: { division: 'turf' } });
  B.BRIEF.ONE.MAX_CALLS = saveMax; B.BRIEF.ONE.PACE_CALLS = savePace;
  assert('past the call cap: the rest named unreadable, never 0', runs.length <= 3 && section(capped, 'turf').unreadable.length > 0
    && !section(capped, 'turf').lines.some(l => /: 0$/.test(l.text)), `${runs.length} ${JSON.stringify(section(capped, 'turf'))}`);

  const saveDl = B.BRIEF.ONE.DEADLINE_MS, saveDg = B.BRIEF.DIGEST_MS;
  B.BRIEF.ONE.DEADLINE_MS = 250; B.BRIEF.DIGEST_MS = 250;
  runHook = () => new Promise(() => {});
  digestHook = () => new Promise(() => {});
  historyHook = () => new Promise(() => {});
  const t0 = Date.now();
  const slow = await brief({ turf: 'level3' }, { query: { division: 'turf' } });
  const took = Date.now() - t0;
  runHook = null; digestHook = null; historyHook = null;
  B.BRIEF.ONE.DEADLINE_MS = saveDl; B.BRIEF.DIGEST_MS = saveDg;
  assert(`reads that never answer: the card answers on time (${took} ms) with every line named unreadable`,
    slow.statusCode === 200 && took < 3000 && !section(slow, 'turf').lines.length && section(slow, 'turf').unreadable.length >= 3
      && slow.body.briefing.own.unreadable.includes('your timesheet entries'), `${took} ${JSON.stringify(slow.body.briefing)}`);
  assert('  and nothing of it kept', B.engineCache.size === 0 && B.digestCache.size === 0);
}

// ── 8. The office's day ───────────────────────────────────────────────────
console.log('\n══════════ the office\'s day ══════════');
{
  NOW = Date.parse('2026-12-14T15:00:00Z');   // Monday 14 December
  const mon = await brief({ turf: 'level3' });
  NOW = WED;
  const b = mon.body.briefing;
  assert('Monday reads Friday: prev is Fri Dec 11', b.prev === '2026-12-11' && b.prevLabel === 'Fri Dec 11', JSON.stringify(b).slice(0, 200));
  assert('  the daily entries read ends on Friday', runs.some(r => r.input.dataset === 'daily_entries' && r.input.date_to === '2026-12-11'),
    JSON.stringify(runs.filter(r => r.input.dataset === 'daily_entries').map(r => [r.input.date_from, r.input.date_to])));
  assert('  the dailies line names Friday', section(mon, 'turf') && /Fri Dec 11/.test(line(section(mon, 'turf'), 'noDaily').text),
    JSON.stringify(section(mon, 'turf')));

  NOW = Date.parse('2026-12-17T04:30:00Z');   // 23:30 Eastern on Wednesday 16th; Thursday in UTC
  const late = await brief({ turf: 'level1', scheduler: 'level2' });
  NOW = WED;
  assert('23:30 Eastern: still the 16th (not the UTC 17th), previous weekday the 15th',
    late.body.briefing.today === TODAY && late.body.briefing.prev === PREV, JSON.stringify(late.body.briefing).slice(0, 200));
  assert('  the scheduler asked for the office day', digestCalls.some(c => c.division === 'scheduler' && c.opts.today === TODAY),
    JSON.stringify(digestCalls.filter(c => c.division === 'scheduler').map(c => c.opts)));
  assert('  deadlines from the office day', runs.some(r => r.input.dataset === 'deadlines' && r.input.date_from === TODAY && r.input.date_to === '2026-12-22'),
    JSON.stringify(runs.filter(r => r.input.dataset === 'deadlines').map(r => r.input)));

  assert('dayLabel: Fri Dec 26 for 2025-12-26', B.dayLabel('2025-12-26') === 'Fri Dec 26');
  const sat = B.daysAt(Date.parse('2026-12-19T15:00:00Z'));
  const sun = B.daysAt(Date.parse('2026-12-20T15:00:00Z'));
  assert('Saturday and Sunday read Friday too', sat.prev === '2026-12-18' && sun.prev === '2026-12-18', `${sat.prev} ${sun.prev}`);

  // The job pages' holidays are no working day (api/lib/work-calendar.js, the
  // Schedule tab's list): Monday 28 December 2026 reads Thursday the 24th,
  // Christmas being on the Friday. Both cards: the Mathis page's (every
  // division) and the floating window's (division=turf).
  NOW = Date.parse('2026-12-28T15:00:00Z');   // Monday 28 December, 10:00 Eastern
  const xmasPage = await brief({ turf: 'level3' });
  const xmasWin = await brief({ turf: 'level3' }, { query: { division: 'turf' } });
  NOW = WED;
  for (const [what, r] of [['the Mathis page', xmasPage], ['the floating window (division=turf)', xmasWin]]) {
    const xb = r.body && r.body.briefing;
    const nd = line(section(r, 'turf'), 'noDaily');
    assert(`Monday 2026-12-28, ${what}: the previous working day is Thu Dec 24 (Christmas, Fri Dec 25, passed over)`,
      xb && xb.today === '2026-12-28' && xb.prev === '2026-12-24' && xb.prevLabel === 'Thu Dec 24', JSON.stringify(xb).slice(0, 200));
    assert('  its dailies line names Thu Dec 24, never Fri Dec 25', nd && /^No daily entry for Thu Dec 24 on /.test(nd.text) && !/Dec 25/.test(JSON.stringify(r.body)),
      JSON.stringify(nd));
  }
  assert('  the daily entries read ends on Thursday the 24th', runs.some(r => r.input.dataset === 'daily_entries' && r.input.date_to === '2026-12-24'),
    JSON.stringify(runs.filter(r => r.input.dataset === 'daily_entries').map(r => [r.input.date_from, r.input.date_to])));
  const xmasLate = B.daysAt(Date.parse('2026-12-29T04:30:00Z'));   // 23:30 Eastern, still Monday
  assert('  23:30 Eastern that Monday (Tuesday in UTC): still Thu Dec 24', xmasLate.today === '2026-12-28' && xmasLate.prev === '2026-12-24', JSON.stringify(xmasLate));

  // A Tuesday after a Monday holiday reads the Friday before it.
  NOW = Date.parse('2027-01-19T15:00:00Z');   // Tuesday after Martin Luther King Jr. Day
  const mlkPage = await brief({ turf: 'level3' });
  const mlkWin = await brief({ turf: 'level3' }, { query: { division: 'turf' } });
  NOW = WED;
  for (const [what, r] of [['the Mathis page', mlkPage], ['the floating window', mlkWin]]) {
    const xb = r.body && r.body.briefing;
    const nd = line(section(r, 'turf'), 'noDaily');
    assert(`Tuesday 2027-01-19 (after Monday's holiday), ${what}: the previous working day is Fri Jan 15`,
      xb && xb.prev === '2027-01-15' && xb.prevLabel === 'Fri Jan 15' && nd && /^No daily entry for Fri Jan 15 on /.test(nd.text), JSON.stringify([xb && xb.prev, nd]));
  }
  const labor = B.daysAt(Date.parse('2026-09-08T15:00:00Z'));
  assert('Tuesday after Labor Day 2026 reads Fri Sep 4', labor.prev === '2026-09-04' && labor.prevLabel === 'Fri Sep 4', JSON.stringify(labor));
  const plain = B.daysAt(Date.parse('2026-12-22T15:00:00Z'));
  assert('an ordinary Tuesday reads the Monday', plain.prev === '2026-12-21', JSON.stringify(plain));

  // The digests themselves, the office's day (stopped clock): the driver's own
  // hauls and the scheduler's default.
  const RealDate = global.Date;
  const stoppedAt = iso => {
    const FIXED = RealDate.parse(iso);
    return class extends RealDate {
      constructor(...a) { if (a.length) super(...a); else super(FIXED); }
      static now() { return FIXED; }
    };
  };
  const driverSched = require(root('api/driver/schedule.js'));
  const realResolveDriver = driverSched.resolveDriver, realAssignments = driverSched.assignmentsFor;
  let asked = null;
  driverSched.resolveDriver = async () => 'Test Driver One';
  driverSched.assignmentsFor = async (sql, co, driver, from, to) => { asked = { from, to }; return { [from]: [{ job: 'Sample Field Job A' }] }; };
  global.Date = stoppedAt('2026-12-17T04:30:00Z');
  let own;
  try { own = await digests.driverOwnDigest.real({ sql: makeSql(), companyCode: COMPANY, authz: { username: 'testdriver' } }); }
  finally { global.Date = RealDate; driverSched.resolveDriver = realResolveDriver; driverSched.assignmentsFor = realAssignments; }
  assert('driverOwnDigest at 23:30 Eastern asks for the office day and 14 days on (not the UTC day)',
    asked && asked.from === TODAY && asked.to === '2026-12-30', JSON.stringify(asked));
  assert('  and its hauls are dated that day', own && own.assignments && own.assignments.rows[0] && own.assignments.rows[0].date === TODAY,
    JSON.stringify(own && own.assignments));

  const schedBoard = require(root('api/scheduler/board.js'));
  const realBuild = schedBoard.buildBoard;
  let boardDay = null;
  schedBoard.buildBoard = async (sql, co, todayStr) => { boardDay = todayStr; return { jobs: [], projectDivisions: [], unreadable: [], timeOff: [] }; };
  boardBlob = { assignments: {
    [TODAY]: [{ resource: 'Test Worker One', division: 'turf', jobId: 'j1' }, { resource: 'Test Worker Two', division: 'turf', jobId: 'j1' },
      { resource: 'Dozer 4', division: 'paving', jobId: 'j9' }, { resource: '', division: 'turf', jobId: 'j5' }],
    '2026-12-17': [{ resource: 'Test Worker One', division: 'turf', jobId: 'j2' }],
  } };
  const schedAuthz = mctx.authzFrom({ userId: 7, username: 'testuser7', companyCode: COMPANY, role: 'level1', isPlatformAdmin: false,
    divisionRoles: { scheduler: 'level2' }, allowedDivisions: ['scheduler'] });
  global.Date = stoppedAt('2026-12-17T04:30:00Z');
  let sd;
  try { sd = await digests.schedulerDigest.real({ sql: makeSql(), companyCode: COMPANY, authz: schedAuthz, division: null }); }
  finally { global.Date = RealDate; }
  assert('schedulerDigest with no today given: the office day at 23:30 Eastern', boardDay === TODAY, String(boardDay));
  assert('  bookedToday counts distinct jobs with someone placed today (2)', sd && sd.bookedToday === 2, JSON.stringify(sd && { b: sd.bookedToday, e: sd.error }));
  boardDay = null;
  const sd2 = await digests.schedulerDigest.real({ sql: makeSql(), companyCode: COMPANY, authz: schedAuthz, division: null }, { today: '2026-12-17' });
  assert('  a given today is used as given (one job on the 17th)', boardDay === '2026-12-17' && sd2.bookedToday === 1, `${boardDay} ${sd2.bookedToday}`);
  boardBlob = 'not a board';
  const sd3 = await digests.schedulerDigest.real({ sql: makeSql(), companyCode: COMPANY, authz: schedAuthz, division: null }, { today: TODAY });
  assert('  a saved board of the wrong shape: bookedToday null (unknown, never 0)', sd3.bookedToday === null, String(sd3.bookedToday));
  boardBlob = null;
  const sd4 = await digests.schedulerDigest.real({ sql: makeSql(), companyCode: COMPANY, authz: schedAuthz, division: null }, { today: TODAY });
  assert('  nothing saved yet: 0', sd4.bookedToday === 0, String(sd4.bookedToday));
  assert('  and its limits say so', digests.SCHEDULER_LIMITS.some(l => /^bookedToday counts/.test(l)));
  boardDay = null;
  await realBuildDigest({ sql: makeSql(), companyCode: COMPANY, authz: schedAuthz, division: null }, 'scheduler', { today: '2026-12-17' });
  assert('  the real buildDigest hands the briefing\'s today to the scheduler', boardDay === '2026-12-17', String(boardDay));
  schedBoard.buildBoard = realBuild;
}

// ── 9. The two caches ─────────────────────────────────────────────────────
console.log('\n══════════ the two caches ══════════');
{
  const same = { turf: 'level1' };
  await brief(same);
  const firstRuns = runs.length, firstDigests = digestCalls.length;
  runs = []; digestCalls.length = 0;
  const other = await call({ query: { briefing: '1' }, db: { divisionRoles: same }, token: tokenFor({ userId: 8, username: 'testuser8' }) });
  assert('a second user with exactly the same access shares the engine part (no engine read)', firstRuns > 0 && runs.length === 0 && section(other, 'turf'),
    `${firstRuns} ${runs.length}`);
  assert('  but never the digest part (its own rows read again)', firstDigests > 0 && digestCalls.length > 0 && digestCalls.every(c => String(c.authz.userId) === '8'),
    JSON.stringify(digestCalls.map(c => [c.division, c.authz.userId])));

  runs = []; digestCalls.length = 0;
  await call({ query: { briefing: '1' }, db: { divisionRoles: same } });
  assert('the same user again within 5 minutes: nothing read', runs.length === 0 && digestCalls.length === 0, `${runs.length} ${digestCalls.length}`);

  runs = []; digestCalls.length = 0;
  await call({ query: { briefing: '1' }, db: { divisionRoles: { turf: 'level2' } } });
  assert('after a level change: both parts read again (pulseKey and accessMark differ)', runs.length > 0 && digestCalls.length > 0);
  const a1 = mctx.authzFrom({ userId: 7, username: 'u', companyCode: COMPANY, role: 'level1', isPlatformAdmin: false, divisionRoles: { turf: 'level1' }, allowedDivisions: ['turf'] });
  const a2 = mctx.authzFrom({ userId: 7, username: 'u', companyCode: COMPANY, role: 'level1', isPlatformAdmin: false, divisionRoles: { turf: 'level1', fuel: 'level1' }, allowedDivisions: ['turf', 'fuel'] });
  const d = B.daysAt(NOW);
  const asked = { key: 'all' };
  assert('  a grant added with the engine key unchanged still changes the digest key (accessMark)',
    B.digestKey(a1, d, asked) !== B.digestKey(a2, d, asked), `${B.digestKey(a1, d, asked)} ${B.digestKey(a2, d, asked)}`);
  assert('  the digest key carries company, user, office day and access mark',
    B.digestKey(a1, d, asked) === JSON.stringify([COMPANY, '7', TODAY, share.accessMark(a1), 'all']));
  assert('  the engine key is the pulse\'s, plus the day it covers and what was asked',
    B.engineKey(a1, d, asked) === JSON.stringify([pulseLib.pulseKey(a1, TODAY), PREV, 'all']));

  runs = []; digestCalls.length = 0;
  await call({ query: { briefing: '1', division: 'turf' }, db: { divisionRoles: same } });
  assert('the window\'s one division is kept apart from the whole page\'s answer', runs.length > 0);

  // Refresh: fresh=1 reads again only once the kept part is a minute old.
  clearAll();
  await call({ query: { briefing: '1' }, db: { divisionRoles: same } });
  runs = []; digestCalls.length = 0;
  await call({ query: { briefing: '1', fresh: '1' }, db: { divisionRoles: same } });
  assert('Refresh within a minute: the kept answer', runs.length === 0 && digestCalls.length === 0);
  NOW = WED + 61 * 1000;
  await call({ query: { briefing: '1', fresh: '1' }, db: { divisionRoles: same } });
  assert('  after a minute: read again', runs.length > 0 && digestCalls.length > 0);
  NOW = WED + 61 * 1000 + 5 * 60 * 1000;
  runs = []; digestCalls.length = 0;
  await call({ query: { briefing: '1' }, db: { divisionRoles: same } });
  assert('past 5 minutes: read again', runs.length > 0 && digestCalls.length > 0);
  NOW = Date.parse('2026-12-17T15:00:00Z');
  runs = []; digestCalls.length = 0;
  await call({ query: { briefing: '1' }, db: { divisionRoles: same } });
  assert('the next office day: read again', runs.length > 0);
  NOW = WED;

  // Two at once share one read.
  clearAll();
  runs = []; digestCalls.length = 0;
  await Promise.all([call({ query: { briefing: '1' }, db: { divisionRoles: same } }), (async () => {
    await new Promise(r => setImmediate(r));
    return call({ query: { briefing: '1' }, db: { divisionRoles: same } });
  })()]);
  const dailyReads = runs.filter(r => r.input.dataset === 'deadlines').length;
  assert('two asks at once: one read', dailyReads === 1, String(dailyReads));
}

// ── 10. A division asked for is a request, never a permission ─────────────
console.log('\n══════════ division is a request ══════════');
{
  const res = await brief({ turf: 'level1' }, { query: { division: 'paving' } });
  assert('a division not held: 200, an empty card, never a refusal and never named',
    res.statusCode === 200 && !res.body.briefing.sections.length && res.body.briefing.division === null
      && !/paving/i.test(JSON.stringify(res.body)), JSON.stringify(res.body));
  assert('  and nothing read for it', runs.every(r => !/paving/.test(JSON.stringify(r.input))));
  assert('  its own lines still there', ownKeys(res).includes('timesheetDrafts'));
  const junk = await brief({ turf: 'level1' }, { query: { division: '<script>x</script>' } });
  assert('a made-up division: the same empty card, nothing echoed', junk.statusCode === 200 && !/script/.test(JSON.stringify(junk.body)));
  const arr = await brief({ turf: 'level1' }, { query: { division: ['turf', 'paving'] } });
  assert('a repeated division parameter is read as none asked: the whole card', arr.statusCode === 200 && arr.body.briefing.division === null
    && section(arr, 'turf'), JSON.stringify(arr.body.briefing).slice(0, 200));
}

// ── 11. The pulse is unchanged by the move ────────────────────────────────
console.log('\n══════════ the pulse after the move ══════════');
{
  assert('module.exports.pulse keeps its keys', sameSet(Object.keys(P), ['PULSE', 'clock', 'cache', 'keyFor', 'readable', 'ACTIVE_STATUSES']));
  assert('  and they are the moved helpers themselves', P.PULSE === pulseLib.PULSE && P.keyFor === pulseLib.pulseKey && P.readable === pulseLib.readable
    && P.ACTIVE_STATUSES === pulseLib.ACTIVE_STATUSES && handler.FIGURE_LABEL === pulseLib.LABEL && handler.FIGURE_ONE === pulseLib.ONE);
  P.cache.clear();
  const pr = await call({ query: { pulse: '1' }, db: { divisionRoles: { turf: 'level3' } } });
  const turf = (pr.body.divisions || []).find(e => e.division === 'turf');
  assert('the pulse still answers with its figures', pr.statusCode === 200 && turf && turf.figures.length > 0, JSON.stringify(pr.body).slice(0, 200));
  void realHasLibrary;
}

// ── 12. People off today past the digest's 15 rows (M1) ───────────────────
console.log('\n══════════ people off today, past 15 rows ══════════');
const NONE = { lines: [], unreadable: [], tooMuch: [] };
{
  // The real schedulerDigest (through the real buildDigest), on a board with
  // 20 people off today: Test Worker 01-03 requested, 04-20 approved for the
  // whole day. Sorted by date then name, the 15 listed hold 3 requested rows.
  const schedBoard = require(root('api/scheduler/board.js'));
  const realBuild = schedBoard.buildBoard;
  const names = Array.from({ length: 20 }, (_, i) => `Test Worker ${String(i + 1).padStart(2, '0')}`);
  const offOn = (day, statusOf) => {
    const t = {};
    names.forEach((n, i) => { t[n] = { [day]: { status: statusOf(i), type: 'Vacation', hours: 8 } }; });
    return t;
  };
  let board = { timeOff: offOn(TODAY, i => (i < 3 ? 'submitted' : 'approved')) };
  schedBoard.buildBoard = async () => ({ jobs: [], projectDivisions: [], unreadable: [], employees: [], equipment: [], offScheduler: [], timeOff: board.timeOff });
  boardBlob = null;
  digestHook = (d, opts, c) => (d === 'scheduler' ? realBuildDigest(c, d, opts) : undefined);
  let r = await brief({ scheduler: 'level2' });
  let sc = section(r, 'scheduler');
  assert('20 off today, 17 of them approved whole days: "People off today, approved: 17" (counted past the 15 listed)',
    line(sc, 'offToday') && line(sc, 'offToday').text === 'People off today, approved: 17', JSON.stringify(sc));
  const sd = await realBuildDigest({ sql: makeSql(), companyCode: COMPANY, authz: { userId: 7, companyCode: COMPANY }, division: null }, 'scheduler', { today: TODAY });
  assert('  the scheduler digest carries offToday over every row (17), its list still capped at 15',
    sd.offToday === 17 && sd.timeOff.rows.length === 15 && sd.timeOff.truncated === true, JSON.stringify({ o: sd.offToday, n: sd.timeOff && sd.timeOff.rows.length }));
  assert('  and its limits say what offToday counts', digests.SCHEDULER_LIMITS.some(l => /^offToday counts/.test(l)));
  board = { timeOff: offOn(TODAY, i => (i % 2 ? 'approved' : 'submitted')) };
  r = await brief({ scheduler: 'level2' });
  assert('  half of them approved: 10', line(section(r, 'scheduler'), 'offToday').text === 'People off today, approved: 10',
    JSON.stringify(section(r, 'scheduler')));
  schedBoard.buildBoard = async () => ({ jobs: [], projectDivisions: [], unreadable: ['time off'], employees: [], equipment: [], offScheduler: [], timeOff: {} });
  r = await brief({ scheduler: 'level2' });
  assert('  time off unread: offToday null, named, never 0', (section(r, 'scheduler') || NONE).unreadable.includes('time off today') && !line(section(r, 'scheduler'), 'offToday'),
    JSON.stringify(section(r, 'scheduler')));
  schedBoard.buildBoard = realBuild;
  digestHook = null;

  // A digest with no offToday (none answers like this today): the list alone,
  // "or more" wherever rows past the 15 could still be today's.
  const list15 = (rows, total) => ({ rows, total, truncated: total > rows.length });
  const tw = i => `Test Worker ${String(i).padStart(2, '0')}`;
  const fake = timeOff => () => ({ kind: 'scheduler', bookedToday: 0, conflicts: capList([]), timeOff });
  const mixed = Array.from({ length: 15 }, (_, i) => ({ name: tw(i + 1), date: TODAY, status: i < 3 ? 'requested' : 'approved', partial: false }));
  digestHook = d => (d === 'scheduler' ? fake(list15(mixed, 20))() : undefined);
  r = await brief({ scheduler: 'level2' });
  assert('no offToday, the list cut while still on today: "12 or more", never a short count shown as exact',
    line(section(r, 'scheduler'), 'offToday').text === 'People off today, approved: 12 or more', JSON.stringify(section(r, 'scheduler')));
  const past = Array.from({ length: 15 }, (_, i) => ({ name: tw(i + 1), date: PREV, status: 'approved', partial: false }));
  digestHook = d => (d === 'scheduler' ? fake(list15(past, 30))() : undefined);
  r = await brief({ scheduler: 'level2' });
  assert('  the 15 listed all before today, the rest unseen: named unreadable, not left out as none',
    (section(r, 'scheduler') || NONE).unreadable.includes('time off today') && !line(section(r, 'scheduler'), 'offToday'), JSON.stringify(section(r, 'scheduler')));
  const later = mixed.slice(0, 5).concat(Array.from({ length: 10 }, (_, i) => ({ name: tw(i + 6), date: '2026-12-17', status: 'approved', partial: false })));
  digestHook = d => (d === 'scheduler' ? fake(list15(later, 25))() : undefined);
  r = await brief({ scheduler: 'level2' });
  assert('  the list cut after today\'s rows ended: the count is exact (2)', line(section(r, 'scheduler'), 'offToday').text === 'People off today, approved: 2',
    JSON.stringify(section(r, 'scheduler')));
  digestHook = null;
}

// ── 13. Plan / Day at a real division's size (M3) ─────────────────────────
console.log('\n══════════ Plan / Day at a real division\'s size ══════════');
{
  const keep = { jobs: FIX.jobs, bid_lines: FIX.bid_lines, daily_entries: FIX.daily_entries };
  // Each job: 20 (or more) bid lines at Plan / Day 100, three cost codes
  // worked in the fortnight at 50 a day. With the fixed rows, every job's
  // three are below the bid, plus Sample Field Job A's C1.
  const grow = (njobs, nlines) => {
    FIX.jobs = keep.jobs.slice(); FIX.bid_lines = keep.bid_lines.slice(); FIX.daily_entries = keep.daily_entries.slice();
    for (let j = 0; j < njobs; j++) {
      const name = `Sample Field Job ${100 + j}`, num = String(1000 + j);
      FIX.jobs.push(job('turf', name, num, 'In Progress', 100000, 90000, 150000));
      for (let k = 0; k < nlines; k++) FIX.bid_lines.push(bidLine('turf', name, num, `C${k}`, 'A', 100));
      for (let k = 0; k < 3; k++) FIX.daily_entries.push(daily('turf', name, num, '2026-12-14', `C${k}`, 'A', 50, 100));
      FIX.daily_entries.push(daily('turf', name, num, PREV, 'C0', 'A', 50, 100));
    }
  };
  const isPace = r => r.input.dataset === 'bid_lines' || (r.input.metrics || []).some(m => m.fn === 'per_day');
  for (const [nj, nl, roles, label] of [[10, 20, { turf: 'level3' }, 'L3'], [30, 20, { turf: 'level2' }, 'L2'], [30, 20, { turf: 'level3' }, 'L3'], [40, 30, { turf: 'level3' }, 'L3']]) {
    grow(nj, nl);
    const r = await brief(roles, { query: { division: 'turf' } });
    const s = section(r, 'turf');
    const pace = runs.filter(isPace);
    const want = `Cost codes below bid Plan / Day over 14 days: ${3 * nj + 1} on ${nj + 1} jobs`;
    assert(`the window, Turf ${label}, ${nj} jobs × ${nl} bid lines: "${want}", nothing unreadable`,
      s && line(s, 'behindBid') && line(s, 'behindBid').text === want && !s.unreadable.length && !(s.tooMuch || []).length,
      JSON.stringify(s && { lines: s.lines.map(l => l.text), unreadable: s.unreadable, tooMuch: s.tooMuch }));
    assert(`  at most 12 calls for the lines and 6 for Plan / Day (${runs.length - pace.length} + ${pace.length})`,
      runs.length - pace.length <= 12 && pace.length <= 6, String(runs.length));
    const bid = pace.filter(x => x.input.dataset === 'bid_lines');
    assert('  the bid is read for only the cost codes that produced (C0, C1, C2), after what was produced',
      bid.length >= 1 && bid.every(x => x.input.filters.some(f => f.field === 'cost_code' && f.op === 'in' && sameSet(f.value, ['C0', 'C1', 'C2'])))
        && runs.indexOf(bid[0]) > runs.indexOf(pace.find(x => x.input.dataset === 'daily_entries')),
      JSON.stringify(bid.map(x => x.input.filters)));
  }
  grow(40, 30);
  const page = await brief({ turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3' });
  const pp = runs.filter(isPace);
  assert(`the Mathis page, four divisions at L3 and Turf at 40 × 30: within 28 + 12 calls (${runs.length - pp.length} + ${pp.length}), nothing unreadable`,
    runs.length - pp.length <= 28 && pp.length <= 12 && page.body.briefing.sections.every(x => !x.unreadable.length && !(x.tooMuch || []).length),
    JSON.stringify(page.body.briefing.sections.map(x => [x.division, x.unreadable, x.tooMuch])));

  // Over 50 cost codes cannot go in one filter: the whole bid, as before.
  FIX.jobs = keep.jobs.slice(); FIX.bid_lines = keep.bid_lines.slice(); FIX.daily_entries = keep.daily_entries.slice();
  for (let k = 0; k < 55; k++) FIX.daily_entries.push(daily('turf', 'Sample Field Job A', '101', '2026-12-14', `W${k}`, 'A', 1, 1));
  for (let k = 0; k < 55; k++) FIX.bid_lines.push(bidLine('turf', 'Sample Field Job A', '101', `W${k}`, 'A', 2));
  const wide = await brief({ turf: 'level3' }, { query: { division: 'turf' } });
  const wideBid = runs.filter(x => x.input.dataset === 'bid_lines');
  assert('more than 50 cost codes worked: the bid read with no cost-code filter, and the count the same (56 on 1 job)',
    wideBid.length && wideBid.every(x => !x.input.filters.some(f => f.field === 'cost_code'))
      && line(section(wide, 'turf'), 'behindBid').text === 'Cost codes below bid Plan / Day over 14 days: 56 on 1 job',
    JSON.stringify(section(wide, 'turf')));

  // Out of calls even so: said as too much to read here, not "just now", and
  // the rest of the part still drawn and kept.
  grow(10, 20);
  const saveP = B.BRIEF.ONE.PACE_CALLS;
  B.BRIEF.ONE.PACE_CALLS = 1;
  const cap = await brief({ turf: 'level3' }, { query: { division: 'turf' } });
  const cs = section(cap, 'turf');
  assert('Plan / Day out of calls: "too much to read here at once", not "could not be read just now"',
    cs && (cs.tooMuch || []).includes('production against the bid') && !cs.unreadable.includes('production against the bid') && !line(cs, 'behindBid'),
    JSON.stringify(cs));
  assert('  the rest of the division still drawn', line(cs, 'noDaily') && line(cs, 'deadlines') && line(cs, 'overBudget'), JSON.stringify(cs && cs.lines.map(l => l.key)));
  assert('  and the part kept (it would read the same again): asked again, nothing read', B.engineCache.size === 1 && await (async () => {
    runs = [];
    await call({ query: { briefing: '1', division: 'turf' }, db: { divisionRoles: { turf: 'level3' } } });
    return runs.length === 0;
  })(), `${B.engineCache.size} ${runs.length}`);
  B.BRIEF.ONE.PACE_CALLS = saveP;
  FIX.jobs = keep.jobs; FIX.bid_lines = keep.bid_lines; FIX.daily_entries = keep.daily_entries;
}

// ── 14. Every digest line from the real builder (M5) ──────────────────────
// The fakes above say what the briefing does with a digest; these say the
// real builders still hand it the fields it reads. Each case feeds the real
// buildDigest (or jobHistory) its own tables and records, checks the figure
// is there in the real digest, and that the line says it. A field renamed in
// a builder fails here, where the fakes would stay green.
console.log('\n══════════ every digest line from the real builder ══════════');
{
  const officeYear = TODAY.slice(0, 4);
  const realYear = require(root('api/lib/report-schedule-time')).localDate(new Date(), 'America/New_York').slice(0, 4);
  const daysAgo = n => { const d = new Date(); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
  const payStart = require(root('api/executive/report.js')).biweeklyPayPeriod(new Date()).startIso;
  const ts = (status, extra) => Object.assign({ user_id: 9, username: 'Test Worker One', entry_type: 'daily', status, division: 'turf', job_id: null,
    work_date: payStart, computed_hours: 0, travel_hours: 0, travel_to_site_hours: 0, travel_to_shop_hours: 0,
    haul_type: null, haul_hours: 0, haul_off_site_hours: 0, time_off_hours: null, id: Math.floor(Math.random() * 1e9), created_at: `${payStart} 07:00:00` }, extra);
  const schedBoard = require(root('api/scheduler/board.js'));
  const driverSched = require(root('api/driver/schedule.js'));
  const keepBoard = schedBoard.buildBoard, keepDriver = [driverSched.resolveDriver, driverSched.assignmentsFor];
  schedBoard.buildBoard = async () => ({ jobs: [], projectDivisions: [], unreadable: [], employees: [], equipment: [], offScheduler: [],
    timeOff: { 'Test Worker One': { [TODAY]: { status: 'approved', type: 'Vacation', hours: 8 } },
      'Test Worker Two': { [TODAY]: { status: 'submitted', type: 'Vacation', hours: 8 } },
      'Test Worker Three': { [TODAY]: { status: 'approved', type: 'Vacation', hours: 4, partial: true } } } });
  boardBlob = { assignments: {
    [TODAY]: [{ resource: 'Test Worker One', division: 'turf', jobId: 'j1' }, { resource: 'Test Worker One', division: 'turf', jobId: 'j2' },
      { resource: 'Test Worker Four', division: 'paving', jobId: 'j9' }],
    '2026-12-18': [{ resource: 'Dozer 4', division: 'turf', jobId: 'j1' }, { resource: 'Dozer 4', division: 'paving', jobId: 'j9' }],
  } };
  driverSched.resolveDriver = async () => 'Test Driver One';
  // Keyed by the briefing's own day (its clock is stopped; the digest's is not).
  driverSched.assignmentsFor = async () => ({ [TODAY]: [{ job: 'Sample Field Job A' }, { job: 'Sample Field Job B' }],
    '2099-01-01': [{ job: 'Sample Field Job C' }] });
  realDb = {
    blobs: {
      fct_truck_division: [
        { actual_date: `${realYear}-02-03`, total_hours: 5, haul_fee: 100, customer: 'Test Customer A' },
        { actual_date: `${realYear}-02-04`, total_hours: 4, haul_fee: 100, customer: 'Test Customer A' },
        { actual_date: `${realYear}-02-05`, total_hours: 3, haul_fee: 100, customer: 'Test Customer B', invoice_sent_date: `${realYear}-02-06` },
        { actual_date: `${realYear}-02-06`, total_hours: 2, haul_fee: 100, customer: 'Test Customer B', invoice_sent_date: `${realYear}-02-07`, date_paid: `${realYear}-02-20` },
      ],
      fct_intercompany_billing_entries: [
        { id: 'i1', source: 'trucking', source_id: 'tr-1', company_name: 'Test Company One', customer: 'Test Customer One',
          actual_date: `${realYear}-01-02`, total_hours: 10, total: 1500, haul_fee: 150, driver: 'Test Driver One' },
        { id: 'i2', source: 'dust', source_id: 'dc-1', company_name: 'Test Company Two', customer: 'Test Customer Two',
          actual_date: `${realYear}-01-03`, total_hours: 4, total: 900, v1_total: 400, v2_total: 0, gallons_ub: 50,
          driver: 'Test Driver Two', invoice_sent_date: daysAgo(40) },
      ],
      fct_intercompany_rates: { truck: 100 },
    },
    tables: [
      // Own rows first: they name the login (user_id =); the department reads do not.
      [/FROM timesheet_entries.*user_id =/, [
        { work_date: TODAY, status: 'draft', entry_type: 'daily', hours: 8, travel_hours: 0 },
        { work_date: PREV, status: 'draft', entry_type: 'daily', hours: 8, travel_hours: 0 },
        { work_date: PREV, status: 'submitted', entry_type: 'daily', hours: 8, travel_hours: 0 },
      ]],
      [/FROM timesheet_entries.*status IN \('submitted', 'approved'\)/, [
        ts('submitted', { computed_hours: 8, travel_hours: 0.5 }), ts('submitted', { computed_hours: 4 }), ts('approved', { computed_hours: 8 }),
        ts('submitted', { entry_type: 'time_off', time_off_hours: 8 }),
      ]],
      [/FROM fuel_submissions.*user_id =/, [
        { work_date: TODAY, status: 'draft', gallons: 20 }, { work_date: PREV, status: 'draft', gallons: null }, { work_date: PREV, status: 'approved', gallons: 30 },
      ]],
      [/FROM fuel_submissions/, [
        { id: 1, status: 'approved', balance_status: 'pending', truck_number: 'T-1', gallons: 20, mileage: 1000, work_date: PREV },
        { id: 2, status: 'approved', balance_status: 'issue', truck_number: 'T-1', gallons: 20, mileage: 1200, work_date: PREV },
        { id: 3, status: 'approved', balance_status: null, truck_number: 'T-2', gallons: 20, mileage: 900, work_date: PREV },
        { id: 4, status: 'approved', balance_status: 'balanced', truck_number: 'T-2', gallons: 20, mileage: 1100, work_date: PREV },
      ]],
      [/FROM fuel_statement_matches/, []],
      [/FROM quarry_sales_submissions/, [
        { work_date: TODAY, status: 'draft', tons: 20 }, { work_date: TODAY, status: 'draft', tons: 21 }, { work_date: PREV, status: 'draft', tons: 22 },
        { work_date: PREV, status: 'submitted', tons: 23 },
      ]],
      [/FROM safety_documents d/, [
        { id: 1, title: 'Doc A', week_of: PREV, uploaded_by: 'Test Foreman One', signed_at: null },
        { id: 2, title: 'Doc B', week_of: PREV, uploaded_by: 'Test Foreman One', signed_at: null },
        { id: 3, title: 'Doc C', week_of: PREV, uploaded_by: 'Test Foreman One', signed_at: '2026-12-10T12:00:00Z' },
      ]],
      [/FROM dust_control_entries/, [
        { id: 'd1', date: daysAgo(70), company: 'Test Customer A', location: 'Pad 1', state: 'XX', start_time: '08:00', end_time: '10:00',
          v1_rate: 100, v2_rate: 0, gallons_ub: 0, inv_sent: null, inv_received: null, inv_status: null },
        { id: 'd2', date: daysAgo(3), company: 'Test Customer A', location: 'Pad 1', state: 'XX', start_time: '08:00', end_time: '10:00',
          v1_rate: 100, v2_rate: 0, gallons_ub: 0, inv_sent: null, inv_received: null, inv_status: null },
        { id: 'd3', date: daysAgo(3), company: 'Test Customer B', location: 'Pad 2', state: 'XX', start_time: '08:00', end_time: '09:00',
          v1_rate: 100, v2_rate: 0, gallons_ub: 0, inv_sent: daysAgo(1), inv_received: null, inv_status: null },
      ]],
      [/FROM dust_companies/, []],
      [/FROM dust_settings/, [{ v: 2 }]],
      [/FROM mathis_job_facts/, [
        { project_id: 1, day: PREV, job_name: 'Sample Field Job A', job_number: '101', status: 'In Progress', complete: false, contract: 1000, actual_cost: 1, projected_cost: 900, projected_profit: 100, gp_earned: 1 },
        { project_id: 1, day: TODAY, job_name: 'Sample Field Job A', job_number: '101', status: 'In Progress', complete: false, contract: 1000, actual_cost: 1, projected_cost: 950, projected_profit: 50, gp_earned: 1 },
        { project_id: 2, day: PREV, job_name: 'Sample Field Job B', job_number: '102', status: 'In Progress', complete: false, contract: 1000, actual_cost: 1, projected_cost: 900, projected_profit: 100, gp_earned: 1 },
        { project_id: 2, day: TODAY, job_name: 'Sample Field Job B', job_number: '102', status: 'In Progress', complete: false, contract: 1000, actual_cost: 1, projected_cost: 880, projected_profit: 120, gp_earned: 1 },
        { project_id: 3, day: PREV, job_name: 'Sample Field Job C', job_number: '103', status: 'Awarded', complete: false, contract: 1000, actual_cost: 1, projected_cost: 900, projected_profit: 100, gp_earned: 1 },
        { project_id: 3, day: TODAY, job_name: 'Sample Field Job C', job_number: '103', status: 'Awarded', complete: false, contract: 1000, actual_cost: 1, projected_cost: 900, projected_profit: 100, gp_earned: 1 },
      ]],
    ],
  };
  const real = (d, opts, c) => realBuildDigest(c, d, opts);
  digestHook = real;
  historyHook = (d, opts, c) => realJobHistory(c, d, opts);
  const roles = { turf: 'level3', payroll: 'level3', scheduler: 'level3', trucking: 'level3', dust: 'level3', intercompany: 'level3',
    fuel_admin: 'level3', timesheet: 'level1', fuel: 'level1', driver: 'level1', safety: 'level1', quarry_sales: 'level1' };
  const res = await brief(roles);
  // The same real digests, read directly, so a figure gone from one is named.
  const authz = mctx.authzFrom({ userId: 7, username: 'testuser7', companyCode: COMPANY, role: 'level1', isPlatformAdmin: false,
    divisionRoles: roles, allowedDivisions: Object.keys(roles) });
  const cOf = () => ({ sql: makeSql(), companyCode: COMPANY, authz, division: null });
  const g = {};
  for (const d of ['scheduler', 'payroll', 'trucking', 'dust', 'intercompany', 'fuel_admin', 'timesheet', 'fuel', 'driver', 'safety', 'quarry_sales']) {
    console.error = () => {};
    try { g[d] = await realBuildDigest(cOf(), d, d === 'scheduler' ? { today: TODAY } : {}); } finally { console.error = realError; }
  }
  g.history = await realJobHistory(cOf(), 'turf', { days: 1 });
  const at = (o, p) => p.split('.').reduce((v, k) => (v == null ? v : v[k]), o);
  const L = (d, k) => line(section(res, d), k);
  const O = k => (res.body.briefing.own.lines || []).find(l => l.key === k);
  const CASES = [
    ['Scheduler', 'scheduler.bookedToday', 3, () => L('scheduler', 'crewedToday'), 'Jobs crewed today: 3'],
    ['Scheduler', 'scheduler.conflicts.total', 2, () => L('scheduler', 'doubleBooked'), 'Double-bookings from today on: 2'],
    ['Scheduler', 'scheduler.offToday', 1, () => L('scheduler', 'offToday'), 'People off today, approved: 1'],
    ['Payroll', 'payroll.totals.pendingHours', 12.5, () => L('payroll', 'pendingHours'), 'Hours awaiting approval this pay period: 12.5 h'],
    ['Payroll', 'payroll.totals.pendingOff', 1, () => L('payroll', 'pendingOff'), '1 day off awaiting approval this pay period'],
    ['Trucking', 'trucking.invoices.uninvoiced.count', 2, () => L('trucking', 'haulsUninvoiced'), 'Hauls not invoiced this year: 2'],
    ['Dust', 'dust.invoices.needsSent.count', 2, () => L('dust', 'dustToSend'), 'Dust invoices to send: 2'],
    ['Dust', 'dust.invoices.overdue.count', 1, () => L('dust', 'dustOverdue'), 'Dust invoices overdue: 1'],
    ['Intercompany', 'intercompany.notInvoiced.count', null, () => L('intercompany', 'icNotInvoiced'), n => `Intercompany billing not invoiced: ${n}`],
    ['Intercompany', 'intercompany.aged.count', null, () => L('intercompany', 'icAged'), n => `Intercompany invoices unpaid over 30 days: ${n}`],
    ['Fuel Admin', 'fuel_admin.unbalanced', 3, () => L('fuel_admin', 'fillsUnbalanced'), 'Fill-ups not balanced, last 90 days: 3'],
    ['own timesheet', 'timesheet.byStatus.draft.entries', 2, () => O('timesheetDrafts'), '2 timesheet drafts not sent'],
    ['own fuel', 'fuel.byStatus.draft', 2, () => O('fuelDrafts'), '2 fill-ups still in draft'],
    ['own hauls', 'driver.assignments.rows', null, () => O('haulsToday'), '2 hauls on the board for you today'],
    ['own safety', 'safety.outstanding', 2, () => O('safetyToSign'), '2 safety documents to sign'],
    ['own scale-house loads', 'quarry_sales.byStatus.draft', 3, () => O('loadDrafts'), '3 scale-house loads still in draft'],
    ['Turf history', 'history.rows.rows', null, () => L('turf', 'profitMoved'), 'Projected profit moved overnight on 2 jobs'],
  ];
  for (const [who, p, want, got, text] of CASES) {
    const v = at(g, p);
    const n = Array.isArray(v) ? v.length : v;
    const ok = want == null ? (Array.isArray(v) ? v.length > 0 : Number(v) > 0) : n === want;
    const l = got();
    const t = typeof text === 'function' ? text(v) : text;
    assert(`${who}: the real digest has ${p} (${JSON.stringify(Array.isArray(v) ? `${v.length} rows` : v)}) and the line says "${t}"`,
      ok && l && l.text === t, JSON.stringify({ v: Array.isArray(v) ? v.length : v, line: l }));
  }
  assert('  nothing named unreadable from a real digest', res.body.briefing.sections.every(x => !x.unreadable.length) && !res.body.briefing.own.unreadable.length,
    JSON.stringify([res.body.briefing.sections.map(x => [x.division, x.unreadable]), res.body.briefing.own.unreadable]));
  assert('  the gate held for every real read, and no builder was called but through buildDigest', !gateBreaks.length && !builderCalls.length,
    `${gateBreaks.join(',')} ${builderCalls.join(',')}`);
  assert('  no dollar sign outside the one level 3 cost line', !JSON.stringify(res.body.briefing.sections.filter(x => x.division !== 'turf')).includes('$')
    && !JSON.stringify(res.body.briefing.own).includes('$'));
  void officeYear;
  digestHook = null; historyHook = null; realDb = null; boardBlob = null;
  schedBoard.buildBoard = keepBoard; [driverSched.resolveDriver, driverSched.assignmentsFor] = keepDriver;
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
})().catch(err => { console.error(err); process.exit(1); });
