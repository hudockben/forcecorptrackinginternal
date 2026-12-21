#!/usr/bin/env node
'use strict';
/**
 * Tests for Mathis's operations datasets (api/lib/mathis-data/ops.js):
 * purchase_orders, po_deliveries, job_trucks, truck_hauls, driver_reports,
 * fuel and timesheets.
 *
 * Run: node scripts/test-mathis-data-ops.js
 *
 * No database. Every query goes to a stub `sql` tag that records its text and
 * its values and answers canned rows by matching the text, so the checks are
 * about what reached the database (the company code on every read, the date
 * window as a parameter, never a shared unprefixed key) and what came back
 * through the engine (who may read what, what a failed read looks like, and
 * whether the totals add up).
 */

const engine = require('../api/lib/mathis-data/engine');
const ops    = require('../api/lib/mathis-data/ops');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 0.005;
const show = v => JSON.stringify(v).slice(0, 400);

const CODE = 'ACME';

// ── Fixtures ───────────────────────────────────────────────────────────────

const JOBS = {
  turf:   [{ id: 't1', 'project-name': 'Hempfield Baseball', 'job-number': 'T-101' }],
  paving: [
    { id: 'pv1', 'project-name': 'Route 30 Overlay', 'job-number': 'P-201' },
    { id: 'pv2', 'project-name': 'Hempfield Lot A', 'job-number': 'P-202' },
    { id: 'pv3', 'project-name': 'Hempfield Lot B', 'job-number': 'P-203' },
  ],
  kiewit: [],
  mansio: [],
};

// Purchase orders, as the blobs hold them.
const PO_BLOBS = {
  turf: [{
    id: 'po-t1', po_number: 'PO-100', date_created: '2026-11-03', project_id: 't1',
    cost_code: '31', sub_code: '10', supplier: 'Hanson', title: 'Stone', status: 'Open',
    lines: [
      // 10 × 25 = 250, tax 6% = 15 (the percentage wins over the stale dollars)
      { id: 'l1', date: '2026-11-05', qty: '10', unit_cost: '25', tax: '0', tax_pct: '6', invoice_num: 'INV-1' },
      // 4 × 25 = 100, no tax recorded
      { id: 'l2', date: '2026-12-01', qty: '4', unit_cost: '25' },
    ],
  }],
  paving: [
    {
      id: 'po-p1', po_number: 'PO-200', date_created: '2026-10-10', project_id: 'pv1',
      supplier: 'Hanson', title: 'Binder', status: 'Complete',
      // 100 × 12.50 = 1250 + 50 tax = 1300
      lines: [{ id: 'l3', date: '2026-10-12', qty: '100', unit_cost: '12.50', tax: '50' }],
    },
    {
      id: 'po-p2', po_number: 'PO-201', date_created: '2026-12-02', project_id: 'pv2',
      cost_code: '01', sub_code: 'A', supplier: 'Ox', title: 'Silt sock', status: 'Open',
      origin: 'purchasing',
      splits: [{ id: 's1', project_id: 'pv3', cost_code: '02', sub_code: 'B' }],
      lines: [
        { id: 'l4', date: '2026-12-03', qty: '2', unit_cost: '100' },              // pv2: 200
        { id: 'l5', date: '2026-12-04', qty: '3', unit_cost: '100', split: 's1' }, // pv3: 300
      ],
    },
  ],
  purchase_orders: [{
    id: 'po-g1', po_number: 'G-1', date_created: '2026-11-20', supplier: 'Staples',
    title: 'Toner', status: 'Open',
    lines: [{ id: 'l6', date: '2026-11-21', qty: '1', unit_cost: '40', tax: '2.40' }], // 42.40
  }],
  // kiewit, mansio: no blob. quarry: an EMPTY blob → the table fallback.
  quarry: [],
};

// The normalized tables, read only when a division's blob is empty.
const PO_TABLE = {
  quarry: [{
    id: 'po-q1', po_num: 'Q-1', title: 'Crusher wear parts', supplier: 'Martin',
    status: 'Open', project_id: null, cost_code: null, sub_code: null,
    date_created: '2026-11-15', origin: 'purchasing', created_by: 'buyer', splits: null,
  }],
};
const PO_LINES = [
  // 20 × 10 = 200, tax 0. units_delivered/unit_cost default 0 in the table.
  { po_id: 'po-q1', id: 91, line_id: 'lq1', invoice_num: 'MM-7', delivery_date: '2026-11-16',
    units_delivered: 20, unit_cost: 10, tax: 0, employee: 'Al', split_id: null },
  // A line the table holds with no figures typed: zeros that mean "not recorded".
  { po_id: 'po-q1', id: 92, line_id: 'lq2', invoice_num: '', delivery_date: '2026-11-17',
    units_delivered: 0, unit_cost: 0, tax: 0, employee: '', split_id: null },
];

const TRUCKING_BLOBS = {
  turf: [
    { id: 'tr1', tr_number: 'TR-0001', date: '2026-11-02', project_id: 't1', driver: 'Hector',
      truck_type: 'Tri-axle', material_hauled: 'Topsoil', loads: '6', rate: '95', hours: '8', status: 'approved' },
    { id: 'tr2', tr_number: 'TR-0002', date: '2026-12-05', project_id: 't1', driver: 'Hector',
      truck_type: 'Tri-axle', material_hauled: 'Stone', loads: '', rate: '', hours: '4', status: 'pending' },
  ],
  paving: [
    { id: 'tr3', tr_number: 'TR-0101', date: '2026-11-20', project_id: 'pv1', driver: 'Joe',
      truck_type: 'Quad', material_hauled: 'Millings', loads: '10', rate: '110', hours: '5', status: 'invoiced' },
  ],
  // kiewit: no blob → table fallback.
};
const TRUCKING_TABLE = {
  kiewit: [{ id: 'trk1', tr_number: 'TR-0500', driver: 'Ray', truck_type: 'Tri-axle', project_id: 'k9',
             date: '2026-11-11', material_hauled: 'Fill', loads: 3, rate: 100, hours: 2, status: 'pending',
             cost_code: null, sub_code: null }],
};

const TRUCK_DIVISION_BLOB = [
  { id: 'a1', task_number: 'TR-0001', actual_date: '2026-11-04', driver: 'Hector', unit: 'T-12',
    actual_start: '07:00', actual_end: '15:00', total_hours: '8', haul_fee: '121', customer: 'Kinkead',
    description: 'Stone', division: 'EES', qb_invoice: 'Q100', invoice_sent_date: '2026-11-30', date_paid: '' },
  { id: 'tst-55-row', task_number: 'TR-0002', actual_date: '11/18/2026', driver: 'Joe', unit: 'T-14',
    total_hours: '5', haul_fee: '100', customer: 'Kinkead', description: '', division: '' },
  { id: 'a3', task_number: 'TR-0003', actual_date: '2026-12-02', driver: 'Hector', unit: 'T-12',
    total_hours: '6', haul_fee: '', customer: 'Ox Hill' },
];
const TRUCK_DIVISION_TABLE = [
  { id: 'tbl1', task_number: 'TR-0900', actual_date: '2026-10-01', driver: 'Ray', unit: 'T-1',
    actual_start: null, actual_end: null, total_hours: 3, haul_fee: 90, customer: 'Acme Quarry',
    description: null, division: null, qb_invoice: null, invoiced_date: null,
    invoice_sent_date: null, invoice_status: 'Unpaid', date_paid: null },
];

const DRIVER_REPORTS = [
  { work_date: '2026-12-01', driver_name: 'Hector', tons: 88.5, loads: 4, actual_start: '07:00',
    actual_end: '15:30', tickets: '1001, 1002', submitted: true },
  { work_date: '2026-12-02', driver_name: 'Joe', tons: null, loads: null, actual_start: null,
    actual_end: null, tickets: null, submitted: false },
];

const FUEL = [
  { work_date: '2026-12-01', employee_username: 'hector', truck_number: 635, gallons: 40, mileage: 120500,
    fuel_card: 'Wex', fuel_type: 'Diesel', fueling_site: 'Shop', city_fueled: 'Greensburg', state: 'PA',
    tank_number: 2, status: 'approved', balance_status: 'pending', approved_by_name: 'boss', imported: false,
    vehicle_make: 'Mack', vehicle_year: 2019, ifta: true, vehicle_active: true },
  { work_date: '2026-12-08', employee_username: 'hector', truck_number: 635, gallons: 38, mileage: 120900,
    fuel_card: 'Wex', fuel_type: 'Diesel', fueling_site: 'Shop', city_fueled: 'Greensburg', state: 'PA',
    tank_number: 2, status: 'submitted', balance_status: 'pending', approved_by_name: null, imported: false,
    vehicle_make: 'Mack', vehicle_year: 2019, ifta: true, vehicle_active: true },
  { work_date: '2026-12-03', employee_username: 'joe', truck_number: 640, gallons: 25, mileage: 0,
    fuel_card: 'Guttman', fuel_type: 'Dyed', fueling_site: 'Card', city_fueled: 'Latrobe', state: 'PA',
    tank_number: null, status: 'approved', balance_status: 'balanced', approved_by_name: 'boss', imported: true,
    vehicle_make: null, vehicle_year: null, ifta: null, vehicle_active: null },
];

const TIMESHEETS = [
  // Hector, week of Mon 2026-11-30: 10 + 1 travel on four days = 44 → 4 over.
  ...['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'].map(d => ({
    work_date: d, username: 'hector', entry_type: 'daily', status: 'approved', division: 'paving',
    job_label: 'Route 30 Overlay', start_time: '06:00', end_time: '16:30', computed_hours: 10,
    travel_hours: 1, haul_type: null, haul_hours: null, truck_unit: null, lunch_break: true,
    operated_equipment: true, time_off_type: null, time_off_hours: null,
    supervisor_name: 'Mike', approved_by_name: 'boss' })),
  // Joe: a hauling day with 6 of 8 work hours in the truck.
  { work_date: '2026-12-01', username: 'joe', entry_type: 'daily', status: 'submitted', division: 'trucking',
    job_label: 'Kinkead', start_time: '07:00', end_time: '15:30', computed_hours: 8, travel_hours: null,
    haul_type: 'off_site', haul_hours: 6, truck_unit: 'T-14', lunch_break: true, operated_equipment: false,
    time_off_type: null, time_off_hours: null, supervisor_name: 'Mike', approved_by_name: null },
  // Joe: a vacation day that does not say how long → 8 hours.
  { work_date: '2026-12-04', username: 'joe', entry_type: 'time_off', status: 'approved', division: null,
    job_label: null, start_time: null, end_time: null, computed_hours: null, travel_hours: null,
    haul_type: null, haul_hours: null, truck_unit: null, lunch_break: null, operated_equipment: null,
    time_off_type: 'vacation', time_off_hours: null, supervisor_name: null, approved_by_name: 'boss' },
  // Joe: an unpaid day off.
  { work_date: '2026-12-05', username: 'joe', entry_type: 'time_off', status: 'approved', division: null,
    job_label: null, start_time: null, end_time: null, computed_hours: null, travel_hours: null,
    haul_type: null, haul_hours: null, truck_unit: null, lunch_break: null, operated_equipment: null,
    time_off_type: 'sick', time_off_hours: 0, supervisor_name: null, approved_by_name: 'boss' },
];

// ── The stub database ──────────────────────────────────────────────────────

const ALL_CALLS = [];

/**
 * A tagged-template `sql` that records every call and answers from the
 * fixtures. `opts.fail` lists app_data keys (unprefixed, e.g.
 * 'fct_purchase_orders:paving') or table names whose read rejects.
 */
function makeSql(opts = {}) {
  const fail = new Set(opts.fail || []);
  const blobs = opts.blobs || {};
  const calls = [];
  const sql = (strings, ...values) => {
    const text = strings.join('$?');
    const call = { text, values };
    calls.push(call);
    ALL_CALLS.push(call);
    const reject = () => Promise.reject(new Error('connection reset (stub)'));
    if (/FROM app_data WHERE key =/.test(text)) {
      const full = String(values[0]);
      const key = full.startsWith(`${CODE}:`) ? full.slice(CODE.length + 1) : null;
      if (key && fail.has(key)) return reject();
      if (key && Object.prototype.hasOwnProperty.call(blobs, key)) {
        return Promise.resolve(blobs[key] === undefined ? [] : [{ value: blobs[key] }]);
      }
      return Promise.resolve([]);
    }
    const table = (/FROM\s+([a-z_]+)/.exec(text) || [])[1];
    if (table && fail.has(table)) return reject();
    switch (table) {
      case 'purchase_orders': return Promise.resolve(PO_TABLE[values[1]] || []);
      case 'po_deliveries': {
        const ids = values[1] || [];
        return Promise.resolve(PO_LINES.filter(l => ids.includes(l.po_id)));
      }
      case 'trucking_entries': return Promise.resolve(TRUCKING_TABLE[values[1]] || []);
      case 'truck_division_entries': return Promise.resolve(opts.truckTable || TRUCK_DIVISION_TABLE);
      case 'trucking_driver_reports': return Promise.resolve(DRIVER_REPORTS);
      case 'fuel_submissions': return Promise.resolve(FUEL);
      case 'timesheet_entries': return Promise.resolve(opts.timesheets || TIMESHEETS);
      default: return Promise.resolve([]);
    }
  };
  sql.calls = calls;
  return sql;
}

function defaultBlobs() {
  const b = {};
  for (const [d, list] of Object.entries(PO_BLOBS)) b[`fct_purchase_orders:${d}`] = list;
  for (const [d, list] of Object.entries(TRUCKING_BLOBS)) b[`fct_trucking:${d}`] = list;
  b.fct_truck_division = TRUCK_DIVISION_BLOB;
  return b;
}

// Job names come through jobs.js's reader in production; here, the fixture.
let jobListFails = false;
ops._deps.readJobLists = async (c, divisions) => {
  if (jobListFails) throw new Error('job lists down (stub)');
  return { lists: new Map(divisions.map(d => [d, JOBS[d] || []])), unreadable: [] };
};

const registry = new Map(ops.datasets.map(d => [d.key, engine.checkDataset(d)]));

function who(divisionRoles, extra = {}) {
  return {
    userId: 7, username: 'tester', companyCode: CODE, role: 'level1',
    divisionRoles, allowedDivisions: Object.keys(divisionRoles),
    isPlatformAdmin: false, ...extra,
  };
}
const PLATFORM = who({}, { isPlatformAdmin: true, role: 'admin' });

async function run(authz, input, opts = {}) {
  const sql = makeSql({ blobs: opts.blobs || defaultBlobs(), ...opts });
  const out = await engine.runQuery({ sql, companyCode: CODE, authz }, registry, input);
  out.calls = sql.calls;
  return out;
}

const rowBy = (rows, key, val) => (rows || []).find(r => r[key] === val);

(async () => {

// ── Registration ───────────────────────────────────────────────────────────
console.log('\nregistration');
assert('every dataset passes engine.checkDataset', registry.size === ops.datasets.length,
  `${registry.size} of ${ops.datasets.length}`);
assert('the seven keys are the ones documented',
  ['purchase_orders', 'po_deliveries', 'job_trucks', 'truck_hauls', 'driver_reports', 'fuel', 'timesheets']
    .every(k => registry.has(k)));
for (const ds of ops.datasets) {
  assert(`${ds.key}: has about, limits and default columns`,
    ds.about && Array.isArray(ds.limits) && ds.limits.length && Array.isArray(ds.defaultColumns) && ds.defaultColumns.length);
}
{
  const blank = engine.describeFor(registry, who({ fuel: 'level1', timesheet: 'level1' }));
  assert('a field-only user (fuel, timesheet) is offered none of these datasets', blank.length === 0, show(blank));
}

// ── Purchase orders: gate ──────────────────────────────────────────────────
console.log('\npurchase_orders — who may read');
{
  const r = await run(who({ fuel: 'level1' }), { dataset: 'purchase_orders' });
  assert('no PO-reaching role → refused', r.error && /not available/.test(r.error), show(r));
  assert('…and nothing was read', r.calls.length === 0, `${r.calls.length} queries`);
}
{
  const r = await run(who({ turf: 'level1' }), { dataset: 'purchase_orders' });
  assert('turf level1 reads turf only', r.digest && show(r.digest.divisions) === '["Turf Management"]', show(r.digest && r.digest.divisions));
  assert('…and never queried another division\'s list',
    r.calls.every(c => !c.values.some(v => typeof v === 'string' && /fct_purchase_orders:(paving|quarry|kiewit|mansio|purchase_orders)$/.test(v))));
}
{
  const r = await run(who({ paving: 'sales' }), { dataset: 'purchase_orders', metrics: [{ fn: 'sum', field: 'running_total' }] });
  assert('paving SALES reads paving purchase orders, values included (the tab and the job digest show them)',
    r.digest && near(r.digest.totals.sum_running_total, 1800), show(r.digest && r.digest.totals));
}
{
  const r = await run(who({ purchase_orders: 'level1' }), { dataset: 'purchase_orders' });
  const divs = r.digest && r.digest.divisions;
  assert('a purchasing-only user reaches every source division and the general list (canAccessPODivision)',
    divs && ['Turf Management', 'Paving', 'Kiewit Pinetree', 'Kiewit Mansio', 'Quarry', 'General purchasing'].every(d => divs.includes(d)),
    show(divs));
}
assert('poTierIn: purchasing level3 is full in paving, purchasing level1 basic',
  ops.poTierIn(who({ purchase_orders: 'level3' }), 'paving') === 'full'
  && ops.poTierIn(who({ purchase_orders: 'level1' }), 'paving') === 'basic');
assert('poTierIn: paving sales + purchasing level1 takes the better of the two (basic)',
  ops.poTierIn(who({ paving: 'sales', purchase_orders: 'level1' }), 'paving') === 'basic');
assert('poTierIn: no role anywhere near it → null', ops.poTierIn(who({ dust: 'admin' }), 'paving') === null);

// ── Purchase orders: totals ────────────────────────────────────────────────
console.log('\npurchase_orders — totals');
{
  const r = await run(PLATFORM, {
    dataset: 'purchase_orders', group_by: ['supplier'],
    metrics: [{ fn: 'sum', field: 'running_total' }, { fn: 'count' }],
  });
  const g = r.digest && r.digest.rows;
  assert('group by supplier: Hanson = 365 (turf, tax from the percentage) + 1300 (paving)',
    near(rowBy(g, 'supplier', 'Hanson') && rowBy(g, 'supplier', 'Hanson').sum_running_total, 1665), show(g));
  assert('Ox = 500 across a split order', near(rowBy(g, 'supplier', 'Ox') && rowBy(g, 'supplier', 'Ox').sum_running_total, 500));
  assert('Staples (general list) = 42.40', near(rowBy(g, 'supplier', 'Staples') && rowBy(g, 'supplier', 'Staples').sum_running_total, 42.4));
  assert('Martin (quarry, from the table fallback) = 200; the all-zero line adds nothing',
    near(rowBy(g, 'supplier', 'Martin') && rowBy(g, 'supplier', 'Martin').sum_running_total, 200));
  assert('grand total = 2407.40', near(r.digest.totals.sum_running_total, 2407.4), show(r.digest.totals));
  assert('nothing unreadable, nothing capped', r.digest.unreadable.length === 0 && !r.digest.loadCapped);
  const qCalls = r.calls.filter(c => /FROM purchase_orders/.test(c.text) || /FROM po_deliveries/.test(c.text));
  assert('the table is read only for the division whose blob is empty (quarry) and the ones with none (kiewit, mansio)',
    qCalls.filter(c => /FROM purchase_orders/.test(c.text)).map(c => c.values[1]).sort().join() === 'kiewit,mansio,quarry',
    show(qCalls.map(c => c.values[1])));
  const dl = r.calls.find(c => /FROM po_deliveries/.test(c.text));
  assert('po_deliveries is scoped by company_code as well as by order id',
    dl && /company_code = \$\?/.test(dl.text) && dl.values[0] === CODE, dl && dl.text);
}
{
  const r = await run(PLATFORM, { dataset: 'purchase_orders', filters: [{ field: 'po_number', op: 'eq', value: 'PO-201' }],
    columns: ['po_number', 'job', 'job_number', 'split', 'raised_by', 'deliveries', 'running_qty', 'running_total'] });
  const row = r.digest && r.digest.rows[0];
  assert('a split order reads as split, raised from purchasing, on its own job by name',
    row && row.split === true && row.raised_by === 'purchasing' && row.job === 'Hempfield Lot A' && row.job_number === 'P-202'
    && row.deliveries === 2 && row.running_qty === 5 && near(row.running_total, 500), show(row));
}
{
  const r = await run(PLATFORM, { dataset: 'purchase_orders', filters: [{ field: 'division', op: 'eq', value: 'Paving' }],
    metrics: [{ fn: 'count' }] });
  assert('a division filter given by its label narrows the read to that division',
    r.digest && r.digest.totals.count === 2 && show(r.digest.divisions) === '["Paving"]', show(r.digest && r.digest.divisions));
  assert('…and only paving\'s list was read',
    r.calls.filter(c => /FROM app_data/.test(c.text)).map(c => c.values[0]).join() === `${CODE}:fct_purchase_orders:paving`,
    show(r.calls.map(c => c.values[0])));
}
{
  const r = await run(PLATFORM, { dataset: 'purchase_orders', date_from: '2026-11-01', date_to: '2026-11-30',
    metrics: [{ fn: 'count' }] });
  assert('date window on the date raised: November holds PO-100, G-1 and Q-1',
    r.digest && r.digest.totals.count === 3, show(r.digest && r.digest.totals));
}

// ── po_deliveries ──────────────────────────────────────────────────────────
console.log('\npo_deliveries');
{
  const r = await run(PLATFORM, { dataset: 'po_deliveries', filters: [{ field: 'po_number', op: 'eq', value: 'PO-201' }],
    group_by: ['job'], metrics: [{ fn: 'sum', field: 'total' }] });
  const g = r.digest && r.digest.rows;
  assert('a split order\'s deliveries each book to their own job: Lot A 200, Lot B 300',
    near(rowBy(g, 'job', 'Hempfield Lot A') && rowBy(g, 'job', 'Hempfield Lot A').sum_total, 200)
    && near(rowBy(g, 'job', 'Hempfield Lot B') && rowBy(g, 'job', 'Hempfield Lot B').sum_total, 300), show(g));
}
{
  const r = await run(PLATFORM, { dataset: 'po_deliveries', filters: [{ field: 'po_number', op: 'eq', value: 'PO-201' }],
    columns: ['job', 'cost_code', 'sub_code'] });
  const b = r.digest && rowBy(r.digest.rows, 'job', 'Hempfield Lot B');
  assert('…under that job\'s own codes', b && b.cost_code === '02' && b.sub_code === 'B', show(r.digest && r.digest.rows));
}
{
  const r = await run(PLATFORM, { dataset: 'po_deliveries', date_from: '2026-12-01', date_to: '2026-12-31',
    metrics: [{ fn: 'sum', field: 'total' }, { fn: 'count' }] });
  assert('deliveries in December: 100 (turf l2) + 200 + 300 = 600 over 3 lines',
    r.digest && near(r.digest.totals.sum_total, 600) && r.digest.totals.count === 3, show(r.digest && r.digest.totals));
}
{
  const r = await run(PLATFORM, { dataset: 'po_deliveries', filters: [{ field: 'po_number', op: 'eq', value: 'Q-1' }],
    columns: ['invoice_number', 'quantity', 'unit_cost', 'amount', 'total'], sort: { by: 'invoice_number', dir: 'desc' } });
  const blank = r.digest && r.digest.rows.find(x => x.invoice_number == null);
  assert('a table line with 0 quantity and 0 unit cost reads as not recorded, not as $0',
    blank && blank.quantity === null && blank.unit_cost === null && blank.amount === null, show(r.digest && r.digest.rows));
}
{
  const turf = await run(PLATFORM, { dataset: 'po_deliveries', filters: [{ field: 'invoice_number', op: 'eq', value: 'INV-1' }],
    columns: ['amount', 'tax', 'total'] });
  const row = turf.digest && turf.digest.rows[0];
  assert('tax is worked from tax_pct when the line has one (6% of 250 = 15), as the tab does',
    row && near(row.amount, 250) && near(row.tax, 15) && near(row.total, 265), show(row));
}
{
  jobListFails = true;
  const r = await run(PLATFORM, { dataset: 'po_deliveries', filters: [{ field: 'division', op: 'eq', value: 'turf' }],
    columns: ['po_number', 'job', 'job_id', 'total'] });
  jobListFails = false;
  const rows = r.digest ? r.digest.rows : [];
  assert('job names that cannot be read leave the job id in place (never "no job") and the rows still come back',
    rows.length === 2 && rows.every(x => x.job === null && x.job_id === 't1') && r.digest.unreadable.length === 0,
    show(r.digest || r));
}

{
  // One order, one job, several of its sub codes: each delivery books to its
  // row's codes — and a Daily Tracking delivery to its own row's, which can be
  // a code the order lacks (it sits in the order's own row until then).
  const blobs = defaultBlobs();
  blobs['fct_purchase_orders:turf'] = [{ id: 'po3', po_number: 'PO-0300', supplier: 'Three Rivers Concrete', project_id: 't1',
    cost_code: 'Concrete', sub_code: 'Flatwork',
    splits: [{ id: 's-curb', project_id: 't1', cost_code: 'Concrete', sub_code: 'Curb' }],
    lines: [
      { id: 'f1', date: '2026-12-05', qty: 1, unit_cost: 16000 },
      { id: 'c1', date: '2026-12-05', qty: 1, unit_cost: 37000, split: 's-curb' },
      { id: 'daily-r9', source: 'daily', po_row_id: 'r9', date: '2026-12-06', qty: 1, unit_cost: 500, cost_code: 'Concrete', sub_code: 'Steps' },
    ] }];
  const r = await run(PLATFORM, { dataset: 'po_deliveries', filters: [{ field: 'po_number', op: 'eq', value: 'PO-0300' }],
    group_by: ['sub_code'], metrics: [{ fn: 'sum', field: 'total' }] }, { blobs });
  const g = r.digest && r.digest.rows;
  assert('one order under several sub codes: each delivery books to its code (Flatwork 16,000, Curb 37,000)',
    near(rowBy(g, 'sub_code', 'Flatwork') && rowBy(g, 'sub_code', 'Flatwork').sum_total, 16000)
    && near(rowBy(g, 'sub_code', 'Curb') && rowBy(g, 'sub_code', 'Curb').sum_total, 37000), show(g));
  assert('  and a Daily Tracking delivery to its own row\'s code (Steps 500), not the order\'s',
    near(rowBy(g, 'sub_code', 'Steps') && rowBy(g, 'sub_code', 'Steps').sum_total, 500), show(g));
  const o = await run(PLATFORM, { dataset: 'purchase_orders', filters: [{ field: 'po_number', op: 'eq', value: 'PO-0300' }],
    columns: ['po_number', 'split'] }, { blobs });
  const row = o.digest && o.digest.rows[0];
  assert('  the order reads as split', row && row.split === true, show(o.digest && o.digest.rows));
}

// ── Purchase orders: failed reads ──────────────────────────────────────────
console.log('\npurchase orders — a failed read');
{
  const r = await run(PLATFORM, { dataset: 'purchase_orders', metrics: [{ fn: 'sum', field: 'running_total' }] },
    { fail: ['fct_purchase_orders:paving'] });
  assert('paving\'s blob failing names Paving as unreadable',
    r.digest && r.digest.unreadable.includes('Paving'), show(r.digest && r.digest.unreadable));
  assert('…and its orders are not quietly counted as none: the total is the others\' only (2407.40 − 1800)',
    r.digest && near(r.digest.totals.sum_running_total, 607.4), show(r.digest && r.digest.totals));
}
{
  const r = await run(PLATFORM, { dataset: 'purchase_orders', filters: [{ field: 'division', op: 'eq', value: 'paving' }],
    metrics: [{ fn: 'sum', field: 'running_total' }] }, { fail: ['fct_purchase_orders:paving'] });
  assert('the only division asked for failing is an error, never a total of 0',
    r.error && /could not be read/.test(r.error) && !r.digest, show(r));
}
{
  const r = await run(PLATFORM, { dataset: 'purchase_orders', filters: [{ field: 'division', op: 'eq', value: 'quarry' }],
    metrics: [{ fn: 'count' }] }, { fail: ['po_deliveries'] });
  assert('the table fallback failing is an error too, not an empty quarry', r.error && /could not be read/.test(r.error), show(r));
}
{
  const blobs = defaultBlobs();
  blobs['fct_purchase_orders:turf'] = { not: 'a list' };
  const r = await run(PLATFORM, { dataset: 'purchase_orders', filters: [{ field: 'division', op: 'eq', value: 'turf' }],
    metrics: [{ fn: 'count' }] }, { blobs });
  assert('a stored value that is not a list is unreadable, not "no orders"', r.error && /could not be read/.test(r.error), show(r));
}

// ── job_trucks ───────────────────────────────────────────────────────────
console.log('\njob_trucks');
{
  const r = await run(who({ fuel_admin: 'level3' }), { dataset: 'job_trucks' });
  assert('no job-division role → refused', r.error && /not available/.test(r.error), show(r));
}
{
  const r = await run(who({ turf: 'level1', paving: 'level2', kiewit: 'admin' }), {
    dataset: 'job_trucks', group_by: ['division'], metrics: [{ fn: 'sum', field: 'total' }, { fn: 'sum', field: 'hours' }],
  });
  const g = r.digest && r.digest.rows;
  assert('total = rate × hours: turf 760 (the entry with no rate adds nothing), paving 550, kiewit 200 from the table',
    near(rowBy(g, 'division', 'turf') && rowBy(g, 'division', 'turf').sum_total, 760)
    && near(rowBy(g, 'division', 'paving') && rowBy(g, 'division', 'paving').sum_total, 550)
    && near(rowBy(g, 'division', 'kiewit') && rowBy(g, 'division', 'kiewit').sum_total, 200), show(g));
  assert('hours: turf 12, paving 5, kiewit 2', near(rowBy(g, 'division', 'turf').sum_hours, 12)
    && near(rowBy(g, 'division', 'paving').sum_hours, 5) && near(rowBy(g, 'division', 'kiewit').sum_hours, 2));
  const tbl = r.calls.find(c => /FROM trucking_entries/.test(c.text));
  assert('the table is read only where the blob is empty (kiewit), scoped by company and division',
    tbl && tbl.values[0] === CODE && tbl.values[1] === 'kiewit'
    && r.calls.filter(c => /FROM trucking_entries/.test(c.text)).length === 1, show(tbl));
}
{
  const r = await run(who({ turf: 'sales', paving: 'level1' }), {
    dataset: 'job_trucks', metrics: [{ fn: 'sum', field: 'total' }],
  });
  assert('turf SALES is left out of a total of the money (rate/total need level 1 or 2), and says why',
    r.digest && r.digest.excludedDivisions.length === 1 && r.digest.excludedDivisions[0].division === 'Turf Management'
    // Was "needs level 1 or level 2": the words now name the lowest level that
    // opens it, and the level this login holds (match the pages, 2026-12-16).
    // The field by its label, as the tab names it (never its id).
    && /\bTotal needs level 1 or above in this division; this login holds the sales level/.test(r.digest.excludedDivisions[0].reason), show(r.digest && r.digest.excludedDivisions));
  assert('…and the total is paving\'s alone', r.digest && near(r.digest.totals.sum_total, 550) && show(r.digest.divisions) === '["Paving"]');
  assert('…and turf\'s trucking was never read for it',
    !r.calls.some(c => c.values.includes(`${CODE}:fct_trucking:turf`)), show(r.calls.map(c => c.values[0])));
}
{
  const r = await run(who({ turf: 'sales' }), { dataset: 'job_trucks', metrics: [{ fn: 'sum', field: 'total' }] });
  assert('sales alone asking for the money → refused, not a zero', r.error && /Not at this user's access level/.test(r.error), show(r));
}
{
  const r = await run(who({ turf: 'sales' }), { dataset: 'job_trucks', group_by: ['driver'], metrics: [{ fn: 'sum', field: 'loads' }] });
  assert('sales may still read who hauled what and how much (the tab shows it)',
    r.digest && near(rowBy(r.digest.rows, 'driver', 'Hector').sum_loads, 6), show(r.digest || r));
  const plain = await run(who({ turf: 'sales' }), { dataset: 'job_trucks' });
  assert('a sales list of rows leaves rate and total out of its default columns',
    plain.digest && !plain.digest.columns.some(c => c.key === 'rate' || c.key === 'total')
    && plain.digest.columns.some(c => c.key === 'driver'), show(plain.digest && plain.digest.columns));
}
{
  const r = await run(who({ turf: 'level2' }), { dataset: 'job_trucks', columns: ['tr_number', 'job', 'loads', 'rate', 'total'] });
  const blank = r.digest && rowBy(r.digest.rows, 'tr_number', 'TR-0002');
  assert('blank loads and rate on the tab read as not recorded, and the total with them',
    blank && blank.loads === null && blank.rate === null && blank.total === null && blank.job === 'Hempfield Baseball', show(blank));
}
{
  const r = await run(who({ kiewit: 'level1' }), { dataset: 'job_trucks', date_from: '2026-11-01', date_to: '2026-11-30' });
  const tbl = r.calls.find(c => /FROM trucking_entries/.test(c.text));
  assert('the date window reaches the table read as parameters',
    tbl && tbl.values.includes('2026-11-01') && tbl.values.includes('2026-11-30'), show(tbl && tbl.values));
}
{
  const r = await run(who({ turf: 'level1', paving: 'level1' }), { dataset: 'job_trucks', metrics: [{ fn: 'sum', field: 'total' }] },
    { fail: ['fct_trucking:turf'] });
  assert('a turf trucking read failing names Turf unreadable and totals paving alone',
    r.digest && show(r.digest.unreadable) === '["Turf Management"]' && near(r.digest.totals.sum_total, 550), show(r.digest || r));
}

// ── truck_hauls ────────────────────────────────────────────────────────────
console.log('\ntruck_hauls');
{
  const r = await run(who({ turf: 'admin', paving: 'admin' }), { dataset: 'truck_hauls' });
  assert('no trucking role → refused', r.error && /not available/.test(r.error), show(r));
  const d = await run(who({ driver: 'level1' }), { dataset: 'truck_hauls' });
  assert('a driver (the field side) → refused', d.error && /not available/.test(d.error), show(d));
}
{
  const r = await run(who({ trucking: 'level1' }), {
    dataset: 'truck_hauls', group_by: ['customer'], metrics: [{ fn: 'sum', field: 'revenue' }, { fn: 'sum', field: 'hours' }],
  });
  const g = r.digest && r.digest.rows;
  assert('trucking level1 reads the haul log; Kinkead revenue = 8×121 + 5×100 = 1468',
    near(rowBy(g, 'customer', 'Kinkead') && rowBy(g, 'customer', 'Kinkead').sum_revenue, 1468), show(g));
  assert('an unpriced haul has no revenue (null), though its hours count',
    rowBy(g, 'customer', 'Ox Hill') && rowBy(g, 'customer', 'Ox Hill').sum_revenue === null
    && near(rowBy(g, 'customer', 'Ox Hill').sum_hours, 6), show(g));
  assert('only the company\'s own blob key was read — never the shared unprefixed one',
    r.calls.length === 1 && r.calls[0].values[0] === `${CODE}:fct_truck_division`, show(r.calls.map(c => c.values)));
}
{
  const r = await run(who({ trucking: 'level1' }), { dataset: 'truck_hauls',
    columns: ['date', 'task_number', 'invoice_state', 'from_payroll'], sort: { by: 'task_number', dir: 'asc' } });
  const rows = r.digest && r.digest.rows;
  assert('M/D/YYYY dates on old rows are read as dates', rowBy(rows, 'task_number', 'TR-0002') && rowBy(rows, 'task_number', 'TR-0002').date === '2026-11-18', show(rows));
  assert('invoice state follows the page: sent and unpaid → awaiting; never sent → uninvoiced; no money → none',
    rowBy(rows, 'task_number', 'TR-0001').invoice_state === 'awaiting'
    && rowBy(rows, 'task_number', 'TR-0002').invoice_state === 'uninvoiced'
    && rowBy(rows, 'task_number', 'TR-0003').invoice_state === 'none', show(rows));
  assert('a tst- row is marked as posted from a timesheet', rowBy(rows, 'task_number', 'TR-0002').from_payroll === true
    && rowBy(rows, 'task_number', 'TR-0001').from_payroll === false);
}
{
  const blobs = defaultBlobs();
  blobs.fct_truck_division = [];
  const r = await run(who({ trucking: 'level2' }), { dataset: 'truck_hauls', date_from: '2026-09-01',
    metrics: [{ fn: 'sum', field: 'revenue' }] }, { blobs });
  const tbl = r.calls.find(c => /FROM truck_division_entries/.test(c.text));
  assert('an empty company blob falls back to the company\'s own table (as the GET does), not the shared key',
    r.digest && near(r.digest.totals.sum_revenue, 270) && tbl && tbl.values[0] === CODE
    && !r.calls.some(c => c.values.includes('fct_truck_division')), show(r.digest || r));
  assert('…with the date window as a parameter', tbl && tbl.values.includes('2026-09-01'), show(tbl && tbl.values));
}
{
  const r = await run(who({ trucking: 'level1' }), { dataset: 'truck_hauls', metrics: [{ fn: 'sum', field: 'revenue' }] },
    { fail: ['fct_truck_division'] });
  assert('the haul log failing to read is an error, never revenue $0', r.error && /could not be read/.test(r.error) && !r.digest, show(r));
  const blobs = defaultBlobs();
  blobs.fct_truck_division = { entries: 'not a list' };
  const bad = await run(who({ trucking: 'level1' }), { dataset: 'truck_hauls', metrics: [{ fn: 'count' }] }, { blobs });
  assert('a haul log that is not a list is an error too', bad.error && /could not be read/.test(bad.error), show(bad));
}

// ── driver_reports ─────────────────────────────────────────────────────────
console.log('\ndriver_reports');
{
  const r = await run(who({ driver: 'level1' }), { dataset: 'driver_reports' });
  assert('a driver cannot read every driver\'s reports', r.error && /not available/.test(r.error), show(r));
}
{
  const r = await run(who({ trucking: 'level1' }), { dataset: 'driver_reports', date_from: '2026-12-01', date_to: '2026-12-07',
    metrics: [{ fn: 'sum', field: 'tons' }, { fn: 'count' }] });
  const q = r.calls[0];
  assert('trucking reads them; the window is in the SQL as parameters',
    r.digest && q && q.values.includes('2026-12-01') && q.values.includes('2026-12-07') && q.values[0] === CODE, show(q && q.values));
  assert('tons left blank stay unknown: the sum is the one report that has them (88.5), over 2 reports',
    r.digest && near(r.digest.totals.sum_tons, 88.5) && r.digest.totals.count === 2, show(r.digest && r.digest.totals));
}
{
  const r = await run(who({ trucking: 'level1' }), { dataset: 'driver_reports', metrics: [{ fn: 'sum', field: 'tons' }] },
    { fail: ['trucking_driver_reports'] });
  assert('a failed read is an error, not zero tons', r.error && /could not be read/.test(r.error), show(r));
}

// ── fuel ───────────────────────────────────────────────────────────────────
console.log('\nfuel');
{
  const r = await run(who({ fuel: 'level1' }), { dataset: 'fuel' });
  assert('a field fuel user (submit side) → refused', r.error && /not available/.test(r.error), show(r));
  const t = await run(who({ trucking: 'admin' }), { dataset: 'fuel' });
  assert('no fuel_admin role → refused', t.error && /not available/.test(t.error), show(t));
}
{
  const r = await run(who({ fuel_admin: 'level1' }), { dataset: 'fuel', group_by: ['truck_number'],
    metrics: [{ fn: 'sum', field: 'gallons' }, { fn: 'max', field: 'odometer' }, { fn: 'min', field: 'odometer' }] });
  const g = r.digest && r.digest.rows;
  const t635 = rowBy(g, 'truck_number', '635');
  assert('fuel_admin level1 reads the company\'s fill-ups; truck 635: 78 gallons, odometer 120500 → 120900',
    t635 && near(t635.sum_gallons, 78) && t635.max_odometer === 120900 && t635.min_odometer === 120500, show(g));
  const t640 = rowBy(g, 'truck_number', '640');
  assert('an odometer of 0 is no reading (null), not a span from zero', t640 && t640.max_odometer === null, show(t640));
  const q = r.calls[0];
  assert('drafts are left out in the SQL, and the vehicle join is company-scoped too',
    /status IN \('submitted', 'approved'\)/.test(q.text) && /v\.company_code = \$\?/.test(q.text)
    && q.values.filter(v => v === CODE).length === 2, q.text);
}
{
  const r = await run(PLATFORM, { dataset: 'fuel', date_from: '2026-12-01', columns: ['date', 'vehicle_make', 'ifta'] });
  assert('a platform admin reads it; the window reaches the SQL',
    r.digest && r.calls[0].values.includes('2026-12-01'), show(r.calls[0] && r.calls[0].values));
}
{
  const r = await run(who({ fuel_admin: 'level3' }), { dataset: 'fuel', metrics: [{ fn: 'sum', field: 'gallons' }] },
    { fail: ['fuel_submissions'] });
  assert('a failed read is an error, not zero gallons', r.error && /could not be read/.test(r.error), show(r));
}

// ── timesheets ─────────────────────────────────────────────────────────────
console.log('\ntimesheets');
{
  const r = await run(who({ payroll: 'level2', timesheet: 'level1' }), { dataset: 'timesheets', metrics: [{ fn: 'sum', field: 'total_hours' }] });
  assert('a payroll CODER is refused (as he is the payroll digest)', r.error && /not available/.test(r.error), show(r));
  assert('…and nothing was read', r.calls.length === 0);
  const f = await run(who({ timesheet: 'level1' }), { dataset: 'timesheets' });
  assert('a field timesheet user is refused', f.error && /not available/.test(f.error), show(f));
  const d = await run(who({ paving: 'admin', turf: 'admin' }), { dataset: 'timesheets' });
  assert('a division admin without payroll is refused', d.error && /not available/.test(d.error), show(d));
  assert('timesheetAccess: coder null, approver level3 full, platform admin full',
    ops.timesheetAccess(who({ payroll: 'level2' })) === null
    && ops.timesheetAccess(who({ payroll: 'level3' })) === 'full'
    && ops.timesheetAccess(PLATFORM) === 'full');
}
{
  const r = await run(who({ payroll: 'level3' }), { dataset: 'timesheets',
    filters: [{ field: 'entry_type', op: 'eq', value: 'daily' }],
    group_by: ['employee', 'date:week'], metrics: [{ fn: 'sum', field: 'total_hours' }, { fn: 'sum', field: 'truck_hours' }] });
  const g = r.digest && r.digest.rows;
  const h = g && g.find(x => x.employee === 'hector' && x.date_week === '2026-11-30');
  assert('a payroll approver (level3) groups by employee and week: hector 44 hours in the week of 2026-11-30',
    h && near(h.sum_total_hours, 44), show(g));
  const j = g && g.find(x => x.employee === 'joe');
  assert('joe: 8 hours, 6 of them in a truck (payroll-metrics\' own rule)', j && near(j.sum_total_hours, 8) && near(j.sum_truck_hours, 6), show(j));
  assert('only submitted and approved entries are read', /status IN \('submitted', 'approved'\)/.test(r.calls[0].text));
}
{
  const r = await run(who({ payroll: 'level3' }), { dataset: 'timesheets',
    filters: [{ field: 'entry_type', op: 'eq', value: 'time_off' }], columns: ['date', 'employee', 'time_off_type', 'leave_hours', 'work_hours'] });
  const rows = r.digest && r.digest.rows;
  assert('a day off that does not say how long is worth 8; an unpaid one is 0, not blank',
    rowBy(rows, 'time_off_type', 'vacation').leave_hours === 8 && rowBy(rows, 'time_off_type', 'sick').leave_hours === 0
    && rowBy(rows, 'time_off_type', 'vacation').work_hours === null, show(rows));
}
{
  const lvl1 = who({ payroll: 'level1' });
  const r = await run(lvl1, { dataset: 'timesheets', group_by: ['job'], metrics: [{ fn: 'sum', field: 'work_hours' }] });
  assert('a payroll level1 approver may total hours by job (no person in it)',
    r.digest && near(rowBy(r.digest.rows, 'job', 'Route 30 Overlay').sum_work_hours, 40), show(r.digest || r));
  const p = await run(lvl1, { dataset: 'timesheets', group_by: ['employee'], metrics: [{ fn: 'sum', field: 'work_hours' }] });
  assert('…but not per employee: that needs level 3 or admin', p.error && /Not at this user's access level/.test(p.error), show(p));
  const plain = await run(lvl1, { dataset: 'timesheets' });
  assert('…and a plain list for it carries no employee column',
    plain.digest && !plain.digest.columns.some(c => c.key === 'employee' || c.key === 'supervisor' || c.key === 'approved_by'),
    show(plain.digest && plain.digest.columns));
}
{
  const r = await run(PLATFORM, { dataset: 'timesheets', date_from: '2026-11-30', date_to: '2026-12-06',
    metrics: [{ fn: 'sum', field: 'total_hours' }] });
  const q = r.calls[0];
  assert('a platform admin reads them; the window is in the SQL as parameters',
    r.digest && q.values.includes('2026-11-30') && q.values.includes('2026-12-06') && q.values[0] === CODE, show(q && q.values));
  assert('total over the week: 44 + 8 = 52', near(r.digest.totals.sum_total_hours, 52), show(r.digest.totals));
}
{
  const r = await run(who({ payroll: 'level3' }), { dataset: 'timesheets', metrics: [{ fn: 'sum', field: 'total_hours' }] },
    { fail: ['timesheet_entries'] });
  assert('a failed read is an error, never zero hours', r.error && /could not be read/.test(r.error) && !r.digest, show(r));
}
{
  const many = Array.from({ length: ops.TABLE_ROW_CAP + 1 }, () => TIMESHEETS[0]);
  const r = await run(who({ payroll: 'level3' }), { dataset: 'timesheets', metrics: [{ fn: 'count' }] }, { timesheets: many });
  assert('a read that hits its ceiling says so (loadCapped) and keeps the cap',
    r.digest && r.digest.loadCapped === true && r.digest.totals.count === ops.TABLE_ROW_CAP, show(r.digest && r.digest.totals));
  assert('the ceiling is asked for as cap + 1, a parameter', r.calls[0].values.includes(ops.TABLE_ROW_CAP + 1));
}

// ── Across everything ──────────────────────────────────────────────────────
console.log('\nevery query');
{
  const unscoped = ALL_CALLS.filter(c => !c.values.some(v => v === CODE || (typeof v === 'string' && v.startsWith(`${CODE}:`))));
  assert(`every one of ${ALL_CALLS.length} queries carries the company code as a parameter`, unscoped.length === 0,
    unscoped.slice(0, 3).map(c => c.text.replace(/\s+/g, ' ').slice(0, 120)).join(' | '));
  const shared = ALL_CALLS.filter(c => c.values.some(v => typeof v === 'string' && /^fct_|^dust_/.test(v)));
  assert('no query ever names an unprefixed (shared) app_data key', shared.length === 0, show(shared.map(c => c.values)));
  const interpolated = ALL_CALLS.filter(c => new RegExp(`'${CODE}'|${CODE}:`).test(c.text));
  assert('the company code never appears in query text, only as a value', interpolated.length === 0);
  const tables = new Set(ALL_CALLS.map(c => (/FROM\s+([a-z_]+)/.exec(c.text) || [])[1]));
  assert('no query touches the users table', !tables.has('users'), show([...tables]));
}

// ── Review fixes ───────────────────────────────────────────────────────────
console.log('\nreview fixes');
{
  // REGRESSION (figures-correctness-3). An odometer is a reading: a sum or an
  // average of readings is refused, naming max − min per truck.
  const s = await run(who({ fuel_admin: 'level1' }), { dataset: 'fuel', metrics: [{ fn: 'sum', field: 'odometer' }] });
  assert('sum of odometer is refused, naming max − min per truck',
    s.error && /refused/.test(s.error) && /highest reading minus its lowest/.test(s.error) && /group by truck_number with metrics max and min of odometer/.test(s.error), show(s));
  const a = await run(who({ fuel_admin: 'level1' }), { dataset: 'fuel', metrics: [{ fn: 'avg', field: 'odometer' }] });
  assert('  so is avg of it', a.error && /refused/.test(a.error) && /highest reading minus its lowest/.test(a.error), show(a));
  const pd = await run(who({ fuel_admin: 'level1' }), { dataset: 'fuel', metrics: [{ fn: 'per_day', field: 'odometer' }] });
  assert('  and per_day of it', pd.error && /refused/.test(pd.error), show(pd));
  assert('  and nothing was read for any of them', s.calls.length === 0 && a.calls.length === 0 && pd.calls.length === 0);
  const ok = await run(who({ fuel_admin: 'level1' }), { dataset: 'fuel', group_by: ['truck_number'], metrics: [{ fn: 'max', field: 'odometer' }, { fn: 'min', field: 'odometer' }] });
  assert('  while the max and min the refusal names still run', ok.digest && !ok.error, show(ok));
}
{
  // REGRESSION (figures-correctness-4). The verifier's PO lines: 40,000 at
  // $0.045 and 1,000 at $1.875. A unit price is kept to four decimals,
  // compared at four, and its min stays a price.
  const blobs = defaultBlobs();
  blobs['fct_purchase_orders:turf'] = [{ id: 'po1', po_number: '100', supplier: 'Stone Co', project_id: 't1', lines: [
    { id: 'l1', date: '2026-12-01', qty: 40000, unit_cost: 0.045 },
    { id: 'l2', date: '2026-12-02', qty: 1000, unit_cost: 1.875 },
  ] }];
  const r = await run(PLATFORM, { dataset: 'po_deliveries', filters: [{ field: 'division', op: 'eq', value: 'turf' }], columns: ['date', 'quantity', 'unit_cost', 'amount', 'total'] }, { blobs });
  const d1 = rowBy(r.digest && r.digest.rows, 'date', '2026-12-01') || {};
  const d2 = rowBy(r.digest && r.digest.rows, 'date', '2026-12-02') || {};
  assert('unit costs of $0.045 and $1.875 come back as they are, not $0.05 and $1.88', d1.unit_cost === 0.045 && d2.unit_cost === 1.875, show(r.digest && r.digest.rows));
  assert('  and the amounts are unchanged (1,800 and 1,875)', d1.amount === 1800 && d2.amount === 1875 && d1.total === 1800, show([d1, d2]));
  assert('  the column is typed price', r.digest.columns.find(c => c.key === 'unit_cost').type === 'price');
  const g = await run(PLATFORM, { dataset: 'po_deliveries', filters: [{ field: 'division', op: 'eq', value: 'turf' }], group_by: ['po_number'],
    metrics: [{ fn: 'min', field: 'unit_cost' }, { fn: 'avg', field: 'unit_cost' }, { fn: 'ratio', field: 'amount', per: 'quantity' }] }, { blobs });
  const gr = (g.digest && g.digest.rows[0]) || {};
  assert('  min_unit_cost is $0.045, typed price, and avg is allowed',
    gr.min_unit_cost === 0.045 && near(gr.avg_unit_cost, 0.96) && g.digest.columns.find(c => c.key === 'min_unit_cost').type === 'price', show(g.digest));
  const lt = await run(PLATFORM, { dataset: 'po_deliveries', filters: [{ field: 'unit_cost', op: 'lt', value: 0.05 }], columns: ['date', 'unit_cost'] }, { blobs });
  assert('  and a filter under $0.05 finds the $0.045 line', lt.digest && lt.digest.rows.length === 1 && lt.digest.rows[0].unit_cost === 0.045, show(lt.digest && lt.digest.rows));
  // REGRESSION (VA-3). The BOUND was once rounded to four decimals too, so
  // a bound just either side of $0.045 became $0.045 itself: "under
  // 0.04504" found nothing and "at most 0.04496" found the line. A bound is
  // now compared as given; only an exact match (eq, ne, in, not_in) is
  // taken at four decimals, as the rows are kept.
  const hit = async (op, value) => {
    const f = await run(PLATFORM, { dataset: 'po_deliveries', filters: [{ field: 'unit_cost', op, value }], columns: ['date', 'unit_cost'] }, { blobs });
    return f.digest ? f.digest.rows.some(x => x.unit_cost === 0.045) : `error: ${f.error}`;
  };
  const bounds = {
    lt_04504: await hit('lt', 0.04504), gt_04496: await hit('gt', 0.04496),
    lte_04496: await hit('lte', 0.04496), gte_04504: await hit('gte', 0.04504),
    between_in: await hit('between', [0.04496, 0.04504]), between_out: await hit('between', [0.04501, 0.04509]),
    lt_045: await hit('lt', 0.045), gte_045: await hit('gte', 0.045),
  };
  assert('  a bound with five decimals is compared as given: 0.045 is under 0.04504 and over 0.04496, not at most 0.04496 or at least 0.04504',
    bounds.lt_04504 === true && bounds.gt_04496 === true && bounds.lte_04496 === false && bounds.gte_04504 === false, show(bounds));
  assert('  and between [0.04496, 0.04504] holds it while [0.04501, 0.04509] does not; a bound of 0.045 itself still works both ways',
    bounds.between_in === true && bounds.between_out === false && bounds.lt_045 === false && bounds.gte_045 === true, show(bounds));
  const echo = await run(PLATFORM, { dataset: 'po_deliveries', filters: [{ field: 'unit_cost', op: 'lt', value: 0.04504 }], columns: ['unit_cost'] }, { blobs });
  assert('  and the query echoed back carries the bound as asked (0.04504), not a rounded one',
    echo.digest && echo.digest.query.filters[0].value === 0.04504, show(echo.digest && echo.digest.query));
  const exact = { eq: await hit('eq', 0.04500001), inList: await hit('in', [0.04500001]), ne: await hit('ne', 0.04500001) };
  assert('  while an exact match is still taken at the four decimals a price is kept to (eq / in 0.04500001 find it; ne does not)',
    exact.eq === true && exact.inList === true && exact.ne === false, show(exact));
  const sum = await run(PLATFORM, { dataset: 'po_deliveries', metrics: [{ fn: 'sum', field: 'unit_cost' }] }, { blobs });
  assert('  while a sum of unit costs is refused', sum.error && /refused/.test(sum.error) && /ratio amount per quantity/.test(sum.error), show(sum));
}
{
  // REGRESSION (figures-correctness-2/5). An order stamped at 8:30 pm
  // Eastern on the 16th ("…-17T01:30Z") was made on the 16th, the office's
  // day; a plain day stays as it is.
  const blobs = defaultBlobs();
  blobs['fct_purchase_orders:turf'] = [{ id: 'po9', po_number: 'PO-9', date_created: '2026-12-17T01:30:00.000Z', project_id: 't1', supplier: 'S', status: 'Open', lines: [] },
    { id: 'po8', po_number: 'PO-8', date_created: '2026-12-17', project_id: 't1', supplier: 'S', status: 'Open', lines: [] }];
  const r = await run(PLATFORM, { dataset: 'purchase_orders', filters: [{ field: 'division', op: 'eq', value: 'turf' }], columns: ['po_number', 'date'] }, { blobs });
  const p9 = rowBy(r.digest && r.digest.rows, 'po_number', 'PO-9') || {};
  const p8 = rowBy(r.digest && r.digest.rows, 'po_number', 'PO-8') || {};
  assert('an order stamped at 01:30 UTC on the 17th is dated the office\'s 16th; a plain date stays', p9.date === '2026-12-16' && p8.date === '2026-12-17', show(r.digest ? r.digest.rows : r));
}
{
  // REGRESSION (levels-engine-jobs-planning-3 sweep). The purchase-order
  // limits name no division; the scan in test-mathis-data.js runs every login.
  const text = registry.get('purchase_orders').limits.join(' ') + registry.get('po_deliveries').limits.join(' ');
  assert('the purchase-order limits name no division', !/\bQuarry\b|\bTurf\b|\bPaving\b|Kiewit|Mansio/.test(text), (/\bQuarry\b|\bTurf\b|\bPaving\b/.exec(text) || [])[0]);
}

{
  // A mistyped job is said, with the job it may mean, from the job lists the
  // read already made for this login (engine.js jobNameCorrection).
  const typo = await run(who({ turf: 'level1' }), { dataset: 'purchase_orders', filters: [{ field: 'job', op: 'eq', value: 'hempfeild baseball' }] });
  assert('a mistyped job on the purchase orders is an error naming the job it may mean',
    !!typo.error && /^No job matches "hempfeild baseball"\. The closest job names this user can read: "Hempfield Baseball"\. Ask again with job eq/.test(typo.error),
    typo.error || show(typo.digest && typo.digest.rows));
  const del = await run(PLATFORM, { dataset: 'po_deliveries', filters: [{ field: 'job', op: 'contains', value: 'rout 30 overlay' }] });
  assert('  on the deliveries too', !!del.error && /"Route 30 Overlay"/.test(del.error), del.error || show(del.digest && del.digest.rows));
  const trk = await run(PLATFORM, { dataset: 'job_trucks', filters: [{ field: 'job', op: 'eq', value: 'hempfeild lot a' }] });
  assert('  and the jobs\' trucking', !!trk.error && /"Hempfield Lot A"/.test(trk.error), trk.error || show(trk.digest && trk.digest.rows));
  const p2 = await run(who({ turf: 'level1' }), { dataset: 'purchase_orders', filters: [{ field: 'job', op: 'eq', value: 'hempfeild lot a' }] });
  assert('  never offering a job of a division the login does not hold',
    !!p2.digest && p2.digest.rows.length === 0 && !/Lot A/.test(show(p2)), p2.error || show(p2.digest && p2.digest.rows));
  jobListFails = true;
  const down = await run(who({ turf: 'level1' }), { dataset: 'purchase_orders', filters: [{ field: 'job', op: 'eq', value: 'hempfeild baseball' }] });
  jobListFails = false;
  assert('  and not when the job lists could not be read: no list, no correction',
    !!down.digest && down.digest.rows.length === 0 && !down.error, down.error);
  const ts = registry.get('timesheets');
  assert('timesheets\' job (the label picked when filing) is marked a job name', ts.fields.job.jobName === true);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

})().catch(err => { console.error('\nharness error:', err); process.exit(1); });
