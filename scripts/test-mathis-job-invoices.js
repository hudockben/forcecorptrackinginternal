#!/usr/bin/env node
'use strict';
/**
 * Mathis reads the project-level information the job pages show, at the level
 * each page shows it — invoices first.
 *
 * Run: node scripts/test-mathis-job-invoices.js
 *
 * The owner's question (2026-12-21), asked on the Mathis console: "what are
 * our invoiced amounts on the <a tennis court job> project". Mathis answered
 * that nothing in the job records tracks what was billed, and named an
 * internal dataset — while every job page keeps each job's invoices on its
 * card (Contract & Financials: the Invoices list, Invoiced to Date, invoiced
 * by year, Retention %). The owner: "also add for Mathis to be able to access
 * [our] project level information". What is held here:
 *
 *   1. Port parity. api/lib/job-invoices.js reads a job's invoices with the
 *      pages' own readers, word for word: each one is lifted from all four
 *      job pages and run beside the port over the same awkward lines. So are
 *      Financials' bonus rules and Turf's contract-by-year readers, which
 *      api/lib/mathis-data/jobs.js keeps word for word.
 *   2. The job_invoices dataset: one row per invoice as the card lists it,
 *      the old single Invoiced to Date figure as one undated line, a job with
 *      none answered as none (never corrected to another job's name), a job
 *      list that could not be read named as unreadable (never no invoices).
 *      By year it is the card's table: the No date group and the years add
 *      up to Invoiced to Date, for every job, against the page's _invByYear.
 *   3. Every new field, per level, in Turf, Paving and Kiewit Pinetree (and
 *      Mansio): the sales level, level 1, level 2, level 3, admin and a login
 *      without the division — the sales level and the login without the
 *      division asked for each field alone, so one field opened by mistake
 *      is never hidden behind the others' refusal. Billing and the card's
 *      boxes are level 1 and up; Home's left to bill and Financials'
 *      job-close figures are level 3 and admin; the sales level gets none of
 *      it, and a Kiewit 'sales' value is no access. A login without the
 *      division never hears it named.
 *   4. The figures: the three contract boxes (Paving's worked as its card
 *      works them), left to bill and over contract (null with no contract,
 *      never $0), net profit and bonus as Financials works them, a failed
 *      read of the bonus percentages, overtime or man hours named as a
 *      figure that could not be read and its figure null — never $0 or 0
 *      hours, never "rows missing", and never in the way of the job-name
 *      checks — through the real readers too, over a database that fails.
 *      Through the real overtime reader, a day payroll split across jobs
 *      puts each part's share of its overtime on the job it went to, as
 *      Payroll's Reports ▸ Projects and the OT Hours column do.
 *   5. What the model is told: the query_data tool names job invoices to a
 *      login that can read them and not to sales; a level refusal names
 *      fields by their labels, never their ids; the job digest carries
 *      invoiced to date at level 1 and level 3 and not for sales; and the
 *      sales digest says its level leaves invoices out.
 *   6. The Bid Items view (Plan / Day and quantity change orders, a job's
 *      held-back quantity change orders named as left out, and the texts
 *      that say where Plan / Day is), archived jobs (read only when a job
 *      name matched nothing), the PO and Trucking status stamps and truck
 *      notes and the Procurement fields at every level, and the Infill
 *      Inventory entries (a job list that could not be read named, never
 *      "matches no job"). A dataset kept only for divisions a login does not
 *      hold is never put down to its level.
 *
 * No database: the job readers and the money builders are swapped through
 * jobs.js's own _deps, and `sql` answers nothing.
 */

const fs   = require('fs');
const path = require('path');
const root = p => path.resolve(__dirname, '..', p);
const { fnSource } = require('./lib/fn-source');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const J = x => JSON.stringify(x);

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
delete process.env.ANTHROPIC_API_KEY;
// Nothing here reaches a database: the driver is replaced so that loading the
// modules never reaches for one.
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { neon: () => () => Promise.reject(new Error('no database in this test')) },
};

let jobInv = null;
try { jobInv = require(root('api/lib/job-invoices.js')); } catch (e) { jobInv = null; }
const data    = require(root('api/lib/mathis-data'));
const engine  = require(root('api/lib/mathis-data/engine.js'));
const jobsMod = require(root('api/lib/mathis-data/jobs.js'));
const tools_  = require(root('api/lib/mathis-tools.js'));
const digests = require(root('api/lib/mathis-digests.js'));
const mctx    = require(root('api/lib/mathis-context.js'));
const auth    = require(root('api/lib/auth.js'));

const COMPANY = 'FC';
const PAGES = { turf: 'tracker.html', paving: 'paving.html', kiewit: 'kiewit-pinetree.html', mansio: 'kiewit-mansio.html' };
const SRC = Object.fromEntries(Object.entries(PAGES).map(([d, f]) => [d, fs.readFileSync(root(f), 'utf8')]));

/** A login as the server builds one: the users row through accessFromRow (a
 *  'sales' value outside Turf and Paving is no access there), then authzFrom. */
function login(roles, opts = {}) {
  const row = { division_roles: roles, role: 'level1', is_platform_admin: !!opts.platformAdmin };
  return mctx.authzFrom({ userId: 7, username: 'tester', companyCode: COMPANY, ...auth.accessFromRow(row) });
}
const ADMIN = login({}, { platformAdmin: true });

// ── Fixtures: invented jobs, round figures ─────────────────────────────────

// Text that must never reach a login that may not read invoices.
const SECRET_NUMBER = 'INV-ZEPHYR-1001';
const SECRET_NOTE = 'Zephyr progress billing';
const LONG_SCOPE = 'Install a new synthetic turf tennis surface. '.repeat(20).trim();

const MAPLE = {
  id: 't1', 'project-name': 'Maple Ridge Tennis Courts', 'job-number': 'T-100', status: 'In Progress',
  'contract-amount': '100000', 'revised-amount': '120000', 'contract-value': '110000', retention: '10',
  sqft: '75000', 'contract-days': '90', address: '100 Maple Ave', 'client-contact': 'Pat Example', site: 'Maple Campus',
  scope: LONG_SCOPE, notes: 'Night work only', 'exclude-from-executive': true, 'exclude-from-scheduler': false, pinned: true,
  'home-year': '2026',
  'contract-years': { rest: '2026', years: [{ year: '2025', amount: '30000', bid: '20000' }] },
  bidItems: [{ id: 'b1', cost_code: '01', sub_code: '01-1', description: 'Surface', unit: 'SF', quantity: 1000, unit_cost: 50 }],
  invoices: [
    { id: 'i1', date: '2026-03-15', amount: '40000', number: SECRET_NUMBER, note: SECRET_NOTE },
    { id: 'i2', date: '2026-09-30', amount: '60000', number: 'INV-1002', note: 'Progress 2' },
    { id: 'i3', date: '2025-12-20', amount: '-5000', number: 'CR-7', note: 'Credit for punch list' },
    { id: 'i4', date: '', amount: '10000', number: 'INV-1003', note: 'Retention billed' },
    { id: 'i5', date: '0025-12-15', amount: '1000', number: 'INV-1004', note: 'Typed year' },
    { id: 'i6', date: '2026-02-30', amount: '2000', number: 'INV-1005', note: 'Odd day' },
    { id: 'i7', date: '2026-05-05', amount: '$12,500', number: 'INV-1006', note: 'Dollar sign typed' },
    { id: 'i8', date: '2026-06-01', amount: '7000', number: 'INV-2000', note: 'Shared bill', combo: { id: 'cb1' } },
    null, 'junk',
  ],
};
// Invoiced to Date as the card adds it: 40000 + 60000 − 5000 + 10000 + 1000 + 2000 + 0 + 7000.
const MAPLE_INVOICED = 115000;

const TURF = [
  MAPLE,
  // Keyed in before invoice lines: one Invoiced to Date figure, read as one undated line.
  { id: 't2', 'project-name': 'Cedar Run Fields', 'job-number': 'T-101', status: 'In Progress', 'contract-value': '80000', invoiced: '25000',
    bidItems: [{ id: 'cb1', cost_code: '02', sub_code: '02-1', description: 'Base stone', unit: 'TON', quantity: 200, unit_cost: 30, planned_rate: 40,
      change_orders: [{ id: 'cq1', date: '2026-05-01', qty_delta: 20, note: 'CO #4 more base' }] }] },
  // No invoices at all.
  { id: 't3', 'project-name': 'Pine Point Yard', 'job-number': 'T-102', status: 'Awarded', 'contract-amount': '50000', bidItems: [] },
  // An empty list beside an old figure: the list wins (no invoices).
  { id: 't4', 'project-name': 'Birch Hollow Park', 'job-number': 'T-103', status: 'In Progress', 'contract-amount': '30000', invoices: [], invoiced: '9000', bidItems: [] },
  // No contract on file, but billed.
  { id: 't5', 'project-name': 'Aspen Lane Field', 'job-number': 'T-104', status: 'In Progress', invoices: [{ id: 'a1', date: '2026-04-01', amount: '3000', number: 'A-1', note: '' }], bidItems: [] },
  // Billed past its contract.
  { id: 't6', 'project-name': 'Elm Court', 'job-number': 'T-105', status: 'Complete', 'contract-amount': '20000',
    invoices: [{ id: 'e1', date: '2026-01-10', amount: '25000', number: 'E-1', note: 'Final' }], bidItems: [] },
];
const PAVING = [
  // Paving's card: original is the contract amount; with contract change
  // orders the revised box is locked to original + change orders (the stored
  // revised amount fell behind).
  // A Site value left on a Paving job (Paving's card has no Site box, so it
  // is never shown or given).
  { id: 'p1', 'project-name': 'Willow Creek Lot', 'job-number': 'P-200', status: 'In Progress', 'contract-amount': '200000', 'revised-amount': '200000', site: 'Stray Site Text',
    'contract-cos': [{ id: 'c1', date: '2026-05-01', number: 'CO 1', amount: 15000, note: '' }, null, { id: 'c2', date: '2026-06-01', number: 'CO 2', amount: -5000, note: '' }],
    retention: '5', invoices: [{ id: 'v1', date: '2026-07-01', amount: '50000', number: 'PV-1', note: 'Paving progress' }], bidItems: [] },
  // No contract amount: the original box reads the contract value, as its note says.
  { id: 'p2', 'project-name': 'Spruce Road', 'job-number': 'P-201', status: 'In Progress', 'contract-value': '70000', invoiced: '30000',
    bidItems: [{ id: 'sb1', cost_code: '10', sub_code: '10-1', description: 'Top course', unit: 'TON', quantity: 500, unit_cost: 90, planned_rate: 120,
      change_orders: [{ id: 'sq1', date: '2026-06-01', qty_delta: -25, note: 'CO #2 less top' }] }] },
];
const KIEWIT = [
  { id: 'k1', 'project-name': 'Granite Yard', 'job-number': 'K-300', status: 'In Progress', 'contract-value': '900000', retention: '5', site: 'Stray Site Text',
    sqft: '12000', invoices: [{ id: 'g1', date: '2026-08-01', amount: '100000', number: 'KW-1', note: 'Kiewit progress' }], bidItems: [] },
];
const MANSIO = [
  { id: 'm1', 'project-name': 'Quartz Basin', 'job-number': 'M-400', status: 'In Progress', 'contract-amount': '400000',
    invoices: [{ id: 'q1', date: '2026-10-10', amount: '20000', number: 'MN-1', note: '' }], bidItems: [] },
];
const PROJECTS = { turf: TURF, paving: PAVING, kiewit: KIEWIT, mansio: MANSIO };
const ALL_JOBS = [].concat(TURF, PAVING, KIEWIT, MANSIO);

// bid, actual, projected per job (level 3's financials).
const FIN = { t1: [50000, 30000, 60000], t2: [0, 10000, 10000], t3: [0, 0, 0], t4: [0, 0, 0], t5: [0, 1000, 1000], t6: [0, 15000, 15000],
  p1: [0, 40000, 80000], p2: [0, 20000, 30000], k1: [0, 300000, 600000], m1: [0, 5000, 10000] };

// ── Stubs ──────────────────────────────────────────────────────────────────
let readThrows = new Set();
let closeFails = new Set();   // 'bonus' | 'ot' | 'man'
const realDeps = Object.assign({}, jobsMod._deps);
jobsMod._deps.jobDivision = key => {
  const real = realDeps.jobDivision(key);
  if (!real) return null;
  return {
    key: real.key, name: real.name,
    read: async (s, co) => {
      if (readThrows.has(key)) throw new Error('blob store unavailable');
      return co === COMPANY ? JSON.parse(JSON.stringify(PROJECTS[key] || [])) : [];
    },
  };
};
jobsMod._deps.readCsComplete = async () => new Map();
jobsMod._deps.buildFinancials = async (s, co, d, projects) => {
  const perProject = new Map();
  for (const p of projects) { const f = FIN[p.id]; if (f) perProject.set(p.id, { bid: f[0], actual: f[1], projected: f[2] }); }
  return { perProject };
};
const SETTINGS = { turf: { overhead: 6, target: 15, share: 50 }, paving: { overhead: 10, target: 10, share: 40 } };
jobsMod._deps.readFinSettings = async (c, d) => {
  if (closeFails.has('bonus')) throw new Error('settings unreadable');
  return jobsMod._finCleanBonus(SETTINGS[d] || null);
};
jobsMod._deps.readOvertime = async (c, d) => {
  if (closeFails.has('ot')) throw new Error('payroll unreadable');
  return new Map(d === 'turf' ? [['t1', 12.5]] : []);
};
jobsMod._deps.readManHours = async (c, d) => {
  if (closeFails.has('man')) throw new Error('daily rows unreadable');
  return new Map(d === 'turf' ? [['t1', 400], ['t2', 80]] : []);
};
// Turf's archived jobs, and what their entries cost.
const ARCHIVED = [{ id: 'ta1', 'project-name': 'Old Oak Field', 'job-number': 'T-090', status: 'Complete', client: 'Example School',
  archived: true, archivedAt: '2026-06-01T14:00:00Z', archivedBy: 'Sam Example', bidItems: [] }];
let archiveFails = new Set();   // 'list' | 'entries'
let extraArchived = [];
jobsMod._deps.readArchived = async (c, d) => {
  archivedReads++;
  if (archiveFails.has('list')) throw new Error('archive unreadable');
  return d === 'turf' ? JSON.parse(JSON.stringify(ARCHIVED.concat(extraArchived))) : [];
};
jobsMod._deps.readArchivedEntries = async (c, d, ids) => {
  if (archiveFails.has('entries')) throw new Error('entries unreadable');
  return new Map(ids.includes('ta1') ? [['ta1', { entries: 12, cost: 34000 }]] : []);
};
// Turf's Infill Inventory tab.
const INFILL = [
  { id: 'n1', inv_number: 'INV-001', project_id: '', date: '2026-04-01', rubber_type: 'SBR', bags_produced: '40', total_poundage: '80000',
    employee: 'Lee Example', job_class: 'Operator', rate: '30', hours: '8', equipment: 'Turf Machine', equip_hours: '6', equip_unit_cost: '55',
    material: 'Crumb', supplier: 'Stand-in Rubber Co', po_num: 'PO-9', units_purchased: '2', unit_cost: '400' },
  { id: 'n2', inv_number: 'INV-002', project_id: 't1', date: '2026-04-10', rubber_type: 'SBR', bags_produced: '15', total_poundage: '' },
];
let infillFails = false;
jobsMod._deps.readInfill = async () => { if (infillFails) throw new Error('inventory unreadable'); return JSON.parse(JSON.stringify(INFILL)); };

// The PO and Trucking tabs' lists and the Procurement sheet, served by key.
const PO_TURF = [{ id: 'po1', po_number: 'PO-1', project_id: 't1', supplier: 'Stand-in Supply', status: 'approved', title: 'Rubber',
  date_created: '2026-04-02', created_by: 'Ann Example', status_changed_by: 'Bo Example', status_changed_at: '2026-04-05T15:30:00Z',
  lines: [{ qty: 10, unit_cost: 100 }] }];
const TRUCKS_TURF = [{ id: 'tr1', tr_number: 'TR-1', project_id: 't1', date: '2026-04-03', driver: 'Cy Example', truck_type: 'Tri-axle',
  material_hauled: 'Stone', loads: '4', hours: '6', rate: '95', status: 'approved', status_changed_by: 'Dee Example',
  status_changed_at: '2026-04-04T13:00:00Z', notes: 'Gate code 1234 at the north lot. ' + 'x'.repeat(400) }];
const PROC_ROWS = [{ division: 'turf', project_id: 't1', source: 'bid', cost_code: '01', sub_code: '01-1', description: 'Rubber',
  quantity: 120, unit: 'TON', sca_status: null, date_needed: '2026-05-01', lead_time_days: 10, date_ordered: null, date_delivered: null,
  vendor: 'Stand-in Supply', quote_number: null, contact: null, email: null, has_po: false, bid_qty_at_send: 100, bid_unit_at_send: 'TON', attachments: 2 },
  { division: 'paving', project_id: 'p1', source: 'bid', cost_code: '10', sub_code: '10-1', description: 'Binder',
    quantity: 300, unit: 'TON', sca_status: null, date_needed: '2026-06-01', lead_time_days: 5, date_ordered: null, date_delivered: null,
    vendor: 'Stand-in Asphalt', quote_number: null, contact: null, email: null, has_po: false, bid_qty_at_send: 280, bid_unit_at_send: 'TON', attachments: 1 }];
// Paving's: status stamps made in the evening, Eastern time — the next day
// in UTC, the office's own day on the tab.
const PO_PAVING = [{ id: 'po2', po_number: 'PO-2', project_id: 'p1', supplier: 'Stand-in Asphalt', status: 'approved', title: 'Binder',
  date_created: '2026-04-05', created_by: 'Ann Example', status_changed_by: 'Eve Example', status_changed_at: '2026-04-06T01:30:00Z',
  lines: [{ qty: 5, unit_cost: 80 }] }];
const TRUCKS_PAVING = [{ id: 'tr2', tr_number: 'TR-2', project_id: 'p1', date: '2026-04-07', driver: 'Fay Example', truck_type: 'Tri-axle',
  material_hauled: 'Millings', loads: '3', hours: '5', rate: '90', status: 'pending', status_changed_by: 'Gus Example',
  status_changed_at: '2026-04-08T00:45:00Z', notes: 'Paving haul notes' }];
// Statements the database fails, for the real close readers (section 4b):
// 'fin' the bonus percentages' blob, 'ot' payroll's overtime entries, 'man'
// the daily rows' man hours.
let sqlFails = new Set();
// Payroll's days, and a split day's cost rows, for the real overtime reader
// (section 4b): { days, rows }.
let otBook = null;
const sql = (strings, ...values) => {
  const text = Array.isArray(strings) ? strings.join('?') : String(strings);
  const down = () => Promise.reject(new Error('connection reset'));
  if (sqlFails.has('fin') && /SELECT value FROM app_data/.test(text) && /:fct(_[a-z]+)?_fin_settings$/.test(String(values[0] || ''))) return down();
  if (sqlFails.has('ot') && /FROM timesheet_entries/.test(text)) return down();
  if (sqlFails.has('man') && /FROM daily_tracking/.test(text) && /labor_hours/.test(text)) return down();
  if (sqlFails.has('otsplit') && /'row' AS kind/.test(text)) return down();
  if (otBook && /'row' AS kind/.test(text)) return Promise.resolve(otBook.rows);
  if (otBook && /FROM timesheet_entries/.test(text)) return Promise.resolve(otBook.days);
  if (/SELECT value FROM app_data/.test(text)) {
    const key = String(values[0] || '');
    if (key === `${COMPANY}:fct_purchase_orders:turf`) return Promise.resolve([{ value: PO_TURF }]);
    if (key === `${COMPANY}:fct_trucking:turf`) return Promise.resolve([{ value: TRUCKS_TURF }]);
    if (key === `${COMPANY}:fct_purchase_orders:paving`) return Promise.resolve([{ value: PO_PAVING }]);
    if (key === `${COMPANY}:fct_trucking:paving`) return Promise.resolve([{ value: TRUCKS_PAVING }]);
  }
  if (/FROM procurement_items/.test(text)) return Promise.resolve(PROC_ROWS.filter(r => (values.find(Array.isArray) || []).includes(r.division)));
  return Promise.resolve([]);
};
const ctxOf = authz => ({ sql, companyCode: authz.companyCode, authz, division: null });
// The job digest's context (get_division_figures): Turf's job blobs, read
// as the real job list reader reads them.
const digestCtx = who => ({ sql: async (strings, ...values) => {
  const text = strings.join('?');
  if (/SELECT value FROM app_data/.test(text)) {
    const key = String(values[0] || '');
    if (key === `${COMPANY}:fct_projects_index`) return [{ value: { ids: TURF.map(p => p.id) } }];
    return [];
  }
  if (/SELECT key, value FROM app_data/.test(text)) {
    return (values[0] || []).map(k => { const id = String(k).split('fct_project_')[1]; const p = TURF.find(x => x.id === id); return p ? { key: k, value: p } : null; }).filter(Boolean);
  }
  return [];
}, companyCode: COMPANY, authz: who, division: 'turf' });
const stubClose = { readFinSettings: jobsMod._deps.readFinSettings, readOvertime: jobsMod._deps.readOvertime, readManHours: jobsMod._deps.readManHours };
let archivedReads = 0;
async function q(authz, input, opts = {}) {
  readThrows = new Set(opts.readThrows || []);
  closeFails = new Set(opts.closeFails || []);
  archiveFails = new Set(opts.archiveFails || []);
  infillFails = !!opts.infillFails;
  sqlFails = new Set(opts.sqlFails || []);
  extraArchived = opts.extraArchived || [];
  otBook = opts.otBook || null;
  // The real close readers (readFinSettings, readOvertime, readManHours)
  // over the stub database, instead of their stand-ins.
  if (opts.realClose) for (const k of Object.keys(stubClose)) jobsMod._deps[k] = realDeps[k];
  const realError = console.error;
  console.error = () => {};
  try { return await data.runQuery(ctxOf(authz), input); }
  finally {
    console.error = realError; readThrows = new Set(); closeFails = new Set(); archiveFails = new Set(); infillFails = false;
    sqlFails = new Set(); extraArchived = []; otBook = null;
    Object.assign(jobsMod._deps, stubClose);
  }
}
const rowsOf = r => (r && r.digest ? r.digest.rows : []);
const jobEq = name => ({ field: 'job', op: 'eq', value: name });

// ── The page's own functions, lifted ───────────────────────────────────────
function liftInvoices(src) {
  const names = ['_invAmount', '_invCents', '_invDate', '_invLines', '_invTotal', '_invByYear'];
  const body = ["const INV_LEGACY_ID = 'invoiced-to-date';"].concat(names.map(n => {
    const f = fnSource(src, n);
    if (!f) throw new Error(`${n} is not on the page`);
    return f;
  })).join('\n');
  // eslint-disable-next-line no-new-func
  return new Function(`${body}\nreturn { ${names.join(', ')} };`)();
}
function liftFns(src, names, pre = '') {
  const body = [pre].concat(names.map(n => {
    const f = fnSource(src, n);
    if (!f) throw new Error(`${n} is not on the page`);
    return f;
  })).join('\n');
  // eslint-disable-next-line no-new-func
  return new Function(`${body}\nreturn { ${names.join(', ')} };`)();
}

(async () => {

// ── 1. Port parity ──────────────────────────────────────────────────────────
console.log('\n══════════ 1. the readers are the pages\' own ══════════');
assert('api/lib/job-invoices.js exists and exports the pages\' readers',
  !!jobInv && ['_invAmount', '_invCents', '_invDate', '_invLines', '_invTotal', '_invByYear'].every(n => typeof jobInv[n] === 'function'));
if (jobInv) {
  const AMOUNTS = ['12500.5', '', 'abc', '$12,500', '-5000', ' 40 ', null, undefined, 0, 1e21, 'Infinity', '1e3', '0x10'];
  const DATES = ['2026-03-15', '', '0025-12-15', '2026-02-30', '2026-13-01', '1899-12-31', '1900-01-01', '2999-12-31', '3000-01-01',
    '2026-03-15T10:00:00Z', ' 2026-03-15 ', null, 20260315];
  const CARDS = ALL_JOBS.concat([
    { id: 'x1', invoiced: ' 12500 ' }, { id: 'x2', invoiced: '0' }, { id: 'x3', invoiced: 'abc' }, { id: 'x4', invoices: 'not a list', invoiced: '700' },
    { id: 'x5', invoices: [null, 1, 'two', { amount: '1.005' }, { amount: '2.675', date: '2026-01-01' }] }, null,
  ]);
  for (const [d, src] of Object.entries(SRC)) {
    let page;
    try { page = liftInvoices(src); } catch (e) { assert(`${d}: the readers lift from ${PAGES[d]}`, false, e.message); continue; }
    const amt = AMOUNTS.every(v => Object.is(page._invAmount(v), jobInv._invAmount(v)));
    const cents = [0.1 + 0.2, -0.004, 2.675, 1e9 + 0.005, -0].every(v => Object.is(page._invCents(v), jobInv._invCents(v)));
    const dates = DATES.every(v => page._invDate({ date: v }) === jobInv._invDate({ date: v })) && page._invDate(null) === jobInv._invDate(null);
    const cards = CARDS.every(p => J(page._invLines(p)) === J(jobInv._invLines(p)) && page._invTotal(p) === jobInv._invTotal(p)
      && J(page._invByYear(p)) === J(jobInv._invByYear(p)));
    assert(`${d} (${PAGES[d]}): _invAmount, _invCents, _invDate, _invLines, _invTotal and _invByYear agree with the port on every case`,
      amt && cents && dates && cards, J({ amt, cents, dates, cards }));
  }
  // The two a change to the lines goes through (PR 4 G3: Mathis's invoice
  // cards, kinds/invoices.js), lifted from every page and run beside the port
  // on copies of the same jobs: the list each makes its own (a job keyed in
  // before lines takes its figure in as the first line), and Invoiced to Date
  // after a line is added, changed and taken off.
  assert('api/lib/job-invoices.js exports the pages\' _invOwn and _invSync', typeof jobInv._invOwn === 'function' && typeof jobInv._invSync === 'function');
  if (typeof jobInv._invOwn === 'function' && typeof jobInv._invSync === 'function') {
    const OWN = ['_invAmount', '_invCents', '_invDate', '_invLines', '_invTotal', '_invOwn', '_invSync'];
    const copy = v => (v == null ? v : JSON.parse(JSON.stringify(v)));
    for (const [d, src] of Object.entries(SRC)) {
      let page;
      try { page = liftFns(src, OWN, "const INV_LEGACY_ID = 'invoiced-to-date';"); } catch (e) { assert(`${d}: _invOwn and _invSync lift from ${PAGES[d]}`, false, e.message); continue; }
      const bad = [];
      CARDS.filter(p => p && typeof p === 'object').forEach(p => {
        const a = copy(p), b = copy(p);
        const la = page._invOwn(a), lb = jobInv._invOwn(b);
        la.push({ id: 'new1', date: '', amount: '250.5', number: 'N-1', note: '' });
        lb.push({ id: 'new1', date: '', amount: '250.5', number: 'N-1', note: '' });
        page._invSync(a); jobInv._invSync(b);
        const s1 = J(a) === J(b);
        const at = la.findIndex(l => l && typeof l === 'object');
        if (at >= 0 && at < la.length - 1) { la[at].amount = '1.005'; lb[at].amount = '1.005'; }
        la.splice(la.length - 1, 1); lb.splice(lb.length - 1, 1);
        page._invSync(a); jobInv._invSync(b);
        if (!s1 || J(a) !== J(b) || page._invOwn(a) !== a.invoices || jobInv._invOwn(b) !== b.invoices) bad.push(p.id);
      });
      assert(`${d} (${PAGES[d]}): _invOwn and _invSync make the same record as the port on every job`, !bad.length, J(bad));
    }
    const legacy = { id: 'lg', invoiced: '5000.50' };
    jobInv._invOwn(legacy);
    assert('  a job keyed in before lines takes its figure in as one line, id invoiced-to-date, its figure as typed',
      J(legacy.invoices) === J([{ id: 'invoiced-to-date', date: '', amount: '5000.50', number: '', note: '' }]), J(legacy));
    jobInv._invSync(legacy);
    assert('  …and Invoiced to Date then reads its total (5000.5), as the page writes it', legacy.invoiced === '5000.5', J(legacy));
  }

  // The awkward lines, as the pages read them.
  assert('  a year-0025 date and 2026-02-30 read as the page reads them (no date; a date)',
    jobInv._invDate({ date: '0025-12-15' }) === '' && jobInv._invDate({ date: '2026-02-30' }) === '2026-02-30');
  assert('  "$12,500" is 0 to the page (parseFloat), never 12500', jobInv._invAmount('$12,500') === 0);
  assert('  an old Invoiced to Date figure is read only where there is no list of invoices',
    jobInv._invLines({ invoiced: '25000' }).length === 1 && jobInv._invLines({ invoiced: '25000' })[0].legacy === true
      && jobInv._invLines({ invoices: [], invoiced: '9000' }).length === 0);
  assert('  Maple Ridge\'s Invoiced to Date is the card\'s', jobInv._invTotal(MAPLE) === MAPLE_INVOICED, String(jobInv._invTotal(MAPLE)));

  // Home's per-job Left to Bill: the page's own expressions, pinned, and the port's arithmetic.
  for (const d of ['turf', 'paving']) {
    assert(`${d}: Home's Left to Bill is still each contract less its job's invoiced to date, never below 0 (the rule ported)`,
      SRC[d].includes('Math.max(0, wholeOf(j) - (j.invTotal || 0))') && SRC[d].includes('Math.max(0, (j.invTotal || 0) - wholeOf(j))'));
  }
  assert('  billing(): left to bill and over contract, and null both with no contract',
    J(jobInv.billing(100000, 40000)) === J({ leftToBill: 60000, overContract: 0 })
      && J(jobInv.billing(20000, 25000)) === J({ leftToBill: 0, overContract: 5000 })
      && J(jobInv.billing(0, 3000)) === J({ leftToBill: null, overContract: null }));
}
// Financials' bonus rules and Turf's contract-by-year readers, word for word.
for (const [d, src] of Object.entries(SRC)) {
  try {
    const page = liftFns(src, ['_finCleanBonus', '_finBonusFor', '_finIsTravel'],
      'const FIN_BONUS_DEFAULTS = { overhead: 6, target: 15, share: 50 }; const _finCents = v => Math.round(v * 100) / 100 + 0; const FIN_TRAVEL_RE = /\\btravel\\b/i; let finBonus = FIN_BONUS_DEFAULTS;');
    const S = [null, {}, { overhead: '8', target: 'x', share: 150 }, { overhead: -3, target: 12.5, share: '40' }, 'junk'];
    const clean = S.every(v => J(page._finCleanBonus(v)) === J(jobsMod._finCleanBonus(v)));
    const bonus = [[20000, 50000], [-5000, 10000], [0, 0], [1234.567, 9876.54]].every(([n, i]) =>
      S.every(v => { const s = jobsMod._finCleanBonus(v); return page._finBonusFor(n, i, s) === jobsMod._finBonusFor(n, i, s); }));
    const rows = [{ field_type: 'Travel' }, { sub_code: '19mm - Travel' }, { cost_code: 'TRAVEL' }, { sub_code: 'Traveling crew' }, { field_type: 'travel' }, {}];
    const travel = rows.every(r => page._finIsTravel(r) === jobsMod._finIsTravel(r));
    assert(`${d}: Financials' _finCleanBonus, _finBonusFor and _finIsTravel agree with jobs.js`, clean && bonus && travel, J({ clean, bonus, travel }));
    const defaults = /const FIN_BONUS_DEFAULTS = \{ overhead: 6, target: 15, share: 50 \};/.test(src);
    const key = new RegExp(`const FIN_SETTINGS_KEY = '${jobsMod.FIN_SETTINGS_KEYS[d]}';`).test(src);
    assert(`${d}: its defaults and its settings key are the ones jobs.js reads`, defaults && key);
  } catch (e) { assert(`${d}: Financials' rules lift`, false, e.message); }
}
{
  const page = liftFns(SRC.turf, ['_cyrWhole', '_homeContractYears']);
  const SPLITS = [MAPLE,
    { 'revised-amount': '90000', bidItems: [{ quantity: 10, unit_cost: 100, change_orders: [{ qty_delta: 5 }] }], 'contract-years': { rest: '2027', years: [{ year: '2025', amount: '20000' }, { year: '2026', amount: '30000', bid: '400' }] } },
    { 'contract-amount': '1000', 'contract-years': { rest: '2026', years: [{ year: '2026', amount: '5' }] } },
    { 'contract-amount': '1000', 'contract-years': { rest: '26', years: [] } },
    { 'contract-value': '5000', 'contract-years': { rest: '2026', years: [{ year: '2025', amount: '7000' }] } },
    { 'contract-years': { rest: '2026', years: [] } },
  ];
  const same = SPLITS.every(p => {
    const a = page._cyrWhole(p), b = jobsMod._cyrWhole(p);
    return J(a) === J(b) && J(page._homeContractYears(p, a.contract, a.bid)) === J(jobsMod._homeContractYears(p, b.contract, b.bid));
  });
  assert('turf: _cyrWhole and _homeContractYears agree with tracker.html on every split', same);
  assert('  Paving\'s Home reads a split the same way (its _homeContractYears is Turf\'s)',
    fnSource(SRC.paving, '_homeContractYears') === fnSource(SRC.turf, '_homeContractYears'));
}

// ── 2. The job_invoices dataset ────────────────────────────────────────────
console.log('\n══════════ 2. job invoices ══════════');
{
  const ds = data.registry.get('job_invoices');
  assert('job_invoices is registered beside the job datasets', !!ds && jobsMod.datasets.includes(ds));
  let why = null;
  try { engine.checkDataset(ds); } catch (e) { why = e.message; }
  assert('  and passes its own definition check', !!ds && why === null, why);
  assert('  its floor is level 1 and its tabs are where the contract is (the card, Cost Tracking, Financials)',
    !!ds && ds.minTier === 'basic' && J(ds.tabs) === J(['info', 'cost', 'financials']) && ds.dateField === 'date');
  assert('  its default columns are job, date, invoice #, amount and note',
    !!ds && J(ds.defaultColumns) === J(['job', 'date', 'invoice_number', 'amount', 'note']));

  const all = await q(login({ turf: 'level1' }), { dataset: 'job_invoices', filters: [jobEq('Maple Ridge Tennis Courts')],
    columns: ['date', 'invoice_number', 'amount', 'note', 'combined', 'carried_over'], limit: 100 });
  const rows = rowsOf(all);
  assert('one row per invoice on the card, nulls and junk skipped as the card skips them', rows.length === 8, all.error || J(rows));
  const total = rows.reduce((s, r) => s + (r.amount || 0), 0);
  assert('  their amounts add up to the card\'s Invoiced to Date', total === MAPLE_INVOICED, String(total));
  assert('  and the list carries that total (its Invoiced to Date) over every row matched',
    all.digest && J(all.digest.totals) === J({ amount: MAPLE_INVOICED }), J(all.digest && all.digest.totals));
  const short = await q(login({ turf: 'level1' }), { dataset: 'job_invoices', filters: [jobEq('Maple Ridge Tennis Courts')], columns: ['date', 'amount'], limit: 2 });
  assert('  even when fewer rows are shown than matched', short.digest && short.digest.truncated === true && short.digest.totals.amount === MAPLE_INVOICED,
    J(short.digest && { t: short.digest.totals, tr: short.digest.truncated }));
  const noAmt = await q(login({ turf: 'level1' }), { dataset: 'job_invoices', filters: [jobEq('Maple Ridge Tennis Courts')], columns: ['date', 'note'] });
  assert('  and no total where the amount column was not asked for', noAmt.digest && !('totals' in noAmt.digest), J(noAmt.digest && noAmt.digest.totals));
  const byNo = Object.fromEntries(rows.map(r => [r.invoice_number, r]));
  assert('  a credit is a negative amount', byNo['CR-7'] && byNo['CR-7'].amount === -5000);
  assert('  "$12,500" is no amount (the card counts 0), never $12,500', byNo['INV-1006'] && byNo['INV-1006'].amount === null, J(byNo['INV-1006']));
  assert('  a year-0025 date is no date; 2026-02-30 stands, as on the card',
    byNo['INV-1004'] && byNo['INV-1004'].date === null && byNo['INV-1005'] && byNo['INV-1005'].date === '2026-02-30');
  assert('  a share of a combined invoice is marked', byNo['INV-2000'] && byNo['INV-2000'].combined === true && byNo['INV-1002'].combined === false);

  const legacy = await q(login({ turf: 'level1' }), { dataset: 'job_invoices', filters: [jobEq('Cedar Run Fields')], columns: ['date', 'invoice_number', 'amount', 'carried_over'] });
  assert('a job keyed in before invoice lines: its Invoiced to Date as one undated line, carried over',
    J(rowsOf(legacy)) === J([{ date: null, invoice_number: null, amount: 25000, carried_over: true }]), legacy.error || J(rowsOf(legacy)));

  const none = await q(login({ turf: 'level1' }), { dataset: 'job_invoices', filters: [jobEq('Pine Point Yard')] });
  assert('a real job with no invoices is the empty answer — never a correction to another job\'s name',
    !none.error && !!none.digest && rowsOf(none).length === 0 && none.digest.matchedRows === 0, none.error || J(none.digest && none.digest.rows));
  assert('  and no job name is flagged as unmatched', !('unmatchedJobs' in none.digest), J(none.digest.unmatchedJobs));
  const far = await q(login({ turf: 'level1' }), { dataset: 'job_invoices', filters: [jobEq('Zanzibar Quay')] });
  assert('a job name like none this login can read: the empty answer names it as matching no job, so it is never read as no invoices',
    !far.error && rowsOf(far).length === 0 && J(far.digest.unmatchedJobs) === J(['Zanzibar Quay'])
      && far.digest.limits.some(l => /never say the job has no rows/.test(l)), far.error || J(far.digest));
  const otherDiv = await q(login({ paving: 'level1' }), { dataset: 'job_invoices', filters: [jobEq('Maple Ridge Tennis Courts')] });
  assert('  so is another division\'s job, asked by a login without it — and that division is never named',
    !otherDiv.error && rowsOf(otherDiv).length === 0 && J(otherDiv.digest.unmatchedJobs) === J(['Maple Ridge Tennis Courts'])
      && !/Turf/.test(J(otherDiv)), otherDiv.error || J(otherDiv.digest));
  const listWins = await q(login({ turf: 'level1' }), { dataset: 'job_invoices', filters: [jobEq('Birch Hollow Park')] });
  assert('an empty list of invoices beside an old figure is no invoices, as on the card', !listWins.error && rowsOf(listWins).length === 0, listWins.error);
  const typo = await q(login({ turf: 'level1' }), { dataset: 'job_invoices', filters: [jobEq('Maple Rdge Tennis Courts')] });
  assert('a misspelt job gets the closest-name correction',
    !!typo.error && /closest job names this user can read: "Maple Ridge Tennis Courts"/.test(typo.error), typo.error || J(rowsOf(typo)));

  // By year: the card's table, for every job, against the page.
  const page = liftInvoices(SRC.turf);
  let yearsOk = true, bad = '';
  for (const p of ALL_JOBS) {
    const r = await q(ADMIN, { dataset: 'job_invoices', filters: [jobEq(p['project-name'])], group_by: ['date:year'], metrics: [{ fn: 'sum', field: 'amount' }] });
    const got = {};
    for (const g of rowsOf(r)) got[g.date_year == null ? '' : g.date_year] = g.sum_amount;
    const want = page._invByYear(p);
    // A year whose lines hold no number at all is a group with no sum (null),
    // where the page writes 0: compare those as 0.
    const norm = o => J(Object.keys(o).sort().map(k => [k, o[k] == null ? 0 : o[k]]));
    if (norm(got) !== norm(want)) { yearsOk = false; bad += `${p['project-name']}: ${J(got)} vs ${J(want)}; `; }
  }
  assert('grouped by date:year, every job\'s groups are the card\'s invoiced by year (the null group is No date)', yearsOk, bad);
  const undated = await q(ADMIN, { dataset: 'job_invoices', filters: [jobEq('Maple Ridge Tennis Courts')], group_by: ['date:year'], metrics: [{ fn: 'sum', field: 'amount' }] });
  const nd = rowsOf(undated).find(g => g.date_year == null);
  assert('  the No date group is the undated lines\' total (the retention billed and the year-0025 line)', nd && nd.sum_amount === 11000, J(rowsOf(undated)));
  assert('  and the groups add up to invoiced to date', undated.digest && undated.digest.totals.sum_amount === MAPLE_INVOICED, J(undated.digest && undated.digest.totals));
  const win = await q(ADMIN, { dataset: 'job_invoices', filters: [jobEq('Maple Ridge Tennis Courts')], date_from: '2026-01-01', columns: ['invoice_number'] });
  assert('a date window leaves the undated lines out', !!win.digest && !rowsOf(win).some(r => ['INV-1003', 'INV-1004'].includes(r.invoice_number))
    && rowsOf(win).length === 5, J(rowsOf(win)));

  // Unreadable is never none.
  const part = await q(ADMIN, { dataset: 'job_invoices', metrics: [{ fn: 'sum', field: 'amount' }], group_by: ['division'] }, { readThrows: ['kiewit'] });
  assert('a division whose job list could not be read is named as unreadable, never given no invoices or $0',
    !!part.digest && part.digest.unreadable.includes('Kiewit Pinetree') && !rowsOf(part).some(r => r.division === 'kiewit'), part.error || J(part.digest));
  const gone = await q(login({ kiewit: 'level1' }), { dataset: 'job_invoices', filters: [jobEq('Granite Yard')] }, { readThrows: ['kiewit'] });
  assert('  and where every division read failed, the answer is that it could not be read — never an empty list',
    !!gone.error && /could not be read just now/.test(gone.error) && /never as zero/.test(gone.error), gone.error || J(gone.digest));
  const lim = ((all.digest && all.digest.limits) || []).join(' | ');
  assert('its limits say a year whose invoices net to $0 is a 0 group, which the card\'s table leaves out',
    /A year whose invoices net to \$0 .* comes back as a 0 group; the card's table leaves such a year out/.test(lim), lim.slice(0, 300));
  assert('its limits say no rows is no invoices yet, never untracked; credits count; undated is its own group; combined shares are already split; PO invoices are suppliers\' bills',
    /no invoices yet/.test(lim) && /Never say a job's billing or invoicing is not tracked/.test(lim) && /credit is a negative amount/.test(lim)
      && /No date/.test(lim) && /combined/.test(lim) && /SUPPLIERS billed the company/.test(lim), lim.slice(0, 400));
  const told = J(Object.assign({}, all.digest, { rows: undefined }));
  assert('  and name no division', !/\bturf\b|\bpaving\b|\bkiewit\b|\bmansio\b|Turf Management/i.test(told.replace(/"divisions":\[[^\]]*\]/, '')),
    (told.match(/.{30}\b(turf|paving|kiewit|mansio)\b.{30}/i) || [''])[0]);
}

// ── 3. Every new field, per level ──────────────────────────────────────────
console.log('\n══════════ 3. per level ══════════');
const CARD_FIELDS = ['original_contract', 'revised_contract', 'contract_value', 'invoiced_to_date', 'invoice_count', 'retention_pct'];
const DETAIL_FIELDS = ['field_area', 'field_area_unit', 'contract_days', 'address', 'client_contact', 'site', 'scope', 'notes',
  'hidden_from_rollup', 'hidden_from_scheduler', 'pinned'];
const MONEY_FIELDS = ['left_to_bill', 'over_contract', 'net_profit', 'bonus_amount', 'man_hours', 'ot_hours', 'home_year'];
const JOB_OF = { turf: 'Maple Ridge Tennis Courts', paving: 'Willow Creek Lot', kiewit: 'Granite Yard', mansio: 'Quartz Basin' };
const LOGINS = {
  turf:   { sales: { turf: 'sales' }, level1: { turf: 'level1' }, level2: { turf: 'level2' }, level3: { turf: 'level3' }, admin: { turf: 'admin' } },
  paving: { sales: { paving: 'sales' }, level1: { paving: 'level1' }, level2: { paving: 'level2' }, level3: { paving: 'level3' }, admin: { paving: 'admin' } },
  kiewit: { sales: { kiewit: 'sales' }, level1: { kiewit: 'level1' }, level2: { kiewit: 'level2' }, level3: { kiewit: 'level3' }, admin: { kiewit: 'admin' } },
  mansio: { level1: { mansio: 'level1' }, level2: { mansio: 'level2' }, level3: { mansio: 'level3' } },
};
// A login that holds none of the division (the other job divisions at level 3).
const WITHOUT = { turf: { paving: 'level3' }, paving: { turf: 'level3' }, kiewit: { turf: 'level3' }, mansio: { paving: 'level3' } };
const LABEL = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' };
const HAS_ID = /\b[a-z]+_[a-z_]+\b/;

for (const d of Object.keys(LOGINS)) {
  for (const [lvl, roles] of Object.entries(LOGINS[d])) {
    const who = login(roles);
    const sales = lvl === 'sales';
    const full = lvl === 'level3' || lvl === 'admin';
    // A Kiewit 'sales' value is no access there.
    const none = sales && d === 'kiewit';
    const tag = `${d} ${lvl}`;

    const inv = await q(who, { dataset: 'job_invoices', filters: [jobEq(JOB_OF[d])], columns: ['date', 'invoice_number', 'amount', 'note'] });
    if (none) {
      assert(`${tag}: no access — job invoices refused and Kiewit never named`, !!inv.error && !/Kiewit/.test(inv.error) && !rowsOf(inv).length, inv.error || J(rowsOf(inv)));
    } else if (sales) {
      assert(`${tag}: job invoices refused with the plain-words reason`,
        !!inv.error && /Job invoices needs level 1 or above in this division; this login holds the sales level/.test(inv.error), inv.error || J(rowsOf(inv)));
    } else {
      const p = PROJECTS[d].find(x => x['project-name'] === JOB_OF[d]);
      const sum = rowsOf(inv).reduce((s, r) => s + (r.amount || 0), 0);
      assert(`${tag}: reads the job's invoices, adding up to its Invoiced to Date`, !inv.error && rowsOf(inv).length > 0 && sum === jobInv._invTotal(p), inv.error || J(rowsOf(inv)));
    }

    const card = await q(who, { dataset: 'jobs', filters: [jobEq(JOB_OF[d])], columns: ['job'].concat(CARD_FIELDS) });
    if (sales) {
      assert(`${tag}: the card's billing and contract boxes refused`, !!card.error && !rowsOf(card).length
        && (none || /level 1 or above in this division; this login holds the sales level/.test(card.error)) && !HAS_ID.test(card.error.replace(/query_data|excludedDivisions/g, '')), card.error || J(rowsOf(card)));
    } else {
      const r = rowsOf(card)[0] || {};
      assert(`${tag}: reads invoiced to date, invoices, retention % and the three contract boxes`,
        !card.error && CARD_FIELDS.every(f => f in r) && typeof r.invoiced_to_date === 'number' && r.invoice_count >= 1, card.error || J(r));
    }

    const det = await q(who, { dataset: 'jobs', filters: [jobEq(JOB_OF[d])], columns: ['job'].concat(DETAIL_FIELDS) });
    if (sales) {
      assert(`${tag}: the card's Project Details refused`, !!det.error && !rowsOf(det).length, det.error);
      // One field at a time: a query refused for the others would hide one
      // field given to sales by mistake.
      const leaked = [];
      for (const f of CARD_FIELDS.concat(DETAIL_FIELDS)) {
        const one = await q(who, { dataset: 'jobs', filters: [jobEq(JOB_OF[d])], columns: ['job', f] });
        if (!one.error || rowsOf(one).length) leaked.push(`${f}: ${J(rowsOf(one))}`);
      }
      assert(`${tag}: each of the card's billing, contract and Project Details fields asked for alone is refused, with no rows`,
        leaked.length === 0, leaked.join('; '));
    } else {
      const r = rowsOf(det)[0] || {};
      assert(`${tag}: reads the card's Project Details (field area in ${r.field_area_unit})`, !det.error && DETAIL_FIELDS.every(f => f in r)
        && r.field_area_unit === (d === 'turf' ? 'Sq Ft' : 'Sq Yd') && (d === 'turf' || r.site === null), det.error || J(r));
    }

    for (const f of MONEY_FIELDS) {
      const m = await q(who, { dataset: 'jobs', filters: [jobEq(JOB_OF[d])], columns: ['job', f] });
      if (full) {
        assert(`${tag}: reads ${f}`, !m.error && rowsOf(m).length === 1 && f in rowsOf(m)[0], m.error || J(rowsOf(m)));
      } else if (sales) {
        assert(`${tag}: ${f} refused`, !!m.error && !rowsOf(m).length, m.error);
      } else {
        assert(`${tag}: ${f} refused with the tab reason, by its label`,
          !!m.error && /on the Cost Tracking and Financials tabs, none of which level [12] opens in/.test(m.error)
            && m.error.includes(jobsMod.datasets[0].fields[f].label) && !m.error.includes(f), m.error || J(rowsOf(m)));
      }
    }
  }
  // A login without the division: never offered, never named.
  const out = login(WITHOUT[d]);
  const cat = data.catalogFor(out);
  const r = await q(out, { dataset: 'job_invoices', filters: [{ field: 'division', op: 'eq', value: d }] });
  const said = J(r) + J(cat.filter(x => x.key === 'job_invoices'));
  assert(`a login without ${d}: none of its invoices, and ${LABEL[d]} never named`,
    !rowsOf(r).some(x => x.division === d) && !said.includes(LABEL[d]), said.slice(0, 300));
  // Nor any of the card's fields or the level 3 figures of its jobs, asked
  // for by the division or by the job's name.
  const outSeen = [];
  for (const f of CARD_FIELDS.concat(DETAIL_FIELDS, MONEY_FIELDS)) {
    for (const filt of [{ field: 'division', op: 'eq', value: d }, jobEq(JOB_OF[d])]) {
      const one = await q(out, { dataset: 'jobs', filters: [filt], columns: ['job', f] });
      if (rowsOf(one).some(x => x.job === JOB_OF[d]) || J(one).includes(LABEL[d])) outSeen.push(`${f}: ${J(one).slice(0, 120)}`);
    }
  }
  assert(`a login without ${d}: no card, Project Details or level 3 figure of its jobs, field by field, and ${LABEL[d]} never named`,
    outSeen.length === 0, outSeen.join('; '));
}

// The figures, read at level 3 and admin.
console.log('\n══════════ 4. the figures ══════════');
{
  // A query takes at most 20 columns: the money and the Project Details apart.
  const money = await q(ADMIN, { dataset: 'jobs', limit: 100, columns: ['job', 'contract', 'original_contract', 'revised_contract', 'contract_value',
    'invoiced_to_date', 'invoice_count', 'retention_pct', 'left_to_bill', 'over_contract', 'net_profit', 'bonus_amount', 'man_hours', 'ot_hours', 'home_year'] });
  const details = await q(ADMIN, { dataset: 'jobs', limit: 100, columns: ['job'].concat(DETAIL_FIELDS) });
  assert('level 3 reads every new jobs field across the divisions', !money.error && !details.error && rowsOf(money).length === ALL_JOBS.length,
    money.error || details.error);
  const by = {};
  for (const r of rowsOf(money).concat(rowsOf(details))) by[r.job] = Object.assign(by[r.job] || {}, r);
  const m = by['Maple Ridge Tennis Courts'] || {};
  assert('Turf: the three boxes as typed, and contract is the revised amount',
    m.original_contract === 100000 && m.revised_contract === 120000 && m.contract_value === 110000 && m.contract === 120000, J(m));
  assert('  invoiced to date, the number of invoices and retention %', m.invoiced_to_date === MAPLE_INVOICED && m.invoice_count === 8 && m.retention_pct === 10, J(m));
  assert('  left to bill is the contract less invoiced to date', m.left_to_bill === 5000 && m.over_contract === 0, J(m));
  // Net profit 115000 − 30000 = 85000; bonus 50% × (85000 − 21% × 115000) = 30425.
  assert('  net profit is invoiced less actual, bonus as Financials works it', m.net_profit === 85000 && m.bonus_amount === 30425, J(m));
  assert('  man hours and OT hours as Financials reads them, and the year set by hand', m.man_hours === 400 && m.ot_hours === 12.5 && m.home_year === '2026', J(m));
  assert('  Project Details as the card shows them, and the scope cut with "…"',
    m.field_area === 75000 && m.contract_days === 90 && m.address === '100 Maple Ave' && m.client_contact === 'Pat Example' && m.site === 'Maple Campus'
      && m.hidden_from_rollup === true && m.hidden_from_scheduler === false && m.pinned === true && m.notes === 'Night work only'
      && typeof m.scope === 'string' && m.scope.length === 600 && m.scope.endsWith('…'), J(m));
  const cedar = by['Cedar Run Fields'] || {};
  assert('Cedar Run: its old Invoiced to Date figure, one invoice, against the contract value',
    cedar.invoiced_to_date === 25000 && cedar.invoice_count === 1 && cedar.left_to_bill === 55000 && cedar.retention_pct === null && cedar.man_hours === 80 && cedar.ot_hours === 0, J(cedar));
  const pine = by['Pine Point Yard'] || {};
  assert('Pine Point: no invoices is invoiced to date 0 with 0 invoices, the whole contract left to bill, and no net profit or bonus (blank, as Financials)',
    pine.invoiced_to_date === 0 && pine.invoice_count === 0 && pine.left_to_bill === 50000 && pine.net_profit === null && pine.bonus_amount === null, J(pine));
  assert('  a job with no daily entries and no payroll overtime has 0 man hours and 0 OT hours, as Financials shows it — not unknown',
    pine.man_hours === 0 && pine.ot_hours === 0, J(pine));
  const aspen = by['Aspen Lane Field'] || {};
  assert('Aspen Lane: no contract on file — left to bill and over contract unknown (null), never $0', aspen.left_to_bill === null && aspen.over_contract === null && aspen.invoiced_to_date === 3000, J(aspen));
  const elm = by['Elm Court'] || {};
  assert('Elm Court: billed past its contract — nothing left, $5,000 over', elm.left_to_bill === 0 && elm.over_contract === 5000, J(elm));
  const willow = by['Willow Creek Lot'] || {};
  assert('Paving: original is the contract amount, revised is original plus change orders (the stale stored figure is not read)',
    willow.original_contract === 200000 && willow.revised_contract === 210000 && willow.contract === 210000 && willow.contract_value === null, J(willow));
  assert('  a Site value left on a Paving or Kiewit job is not given: only Turf\'s card has a Site box',
    willow.site === null && (by['Granite Yard'] || {}).site === null && !J(rowsOf(details)).includes('Stray Site Text'), J([willow.site, (by['Granite Yard'] || {}).site]));
  // Paving's bonus percentages are its own: 40% × (10000 − 20% × 50000) = 0.
  assert('  its bonus works from Paving\'s own percentages', willow.net_profit === 10000 && willow.bonus_amount === 0, J(willow));
  const spruce = by['Spruce Road'] || {};
  assert('Paving: a blank contract amount reads the contract value as the original, as its card\'s note says',
    spruce.original_contract === 70000 && spruce.revised_contract === null && spruce.contract_value === 70000 && spruce.invoiced_to_date === 30000, J(spruce));
  const granite = by['Granite Yard'] || {};
  assert('Kiewit: the contract value box, invoiced to date and retention', granite.contract_value === 900000 && granite.invoiced_to_date === 100000
    && granite.retention_pct === 5 && granite.field_area === 12000 && granite.site === null, J(granite));
  assert('  defaults where a division saved no bonus percentages (Kiewit): 50% × (−200000 − 21% × 100000)',
    granite.bonus_amount === -110500, J(granite));

  // A read that fails is named and its figure unknown — never $0 or 0 hours.
  // The rows are all there, so it is named as a figure that could not be
  // read (unreadFigures), never as missing rows (unreadable).
  for (const [fail, field, word] of [['bonus', 'bonus_amount', 'bonus percentages'], ['ot', 'ot_hours', 'overtime'], ['man', 'man_hours', 'man hours']]) {
    const r = await q(ADMIN, { dataset: 'jobs', filters: [jobEq('Maple Ridge Tennis Courts')], columns: ['job', field, 'invoiced_to_date'] }, { closeFails: [fail] });
    const row = rowsOf(r)[0] || {};
    assert(`a failed read of the ${word}: ${field} is null and named as a figure that could not be read, never 0 — and never as missing rows`,
      !r.error && row[field] === null && row.invoiced_to_date === MAPLE_INVOICED
        && (r.digest.unreadFigures || []).some(u => u.includes(word) && u.includes('Turf Management')) && r.digest.unreadable.length === 0
        && r.digest.limits.some(l => /every row is in the answer, but the figure it gives is blank/.test(l) && /never that the rows are missing/.test(l)),
      r.error || J(r.digest && { row, unreadable: r.digest.unreadable, unreadFigures: r.digest.unreadFigures }));
  }
  const notAsked = await q(ADMIN, { dataset: 'jobs', filters: [jobEq('Maple Ridge Tennis Courts')], columns: ['job', 'invoiced_to_date'] }, { closeFails: ['bonus', 'ot', 'man'] });
  assert('  and a query that asks for none of them makes none of those reads', !notAsked.error && notAsked.digest.unreadable.length === 0 && !('unreadFigures' in notAsked.digest),
    J(notAsked.digest && [notAsked.digest.unreadable, notAsked.digest.unreadFigures]));
  // A failed bonus read is about one figure: the job-name checks still run.
  const typoB = await q(ADMIN, { dataset: 'jobs', filters: [jobEq('Maple Ridge Tennis Court')], columns: ['job', 'net_profit', 'bonus_amount'] }, { closeFails: ['bonus'] });
  assert('  with the bonus percentages unreadable, a misspelt job still gets the closest-name correction, not an empty answer blamed on the settings',
    !!typoB.error && /closest job names this user can read: "Maple Ridge Tennis Courts"/.test(typoB.error), typoB.error || J(typoB.digest));
  const archB = await q(ADMIN, { dataset: 'jobs', filters: [jobEq('Old Oak Field')], columns: ['job', 'net_profit', 'bonus_amount'] }, { closeFails: ['bonus'] });
  assert('  and an archived job is still said to be archived',
    !archB.error && rowsOf(archB).length === 0 && J(archB.digest.archivedJobs) === J(['Old Oak Field']), archB.error || J(archB.digest));

  // ── 4b. The real close readers, over a database that fails ──
  // Each reader's own failure path, not a stand-in that throws: a blob read
  // that comes back not ok, or a statement the database refuses, is a
  // figure that could not be read — never the default percentages, no
  // overtime or no man hours.
  {
    const cols = ['job', 'net_profit', 'bonus_amount', 'ot_hours', 'man_hours'];
    const ok = await q(ADMIN, { dataset: 'jobs', filters: [jobEq('Maple Ridge Tennis Courts')], columns: cols }, { realClose: true });
    const r0 = rowsOf(ok)[0] || {};
    assert('the real close readers over a database with nothing saved: the default percentages (none saved yet), and 0 overtime and man hours',
      !ok.error && r0.bonus_amount === 30425 && r0.ot_hours === 0 && r0.man_hours === 0 && !('unreadFigures' in ok.digest), ok.error || J({ r0, u: ok.digest.unreadFigures }));
    for (const [fail, field, word] of [['fin', 'bonus_amount', 'bonus percentages'], ['ot', 'ot_hours', 'overtime'], ['man', 'man_hours', 'man hours']]) {
      const r = await q(ADMIN, { dataset: 'jobs', filters: [jobEq('Maple Ridge Tennis Courts')], columns: cols }, { realClose: true, sqlFails: [fail] });
      const row = rowsOf(r)[0] || {};
      assert(`  the real reader of the ${word}, its database read failing: ${field} is null and named, never worked from defaults or 0`,
        !r.error && row[field] === null && (r.digest.unreadFigures || []).some(u => u.includes(word)) && row.net_profit === 85000,
        r.error || J({ row, u: r.digest && r.digest.unreadFigures }));
    }
    // A worker's week through the real overtime reader: 40 hours on Maple
    // Ridge Monday to Thursday, then Friday on Maple Ridge with 4 h sent to
    // Cedar Run by payroll's split. All of Friday is overtime: Maple Ridge
    // keeps 6 (its 5 h of work and the drive) and Cedar Run has the 4 it was
    // sent, as Reports > Projects and the OT Hours column post it.
    const days = ['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11'].map((d, i) => ({
      id: String(9100 + i), username: 'testworker', entry_type: 'daily', status: 'approved', division: 'turf', job_id: 't1',
      work_date: d, created_at: `${d} 17:00:00+00`, computed_hours: 9, travel_hours: 1,
      haul_type: null, haul_hours: null, haul_off_site_hours: null, truck_unit: null, time_off_hours: null,
    }));
    const rows = [
      { kind: 'row', entry_id: '9104', division: 'turf', project_id: 't1', labor_hours: 5, field_type: 'Labor' },
      { kind: 'row', entry_id: '9104', division: 'turf', project_id: 't1', labor_hours: 1, field_type: 'Travel' },
      { kind: 'row', entry_id: '9104', division: 'turf', project_id: 't2', labor_hours: 4, field_type: 'Labor' },
    ];
    const sp = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'job', op: 'in', value: ['Maple Ridge Tennis Courts', 'Cedar Run Fields'] }], columns: ['job', 'ot_hours'] },
      { realClose: true, otBook: { days, rows } });
    const byJob = Object.fromEntries(rowsOf(sp).map(x => [x.job, x.ot_hours]));
    assert('  a split day past forty through the real overtime reader: Maple Ridge keeps 6 h of its overtime and Cedar Run, sent 4 h of it, has those 4',
      !sp.error && byJob['Maple Ridge Tennis Courts'] === 6 && byJob['Cedar Run Fields'] === 4, sp.error || J(byJob));
    const spf = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'job', op: 'in', value: ['Maple Ridge Tennis Courts', 'Cedar Run Fields'] }], columns: ['job', 'ot_hours'] },
      { realClose: true, otBook: { days, rows }, sqlFails: ['otsplit'] });
    assert('  and with that split day\'s parts unreadable, the overtime is null and named — never the day whole on the job it was filed on',
      !spf.error && rowsOf(spf).length === 2 && rowsOf(spf).every(x => x.ot_hours === null) && (spf.digest.unreadFigures || []).some(u => u.includes('overtime')),
      spf.error || J({ rows: rowsOf(spf), u: spf.digest && spf.digest.unreadFigures }));
  }

  // The contract by year (Turf).
  const cy = await q(login({ turf: 'level1' }), { dataset: 'contract_years', filters: [jobEq('Maple Ridge Tennis Courts')], columns: ['year', 'contract', 'share_pct', 'takes_rest'] });
  assert('contract by year: each year\'s part, its share and the year that takes the rest, at level 1',
    J(rowsOf(cy)) === J([{ year: '2025', contract: 30000, share_pct: 25, takes_rest: false }, { year: '2026', contract: 90000, share_pct: 75, takes_rest: true }]),
    cy.error || J(rowsOf(cy)));
  for (const lvl of ['level1', 'level2']) {
    const b = await q(login({ turf: lvl }), { dataset: 'contract_years', filters: [jobEq('Maple Ridge Tennis Courts')], columns: ['year', 'bid'] });
    assert(`  each year's bid budget refused at ${lvl}, with the tab reason`, !!b.error && /Bid budget part is on the Cost Tracking and Financials tabs/.test(b.error), b.error || J(rowsOf(b)));
  }
  const b3 = await q(login({ turf: 'level3' }), { dataset: 'contract_years', filters: [jobEq('Maple Ridge Tennis Courts')], columns: ['year', 'bid'] });
  assert('  and given at level 3: the year\'s kept bid, the rest year the rest of the budget',
    J(rowsOf(b3)) === J([{ year: '2025', bid: 20000 }, { year: '2026', bid: 30000 }]), b3.error || J(rowsOf(b3)));
  const cs = await q(login({ turf: 'sales' }), { dataset: 'contract_years', filters: [jobEq('Maple Ridge Tennis Courts')] });
  assert('  the sales level is refused it', !!cs.error && /Contract by year needs level 1 or above/.test(cs.error), cs.error);
  const cp = await q(login({ paving: 'level3' }), { dataset: 'contract_years' });
  assert('  a Paving login is not offered it (only Turf\'s card has the editor), and Turf is not named',
    !!cp.error && !/Turf/.test(cp.error) && !data.catalogFor(login({ paving: 'level3' })).some(x => x.key === 'contract_years'), cp.error);
  // No level of a Paving, Kiewit or Mansio login has it: never put down to
  // their level, which would send them to ask for a higher one.
  for (const [who, tag] of [[login({ paving: 'level3' }), 'Paving level 3'], [login({ kiewit: 'admin' }), 'Kiewit admin'], [login({ mansio: 'level3' }), 'Mansio level 3']]) {
    for (const key of ['contract_years', 'archived_jobs', 'infill_entries']) {
      const r = await q(who, { dataset: key });
      assert(`  ${tag} asking for ${key.replace(/_/g, ' ')}: not kept for their divisions — not "not at this access level", and no division named`,
        !!r.error && /kept only for divisions they do not work in, so it is not a matter of their access level/.test(r.error)
          && !/at this user's access level/.test(r.error) && !/Turf|Paving|Kiewit|Mansio/.test(r.error), r.error);
    }
  }
  const tsCy = await q(login({ turf: 'sales', paving: 'level3' }), { dataset: 'contract_years' });
  assert('  a login that holds Turf below the floor still gets its level as the reason',
    !!tsCy.error && /Contract by year needs level 1 or above in this division; this login holds the sales level/.test(tsCy.error), tsCy.error);
  const noSplit = await q(ADMIN, { dataset: 'contract_years', filters: [jobEq('Cedar Run Fields')] });
  assert('  a job with no split is the empty answer', !noSplit.error && rowsOf(noSplit).length === 0, noSplit.error);
}

// ── 5. What the model is told ──────────────────────────────────────────────
console.log('\n══════════ 5. what the model is told ══════════');
{
  const toolFor = (scope, division, who) => tools_.toolsFor(scope, division, who, { renders: ['query'] }).find(t => t.name === 'query_data');
  const l1 = toolFor(['turf'], 'turf', login({ turf: 'level1' }));
  assert('the query_data tool offers job_invoices to level 1, and says what it is',
    !!l1 && l1.input_schema.properties.dataset.enum.includes('job_invoices') && /What a job billed its owner is job_invoices/.test(l1.description)
      && /never say its billing is not tracked/.test(l1.description), l1 && J(l1.input_schema.properties.dataset.enum));
  const sl = toolFor(['turf'], 'turf', login({ turf: 'sales' }));
  assert('  and not to the sales level, whose tool says nothing of job invoices',
    !!sl && !sl.input_schema.properties.dataset.enum.includes('job_invoices') && !/job_invoices/.test(sl.description)
      && !sl.description.includes(SECRET_NUMBER), sl && J(sl.input_schema.properties.dataset.enum));
  const gdf = tools_.toolsFor(['turf'], 'turf', login({ turf: 'level1' }), { renders: ['query'] }).find(t => t.name === 'get_division_figures');
  assert('get_division_figures names invoiced to date among a job\'s figures, and sends invoices to query_data',
    !!gdf && /contract, invoiced to date, cost, profit, projection/.test(gdf.input_schema.properties.job.description)
      && /its invoices, change orders/.test(gdf.input_schema.properties.job.description));

  // No invoice text, anywhere, for sales.
  const salesWho = login({ turf: 'sales' });
  const seen = J([
    await q(salesWho, { dataset: 'job_invoices', filters: [jobEq(JOB_OF.turf)] }),
    await q(salesWho, { dataset: 'job_invoices' }),
    await q(salesWho, { dataset: 'jobs', columns: ['job', 'invoiced_to_date'] }),
    await q(salesWho, { dataset: 'jobs' }),
    data.catalogFor(salesWho), sl,
  ]);
  assert('the sales level never sees an invoice number, note or Invoiced to Date in any result, refusal, catalogue or tool',
    !seen.includes(SECRET_NUMBER) && !seen.includes(SECRET_NOTE) && !seen.includes(String(MAPLE_INVOICED)), seen.slice(0, 300));

  // A level refusal names fields by their labels.
  const refused = await q(login({ turf: 'level1' }), { dataset: 'jobs', columns: ['job', 'projected_profit', 'left_to_bill'] });
  assert('a level refusal names fields by their labels, never their ids',
    !!refused.error && /Projected profit/.test(refused.error) && /Left to bill/.test(refused.error) && !/projected_profit|left_to_bill/.test(refused.error), refused.error);
  const salesRef = await q(login({ turf: 'sales' }), { dataset: 'jobs', columns: ['job', 'projected_profit'] });
  assert('  and so does the sales level\'s', !!salesRef.error && /Projected profit needs level 3 or admin in this division/.test(salesRef.error)
    && !/projected_profit/.test(salesRef.error), salesRef.error);

  // The job digest (get_division_figures).
  const dc = digestCtx;
  const realErr = console.error; console.error = () => {};
  let d1, d3, ds;
  try {
    d1 = await digests.jobDigest(dc(login({ turf: 'level1' })), 'turf', { job: 'Maple Ridge' });
    d3 = await digests.jobDigest(dc(login({ turf: 'level3' })), 'turf', { job: 'Maple Ridge' });
    ds = await digests.jobDigest(dc(login({ turf: 'sales' })), 'turf', { job: 'Maple Ridge' });
  } finally { console.error = realErr; }
  const r1 = (d1.rows || [])[0] || {}, r3 = (d3.rows || [])[0] || {}, rs = (ds.rows || [])[0] || {};
  assert('the level 1 job digest carries invoiced to date and retention %', r1.invoicedToDate === MAPLE_INVOICED && r1.retentionPct === 10 && !('actualCost' in r1), J(r1));
  assert('  the level 3 one too', r3.invoicedToDate === MAPLE_INVOICED && r3.retentionPct === 10, J(r3));
  assert('  the sales one does not, and its covers and limits say the level leaves invoices out — never that billing is not tracked',
    !('invoicedToDate' in rs) && !('retentionPct' in rs) && !J(ds).includes(String(MAPLE_INVOICED))
      && ds.covers.some(c => /invoices, invoiced to date, retention/.test(c) && /NOT here/.test(c))
      && ds.limits.some(l => /never describe the absence as the job having no cost, no contract or no invoices on file, or as its billing not being tracked/.test(l)),
    J({ rs, covers: ds.covers }));
  assert('  and the level 1 and level 3 covers name invoiced to date, with the limit that a job\'s billing is always kept',
    d1.covers.some(c => /invoiced to date and retention/.test(c)) && d3.covers.some(c => /invoiced to date and retention/.test(c))
      && d1.limits.some(l => /Never say a job's billing or invoicing is not tracked/.test(l)) && d3.limits.some(l => /Never say a job's billing or invoicing is not tracked/.test(l)));
  const pine = await (async () => {
    console.error = () => {};
    try { return await digests.jobDigest(dc(login({ turf: 'level1' })), 'turf', { job: 'Pine Point' }); } finally { console.error = realErr; }
  })();
  const rp = (pine.rows || [])[0] || {};
  assert('  a job with no invoices reads invoiced to date 0 (no invoices yet), not null', rp.invoicedToDate === 0, J(rp));
}

// ── 6. The Bid Items view, archived jobs, small fields, infill entries ─────
console.log('\n══════════ 6. Bid Items view (Plan / Day, quantity change orders) ══════════');
{
  // Plan / Day and each quantity change order are shown in the Bid Items
  // view — Turf level 2 up (cost-free at 2), Paving, Kiewit and Mansio level
  // 3 up — and Cost Tracking; nowhere else below level 3.
  const OPEN = { turf: { level1: false, level2: true, level3: true, admin: true }, paving: { level1: false, level2: false, level3: true, admin: true } };
  const JOB = { turf: 'Cedar Run Fields', paving: 'Spruce Road' };
  for (const d of ['turf', 'paving']) {
    for (const [lvl, open] of Object.entries(OPEN[d])) {
      const who = login({ [d]: lvl });
      const plan = await q(who, { dataset: 'bid_lines', filters: [jobEq(JOB[d])], columns: ['job', 'sub_code', 'quantity', 'planned_rate'] });
      const cos = await q(who, { dataset: 'change_orders', filters: [jobEq(JOB[d])], columns: ['job', 'kind', 'date'] });
      if (open) {
        assert(`${d} ${lvl}: reads Plan / Day and the line's quantity change orders`,
          !plan.error && rowsOf(plan)[0] && rowsOf(plan)[0].planned_rate > 0 && rowsOf(cos).some(r => r.kind === 'Quantity'), plan.error || cos.error || J(rowsOf(cos)));
      } else {
        assert(`${d} ${lvl}: Plan / Day refused with the Bid Items reason, and no quantity change-order rows`,
          !!plan.error && /Plan \/ Day is on the Bid Items and Cost Tracking tabs, none of which level [12] opens/.test(plan.error)
            && !cos.error && !rowsOf(cos).some(r => r.kind === 'Quantity'), plan.error || J(rowsOf(plan)) + J(rowsOf(cos)));
        const sched = await q(who, { dataset: 'bid_lines', filters: [jobEq(JOB[d])], columns: ['job', 'sub_code', 'quantity', 'change_order_quantity'] });
        assert(`  ${d} ${lvl}: still reads the line's quantity and its net change orders (the Schedule)`,
          !sched.error && rowsOf(sched)[0] && rowsOf(sched)[0].change_order_quantity === (d === 'turf' ? 20 : -25), sched.error || J(rowsOf(sched)));
        const qty = await q(who, { dataset: 'change_orders', columns: ['job', 'qty_change'] });
        assert(`  ${d} ${lvl}: a change order's quantity change refused by its tabs`, !!qty.error && /Qty change is on the Bid Items and Cost Tracking tabs/.test(qty.error), qty.error);
      }
    }
  }
  const ks = await q(login({ kiewit: 'level2' }), { dataset: 'bid_lines', columns: ['job', 'planned_rate'] });
  const ms = await q(login({ mansio: 'level1' }), { dataset: 'bid_lines', columns: ['job', 'planned_rate'] });
  assert('Kiewit level 2 and Mansio level 1: Plan / Day refused', !!ks.error && !!ms.error && /Bid Items/.test(ks.error) && /Bid Items/.test(ms.error), ks.error || ms.error);
  const sales = await q(login({ turf: 'sales' }), { dataset: 'change_orders' });
  assert('the sales level: no change orders at all', !!sales.error, J(rowsOf(sales)));

  // A job whose only change orders are quantity ones, asked for below the
  // Bid Items view: the division is named as left out, with the reason —
  // never an empty list that reads as no change orders.
  for (const [d, lvl] of [['turf', 'level1'], ['paving', 'level1'], ['paving', 'level2']]) {
    const r = await q(login({ [d]: lvl }), { dataset: 'change_orders', filters: [jobEq(JOB[d])], columns: ['division', 'job', 'kind', 'date', 'amount'] });
    const ex = (r.digest && r.digest.excludedDivisions) || [];
    assert(`${d} ${lvl}: a job with only quantity change orders — no rows, and its division named as left out because the Bid Items view is not open at this level`,
      !r.error && rowsOf(r).length === 0 && ex.length === 1 && ex[0].division === LABEL[d]
        && /Quantity change orders, one by one, are on the Bid Items and Cost Tracking tabs, none of which level [12] opens/.test(ex[0].reason)
        && /none of them is in these rows/.test(ex[0].reason) && !HAS_ID.test(ex[0].reason), r.error || J(r.digest));
  }
  {
    const none = await q(login({ turf: 'level1' }), { dataset: 'change_orders', filters: [jobEq('Pine Point Yard')], columns: ['job', 'kind', 'date'] });
    assert('  a job with no change orders at all: the empty answer, nothing named as left out',
      !none.error && rowsOf(none).length === 0 && none.digest.excludedDivisions.length === 0, none.error || J(none.digest));
    const contractOnly = await q(login({ paving: 'level1' }), { dataset: 'change_orders', filters: [jobEq('Willow Creek Lot')], columns: ['job', 'kind', 'number', 'amount'] });
    assert('  a Paving job with contract change orders only: they are given, and nothing is named as left out',
      !contractOnly.error && rowsOf(contractOnly).length === 2 && rowsOf(contractOnly).every(x => x.kind === 'Contract') && contractOnly.digest.excludedDivisions.length === 0,
      contractOnly.error || J(contractOnly.digest));
    const kindC = await q(login({ paving: 'level1' }), { dataset: 'change_orders', filters: [jobEq('Spruce Road'), { field: 'kind', op: 'eq', value: 'Contract' }], columns: ['job', 'kind'] });
    assert('  asked for contract change orders only, the held-back quantity ones are not named',
      !kindC.error && kindC.digest.excludedDivisions.length === 0, kindC.error || J(kindC.digest));
    // A held-back change order keeps no date: asked for a date or a date
    // window, it may have been in it, so the note still comes — never an
    // empty list that reads as none in that time.
    const byDate = await q(login({ turf: 'level1' }), { dataset: 'change_orders', filters: [jobEq(JOB.turf), { field: 'date', op: 'gte', value: '2026-04-01' }], columns: ['job', 'kind', 'date'] });
    const byWindow = await q(login({ turf: 'level1' }), { dataset: 'change_orders', filters: [jobEq(JOB.turf)], date_from: '2026-04-01', date_to: '2026-06-30', columns: ['job', 'kind', 'date'] });
    assert('  asked with a date filter or a date window, the held-back quantity ones are still named as left out',
      [byDate, byWindow].every(x => !x.error && rowsOf(x).length === 0 && x.digest.excludedDivisions.length === 1
        && /none of them is in these rows/.test(x.digest.excludedDivisions[0].reason)),
      byDate.error || byWindow.error || J([byDate.digest, byWindow.digest]));
    const l2 = await q(login({ turf: 'level2' }), { dataset: 'change_orders', filters: [jobEq(JOB.turf)], columns: ['job', 'kind', 'date'] });
    assert('  Turf level 2, which opens the Bid Items view, gets the row and no such note',
      !l2.error && rowsOf(l2).some(x => x.kind === 'Quantity') && l2.digest.excludedDivisions.length === 0, l2.error || J(l2.digest));
    const all = await q(login({ turf: 'level1' }), { dataset: 'change_orders', group_by: ['job'], metrics: [{ fn: 'count' }] });
    const told = J(all);
    assert('  the note never carries a held-back change order\'s date, number or note',
      !!all.digest && all.digest.excludedDivisions.length === 1 && !/CO #4|more base|2026-05-01/.test(told), told.slice(0, 300));
  }

  // What the model is told about the plan matches what it is given.
  {
    const dc1 = digestCtx(login({ turf: 'level1' }));
    const realErr = console.error; console.error = () => {};
    let dg;
    try { dg = await digests.jobDigest(dc1, 'turf', { job: 'Maple Ridge' }); } finally { console.error = realErr; }
    const lim = (dg.limits || []).join(' ');
    assert('the level 1 and 2 job digest no longer promises the bid lines\' plan at level 1 and 2, and says Plan / Day is the Bid Items view\'s',
      !/quantities, plan and status\) at level 1 and 2 alike/.test(lim) && /Plan \/ Day and its quantity change orders one by one are in the Bid Items view, which some job pages open from level 2 and others only from level 3/.test(lim)
        && !/Turf|Paving|Kiewit|Mansio/.test(lim),
      lim.slice(0, 500));
    const bl = data.registry.get('bid_lines');
    const blText = [bl.about].concat(bl.limits).join(' ');
    assert('  and the bid lines\' own text says level 1 and 2 read the schedule without the plan, which is the Bid Items view\'s',
      !/level 1 and 2 read a line\'s codes, quantities, plan/.test(blText) && /planned_rate \(Plan \/ Day\) is in the Bid Items view, which some job pages open from level 2/.test(blText)
        && /Plan \/ Day\) at a level that opens the Bid Items view/.test(bl.about) && !/Turf|Paving|Kiewit|Mansio/.test(blText), blText.slice(0, 400));
  }
}

console.log('\n══════════ 6b. archived jobs ══════════');
{
  const l1 = await q(login({ turf: 'level1' }), { dataset: 'archived_jobs' });
  assert('Turf level 1 reads the Archived jobs list: name, job #, status, client, when, by whom, entries',
    !l1.error && J(rowsOf(l1)) === J([{ job: 'Old Oak Field', job_number: 'T-090', status: 'Complete', client: 'Example School',
      archived_on: '2026-06-01', archived_by: 'Sam Example', entries: 12 }]), l1.error || J(rowsOf(l1)));
  const c1 = await q(login({ turf: 'level2' }), { dataset: 'archived_jobs', columns: ['job', 'cost'] });
  assert('  what the entries cost is refused below level 3', !!c1.error && /Cost of its entries needs level 3 or admin in this division/.test(c1.error), c1.error);
  const c3 = await q(login({ turf: 'level3' }), { dataset: 'archived_jobs', columns: ['job', 'entries', 'cost'] });
  assert('  and given at level 3', !c3.error && rowsOf(c3)[0].cost === 34000 && rowsOf(c3)[0].entries === 12, c3.error || J(rowsOf(c3)));
  const s = await q(login({ turf: 'sales' }), { dataset: 'archived_jobs' });
  assert('  the sales level is refused it', !!s.error && /Archived jobs needs level 1 or above/.test(s.error), s.error);
  const pv = await q(login({ paving: 'level3' }), { dataset: 'archived_jobs' });
  assert('  a Paving login is not offered it, and Turf is not named', !!pv.error && !/Turf/.test(pv.error)
    && !data.catalogFor(login({ paving: 'level3' })).some(x => x.key === 'archived_jobs'), pv.error);
  const failE = await q(login({ turf: 'level3' }), { dataset: 'archived_jobs', columns: ['job', 'entries', 'cost'] }, { archiveFails: ['entries'] });
  assert('  entries that could not be read are named, and null — never 0',
    !failE.error && rowsOf(failE)[0].entries === null && rowsOf(failE)[0].cost === null && failE.digest.unreadable.some(u => /archived jobs' daily entries/.test(u)),
    failE.error || J(failE.digest));
  const failL = await q(login({ turf: 'level1' }), { dataset: 'archived_jobs' }, { archiveFails: ['list'] });
  assert('  a list that could not be read is "could not be read", never no archived jobs', !!failL.error && /could not be read/.test(failL.error), failL.error || J(failL.digest));

  for (const ds of ['jobs', 'job_invoices', 'daily_entries']) {
    const r = await q(login({ turf: 'level1' }), { dataset: ds, filters: [jobEq('Old Oak Field')], columns: ['job'] });
    assert(`${ds}: an archived job's name is answered "that job is archived" — never another job's name, never no rows`,
      !r.error && rowsOf(r).length === 0 && J(r.digest.archivedJobs) === J(['Old Oak Field'])
        && r.digest.limits.some(l => /names a job asked for that is ARCHIVED/.test(l) && /never answer with another job/.test(l))
        && !('unmatchedJobs' in r.digest), r.error || J(r.digest));
    // Not under the console's "Not kept in this record:" — the record is
    // kept, the job is archived.
    assert(`  ${ds}: and not as part of the record that is not kept`, !!r.digest && !('notCovered' in r.digest), J(r.digest && r.digest.notCovered));
  }
  // The archived jobs are read only to answer a job name that matched
  // nothing: an ordinary job question reads the job records once.
  for (const ds of ['jobs', 'job_invoices', 'contract_years', 'bid_lines', 'change_orders', 'daily_entries']) {
    archivedReads = 0;
    const hit = await q(login({ turf: 'level1' }), { dataset: ds, filters: [jobEq('Maple Ridge Tennis Courts')], columns: ['job'] });
    const plain = await q(login({ turf: 'level1' }), { dataset: ds, columns: ['job'] });
    const readsOnMatch = archivedReads;
    archivedReads = 0;
    const miss = await q(login({ turf: 'level1' }), { dataset: ds, filters: [jobEq('Old Oak Field')], columns: ['job'] });
    assert(`${ds}: a question its rows answer never reads the archived jobs; one naming a job that matched nothing reads them once`,
      !hit.error && !plain.error && !miss.error && readsOnMatch === 0 && archivedReads === 1 && J(miss.digest.archivedJobs) === J(['Old Oak Field']),
      J({ readsOnMatch, onMiss: archivedReads, e: hit.error || plain.error || miss.error }));
  }
  // A name that matches a listed job is about that job, even where an
  // archived job matches it too.
  const both = await q(login({ turf: 'level1' }), { dataset: 'job_invoices', filters: [jobEq('Pine Point Yard')], columns: ['job', 'amount'] },
    { extraArchived: [{ id: 'ta2', 'project-name': 'Pine Point Yard', 'job-number': 'T-089', status: 'Complete', archived: true, bidItems: [] }] });
  assert('  a listed job with no invoices that shares its name with an archived job: the empty answer for the listed job, no archived note',
    !both.error && rowsOf(both).length === 0 && !('archivedJobs' in both.digest) && !('unmatchedJobs' in both.digest), both.error || J(both.digest));
  // Asked with an archived job's name beside it, the archive is read — and
  // still only the name no listed job carries is said to be archived.
  const pair = await q(login({ turf: 'level1' }), { dataset: 'job_invoices', filters: [{ field: 'job', op: 'in', value: ['Pine Point Yard', 'Old Oak Field'] }], columns: ['job', 'amount'] },
    { extraArchived: [{ id: 'ta2', 'project-name': 'Pine Point Yard', 'job-number': 'T-089', status: 'Complete', archived: true, bidItems: [] }] });
  assert('  asked for that listed job and an archived one together, only the archived one is named as archived',
    !pair.error && rowsOf(pair).length === 0 && J(pair.digest.archivedJobs) === J(['Old Oak Field']), pair.error || J(pair.digest));
  const sj = await q(login({ turf: 'sales' }), { dataset: 'jobs', filters: [jobEq('Old Oak Field')], columns: ['job'] });
  assert('  the sales level, whose page lists no archived jobs, is not told one exists',
    !sj.error && !J(sj).includes('archived job') && J(sj.digest.unmatchedJobs) === J(['Old Oak Field']), sj.error || J(sj.digest));
  const af = await q(login({ turf: 'level1' }), { dataset: 'jobs', filters: [jobEq('Old Oak Field')], columns: ['job'] }, { archiveFails: ['list'] });
  assert('  an archive that could not be read loses only that note', !af.error && J(af.digest.unmatchedJobs) === J(['Old Oak Field']), af.error || J(af.digest));
  const lim = (await q(login({ turf: 'level1' }), { dataset: 'jobs', columns: ['job'] })).digest.limits.join(' ');
  assert('  the jobs limits say archived jobs are in none of these figures, and that Cost Tracking still counts them',
    /Archived jobs are off the job list/.test(lim) && /Cost Tracking/.test(lim));
}

console.log('\n══════════ 6c. small fields on the PO, Trucking and Procurement tabs ══════════');
{
  // The status stamps and a truck entry's notes are on the PO and Trucking
  // tabs at every level of a division, the sales level included.
  const STAMP = {
    turf: { po: { po_number: 'PO-1', status: 'approved', status_changed_by: 'Bo Example', status_changed_on: '2026-04-05' },
      tr: { by: 'Dee Example', on: '2026-04-04', notes: n => n.length === 300 && n.startsWith('Gate code') } },
    // 01:30 UTC on the 6th is 9:30 pm Eastern on the 5th: the office's day.
    paving: { po: { po_number: 'PO-2', status: 'approved', status_changed_by: 'Eve Example', status_changed_on: '2026-04-05' },
      tr: { by: 'Gus Example', on: '2026-04-07', notes: n => n === 'Paving haul notes' } },
  };
  for (const d of ['turf', 'paving']) {
    for (const lvl of ['sales', 'level1', 'level2', 'level3', 'admin']) {
      const who = login({ [d]: lvl });
      const po = await q(who, { dataset: 'purchase_orders', columns: ['po_number', 'status', 'status_changed_by', 'status_changed_on'] });
      assert(`${d} ${lvl}: a PO's status stamp — who changed it, and the day (the office's)`,
        !po.error && J(rowsOf(po)) === J([STAMP[d].po]), po.error || J(rowsOf(po)));
      const tr = await q(who, { dataset: 'job_trucks', columns: ['tr_number', 'status_changed_by', 'status_changed_on', 'notes'] });
      const t = rowsOf(tr)[0] || {};
      assert(`${d} ${lvl}: a truck entry's status stamp and its notes (cut at 300 characters)`,
        !tr.error && rowsOf(tr).length === 1 && t.status_changed_by === STAMP[d].tr.by && t.status_changed_on === STAMP[d].tr.on
          && typeof t.notes === 'string' && STAMP[d].tr.notes(t.notes), tr.error || J(t));
    }
  }
  // A login without the division, and a Kiewit 'sales' value (no access):
  // none of Turf's stamps or notes, and Turf never named.
  for (const [roles, tag] of [[{ paving: 'level3' }, 'a login without Turf'], [{ kiewit: 'sales' }, 'a Kiewit sales value']]) {
    const who = login(roles);
    const seen = J([
      await q(who, { dataset: 'purchase_orders', columns: ['po_number', 'status_changed_by', 'status_changed_on'] }),
      await q(who, { dataset: 'job_trucks', columns: ['tr_number', 'status_changed_by', 'status_changed_on', 'notes'] }),
      await q(who, { dataset: 'procurement', columns: ['material', 'bid_qty_at_send', 'bid_unit_at_send', 'attachments'] }),
    ]);
    assert(`${tag}: no Turf status stamp, truck note or Procurement line, and Turf never named`,
      !/Bo Example|Dee Example|Gate code|Rubber|Turf/.test(seen), seen.slice(0, 300));
  }

  // A Procurement line's bid quantity and unit at send and its paperclip
  // count, wherever its tab opens: Turf level 1 and up, Paving level 3 and up.
  const PROC_COLS = ['material', 'quantity', 'bid_qty_at_send', 'bid_unit_at_send', 'attachments'];
  const PROC_WANT = { turf: { material: 'Rubber', quantity: 120, bid_qty_at_send: 100, bid_unit_at_send: 'TON', attachments: 2 },
    paving: { material: 'Binder', quantity: 300, bid_qty_at_send: 280, bid_unit_at_send: 'TON', attachments: 1 } };
  const PROC_OPEN = { turf: { sales: false, level1: true, level2: true, level3: true, admin: true },
    paving: { sales: false, level1: false, level2: false, level3: true, admin: true } };
  for (const d of ['turf', 'paving']) {
    for (const [lvl, open] of Object.entries(PROC_OPEN[d])) {
      const pr = await q(login({ [d]: lvl }), { dataset: 'procurement', columns: PROC_COLS });
      if (open) {
        assert(`${d} ${lvl}: a Procurement line's bid quantity and unit at send, and its attachment count`,
          !pr.error && J(rowsOf(pr)) === J([PROC_WANT[d]]), pr.error || J(rowsOf(pr)));
      } else {
        assert(`${d} ${lvl}: refused Procurement, those fields with it (no Procurement tab at this level)`,
          !!pr.error && !rowsOf(pr).length && !/Turf/.test(d === 'paving' ? pr.error : ''), pr.error || J(rowsOf(pr)));
      }
    }
  }
}

console.log('\n══════════ 6d. infill inventory entries ══════════');
{
  const r3 = await q(login({ turf: 'level3' }), { dataset: 'infill_entries', columns: ['inv_number', 'job', 'on_job', 'rubber_type', 'bags', 'poundage', 'supplier', 'unit_cost', 'employee', 'rate', 'hours', 'equipment', 'equip_hours', 'equip_unit_cost'] });
  const byInv = Object.fromEntries(rowsOf(r3).map(r => [r.inv_number, r]));
  assert('Turf level 3 reads every entry: bags produced (no job) and bags used on a job, with who and what ran it',
    !r3.error && byInv['INV-001'] && byInv['INV-001'].on_job === false && byInv['INV-001'].bags === 40 && byInv['INV-001'].poundage === 80000
      && byInv['INV-001'].rate === 30 && byInv['INV-001'].equip_unit_cost === 55 && byInv['INV-001'].supplier === 'Stand-in Rubber Co'
      && byInv['INV-002'] && byInv['INV-002'].on_job === true && byInv['INV-002'].job === 'Maple Ridge Tennis Courts' && byInv['INV-002'].poundage === null,
    r3.error || J(rowsOf(r3)));
  const stock = await q(ADMIN, { dataset: 'infill_entries', group_by: ['rubber_type', 'on_job'], metrics: [{ fn: 'sum', field: 'bags' }] });
  assert('  grouped as the tab\'s cards count them: 40 produced, 15 used', J(rowsOf(stock).map(r => [r.on_job, r.sum_bags]).sort()) === J([[false, 40], [true, 15]]), J(rowsOf(stock)));
  for (const lvl of ['sales', 'level1', 'level2']) {
    const r = await q(login({ turf: lvl }), { dataset: 'infill_entries' });
    assert(`  turf ${lvl}: refused (rubber inventory is level 3 and admin)`, !!r.error && !rowsOf(r).length, r.error || J(rowsOf(r)));
  }
  const pv = await q(login({ paving: 'level3' }), { dataset: 'infill_entries' });
  assert('  a Paving login is not offered it, and Turf is not named', !!pv.error && !/Turf/.test(pv.error), pv.error);
  const f = await q(login({ turf: 'level3' }), { dataset: 'infill_entries', metrics: [{ fn: 'sum', field: 'bags' }] }, { infillFails: true });
  assert('  a failed read is "could not be read" — never 0 bags', !!f.error && /could not be read/.test(f.error) && !(f.digest && f.digest.totals), f.error || J(f.digest));
  // The job list behind the entries' job names could not be read: the
  // entries are all here, their jobs unknown and said to be so.
  const nl = await q(login({ turf: 'level3' }), { dataset: 'infill_entries', columns: ['inv_number', 'job', 'on_job', 'bags'] }, { readThrows: ['turf'] });
  assert('  with the job list unreadable: every entry, its job blank, and the job list named as not read',
    !nl.error && rowsOf(nl).length === 2 && rowsOf(nl).every(r => r.job === null) && nl.digest.unreadable.length === 0
      && (nl.digest.unreadFigures || []).some(u => /Turf Management's job list/.test(u)), nl.error || J(nl.digest));
  const nlJob = await q(login({ turf: 'level3' }), { dataset: 'infill_entries', filters: [jobEq('Maple Ridge Tennis Courts')], columns: ['inv_number', 'job', 'bags'] }, { readThrows: ['turf'] });
  assert('  and asked for one job\'s entries: never "that name matches no job", and the job list named as not read',
    !nlJob.error && rowsOf(nlJob).length === 0 && !('unmatchedJobs' in nlJob.digest)
      && (nlJob.digest.unreadFigures || []).some(u => /job list/.test(u))
      && nlJob.digest.limits.some(l => /an empty answer filtered on it is "could not be read", not none/.test(l)), nlJob.error || J(nlJob.digest));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
