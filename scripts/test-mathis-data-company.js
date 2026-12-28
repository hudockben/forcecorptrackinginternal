#!/usr/bin/env node
'use strict';
/**
 * Tests for Mathis's company datasets (api/lib/mathis-data/company.js):
 * equipment, employees, suppliers, deadlines and the board, documents,
 * Procurement and the Executive Labor tab.
 *
 * Run: node scripts/test-mathis-data-company.js
 *
 * No database. Each query goes to a stub `sql` that records its text and its
 * values and answers canned rows by matching the text, so what is asserted is
 * what would reach Postgres (the company code on every read, the date window
 * in the parameters) and what the engine hands the model (which divisions,
 * which fields, which refusals).
 */

const engine = require('../api/lib/mathis-data/engine');
const mod = require('../api/lib/mathis-data/company');
const ctx = require('../api/lib/mathis-context');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 0.01;

const CO = 'ACME';
const TODAY = '2026-12-16';
const realToday = mod._deps.today;   // the office's today, for the frozen-clock check
mod._deps.today = () => TODAY;

// ── Fixtures ──────────────────────────────────────────────────────────────

const UNITS = [
  { unit_key: 'A', name: 'Cat 315 Excavator - 1234', vin: '1HGCM82633A001234', make: 'Cat', model: '315', type: 'Excavator',
    model_year: 2019, home_division: 'turf', moves_between_divisions: true, status: 'Active', ownership: 'Owned',
    internal_rate: 100, annual_payment: null, annual_depreciation: 25500, annual_insurance: null, annual_registration: null,
    annual_other: null, in_service_date: '2020-01-01', odometer_miles: null, updated_at: '2026-12-01T00:00:00Z',
    app_names: { turf: 'Excavator 1' } },
  { unit_key: 'B', name: 'Hamm HD12 Roller - 4444', vin: 'B4444', make: 'Hamm', model: 'HD12', type: 'Roller',
    model_year: 2021, home_division: 'Paving', moves_between_divisions: false, status: 'Active', ownership: 'Leased',
    internal_rate: 40, annual_payment: 30000, annual_depreciation: null, annual_insurance: 10000, annual_registration: null,
    annual_other: null, in_service_date: '2021-05-01', odometer_miles: null, updated_at: null, app_names: { paving: 'Roller 3' } },
  { unit_key: 'C', name: 'Kenworth Tri-Axle - 7777', vin: 'C7777', make: 'Kenworth', model: 'T880', type: 'Tri-Axle',
    model_year: 2018, home_division: 'trucking', moves_between_divisions: false, status: 'Active', ownership: 'Owned',
    internal_rate: 90, annual_payment: null, annual_depreciation: 18000, annual_insurance: null, annual_registration: null,
    annual_other: null, in_service_date: null, odometer_miles: 120000, updated_at: '2026-11-01T00:00:00Z', app_names: {} },
  { unit_key: 'D', name: 'Bobcat S650 - 9999', vin: 'D9999', make: 'Bobcat', model: 'S650', type: 'Skid Steer',
    model_year: 2015, home_division: 'kiewit pinetree', moves_between_divisions: false, status: 'Sold', ownership: 'Owned',
    internal_rate: 50, annual_payment: null, annual_depreciation: null, annual_insurance: null, annual_registration: null,
    annual_other: null, in_service_date: null, odometer_miles: null, updated_at: null, app_names: {} },
  { unit_key: 'E', name: 'Mystery Loader', vin: null, make: null, model: null, type: 'Loader',
    model_year: null, home_division: '', moves_between_divisions: false, status: 'Active', ownership: null,
    internal_rate: null, annual_payment: null, annual_depreciation: null, annual_insurance: null, annual_registration: null,
    annual_other: null, in_service_date: null, odometer_miles: null, updated_at: null, app_names: {} },
];

const TRUCK = { entries: null, manual: null };
// Dust Control Tracking's visits and Dust's vehicle list, for the checks that seed them.
const DUST = { visits: null, equipment: null };
const dates = (mo, n) => Array.from({ length: n }, (_, i) => `${mo}-${String(i + 2).padStart(2, '0')}`);
// What readHours' grouped daily-row read returns, a row per division, name and month.
const HOUR_ROWS = [
  { division: 'turf', norm: 'excavator 1', name: 'Excavator 1', month: '2026-03', hours: 40, charged: 4000, dates: dates('2026-03', 5), jobs: ['p1'], last: '2026-03-06' },
  { division: 'paving', norm: 'roller 3', name: 'Roller 3', month: '2026-04', hours: 30, charged: 1200, dates: dates('2026-04', 4), jobs: ['p9'], last: '2026-04-05' },
  { division: 'paving', norm: 'cat 315 excavator - 1234', name: 'Cat 315 Excavator - 1234', month: '2026-04', hours: 10, charged: 1000, dates: dates('2026-04', 2), jobs: ['p9'], last: '2026-04-03' },
  { division: 'turf', norm: 'pickup', name: 'Pickup', month: '2026-05', hours: 12, charged: 0, dates: dates('2026-05', 3), jobs: ['p1'], last: '2026-05-04' },
  { division: 'turf', norm: 'excavator 1', name: 'Excavator 1', month: '2025-06', hours: 20, charged: 2000, dates: dates('2025-06', 2), jobs: ['p1'], last: '2025-06-03' },
];

const LISTS = {
  fct_lists: {
    employees: [{ name: 'Al Turf', job_class: 'Operator', prevailing_rate: 61.25, non_prevailing_rate: 40 }, 'Bare Name'],
    suppliers: [{ name: 'Hanson Aggregates', state: 'PA', address: '1 Quarry Rd', phone: '555-1000', website: 'hanson.example' },
                { name: ' hanson  aggregates ' }, 'Ace Hardware'],
  },
  fct_paving_lists: {
    employees: [{ name: 'Pat Paver', job_class: 'Laborer', prevailing_rate: 55, non_prevailing_rate: 35 }],
    suppliers: [{ name: 'Glenn O Hawbaker', state: 'PA' }],
  },
  // kiewit: no lists blob at all (a list never saved)
  fct_mansio_lists: { employees: 'not a list', suppliers: 'not a list' },
  fct_quarry_lists: { employees: [{ id: 'q1', name: 'Quinn Quarry', rate: 30 }] },
};

const EMPLOYEE_TABLE = [
  { name: 'Al Turf', job_class: 'Operator', is_supervisor: true, is_driver: false, phone: '555-0001', email: 'al@acme.example', supervisor_name: 'Boss Hogg' },
  { name: 'Dee Dust', job_class: 'Driver', is_supervisor: false, is_driver: true, phone: null, email: null, supervisor_name: null },
];

const CONTACT_COUNTS = [
  { division: 'turf', supplier_name: 'Hanson Aggregates', n: 2 },
  { division: 'turf', supplier_name: 'HANSON  aggregates', n: 1 },
  { division: 'paving', supplier_name: 'Glenn O Hawbaker', n: 1 },
];
const CONTACTS = [
  { division: 'turf', supplier_name: 'Hanson Aggregates', name: 'Sam Sales', email: 'sam@hanson.example', phone: '555-2000', added: '2026-10-01', updated: '2026-10-02' },
  { division: 'paving', supplier_name: 'Glenn O Hawbaker', name: 'Gina', email: '', phone: '555-3000', added: '2026-11-01', updated: '2026-11-01' },
];

const DEADLINES = [
  { division: 'turf', deadline_date: '2026-12-20', message: 'Pay app due', project_name: 'Atwood', author_user: 'jsmith', posted: '2026-12-01' },
  { division: 'paving', deadline_date: '2026-12-22', message: 'Submittals', project_name: '', author_user: 'pjones', posted: '2026-12-02' },
  { division: 'turf', deadline_date: null, message: 'Someday', project_name: '', author_user: 'jsmith', posted: '2026-12-03' },
];
const BOARD = [
  { division: 'turf', message: 'Safety meeting Monday', author_user: 'boss', author_name: 'Boss', completed: false, posted: '2026-12-10' },
  { division: 'paving', message: 'Plant opens at 6', author_user: 'pboss', author_name: '', completed: true, posted: '2026-12-11' },
];

// doc_id is the vault document's id as the read selects it (d.id AS doc_id).
const DOCS = [
  { doc_id: '0b1c2d3e-0000-4000-8000-000000000001', division: 'turf', project_id: 'p1', filename: 'contract.pdf', content_type: 'application/pdf', size_bytes: 2097152, uploaded_by: 'jsmith', uploaded: '2026-11-02', folders: 'Contract', on_po: false },
  { doc_id: '0b1c2d3e-0000-4000-8000-000000000002', division: 'turf', project_id: 'p1', filename: 'photo1.jpg', content_type: 'image/jpeg', size_bytes: 1048576, uploaded_by: 'jsmith', uploaded: '2026-11-03', folders: 'Photos', on_po: false },
  { doc_id: '0b1c2d3e-0000-4000-8000-000000000003', division: 'turf', project_id: null, filename: 'receipt.jpg', content_type: 'image/jpeg', size_bytes: 524288, uploaded_by: 'buyer', uploaded: '2026-11-04', folders: 'Shop Supplies', on_po: true },
  { doc_id: '0b1c2d3e-0000-4000-8000-000000000004', division: 'turf', project_id: 'gone', filename: 'old.pdf', content_type: 'application/pdf', size_bytes: 1000, uploaded_by: 'jsmith', uploaded: '2025-02-01', folders: null, on_po: false },
  { doc_id: '0b1c2d3e-0000-4000-8000-000000000005', division: 'paving', project_id: 'p9', filename: 'permit.pdf', content_type: 'application/pdf', size_bytes: 3000, uploaded_by: 'pjones', uploaded: '2026-11-05', folders: 'Permits & Insurance', on_po: false },
  // In the trash: the stub hands it back only to a read that does not leave
  // deleted files out, as the database would.
  { doc_id: '0b1c2d3e-0000-4000-8000-000000000006', division: 'turf', project_id: 'p1', filename: 'contract-old.pdf', content_type: 'application/pdf', size_bytes: 1000, uploaded_by: 'jsmith', uploaded: '2026-10-01', folders: 'Contract', on_po: false, deleted_at: '2026-12-01T00:00:00Z' },
];

const PROC = [
  { division: 'turf', project_id: 'p1', source: 'bid', cost_code: '02', sub_code: '02-100', description: 'Infill', quantity: 100, unit: 'TON',
    sca_status: 'Pending', date_needed: '2026-12-01', lead_time_days: 14, date_ordered: '2026-11-10', date_delivered: null,
    vendor: 'Hanson Aggregates', quote_number: 'Q1', contact: 'Sam', email: 'sam@hanson.example', has_po: true },
  { division: 'turf', project_id: 'p1', source: 'manual', cost_code: '02', sub_code: '02-200', description: '', quantity: 50, unit: 'TON',
    sca_status: 'Needed', date_needed: '2026-12-05', lead_time_days: null, date_ordered: null, date_delivered: null,
    vendor: 'Hanson Aggregates', quote_number: '', contact: '', email: '', has_po: false },
  { division: 'turf', project_id: 'p1', source: 'manual', cost_code: '03', sub_code: '03-100', description: 'Geofabric', quantity: 2000, unit: 'SF',
    sca_status: 'Executed', date_needed: null, lead_time_days: 7, date_ordered: null, date_delivered: null,
    vendor: 'Ace Hardware', quote_number: '', contact: '', email: '', has_po: false },
  { division: 'paving', project_id: 'p9', source: 'bid', cost_code: '10', sub_code: '10-1', description: 'Binder', quantity: 300, unit: 'TON',
    sca_status: 'Pending', date_needed: '2026-12-10', lead_time_days: 3, date_ordered: null, date_delivered: null,
    vendor: 'Glenn O Hawbaker', quote_number: '', contact: '', email: '', has_po: false },
];

const JOB_LISTS = {
  turf: [{ id: 'p1', 'project-name': 'Atwood', 'job-number': '26-001' }],
  paving: [{ id: 'p9', 'project-name': 'Route 22', 'job-number': 'P-9' }],
  kiewit: [],
  mansio: [],
};

// Labor: what labor-metrics' job-list reads and grouped figure read return.
const LABOR_INDEX = { fct_projects_index: ['p1'], fct_paving_projects_index: ['p9'] };
const LABOR_JOBS = [
  { key: `${CO}:fct_project_p1`, id: 'p1', name: 'Atwood', job_number_dash: '26-001', job_number: null, status: 'Active', archived: false },
  { key: `${CO}:fct_paving_project_p9`, id: 'p9', name: 'Route 22', job_number_dash: 'P-9', job_number: null, status: 'Active', archived: false },
];
const fig = o => Object.assign({ hours: 0, cost: 0, rate_n: 0, rate_sum: null, rate_min: null, rate_max: null, days: 0, first: null, last: null, jobs: 0, people: 0, persons: 0 }, o);
const LABOR_FIGURES = [
  fig({ g: 63, hours: 18, cost: 820, days: 3, first: '2026-11-01', last: '2026-11-03', jobs: 2, persons: 2 }),
  fig({ g: 31, d: 'turf', hours: 10, cost: 500, days: 2, jobs: 1, people: 1 }),
  fig({ g: 31, d: 'paving', hours: 8, cost: 320, days: 1, jobs: 1, people: 1 }),
  fig({ g: 15, d: 'turf', emp: 'Al Turf', hours: 10, cost: 500, rate_n: 2, rate_sum: 100, rate_min: 50, rate_max: 50, days: 2, first: '2026-11-01', last: '2026-11-02', jobs: 1 }),
  fig({ g: 7, d: 'turf', emp: 'Al Turf', job: 'p1', hours: 10, cost: 500, rate_n: 2, rate_sum: 100, rate_min: 50, rate_max: 50, days: 2, first: '2026-11-01', last: '2026-11-02' }),
  fig({ g: 15, d: 'paving', emp: 'Pat Paver', hours: 8, cost: 320, rate_n: 1, rate_sum: 40, rate_min: 40, rate_max: 40, days: 1, first: '2026-11-03', last: '2026-11-03', jobs: 1 }),
  fig({ g: 7, d: 'paving', emp: 'Pat Paver', job: 'p9', hours: 8, cost: 320, rate_n: 1, rate_sum: 40, rate_min: 40, rate_max: 40, days: 1, first: '2026-11-03', last: '2026-11-03' }),
];

// ── The stub database ─────────────────────────────────────────────────────

const ALL_QUERIES = [];

/**
 * A `sql` that answers both ways the code calls it: as a tagged template
 * (c.sql`...`) and as sql(text, params) (equipment-metrics' and
 * labor-metrics' grouped reads). `fail` names query kinds to reject.
 */
function makeSql(fail = []) {
  const log = [];
  const fails = new Set(fail);
  const sql = (strings, ...values) => {
    let text, params;
    if (typeof strings === 'string') { text = strings; params = values[0] || []; }
    else { text = strings.join('?'); params = values; }
    text = text.replace(/\s+/g, ' ').trim();
    const entry = { text, params };
    log.push(entry);
    ALL_QUERIES.push(entry);
    const kind = kindOf(text, params);
    entry.kind = kind;
    if (fails.has(kind)) return Promise.reject(new Error(`${kind} unavailable`));
    return Promise.resolve().then(() => answer(kind, text, params));
  };
  sql.log = log;
  return sql;
}

function kindOf(text, params) {
  if (/FROM equipment_units/.test(text)) return 'register';
  if (/FROM daily_tracking dt/.test(text) && /GROUPING/.test(text)) return 'labor_figures';
  if (/FROM daily_tracking dt/.test(text) && /dt\.date = ANY/.test(text)) return 'truck_manual';
  if (/FROM daily_tracking dt/.test(text)) return 'equip_hours';
  if (/^SELECT key, value FROM app_data WHERE key = ANY/.test(text)) return 'equip_blobs';
  if (/jsonb_typeof\(value\) AS kind/.test(text)) return 'lists';
  if (/value->>'id' AS id/.test(text)) return 'labor_jobs';
  if (/^SELECT value FROM app_data WHERE key = \?$/.test(text)) {
    const k = String(params[0] || '');
    if (k.endsWith(':fct_equipment_settings')) return 'settings';
    if (/(^|:)fct_truck_division$/.test(k)) return 'truck_blob';
    if (/(^|:)fct_truck_division_lists$/.test(k)) return 'truck_lists';
    return 'labor_index';
  }
  if (/FROM dust_control_entries/.test(text)) return 'dust_visits';
  if (/FROM dust_equipment/.test(text)) return 'dust_equipment';
  if (/FROM employees/.test(text)) return 'employees_table';
  if (/FROM quarry_employees/.test(text)) return 'quarry_employees';
  if (/FROM supplier_contacts/.test(text) && /COUNT\(\*\)/.test(text)) return 'contact_counts';
  if (/FROM supplier_contacts/.test(text)) return 'contacts';
  if (/FROM deadlines/.test(text)) return 'deadlines';
  if (/FROM company_board/.test(text)) return 'board';
  if (/FROM project_documents/.test(text)) return 'documents';
  if (/FROM procurement_items/.test(text)) return 'procurement';
  return 'unknown';
}

const inDivs = (rows, divs) => rows.filter(r => (divs || []).includes(r.division));

function answer(kind, text, params) {
  switch (kind) {
    case 'register': return UNITS.map(u => ({ ...u }));
    case 'settings': return [{ value: { hoursPerDay: 8 } }];
    // Truck Tracking, for the checks that seed it (TRUCK.entries); only the
    // company's own record is ever answered.
    case 'truck_blob': return TRUCK.entries && String(params[0]) === `${CO}:fct_truck_division` ? [{ value: TRUCK.entries }] : [];
    case 'truck_lists': return [];
    case 'truck_manual': return TRUCK.manual || [];
    case 'dust_visits': return (DUST.visits || []).filter(v => v.date >= String(params[1]) && v.date <= String(params[2])).map(v => ({ ...v }));
    case 'dust_equipment': return (DUST.equipment || []).map(e => ({ ...e }));
    case 'equip_hours': {
      const [, , from, to] = params;
      return HOUR_ROWS.filter(r => r.month >= from.slice(0, 7) && r.month <= to.slice(0, 7)).map(r => ({ ...r }));
    }
    case 'equip_blobs':
      return [{ key: `${CO}:fct_quarry_daily`, value: [{ date: '2026-06-01', hours: 5, equipmentName: 'Cat 315 Excavator - 1234' }] }];
    case 'lists': {
      const [field, keys] = params;
      const out = [];
      for (const k of keys) {
        const bare = k.slice(CO.length + 1);
        if (!k.startsWith(`${CO}:`) || !LISTS[bare]) continue;
        const v = LISTS[bare];
        out.push({ key: k, kind: 'object', list: v[field] === undefined ? null : v[field] });
      }
      return out;
    }
    case 'employees_table': return EMPLOYEE_TABLE.map(r => ({ ...r }));
    case 'quarry_employees': return [{ name: 'Quinn Quarry' }, { name: 'al turf' }];
    case 'contact_counts': return inDivs(CONTACT_COUNTS, params[1]);
    case 'contacts': return inDivs(CONTACTS, params[1]);
    case 'deadlines': return inDivs(DEADLINES, params[1]);
    case 'board': return inDivs(BOARD, params[1]);
    case 'documents': return inDivs(DOCS, params[1]).filter(r => !r.deleted_at || !/deleted_at IS NULL/.test(text));
    case 'procurement': return inDivs(PROC, params[1]);
    case 'labor_index': {
      const bare = String(params[0]).slice(CO.length + 1);
      return LABOR_INDEX[bare] ? [{ value: LABOR_INDEX[bare] }] : [];
    }
    case 'labor_jobs': return LABOR_JOBS.filter(r => params[0].includes(r.key));
    case 'labor_figures': return LABOR_FIGURES.map(r => ({ ...r }));
    default: throw new Error(`unexpected query: ${text.slice(0, 90)}`);
  }
}

// Job lists for documents and Procurement (jobs.js readJobLists' shape).
let failingJobLists = new Set();
mod._deps.readJobLists = async (c, divisions) => {
  const lists = new Map();
  const unreadable = [];
  for (const d of divisions) {
    if (failingJobLists.has(d)) unreadable.push(d);
    else lists.set(d, JOB_LISTS[d] || []);
  }
  return { lists, unreadable };
};

// ── Callers ───────────────────────────────────────────────────────────────

/** An authz as mathis-context's authzFrom builds it. `role` is the turf role, as accessFromRow sets it. */
// An Executive holder who also holds every division at level 3: what the
// Executive page's company-wide views give, Mathis gives this login. Holding
// Executive alone is not a key to another division (see 'Executive is not a
// key' below), and per-person pay stays level 3 and admin, division by
// division.
const OWNER = () => who({ executive: 'level1', turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3',
  quarry: 'level3', dust: 'level3', trucking: 'level3' });
function who(divisionRoles, extra = {}) {
  const live = Object.entries(divisionRoles).filter(([, v]) => v && v !== 'no_access').map(([k]) => k);
  return {
    userId: 7, username: 'tester', companyCode: CO,
    role: extra.role || (divisionRoles.turf && divisionRoles.turf !== 'no_access' ? divisionRoles.turf : 'level1'),
    divisionRoles, allowedDivisions: live, isPlatformAdmin: !!extra.platform,
  };
}

const registry = new Map(mod.datasets.map(d => [d.key, engine.checkDataset(d)]));

async function run(authz, input, fail) {
  const sql = makeSql(fail);
  const out = await engine.runQuery({ sql, companyCode: CO, authz }, registry, input);
  return { ...out, log: sql.log };
}
const rowsOf = r => (r.digest ? r.digest.rows : []);
const col = (r, k) => rowsOf(r).map(x => x[k]);
const excludedNames = r => (r.digest ? r.digest.excludedDivisions.map(e => e.division) : []);

// ── Tests ─────────────────────────────────────────────────────────────────

(async () => {

console.log('\nCatalogue');
assert('every dataset passes engine.checkDataset', registry.size === mod.datasets.length);
assert('dataset keys are unique', new Set(mod.datasets.map(d => d.key)).size === mod.datasets.length);
assert('no dataset offers a users-table, password, token or link field',
  mod.datasets.every(d => Object.keys(d.fields).every(f => !/password|hash|token|storage|url|link/i.test(f))));
{
  // The catalogue is prompt text the model can quote back (test-mathis.js
  // "the schema names no division they cannot reach"): what a paving-only
  // caller is told must name no other division.
  const told = JSON.stringify(engine.describeFor(registry, who({ paving: 'level3' })));
  assert('a paving-only caller\'s catalogue names no other division', !/quarry|trucking|intercompany|kiewit|mansio|dust|turf/i.test(told),
    (told.match(/.{30}(quarry|trucking|intercompany|kiewit|mansio|dust|turf).{30}/i) || [''])[0]);
  assert('  and offers them the datasets their level reaches',
    JSON.parse(told).map(d => d.key).join(',') === 'equipment_register,equipment_utilization,equipment_hours,employees,employee_directory,suppliers,supplier_contacts,deadlines,company_board,documents,procurement',
    JSON.parse(told).map(d => d.key).join(','));
}

// ── Equipment ─────────────────────────────────────────────────────────────
console.log('\nEquipment register');
{
  const r = await run(who({ timesheet: 'level1' }), { dataset: 'equipment_register' });
  assert('a field-only login is refused the register', !!r.error && /not available/.test(r.error), r.error);
  assert('  and nothing was read', r.log.length === 0);
}
{
  const r = await run(who({ paving: 'sales' }), { dataset: 'equipment_register' });
  assert('a paving sales login is refused the register (below its floor)', !!r.error, JSON.stringify(r.digest && r.digest.rows));
}
{
  const r = await run(who({ paving: 'level1' }), { dataset: 'equipment_register' });
  assert('paving level 1 reads the register', !!r.digest, r.error);
  assert('  only machines homed in paving ("Paving" read as paving)', JSON.stringify(col(r, 'machine')) === JSON.stringify(['Hamm HD12 Roller - 4444']), JSON.stringify(col(r, 'machine')));
  assert('  its default columns carry no cost field',
    r.digest && r.digest.columns.every(c => !/rate|annual|break_even/.test(c.key)), JSON.stringify(r.digest && r.digest.columns.map(c => c.key)));
  const q = r.log.find(x => x.kind === 'register');
  assert('  the register read is scoped to the company', q && q.params.includes(CO));
}
{
  const r = await run(who({ paving: 'level1' }), { dataset: 'equipment_register', columns: ['machine', 'internal_rate'] });
  assert('paving level 1 asking for the internal rate is refused', !!r.error && /level 3 or admin/.test(r.error), r.error);
  // By its label, as the page names it (never its id).
  assert('  and the refusal names the field', /Internal rate \(\$\/hr\)/.test(r.error || '') && !/internal_rate/.test(r.error || ''), r.error);
}
{
  const r = await run(who({ paving: 'level1', turf: 'level3' }), {
    dataset: 'equipment_register', group_by: ['division'], metrics: [{ fn: 'sum', field: 'annual_ownership_cost' }] });
  assert('turf level 3 + paving level 1: ownership cost runs over turf', !!r.digest && JSON.stringify(r.digest.divisions) === JSON.stringify(['Turf Management']), r.error || JSON.stringify(r.digest && r.digest.divisions));
  assert('  Paving is named in excludedDivisions', excludedNames(r).includes('Paving'), JSON.stringify(excludedNames(r)));
  assert('  with the reason (level 3)', r.digest && r.digest.excludedDivisions.length > 0 && /level 3 or admin/.test(r.digest.excludedDivisions[0].reason));
  assert('  turf ownership cost totals 25,500', r.digest && near(r.digest.totals.sum_annual_ownership_cost, 25500), JSON.stringify(r.digest && r.digest.totals));
}
{
  // canSeeCosts: a company admin (users.role / the turf role 'admin') sees costs
  // in every division they can open, whatever their role there.
  const r = await run(who({ turf: 'admin', paving: 'level1' }), {
    dataset: 'equipment_register', filters: [{ field: 'division', op: 'eq', value: 'Paving' }], columns: ['machine', 'internal_rate'] });
  assert('a company admin with paving level 1 sees paving rates (canSeeCosts)', !!r.digest && near(rowsOf(r)[0] && rowsOf(r)[0].internal_rate, 40), r.error);
}
{
  const r = await run(OWNER(), { dataset: 'equipment_register', columns: ['division', 'machine', 'internal_rate'] });
  const divs = col(r, 'division').sort();
  assert('an Executive holder reads every machine, Dust/Trucking/no-home included', JSON.stringify(divs) === JSON.stringify(['kiewit', 'paving', 'trucking', 'turf', 'unassigned']), JSON.stringify(divs));
  assert('  "kiewit pinetree" on the register is filed under kiewit', rowsOf(r).some(x => x.division === 'kiewit' && /Bobcat/.test(x.machine)));
  assert('  and sees the rates (Executive = costs)', rowsOf(r).some(x => near(x.internal_rate, 90)));
}
{
  // equipment-utilization.js:66 — a division focus must be one that logs
  // hours; Dust and Trucking units are only in the whole-company view.
  const r = await run(who({ dust: 'admin', trucking: 'level3' }), { dataset: 'equipment_register' });
  assert('Dust and Trucking holders without the Executive division do not reach Dust/Trucking units', !!r.error, JSON.stringify(rowsOf(r)));
  const r2 = await run(who({ dust: 'admin', trucking: 'level3' }), { dataset: 'equipment_hours' });
  assert('  nor their hours', !!r2.error);
}
{
  const r = await run(who({ paving: 'level3' }), { dataset: 'equipment_register', filters: [{ field: 'division', op: 'eq', value: 'turf' }] });
  assert('naming a division the caller cannot see is refused, not answered elsewhere', !!r.error && /None of the divisions/.test(r.error), r.error);
}
{
  const r = await run(who({ paving: 'level1' }), { dataset: 'equipment_register' }, ['register']);
  assert('a failed register read is an error, never an empty register', !!r.error && /could not be read/.test(r.error) && !r.digest, r.error);
}
{
  const r = await run(OWNER(), { dataset: 'equipment_register', date_from: '2021-01-01', date_to: '2021-12-31' });
  assert('date window selects machines by in-service date', JSON.stringify(col(r, 'machine')) === JSON.stringify(['Hamm HD12 Roller - 4444']), JSON.stringify(col(r, 'machine')));
}

console.log('\nEquipment utilization');
{
  const r = await run(OWNER(), {
    dataset: 'equipment_utilization', filters: [{ field: 'year', op: 'eq', value: 2026 }],
    group_by: ['division'], metrics: [{ fn: 'sum', field: 'hours' }, { fn: 'sum', field: 'available_hours' }] });
  assert('Executive: utilization reads', !!r.digest, r.error);
  const by = Object.fromEntries(rowsOf(r).map(x => [x.division, x.sum_hours]));
  assert('  turf = Cat 315 (40 turf + 10 paving + 5 quarry) + unregistered Pickup 12 = 67', near(by.turf, 67), JSON.stringify(by));
  assert('  paving = the roller\'s 30', near(by.paving, 30), JSON.stringify(by));
  assert('  the grouped total is 97 hours', r.digest && near(r.digest.totals.sum_hours, 97), JSON.stringify(r.digest && r.digest.totals));
  const hq = r.log.filter(x => x.kind === 'equip_hours');
  assert('  hours were read for this year to date and for last year', hq.length === 2
    && hq.some(q => q.params[2] === '2026-01-01' && q.params[3] === TODAY) && hq.some(q => q.params[2] === '2025-01-01' && q.params[3] === '2025-12-31'),
    JSON.stringify(hq.map(q => q.params.slice(2))));
}
{
  const r = await run(OWNER(), {
    dataset: 'equipment_utilization', filters: [{ field: 'machine', op: 'contains', value: 'Cat 315' }],
    columns: ['year', 'hours', 'available_hours', 'utilization_pct', 'charged', 'ownership_cost_to_date', 'recovery_pct', 'recovery_state'], sort: { by: 'year', dir: 'desc' } });
  const [y26, y25] = rowsOf(r);
  assert('one row per year for a machine', rowsOf(r).length === 2 && y26.year === 2026 && y25.year === 2025, JSON.stringify(rowsOf(r)));
  assert('  2025: its 20 hours', y25 && near(y25.hours, 20));
  assert('  2026 charged = 4000 + 1000 (quarry hours carry no charge)', y26 && near(y26.charged, 5000), JSON.stringify(y26));
  assert('  recovery % and state come from buildReport', y26 && typeof y26.recovery_pct === 'number' && /below break-even|covering/.test(y26.recovery_state), JSON.stringify(y26));
}
{
  const r = await run(who({ paving: 'level1' }), { dataset: 'equipment_utilization', filters: [{ field: 'year', op: 'eq', value: 2026 }] });
  assert('paving level 1: only paving-homed machines', JSON.stringify(col(r, 'machine')) === JSON.stringify(['Hamm HD12 Roller - 4444']), JSON.stringify(col(r, 'machine')));
  assert('  use_state says "used", never covering/short', JSON.stringify(col(r, 'use_state')) === JSON.stringify(['used']), JSON.stringify(col(r, 'use_state')));
  assert('  no cost column in the default list', r.digest && r.digest.columns.every(c => !['charged', 'recovery_pct', 'shortfall', 'recovery_state'].includes(c.key)));
  const r2 = await run(who({ paving: 'level1' }), { dataset: 'equipment_utilization', columns: ['machine', 'recovery_pct'] });
  assert('  recovery % is refused at level 1', !!r2.error && /Recovery %/.test(r2.error), r2.error);
  const r3 = await run(who({ paving: 'level3' }), { dataset: 'equipment_utilization', filters: [{ field: 'year', op: 'eq', value: 2026 }], columns: ['machine', 'recovery_pct', 'shortfall'] });
  assert('  and given at paving level 3', !!r3.digest && typeof rowsOf(r3)[0].recovery_pct === 'number', r3.error);
}
{
  const r = await run(OWNER(), { dataset: 'equipment_utilization', date_from: '2026-03-01' });
  assert('a date window on utilization is a correction, not an empty answer', !!r.error && /no date to window on/.test(r.error), r.error);
}
{
  const r = await run(OWNER(), { dataset: 'equipment_utilization' }, ['equip_hours']);
  assert('a failed hours read is an error, never 0 hours', !!r.error && /could not be read/.test(r.error), r.error);
}

console.log('\nEquipment hours');
{
  const r = await run(who({ paving: 'level1' }), {
    dataset: 'equipment_hours', date_from: '2026-04-01', date_to: '2026-04-30',
    group_by: ['machine'], metrics: [{ fn: 'sum', field: 'hours' }] });
  assert('paving level 1 reads hours used by paving', !!r.digest, r.error);
  const q = r.log.find(x => x.kind === 'equip_hours');
  assert('  the window reached the SQL parameters', q && q.params[2] === '2026-04-01' && q.params[3] === '2026-04-30', JSON.stringify(q && q.params));
  assert('  and the company code did', q && q.params[0] === CO);
  const by = Object.fromEntries(rowsOf(r).map(x => [x.machine, x.sum_hours]));
  assert('  the roller\'s 30 (old name "Roller 3" matched to the register)', near(by['Hamm HD12 Roller - 4444'], 30), JSON.stringify(by));
  assert('  the turf Cat 315\'s 10 hours on paving', near(by['Cat 315 Excavator - 1234'], 10), JSON.stringify(by));
  assert('  total 40, no turf or quarry hours', r.digest && near(r.digest.totals.sum_hours, 40), JSON.stringify(r.digest && r.digest.totals));
}
{
  // Turf level 3: Turf's Equipment Utilization tab is not shown at level 1 or 2.
  const r = await run(who({ turf: 'level3' }), { dataset: 'equipment_hours', date_to: '2027-06-30', columns: ['month', 'machine', 'on_register', 'home_division', 'hours', 'days'] });
  const q = r.log.find(x => x.kind === 'equip_hours');
  assert('a window ending after today is read to today', q && q.params[3] === TODAY, JSON.stringify(q && q.params));
  const pickup = rowsOf(r).find(x => x.machine === 'Pickup');
  assert('  an unregistered name is on_register false with no home', pickup && pickup.on_register === false && pickup.home_division == null, JSON.stringify(pickup));
  const mar = rowsOf(r).find(x => x.month === '2026-03-01');
  assert('  March: Cat 315 (old turf name), 40 hours on 5 days', mar && mar.machine === 'Cat 315 Excavator - 1234' && near(mar.hours, 40) && mar.days === 5, JSON.stringify(mar));
}
{
  const r = await run(who({ turf: 'level3' }), { dataset: 'equipment_hours', date_from: '2026-03-04', date_to: '2026-03-31' });
  assert('a window starting mid-month dates its month row at the window start (kept by the window)',
    rowsOf(r).length === 1 && rowsOf(r)[0].month === '2026-03-04', JSON.stringify(rowsOf(r)));
}
{
  // Truck Tracking's hauls, by unit number (the VIN's last four): the
  // Kenworth Tri-Axle - 7777 hauled 6 + 4 hours; on 06-10 a foreman also
  // logged it on a job by hand for 3, so Truck Tracking adds only 1 there.
  TRUCK.entries = [
    { id: 't1', unit: '7777', actual_date: '2026-06-09', total_hours: 6, haul_fee: 100 },
    { id: 't2', unit: 'Truck 7777', actual_date: '2026-06-10', total_hours: 4, haul_fee: 100 },
    { id: 't3', unit: '1000', actual_date: '2026-06-11', total_hours: 2, haul_fee: 100 },
  ];
  TRUCK.manual = [{ division: 'turf', name: 'Kenworth Tri-Axle - 7777', date: '2026-06-10', hours: 3 }];
  const r = await run(OWNER(), { dataset: 'equipment_hours', date_from: '2026-06-01', date_to: '2026-06-30',
    columns: ['month', 'division', 'machine', 'on_register', 'home_division', 'hours', 'days'] });
  const ken = rowsOf(r).find(x => x.machine === 'Kenworth Tri-Axle - 7777' && x.division === 'trucking');
  assert('Truck Tracking\'s hauls are Trucking hours on the machine whose VIN ends in the unit number: 6 + (4 − the job\'s 3)',
    ken && near(ken.hours, 7) && ken.days === 2 && ken.on_register === true, r.error || JSON.stringify(rowsOf(r)));
  const loose = rowsOf(r).find(x => x.machine === 'Unit 1000');
  assert('  a unit no machine answers to is "Unit 1000", off the register', loose && loose.division === 'trucking' && near(loose.hours, 2) && loose.on_register === false, JSON.stringify(loose));
  const reads = r.log.filter(x => /FROM app_data WHERE key = \?$/.test(x.text)).map(x => String(x.params[0]));
  assert('  only the company\'s own Truck Tracking record is read, never the unprefixed one',
    reads.includes(`${CO}:fct_truck_division`) && !reads.some(k => /^fct_truck_division/.test(k)), JSON.stringify(reads));
  const u = await run(OWNER(), { dataset: 'equipment_utilization', columns: ['machine', 'hours'] });
  const ku = rowsOf(u).find(x => x.machine === 'Kenworth Tri-Axle - 7777');
  assert('  equipment_utilization counts them on the machine too', ku && ku.hours >= 7, u.error || JSON.stringify(ku));
  const t = await run(who({ turf: 'level3' }), { dataset: 'equipment_hours', date_from: '2026-06-01', date_to: '2026-06-30' });
  assert('  a Turf login sees no Trucking hours and no Trucking unit', !rowsOf(t).some(x => x.division === 'trucking' || /^Unit /.test(x.machine)), JSON.stringify(rowsOf(t)));
  TRUCK.entries = null;
  TRUCK.manual = null;
}
{
  // Dust Control Tracking's vehicles, by unit #: payroll's dust haul on 06-09
  // is on both logs (6 hours each) and counts once, under Dust; a vehicle no
  // machine answers to is listed by its name and unit #.
  TRUCK.entries = [{ id: 'tst-9-row', unit: '7777', actual_date: '2026-06-09', total_hours: 6, haul_fee: 100 }];
  DUST.visits = [
    { date: '2026-06-09', start_time: '07:00', end_time: '13:00', company: 'EQT', vehicle1: 'Lowboy', v1_unit: '7777', v1_rate: 121 },
    { date: '2026-06-12', start_time: '07:00', end_time: '09:00', company: 'EQT', vehicle1: 'Water Truck 9', v1_unit: '4410', v1_rate: 115 },
    { date: '2026-07-01', start_time: '07:00', end_time: '09:00', company: 'EQT', vehicle1: 'Lowboy', v1_unit: '7777', v1_rate: 121 },
  ];
  DUST.equipment = [];
  const r = await run(OWNER(), { dataset: 'equipment_hours', date_from: '2026-06-01', date_to: '2026-06-30',
    columns: ['month', 'division', 'machine', 'on_register', 'home_division', 'hours', 'days'] });
  const kd = rowsOf(r).filter(x => x.machine === 'Kenworth Tri-Axle - 7777');
  assert('a dust haul on both logs is Dust hours on the machine whose VIN ends in the unit #, once: 6, and none under Trucking',
    kd.length === 1 && kd[0].division === 'dust' && near(kd[0].hours, 6) && kd[0].on_register === true, r.error || JSON.stringify(rowsOf(r)));
  const loose = rowsOf(r).find(x => x.machine === 'Water Truck 9 · Unit 4410');
  assert('  a vehicle no machine answers to is listed by name and unit #, off the register', loose && loose.division === 'dust' && near(loose.hours, 2) && loose.on_register === false, JSON.stringify(rowsOf(r)));
  const q = r.log.find(x => x.kind === 'dust_visits');
  assert('  the visits are read for the window only', q && String(q.params[1]) === '2026-06-01' && String(q.params[2]) === '2026-06-30', q && q.params);
  const t = await run(who({ turf: 'level3' }), { dataset: 'equipment_hours', date_from: '2026-06-01', date_to: '2026-06-30' });
  assert('  a Turf login sees no Dust hours and no Dust vehicle', !rowsOf(t).some(x => x.division === 'dust' || / · Unit /.test(x.machine)), JSON.stringify(rowsOf(t)));
  TRUCK.entries = null;
  DUST.visits = null;
  DUST.equipment = null;
}

// ── People ────────────────────────────────────────────────────────────────
console.log('\nEmployees (crew lists)');
{
  const r = await run(who({ paving: 'level2' }), { dataset: 'employees' });
  assert('paving level 2 reads its crew list', !!r.digest && JSON.stringify(col(r, 'name')) === JSON.stringify(['Pat Paver']), r.error || JSON.stringify(col(r, 'name')));
  assert('  default columns carry no rate', r.digest && r.digest.columns.every(c => !/rate/.test(c.key)), JSON.stringify(r.digest && r.digest.columns));
  const r2 = await run(who({ paving: 'level2' }), { dataset: 'employees', columns: ['name', 'prevailing_rate'] });
  assert('  pay rates are refused at level 2', !!r2.error && /Prevailing rate/.test(r2.error) && /level 3 or admin/.test(r2.error), r2.error);
  const r3 = await run(who({ paving: 'level2' }), { dataset: 'employees', group_by: ['division'], metrics: [{ fn: 'avg', field: 'non_prevailing_rate' }] });
  assert('  an average of a rate is refused too (no figure leaks through a metric)', !!r3.error, JSON.stringify(r3.digest && r3.digest.rows));
}
{
  const r = await run(who({ turf: 'level3', paving: 'level2', quarry: 'level3' }), { dataset: 'employees', columns: ['division', 'name', 'prevailing_rate', 'rate'] });
  assert('turf + quarry level 3, paving level 2: rates over turf and quarry', !!r.digest && JSON.stringify(r.digest.divisions.slice().sort()) === JSON.stringify(['Quarry', 'Turf Management']), r.error || JSON.stringify(r.digest && r.digest.divisions));
  assert('  Paving named in excludedDivisions', JSON.stringify(excludedNames(r)) === JSON.stringify(['Paving']), JSON.stringify(excludedNames(r)));
  const al = rowsOf(r).find(x => x.name === 'Al Turf');
  assert('  Al Turf\'s prevailing rate 61.25', al && near(al.prevailing_rate, 61.25), JSON.stringify(al));
  const qn = rowsOf(r).find(x => x.name === 'Quinn Quarry');
  assert('  the quarry\'s single rate is `rate`', qn && near(qn.rate, 30) && qn.prevailing_rate == null, JSON.stringify(qn));
  assert('  a bare-string entry is a name with no rate (null, not 0)', rowsOf(r).some(x => x.name === 'Bare Name' && x.prevailing_rate == null));
  const q = r.log.find(x => x.kind === 'lists');
  assert('  the lists read asks only for the allowed divisions\' blobs, company-prefixed',
    q && JSON.stringify(q.params[1].slice().sort()) === JSON.stringify([`${CO}:fct_lists`, `${CO}:fct_quarry_lists`]), JSON.stringify(q && q.params));
}
{
  const r = await run(who({ turf: 'sales' }), { dataset: 'employees' });
  assert('a turf sales login sees the crew names (as the digest gives it)', !!r.digest && col(r, 'name').includes('Al Turf'), r.error);
  const r2 = await run(who({ turf: 'sales' }), { dataset: 'employees', columns: ['name', 'rate'] });
  assert('  but no rate', !!r2.error);
}
{
  const r = await run(who({ turf: 'level3', mansio: 'level3' }), { dataset: 'employees' });
  assert('a lists blob whose crew is not a list is unreadable, not empty', !!r.digest && r.digest.unreadable.includes('Kiewit Mansio'), JSON.stringify(r.digest && r.digest.unreadable));
  const r2 = await run(who({ mansio: 'level3' }), { dataset: 'employees' });
  assert('  and alone it is an error, never "no employees"', !!r2.error && /could not be read/.test(r2.error), r2.error);
  const r3 = await run(who({ kiewit: 'level3' }), { dataset: 'employees' });
  assert('  a list never saved is an honest empty list', !!r3.digest && rowsOf(r3).length === 0 && r3.digest.unreadable.length === 0, r3.error);
}
{
  const r = await run(who({ paving: 'level3' }), { dataset: 'employees' }, ['lists']);
  assert('a failed lists read is an error', !!r.error && /could not be read/.test(r.error), r.error);
}

console.log('\nEmployee directory');
{
  const r = await run(who({ timesheet: 'level1' }), { dataset: 'employee_directory' });
  assert('a field-only login is refused the directory', !!r.error, JSON.stringify(r.digest && r.digest.rows));
  const r2 = await run(who({}), { dataset: 'employee_directory' });
  assert('a login with no division is refused', !!r2.error);
}
{
  const r = await run(who({ paving: 'level1' }), { dataset: 'employee_directory' });
  assert('paving level 1 reads the directory', !!r.digest, r.error);
  const al = rowsOf(r).find(x => x.name === 'Al Turf');
  assert('  Al Turf: supervisor, cell, reports to Boss Hogg', al && al.supervisor === true && al.phone === '555-0001' && al.reports_to === 'Boss Hogg', JSON.stringify(al));
  // REGRESSION (levels-ops-divisions-company-1). "al turf" is also on the
  // quarry list — one person — but this login holds no Quarry, so that list
  // is not named to it.
  assert('  "al turf" on the quarry list is the same person, and only the lists this login holds are named', al && al.rosters === 'Company roster', JSON.stringify(al));
  const pat = rowsOf(r).find(x => x.name === 'Pat Paver');
  assert('  a paving-list-only person carries their job class and no flags', pat && pat.job_class === 'Laborer' && pat.supervisor == null && pat.rosters === 'Paving', JSON.stringify(pat));
  const quinn = rowsOf(r).find(x => x.name === 'Quinn Quarry');
  assert('  someone only on a list of a division this login does not hold is on "Another crew list"', quinn && quinn.rosters === 'Another crew list', JSON.stringify(quinn));
  assert('  a list that is not a list, in a division this login does not hold, is "a division crew list"',
    JSON.stringify(r.digest.unreadable) === JSON.stringify(['a division crew list']), JSON.stringify(r.digest.unreadable));
  const r2 = await run(who({ paving: 'level1' }), { dataset: 'employee_directory', columns: ['name', 'prevailing_rate'] });
  assert('  there is no pay field to ask for', !!r2.error && /not a field/.test(r2.error), r2.error);
}
{
  const r = await run(who({ paving: 'level1' }), { dataset: 'employee_directory' }, ['employees_table']);
  assert('a failed company-roster read is an error', !!r.error && /could not be read/.test(r.error), r.error);
  const r2 = await run(who({ paving: 'level1' }), { dataset: 'employee_directory' }, ['quarry_employees']);
  assert('a failed quarry list read is named, not silently dropped (as a division crew list, to a login without Quarry)',
    !!r2.digest && JSON.stringify(r2.digest.unreadable) === JSON.stringify(['a division crew list']), r2.error || JSON.stringify(r2.digest.unreadable));
  const r3 = await run(who({ paving: 'level1', quarry: 'level1' }), { dataset: 'employee_directory' }, ['quarry_employees']);
  assert('  and by name to a login that holds Quarry', !!r3.digest && r3.digest.unreadable.includes('Quarry crew list'), JSON.stringify(r3.digest && r3.digest.unreadable));
}
{
  // REGRESSION (levels-ops-divisions-company-1). A Turf level 1 login holds
  // no division with a crew list: the directory still lists everyone, but
  // names none of the crew lists — rosters, unreadable and limits alike.
  const r = await run(who({ turf: 'level1' }), { dataset: 'employee_directory' });
  assert('turf level 1 reads the directory', !!r.digest, r.error);
  const by = n => rowsOf(r).find(x => x.name === n) || {};
  assert('  the company roster is named; a list in a division it does not hold is "Another crew list"',
    by('Al Turf').rosters === 'Company roster' && by('Pat Paver').rosters === 'Another crew list' && by('Quinn Quarry').rosters === 'Another crew list',
    JSON.stringify(rowsOf(r).map(x => [x.name, x.rosters])));
  const DIVS = /Paving|Kiewit|Pinetree|Mansio|Quarry|Dust|trucking|Trucking/;
  const told = JSON.stringify(Object.assign({}, r.digest, { rows: undefined })) + JSON.stringify(col(r, 'rosters'));
  assert('  and no division it does not hold is named anywhere but in people\'s own names', !DIVS.test(told), (DIVS.exec(told) || [])[0]);
  const both = await run(who({ paving: 'level1', quarry: 'level1' }), { dataset: 'employee_directory' });
  assert('  while a login holding Paving and Quarry sees both lists named', (rowsOf(both).find(x => x.name === 'Al Turf') || {}).rosters === 'Company roster, Quarry'
    && (rowsOf(both).find(x => x.name === 'Quinn Quarry') || {}).rosters === 'Quarry');
}
{
  // REGRESSION (levels-engine-jobs-planning-3 sweep). The equipment and
  // crew-list text is shown to every job division's logins, so it names no
  // other division — not the quarry, not Dust or Trucking (a job's own
  // "Trucking tab" is a tab, not the division).
  const OTHER = /\bquarry\b|\bQuarry\b|\bDust\b|\bdust\b|\bTrucking\b(?! tab)|\btrucking\b/;
  for (const key of ['equipment_register', 'equipment_utilization', 'equipment_hours', 'employees', 'employee_directory']) {
    const ds = registry.get(key);
    const text = [ds.about].concat(ds.limits).join(' ');
    assert(`${key}'s about and limits name no other division`, !OTHER.test(text), (OTHER.exec(text) || [])[0]);
  }
}
{
  // REGRESSION (figures-correctness-2/5). The register's odometer date is
  // the office's day of its update, and today is the office's.
  const RealDate = Date;
  const FROZEN = new RealDate('2026-12-17T01:30:00Z').getTime();
  class FrozenDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(FROZEN); }
    static now() { return FROZEN; }
  }
  let today;
  global.Date = FrozenDate;
  try { today = realToday(); } finally { global.Date = RealDate; }
  assert('at 01:30 UTC on the 17th the equipment datasets\' today is the office\'s 16th', today === '2026-12-16', today);
  const unitC = UNITS.find(u => u.unit_key === 'C');
  const was = unitC.updated_at;
  unitC.updated_at = '2026-12-17T01:30:00Z';
  let r;
  try { r = await run(who({}, { role: 'admin', platform: true }), { dataset: 'equipment_register', columns: ['machine', 'odometer_miles', 'odometer_as_of'] }); }
  finally { unitC.updated_at = was; }
  const c = rowsOf(r).find(x => x.odometer_miles === 120000) || {};
  assert('  an odometer updated at 8:30 pm Eastern on the 16th is as of the 16th, not the 17th', c.odometer_as_of === '2026-12-16', JSON.stringify(c));
}
{
  // REGRESSION (levels-engine-jobs-planning-1). A division held below an
  // equipment, deadline or board gate is named with what it needs.
  // Turf hides its Equipment Utilization tab below level 3 (the owner's
  // "match the pages", 2026-12-16), so Turf at the sales level is told it
  // needs level 3 or admin, with why; Paving shows it at level 1 and 2, so
  // Paving at the sales level is still told "level 1 or above".
  const r = await run(who({ turf: 'sales', paving: 'level1' }), { dataset: 'equipment_hours' });
  const ex = r.digest && r.digest.excludedDivisions.find(e => e.division === 'Turf Management');
  assert('equipment: a division held at the sales level is named as left out, with the level held',
    ex && /level 3 or admin/.test(ex.reason) && /Equipment Utilization tab/.test(ex.reason) && /this login holds the sales level/.test(ex.reason), JSON.stringify(r.digest ? r.digest.excludedDivisions : r));
  for (const lvl of ['level1', 'level2']) {
    const t = await run(who({ turf: lvl }), { dataset: 'equipment_hours' });
    assert(`  turf ${lvl} is refused equipment hours (Turf shows Equipment Utilization only at level 3), told why, no hours given`,
      !!t.error && /Equipment Utilization tab/.test(t.error) && /level 3 or admin/.test(t.error) && !t.digest, t.error || JSON.stringify(t.digest && t.digest.rows));
  }
  const rp = await run(who({ paving: 'sales', turf: 'level3' }), { dataset: 'equipment_hours' });
  const exP = rp.digest && rp.digest.excludedDivisions.find(e => e.division === 'Paving');
  assert('  and Paving, whose Analytics shows equipment at level 1, held at the sales level, needs level 1 or above',
    exP && /level 1 or above/.test(exP.reason) && /this login holds the sales level/.test(exP.reason), JSON.stringify(rp.digest ? rp.digest.excludedDivisions : rp));
  // Level 1 has the Schedule tab since the job pages changed, and it shows
  // deadlines, so a division held at level 1 is no longer left out of them.
  const d = await run(who({ turf: 'level1', paving: 'level2' }), { dataset: 'deadlines' });
  assert('deadlines: a division held at level 1 is read like the others (its Schedule tab shows them), none left out',
    d.digest && d.digest.excludedDivisions.length === 0 && d.digest.divisions.includes('Turf Management') && d.digest.divisions.includes('Paving'),
    JSON.stringify(d.digest ? { divisions: d.digest.divisions, excluded: d.digest.excludedDivisions } : d));
  const b = await run(who({ turf: 'level2', paving: 'level2' }), { dataset: 'company_board' });
  const exB = b.digest && b.digest.excludedDivisions.find(e => e.division === 'Turf Management');
  assert('company_board: Turf at level 2 is named as needing level 3 or admin',
    exB && /level 3 or admin/.test(exB.reason) && /this login holds level 2/.test(exB.reason), JSON.stringify(b.digest ? b.digest.excludedDivisions : b));
  assert('  and no division the login does not hold is named in any of them',
    ![r, d, b].some(x => /Pinetree|Mansio|Quarry|Dust|Trucking/.test(JSON.stringify(Object.assign({}, x.digest || x, { rows: undefined, log: undefined })))));
}
{
  // REGRESSION (VA-7). Dust units are only in the company-wide view, which
  // the Executive division opens. A login holding Turf level 1 and Dust
  // level 3 — but not Executive — was told why Dust was left out in words
  // that named "the Executive division", and so were the equipment limits,
  // to every login. The reason and the limits now say "company-wide
  // equipment access" instead.
  // Paving level 1 (was Turf level 1): Turf no longer shows equipment below
  // level 3, and the login needs one division that reads the register.
  const login = who({ paving: 'level1', dust: 'level3' });
  const told = x => JSON.stringify(Object.assign({}, x.digest || x, { rows: undefined, log: undefined }));
  const r = await run(login, { dataset: 'equipment_register' });
  const ex = r.digest && r.digest.excludedDivisions.find(e => e.division === 'Dust Control');
  assert('equipment: a held Dust division shut out of the register is named with the company-wide view it needs — never "the Executive division"',
    ex && /company-wide equipment access/.test(ex.reason) && !/executive/i.test(ex.reason), JSON.stringify(r.digest ? r.digest.excludedDivisions : r));
  const others = await Promise.all(['equipment_utilization', 'equipment_hours'].map(k => run(login, { dataset: k })));
  assert('  and no equipment digest — reasons, limits and all — names the Executive division to a login that does not hold it',
    [r, ...others].every(x => x.digest && !/\bexecutive\b/i.test(told(x))),
    [r, ...others].map(x => (told(x).match(/.{60}\bexecutive\b.{20}/i) || [x.error || ''])[0]).join(' | '));
  const exec = await run(OWNER(), { dataset: 'equipment_register' });
  assert('  while an Executive holder still reads every machine, rates included', !!exec.digest && rowsOf(exec).some(x => near(x.internal_rate, 90)), exec.error);
}

// ── Suppliers ─────────────────────────────────────────────────────────────
console.log('\nSuppliers and contacts');
{
  const r = await run(who({ turf: 'sales' }), { dataset: 'suppliers' });
  assert('a sales login is refused suppliers (supplier-contacts.js refuses sales)', !!r.error, JSON.stringify(r.digest && r.digest.rows));
  const r2 = await run(who({ turf: 'sales' }), { dataset: 'supplier_contacts' });
  assert('  and supplier contacts', !!r2.error);
}
{
  // REGRESSION (match the pages, 2026-12-16). Admin → Suppliers is hidden
  // below level 3 on every job page; Procurement (supplier contacts) is a
  // Turf tab at level 1 and 2 and is on no other job page. Level 1 and 2
  // once read the supplier list everywhere, and supplier contacts on Paving.
  for (const lvl of ['level1', 'level2']) {
    const r = await run(who({ turf: lvl }), { dataset: 'suppliers' });
    assert(`turf ${lvl} is refused the supplier list, told it is on the Suppliers (Admin) tab their level does not open`,
      !!r.error && /Suppliers \(Admin\) tab/.test(r.error) && !/Paving|Pinetree|Mansio/.test(r.error), r.error || JSON.stringify(r.digest && r.digest.rows));
  }
  const c = await run(who({ turf: 'level1', paving: 'level2' }), { dataset: 'supplier_contacts' });
  const exP = c.digest && c.digest.excludedDivisions.find(e => e.division === 'Paving');
  assert('  turf level 1 reads supplier contacts (its Procurement tab); Paving level 2, with no Procurement tab, is named as left out',
    !!c.digest && c.digest.divisions.join() === 'Turf Management' && exP && /Procurement/.test(exP.reason),
    JSON.stringify(c.digest ? { d: c.digest.divisions, x: c.digest.excludedDivisions } : c));
}
{
  // Level 3 (was level 1): the supplier list is Admin → Suppliers, which every
  // job page hides below level 3 (the owner's "match the pages", 2026-12-16).
  const r = await run(who({ turf: 'level3' }), { dataset: 'suppliers' });
  assert('turf level 3 reads turf\'s supplier list', !!r.digest, r.error);
  assert('  one Hanson, the respaced duplicate folded away', col(r, 'supplier').filter(s => /hanson/i.test(s)).length === 1, JSON.stringify(col(r, 'supplier')));
  const h = rowsOf(r).find(x => x.supplier === 'Hanson Aggregates');
  assert('  its contacts counted across spellings (3)', h && h.contacts === 3, JSON.stringify(h));
  assert('  a bare-string supplier is listed', col(r, 'supplier').includes('Ace Hardware'));
}
{
  const r = await run(who({ turf: 'level3' }), { dataset: 'suppliers' }, ['contact_counts']);
  assert('a failed contact count is an error, never 0 contacts', !!r.error && /could not be read/.test(r.error), r.error);
}
{
  const r = await run(who({ turf: 'level1', paving: 'level2' }), { dataset: 'supplier_contacts', date_from: '2026-10-01', date_to: '2026-10-31' });
  const q = r.log.find(x => x.kind === 'contacts');
  assert('the contacts window reached the SQL parameters', q && q.params.includes('2026-10-01') && q.params.includes('2026-10-31'), JSON.stringify(q && q.params));
  assert('  and only Sam (added in October) came back', JSON.stringify(col(r, 'name')) === JSON.stringify(['Sam Sales']), JSON.stringify(col(r, 'name')));
}

// ── Deadlines and the board ───────────────────────────────────────────────
console.log('\nDeadlines and the company board');
{
  // REGRESSION (job pages, 2026-12-18). The schedule is open to level 1, and
  // the pages now give level 1 a Schedule tab to look at, deadlines and all.
  // Mathis refused level 1 deadlines and told it the tab was not shown.
  const r = await run(who({ turf: 'level1' }), { dataset: 'deadlines' });
  assert('turf level 1 reads turf\'s deadlines (its Schedule tab shows them)',
    !!r.digest && col(r, 'division').every(d => d === 'turf') && rowsOf(r).length === 2, r.error || JSON.stringify(rowsOf(r)));
  const k = await run(who({ kiewit: 'sales' }), { dataset: 'deadlines' });
  assert('  and a Kiewit sales grant, which the Kiewit page reads as level 1, is not refused either', !!k.digest && !k.error, k.error);
  const ds = registry.get('deadlines');
  assert('  so no job division tells any level it lacks the Home or Schedule tab',
    ['turf', 'paving', 'kiewit', 'mansio'].every(x => ds.needWords(x, who({ [x]: 'level1' })) === null),
    JSON.stringify(['turf', 'paving', 'kiewit', 'mansio'].map(x => ds.needWords(x, who({ [x]: 'level1' })))));
  const tabs = ctx.JOB_PAGE_TABS.paving;
  const was = { level1: tabs.level1, sales: tabs.sales };
  let one, both;
  try {
    tabs.level1 = was.level1.filter(t => t !== 'schedule');
    one = ds.needWords('paving', who({ paving: 'level1' }));
    tabs.sales = was.sales.filter(t => t !== 'schedule');
    both = ds.needWords('paving', who({ paving: 'level1' }));
  } finally { Object.assign(tabs, was); }
  assert('  and its words come from the pages\' tab sets: a level shut out is the level named',
    /^any level but level 1 \(/.test(one || '') && /^level 2 or above \(.*level 1 or the sales level/.test(both || ''), JSON.stringify({ one, both }));
}
{
  const r = await run(who({ turf: 'level2' }), { dataset: 'deadlines' });
  assert('turf level 2 reads turf\'s deadlines only', !!r.digest && col(r, 'division').every(d => d === 'turf') && rowsOf(r).length === 2, r.error || JSON.stringify(rowsOf(r)));
  const q = r.log.find(x => x.kind === 'deadlines');
  assert('  read for its own division and company', q && q.params[0] === CO && JSON.stringify(q.params[1]) === JSON.stringify(['turf']), JSON.stringify(q && q.params));
}
{
  const r = await run(who({ paving: 'sales' }), { dataset: 'deadlines' });
  assert('a paving sales login reads deadlines (its Schedule tab shows them)', !!r.digest && rowsOf(r).length === 1, r.error);
}
{
  const r = await run(who({ turf: 'level3' }), { dataset: 'deadlines', date_from: '2026-12-01', date_to: '2026-12-31' });
  const q = r.log.find(x => x.kind === 'deadlines');
  assert('the deadline window reached the SQL parameters', q && q.params.includes('2026-12-01') && q.params.includes('2026-12-31'));
  assert('  an undated deadline falls outside the window', !col(r, 'message').includes('Someday'), JSON.stringify(col(r, 'message')));
}
{
  const r = await run(who({ turf: 'level3' }), { dataset: 'deadlines' }, ['deadlines']);
  assert('a failed deadline read is an error, never "no deadlines"', !!r.error && /could not be read/.test(r.error), r.error);
}
{
  const r = await run(who({ turf: 'level2' }), { dataset: 'company_board' });
  assert('turf level 2 is refused the board (turf\'s Home tab is level 3 and admin)', !!r.error, JSON.stringify(r.digest && r.digest.rows));
  const r2 = await run(who({ paving: 'level2' }), { dataset: 'company_board' });
  assert('paving level 2 reads paving\'s board', !!r2.digest && JSON.stringify(col(r2, 'message')) === JSON.stringify(['Plant opens at 6']), r2.error);
  assert('  posted_by falls back to the author login when no name', rowsOf(r2)[0] && rowsOf(r2)[0].posted_by === 'pboss');
  const r3 = await run(who({ turf: 'level3' }), { dataset: 'company_board' });
  assert('turf level 3 reads turf\'s board', !!r3.digest && rowsOf(r3).length === 1 && rowsOf(r3)[0].completed === false, r3.error);
  const r4 = await run(who({ paving: 'sales' }), { dataset: 'company_board' });
  assert('a sales login is refused the board', !!r4.error);
}

// ── Documents ─────────────────────────────────────────────────────────────
console.log('\nDocuments');
{
  const r = await run(who({ turf: 'sales' }), { dataset: 'documents', columns: ['job', 'filename', 'folders', 'size_mb', 'on_purchase_order'] });
  assert('a turf sales login reads the file list (Documents tab)', !!r.digest, r.error);
  const byFile = Object.fromEntries(rowsOf(r).map(x => [x.filename, x]));
  assert('  a job\'s file is named by the job', byFile['contract.pdf'] && byFile['contract.pdf'].job === 'Atwood' && byFile['contract.pdf'].folders === 'Contract');
  assert('  no project is the General area', byFile['receipt.jpg'] && byFile['receipt.jpg'].job === 'General (no job)' && byFile['receipt.jpg'].on_purchase_order === true);
  assert('  a job off the list is null, not mislabelled', byFile['old.pdf'] && byFile['old.pdf'].job === null);
  assert('  size in MB', byFile['contract.pdf'] && near(byFile['contract.pdf'].size_mb, 2));
  const q = r.log.find(x => x.kind === 'documents');
  assert('  deleted files are excluded in the query itself', q && /deleted_at IS NULL/.test(q.text));
  assert('  no content, note, storage key or URL is selected', q && !/storage_|\bnote\b/.test(q.text));
}
{
  const r = await run(who({ turf: 'level1', paving: 'level1' }), { dataset: 'documents', group_by: ['job'], metrics: [{ fn: 'count' }] });
  const by = Object.fromEntries(rowsOf(r).map(x => [String(x.job), x.count]));
  assert('files per job count right', by.Atwood === 2 && by['General (no job)'] === 1 && by['Route 22'] === 1 && by.null === 1, JSON.stringify(by));
  assert('  and the total is every file', r.digest && r.digest.totals.count === 5);
}
{
  failingJobLists = new Set(['paving']);
  const r = await run(who({ turf: 'level1', paving: 'level1' }), { dataset: 'documents' });
  failingJobLists = new Set();
  assert('a job list that cannot be read: that division is unreadable', !!r.digest && JSON.stringify(r.digest.unreadable) === JSON.stringify(['Paving']), JSON.stringify(r.digest && r.digest.unreadable));
  assert('  and none of its files are passed off under no job', col(r, 'division').every(d => d === 'turf'));
}
{
  const r = await run(who({ turf: 'level1' }), { dataset: 'documents', date_from: '2026-11-01', date_to: '2026-11-30' });
  const q = r.log.find(x => x.kind === 'documents');
  assert('the upload window reached the SQL parameters', q && q.params.includes('2026-11-01') && q.params.includes('2026-11-30'), JSON.stringify(q && q.params));
}
{
  const r = await run(who({ turf: 'level1' }), { dataset: 'documents' }, ['documents']);
  assert('a failed document read is an error, never "no documents"', !!r.error && /could not be read/.test(r.error), r.error);
}
{
  // REGRESSION (verifier, data-vault lane): the file list once told the
  // model that what a contract SAYS "cannot be answered from this" in the
  // same turn as read_job_document was offered to read it — so the model
  // could refuse instead of reading. The limit now points at that tool, and
  // says contents cannot be read only where it is not offered.
  const r = await run(who({ turf: 'level1' }), { dataset: 'documents', columns: ['job', 'filename'] });
  const lim = ((r.digest && r.digest.limits) || []).join(' | ');
  assert('REGRESSION: the file list never says a file\'s contents "cannot be answered" outright',
    !!r.digest && !/cannot be answered from this/i.test(lim), lim.slice(0, 300));
  assert('  it sends a "what does it say" question to read_job_document, by each row\'s document_id',
    /read_job_document/.test(lim) && /document_id/.test(lim) && /never says what a file contains/.test(lim), lim.slice(0, 300));
  assert('  and says contents cannot be read here only where that tool is not offered',
    /where it is not, say the file's contents cannot be read here/.test(lim), lim.slice(0, 300));
}

// ── Document links ────────────────────────────────────────────────────────
// "provide the contract files": the files themselves, each opening from its
// name — the browser gets the vault document's division and id beside the
// row, never as a column, and opens it through /api/document-download.
console.log('\nDocument links');
const idOf = name => (DOCS.find(d => d.filename === name) || {}).doc_id;
{
  const r = await run(who({ turf: 'sales' }), { dataset: 'documents',
    filters: [{ field: 'job', op: 'eq', value: 'Atwood' }, { field: 'folders', op: 'contains', value: 'contract' }], columns: ['filename', 'folders'] });
  const d = r.digest || {};
  assert('REGRESSION: a plain list of files carries a link per row, on the file-name column',
    Array.isArray(d.links) && d.links.length === (d.rows || []).length && d.linkColumn === 'filename', r.error || JSON.stringify({ links: d.links, linkColumn: d.linkColumn }));
  // Preview (m16): the link also carries the file's size in bytes, for the
  // widget's "small enough to show under the answer" only.
  assert('  each link is the vault document\'s own division and id, and its size in bytes',
    JSON.stringify(d.links) === JSON.stringify([{ kind: 'vault', division: 'turf', id: idOf('contract.pdf'), sizeBytes: 2097152 }]), JSON.stringify(d.links));
  assert('  the rows are just the contract file asked for, in the columns asked for',
    JSON.stringify(d.rows) === JSON.stringify([{ filename: 'contract.pdf', folders: 'Contract' }]), JSON.stringify(d.rows));
  assert('  the id is never a column or a row value',
    !(d.columns || []).some(c => /id/.test(c.key)) && !JSON.stringify(d.rows).includes('0b1c2d3e'), JSON.stringify(d.columns));
  assert('  and a deleted file (in the trash) is neither listed nor linked',
    !JSON.stringify(d).includes('contract-old.pdf') && !JSON.stringify(d).includes(idOf('contract-old.pdf')), JSON.stringify(d.rows));
}
{
  const r = await run(who({ turf: 'level1', paving: 'level1' }), { dataset: 'documents', columns: ['job', 'filename'], sort: { by: 'filename', dir: 'asc' }, limit: 3 });
  const d = r.digest || {};
  const aligned = (d.rows || []).every((row, i) => d.links[i] && d.links[i].id === idOf(row.filename)
    && d.links[i].division === DOCS.find(x => x.filename === row.filename).division);
  assert('links stay parallel to the rows through a sort and a limit, each with its own division',
    (d.rows || []).length === 3 && aligned, JSON.stringify({ rows: d.rows, links: d.links }));
  const all = await run(who({ turf: 'level1', paving: 'level1' }), { dataset: 'documents', columns: ['job', 'filename'] });
  const permit = (all.digest.rows || []).findIndex(x => x.filename === 'permit.pdf');
  assert('  a file of another division the login holds links to that division',
    permit >= 0 && all.digest.links[permit].division === 'paving', JSON.stringify(all.digest.links));
  assert('  and every listed file (General area, off-list job) has its link',
    all.digest.links.length === all.digest.rows.length && all.digest.links.every(Boolean), JSON.stringify(all.digest.links));
}
{
  const g = await run(who({ turf: 'level1' }), { dataset: 'documents', group_by: ['job'], metrics: [{ fn: 'count' }] });
  assert('a grouped result carries no links', !!g.digest && !('links' in g.digest) && !('linkColumn' in g.digest), JSON.stringify(g.digest && Object.keys(g.digest)));
  const m = await run(who({ turf: 'level1' }), { dataset: 'documents', metrics: [{ fn: 'count' }] });
  assert('  nor does a total with no grouping', !!m.digest && !('links' in m.digest), JSON.stringify(m.digest && Object.keys(m.digest)));
  const n = await run(who({ turf: 'level1' }), { dataset: 'documents', columns: ['job', 'uploaded'] });
  assert('  nor a list that does not show the file name', !!n.digest && !('links' in n.digest), JSON.stringify(n.digest && Object.keys(n.digest)));
  const f = await run(who({ turf: 'level1' }), { dataset: 'documents', filters: [{ field: 'doc_id', op: 'eq', value: idOf('contract.pdf') }] });
  assert('  and the id cannot be filtered, sorted or shown: it is not a field', !!f.error && /is not a field of documents/.test(f.error), f.error);
  const t = engine.describeFor(registry, who({ turf: 'level3' })).find(x => x.key === 'documents');
  assert('  nor is it in the catalogue the model is told', t && !t.fields.some(x => /id\b/.test(x)), JSON.stringify(t && t.fields));
}
{
  // The engine checks every link it is handed: a known kind, the row's own
  // division, an id of plain characters. Anything else is no link.
  const bad = {
    key: 'files', label: 'Files', about: 'test files', divisions: ['turf', 'paving'], minTier: 'basic', tabs: ['docs'],
    fields: { division: { type: 'text' }, filename: { type: 'text' } },
    link: { column: 'filename', of: r => r.link },
    async load() {
      return [
        { division: 'turf', filename: 'a.pdf', link: { kind: 'vault', division: 'turf', id: 'ok-1' } },
        { division: 'turf', filename: 'b.pdf', link: { kind: 'vault', division: 'paving', id: 'ok-2' } },
        { division: 'turf', filename: 'c.pdf', link: { kind: 'vault', division: 'turf', id: 'x"><script>' } },
        { division: 'turf', filename: 'd.pdf', link: { kind: 'url', division: 'turf', id: 'ok-4' } },
        { division: 'turf', filename: 'e.pdf', link: null },
      ];
    },
  };
  const reg = new Map([['files', engine.checkDataset(bad)]]);
  const out = await engine.runQuery({ sql: makeSql(), companyCode: CO, authz: who({ turf: 'level1' }) }, reg, { dataset: 'files', columns: ['filename'], sort: { by: 'filename', dir: 'asc' } });
  assert('a link to another division, an odd id or an unknown kind is dropped, the row kept',
    out.digest && JSON.stringify(out.digest.links) === JSON.stringify([{ kind: 'vault', division: 'turf', id: 'ok-1' }, null, null, null, null])
      && out.digest.rows.length === 5, JSON.stringify(out.digest && out.digest.links));
  // A size rides on a link only as a positive whole number of bytes (m16).
  const sized = Object.assign({}, bad, { key: 'sized', async load() {
    return [
      { division: 'turf', filename: 'a.pdf', link: { kind: 'vault', division: 'turf', id: 's-1', sizeBytes: 4096 } },
      { division: 'turf', filename: 'b.pdf', link: { kind: 'vault', division: 'turf', id: 's-2', sizeBytes: -5 } },
      { division: 'turf', filename: 'c.pdf', link: { kind: 'vault', division: 'turf', id: 's-3', sizeBytes: '12<b>' } },
      { division: 'turf', filename: 'd.pdf', link: { kind: 'vault', division: 'turf', id: 's-4', sizeBytes: 1.5 } },
      { division: 'turf', filename: 'e.pdf', link: { kind: 'vault', division: 'turf', id: 's-5', sizeBytes: 1, poId: 'x', extra: 'no' } },
    ];
  } });
  const reg2 = new Map([['sized', engine.checkDataset(sized)]]);
  const out2 = await engine.runQuery({ sql: makeSql(), companyCode: CO, authz: who({ turf: 'level1' }) }, reg2, { dataset: 'sized', columns: ['filename'], sort: { by: 'filename', dir: 'asc' } });
  assert('  a link carries sizeBytes only as a positive whole number, and nothing else a dataset adds',
    out2.digest && JSON.stringify(out2.digest.links) === JSON.stringify([
      { kind: 'vault', division: 'turf', id: 's-1', sizeBytes: 4096 }, { kind: 'vault', division: 'turf', id: 's-2' },
      { kind: 'vault', division: 'turf', id: 's-3' }, { kind: 'vault', division: 'turf', id: 's-4' },
      { kind: 'vault', division: 'turf', id: 's-5', sizeBytes: 1 }]), JSON.stringify(out2.digest && out2.digest.links));
  let threw = null;
  try { engine.checkDataset(Object.assign({}, bad, { link: { column: 'nope', of: () => null } })); } catch (e) { threw = e.message; }
  assert('  and registration refuses a link on a column that is not a text field', /link must be/.test(threw || ''), threw);
}
{
  // The job is matched by name, and a mistyped one is said, not guessed.
  const r = await run(who({ turf: 'level1' }), { dataset: 'documents', filters: [{ field: 'job', op: 'eq', value: 'atwod' }], columns: ['filename'] });
  assert('a mistyped job on the file list is an error naming the job it may mean',
    !!r.error && /^No job matches "atwod"\. The closest job names this user can read: "Atwood"\./.test(r.error), r.error || JSON.stringify(r.digest && r.digest.rows));
  const p = await run(who({ turf: 'level1' }), { dataset: 'documents', filters: [{ field: 'job', op: 'eq', value: 'route 2' }], columns: ['filename'] });
  assert('  and a job of a division it does not hold is never offered (Route 22 is Paving\'s)',
    !!p.digest && p.digest.rows.length === 0 && !/Route 22/.test(JSON.stringify(p)), p.error || JSON.stringify(p.digest && p.digest.rows));
}

// ── Procurement ───────────────────────────────────────────────────────────
console.log('\nProcurement');
{
  const r = await run(who({ turf: 'sales' }), { dataset: 'procurement' });
  assert('a sales login is refused Procurement (procurement.js:714)', !!r.error);
}
{
  const r = await run(who({ turf: 'level1' }), {
    dataset: 'procurement', filters: [{ field: 'unit', op: 'eq', value: 'TON' }],
    group_by: ['vendor'], metrics: [{ fn: 'count' }, { fn: 'sum', field: 'quantity' }] });
  assert('turf level 1 reads its Procurement lines', !!r.digest, r.error);
  const h = rowsOf(r).find(x => x.vendor === 'Hanson Aggregates');
  assert('  Hanson: 2 lines, 150 tons', h && h.count === 2 && near(h.sum_quantity, 150), JSON.stringify(h));
  assert('  grouped total covers only turf\'s tons', r.digest && near(r.digest.totals.sum_quantity, 150), JSON.stringify(r.digest && r.digest.totals));
  const r2 = await run(who({ turf: 'level1' }), { dataset: 'procurement', filters: [{ field: 'date_delivered', op: 'is_empty' }, { field: 'date_needed', op: 'lt', value: TODAY }], columns: ['job', 'sub_code', 'material', 'date_needed'] });
  assert('  late lines: needed before today, not delivered', rowsOf(r2).length === 2 && rowsOf(r2).every(x => x.job === 'Atwood'), JSON.stringify(rowsOf(r2)));
}
{
  const r = await run(who({ turf: 'level2' }), { dataset: 'procurement', date_from: '2026-12-01', date_to: '2026-12-31' });
  const q = r.log.find(x => x.kind === 'procurement');
  assert('the date-needed window reached the SQL parameters', q && q.params.includes('2026-12-01') && q.params.includes('2026-12-31'));
}
{
  const r = await run(who({ turf: 'level2' }), { dataset: 'procurement' }, ['procurement']);
  assert('a failed Procurement read is an error', !!r.error && /could not be read/.test(r.error), r.error);
}

// ── Labor ─────────────────────────────────────────────────────────────────
console.log('\nLabor (Executive)');
{
  const r = await run(who({ paving: 'level3', turf: 'admin' }), { dataset: 'labor' });
  assert('a division level 3 / admin without the Executive division is refused', !!r.error, JSON.stringify(r.digest && r.digest.rows));
}
{
  const r = await run(OWNER(), {
    dataset: 'labor', date_from: '2026-11-01', date_to: '2026-11-30',
    group_by: ['division'], metrics: [{ fn: 'sum', field: 'labor_cost' }, { fn: 'sum', field: 'hours' }] });
  assert('an Executive holder reads labor', !!r.digest, r.error);
  assert('  labor cost totals 820 over 18 hours', r.digest && near(r.digest.totals.sum_labor_cost, 820) && near(r.digest.totals.sum_hours, 18), JSON.stringify(r.digest && r.digest.totals));
  const q = r.log.find(x => x.kind === 'labor_figures');
  assert('  the window reached the SQL parameters', q && q.params[2] === '2026-11-01' && q.params[3] === '2026-11-30', JSON.stringify(q && q.params));
  const r2 = await run(OWNER(), { dataset: 'labor', columns: ['employee', 'job', 'avg_rate'] });
  const al = rowsOf(r2).find(x => x.employee === 'Al Turf');
  assert('  job names come from the job list, rates from the entries', al && al.job === 'Atwood' && near(al.avg_rate, 50), JSON.stringify(al));
}
{
  const r = await run(OWNER(), { dataset: 'labor' }, ['labor_figures']);
  assert('a failed labor read is an error', !!r.error && /could not be read/.test(r.error), r.error);
}

// REGRESSION (final review, F3). laborTierIn and equipTierIn opened every
// division to ANY Executive grant: an Executive level 1 login read each
// person's pay in all four job divisions, Paving's and Kiewit's included
// though it held neither, and an Executive level 3 login held at sales in
// Paving read Paving's pay — while the rollup kept Paving's money from that
// same login. Pay is level 3 and admin, division by division, and Executive
// is not a key to a division the login was not granted.
console.log('\nExecutive is not a key');
{
  const r = await run(who({ executive: 'level1' }), { dataset: 'labor' });
  assert('Executive alone reads no labor: it holds no division at level 3 or admin', !r.digest && !!r.error, JSON.stringify(r.digest && r.digest.rows));
  assert('  and the refusal names no division', !/Turf|Paving|Kiewit|Mansio/.test(r.error || ''), r.error);
}
{
  const r = await run(who({ executive: 'level1', turf: 'level1' }), { dataset: 'labor' });
  assert('Executive + Turf level 1 reads no pay', !r.digest || rowsOf(r).length === 0, JSON.stringify(r.digest && r.digest.rows));
  assert('  and is told Turf needs level 3 or admin for it', /Turf Management/.test(r.error || '') && /level 3 or admin/.test(r.error || ''), r.error);
}
{
  // REGRESSION (fix review). The pay reason named the Executive division to
  // logins that do not hold it; to them the refusal names nothing, as before.
  for (const roles of [{ turf: 'level3' }, { paving: 'level1' }, { turf: 'admin', paving: 'level3' }]) {
    const r = await run(who(roles), { dataset: 'labor' });
    assert(`labor refused to ${JSON.stringify(roles)} (no Executive) names no division and not the Executive division`,
      !r.digest && !!r.error && !/Turf|Paving|Kiewit|Mansio|Executive/i.test(r.error), r.error);
  }
}
{
  const r = await run(who({ executive: 'level3', paving: 'sales', turf: 'level3' }), { dataset: 'labor' });
  assert('Executive level 3 + Turf level 3 + Paving sales: labor covers Turf alone', !!r.digest
    && JSON.stringify(r.digest.divisions) === JSON.stringify(['Turf Management']), r.error || JSON.stringify(r.digest.divisions));
  assert('  no Paving person, job or pay reaches it', rowsOf(r).every(x => x.division === 'turf') && !rowsOf(r).some(x => /Pat Paver/.test(x.employee)), JSON.stringify(rowsOf(r)));
  assert('  Paving, which it holds at sales, is named as left out, with the pay reason',
    excludedNames(r).includes('Paving') && /level 3 or admin/.test(JSON.stringify(r.digest.excludedDivisions)), JSON.stringify(r.digest.excludedDivisions));
  assert('  and Kiewit and Mansio, which it does not hold, are never named', !/Kiewit|Mansio/.test(JSON.stringify(r.digest)), JSON.stringify(r.digest.excludedDivisions));
}
{
  const r = await run(who({ executive: 'level1' }), { dataset: 'equipment_register', columns: ['division', 'machine', 'internal_rate'] });
  assert('Executive alone reads only the machines with no home division', !!r.digest
    && JSON.stringify([...new Set(col(r, 'division'))]) === JSON.stringify(['unassigned']), r.error || JSON.stringify(col(r, 'division')));
}
{
  const r = await run(who({ executive: 'level3', paving: 'sales' }), { dataset: 'equipment_register', columns: ['division', 'machine', 'internal_rate'] });
  assert('Executive + Paving sales: no Paving machine or rate (the rollup gives sales no money either)',
    !col(r, 'division').includes('paving'), JSON.stringify(rowsOf(r)));
}
{
  const r = await run(who({ executive: 'level1', turf: 'level1' }), { dataset: 'equipment_register', columns: ['division', 'machine', 'internal_rate'] });
  const divs = [...new Set(col(r, 'division'))].sort();
  assert('Executive + Turf level 1: Turf\'s machines with their rates, as the Executive page and the rollup give them, and no other division',
    JSON.stringify(divs) === JSON.stringify(['turf', 'unassigned']) && rowsOf(r).some(x => x.division === 'turf' && typeof x.internal_rate === 'number'),
    JSON.stringify(rowsOf(r)));
}

// ── Every query, everywhere ───────────────────────────────────────────────
console.log('\nTenancy');
const carriesCompany = q => q.params.some(p =>
  p === CO
  || (typeof p === 'string' && p.startsWith(`${CO}:`))
  || (Array.isArray(p) && p.length > 0 && p.every(x => typeof x === 'string' && x.startsWith(`${CO}:`))));
const bad = ALL_QUERIES.filter(q => !carriesCompany(q));
assert(`every one of the ${ALL_QUERIES.length} queries carries the company code as a parameter`, bad.length === 0,
  bad.slice(0, 3).map(q => q.text.slice(0, 80)).join(' | '));
assert('no query text has the company code written into it', ALL_QUERIES.every(q => !q.text.includes(CO)));
assert('nothing reached the users table', ALL_QUERIES.every(q => !/\busers\b/.test(q.text)));
assert('no query fell through to an unknown read', ALL_QUERIES.every(q => q.kind !== 'unknown'),
  ALL_QUERIES.filter(q => q.kind === 'unknown').map(q => q.text.slice(0, 80)).join(' | '));
const kinds = new Set(ALL_QUERIES.map(q => q.kind));
for (const k of ['register', 'settings', 'equip_hours', 'equip_blobs', 'lists', 'employees_table', 'quarry_employees', 'contact_counts',
                 'contacts', 'deadlines', 'board', 'documents', 'procurement', 'labor_index', 'labor_jobs', 'labor_figures']) {
  assert(`  the ${k} read was exercised`, kinds.has(k));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

})().catch(err => { console.error('\nharness error:', err); process.exit(1); });
