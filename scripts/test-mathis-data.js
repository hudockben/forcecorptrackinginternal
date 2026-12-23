#!/usr/bin/env node
'use strict';
/**
 * Tests for the Mathis data engine (api/lib/mathis-data/) and the job
 * datasets — jobs, bid_lines, daily_entries.
 *
 * Run: node scripts/test-mathis-data.js
 *
 * What these hold the engine to, in order of how badly it goes wrong if it
 * slips:
 *
 *   1. Levels. A query runs only over the divisions where this caller holds
 *      the level every field it touches needs. A field above their level
 *      never leaves the server, in any division, by any route — a column, a
 *      filter, a grouping, a total, a sort or a default.
 *   2. Nothing the model writes reaches SQL. The statements are fixed text;
 *      the only values bound into them are the company, the divisions and
 *      jobs this caller may read, and a validated date window.
 *   3. The company is on every statement.
 *   4. Unknown is not zero: a blank stays out of a sum, a total of blanks is
 *      null, a rate with nothing to divide by is null, and a division that
 *      could not be read is named rather than counted as empty.
 *   5. The arithmetic is right — including the three cases that were wrong
 *      when the engine was first written (each marked REGRESSION).
 *
 * No database and no network: `sql` is a stub that records every statement
 * and answers from fixtures, and the job readers are swapped through the
 * dataset module's own _deps.
 */

const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const near = (a, b, eps = 0.001) => typeof a === 'number' && Math.abs(a - b) < eps;

const data    = require(root('api/lib/mathis-data'));
const engine  = require(root('api/lib/mathis-data/engine.js'));
const jobsMod = require(root('api/lib/mathis-data/jobs.js'));
const tools_  = require(root('api/lib/mathis-tools.js'));

const COMPANY = 'FC';
const HOSTILE = "'; DROP TABLE users; --";

// ── Who is asking ─────────────────────────────────────────────────────────
const authzOf = (divisionRoles, over = {}) => Object.assign({
  userId: 7, username: 'tester', companyCode: COMPANY, role: 'level1',
  divisionRoles, allowedDivisions: [], isPlatformAdmin: false,
}, over);

// Pay access on Turf, figures on Paving, sales on Pinetree, nothing on Mansio.
const MIXED  = authzOf({ turf: 'level3', paving: 'level2', kiewit: 'sales' });
const BASIC  = authzOf({ paving: 'level2' });
const SALES  = authzOf({ turf: 'sales', paving: 'sales' });
const ADMIN  = authzOf({}, { isPlatformAdmin: true, role: 'admin' });
const NONE   = authzOf({ quarry: 'level3' });

// ── Fixtures ──────────────────────────────────────────────────────────────
const PROJECTS = {
  turf: [
    { id: 't1', 'project-name': 'Field House', 'job-number': 'T-101', status: 'In Progress',
      'contract-value': 100000, pm: 'Ana', client: 'County', 'start-date': '2026-09-01',
      bidItems: [
        { cost_code: '100', sub_code: 'A', description: 'Sod', unit: 'SF', quantity: 1000, unit_cost: 2.5 },
        { cost_code: '200', sub_code: '', description: 'Unpriced', unit: 'LF', quantity: 50 },
      ] },
    { id: 't2', 'project-name': 'No Contract Yet', 'job-number': 'T-102', status: 'In Progress',
      'start-date': '2026-11-15', bidItems: [] },
  ],
  paving: [
    { id: 'p1', 'project-name': 'Route 9', 'job-number': 'P-9', status: 'In Progress',
      'contract-value': 250000, pm: 'Bo', 'start-date': '2026-10-01',
      bidItems: [{ cost_code: '300', sub_code: 'B', description: 'Mill', unit: 'SY', quantity: 5000, unit_cost: 3,
                   change_orders: [{ qty_delta: 500 }] }] },
  ],
  kiewit: [
    { id: 'k1', 'project-name': 'Pinetree Yard', 'job-number': 'K-1', status: 'In Progress',
      'contract-value': 900000, 'start-date': '2026-08-01', bidItems: [] },
  ],
  mansio: [
    { id: 'm1', 'project-name': 'Mansio Lot', status: 'In Progress', 'contract-value': 50000, bidItems: [] },
  ],
};

// One fixture per row of daily_tracking, as the fixed SELECT returns it.
function dailyRow(o) {
  return Object.assign({
    date: '2026-12-01', division: 'turf', project_id: 't1', cost_code: '100', sub_code: 'A',
    field_type: 'labor', quantity: 0, labor_hours: 0, crew_size: 0, equipment: null, equip_hours: 0,
    material: null, supplier: null, po_num: null, units_purchased: 0, employee: null, job_class: null,
    rate: 0, labor_cost: 0, equip_cost: 0, material_cost: 0, total_cost: 0,
  }, o);
}
const DAILY = [
  // Turf, Field House, code 100-A: 300 SF over 3 days, 30 labor hours.
  dailyRow({ date: '2026-12-01', quantity: 100, labor_hours: 10, employee: 'Hector', rate: 30, labor_cost: 300, total_cost: 300 }),
  dailyRow({ date: '2026-12-02', quantity: 120, labor_hours: 12, employee: 'Hector', rate: 30, labor_cost: 360, total_cost: 360 }),
  dailyRow({ date: '2026-12-03', quantity: 80,  labor_hours: 8,  employee: 'Lou',    rate: 40, labor_cost: 320, total_cost: 320 }),
  // An equipment entry: no quantity, no labor — must not drag the rate down.
  dailyRow({ date: '2026-12-03', field_type: 'equipment', equipment: 'Skid 4', equip_hours: 6, equip_cost: 450, total_cost: 450 }),
  // Paving, Route 9, code 300-B.
  dailyRow({ date: '2026-12-07', division: 'paving', project_id: 'p1', cost_code: '300', sub_code: 'B',
             quantity: 900, labor_hours: 30, employee: 'Ray', rate: 50, labor_cost: 1500, total_cost: 1500 }),
  dailyRow({ date: '2026-12-13', division: 'paving', project_id: 'p1', cost_code: '300', sub_code: 'B',
             quantity: 600, labor_hours: 20, employee: 'Ray', rate: 50, labor_cost: 1000, total_cost: 1000 }),
];

// ── The stubbed database ──────────────────────────────────────────────────
let statements = [];
let sqlOpts = {};
function sql(strings, ...values) {
  const text = strings.join('?').replace(/\s+/g, ' ').trim();
  statements.push({ strings: strings.slice(), text, values });
  if (/FROM daily_tracking/.test(text)) {
    if (sqlOpts.dailyThrows) return Promise.reject(new Error('connection reset'));
    if (sqlOpts.dailyRows) return Promise.resolve(sqlOpts.dailyRows);
    // Answer as the database would: this company, these divisions, these
    // jobs, this window. values: company, divisions, ids, from, from, to, to, cap.
    const [co, divs, ids, from, , to] = values;
    return Promise.resolve(DAILY.filter(r => co === COMPANY && divs.includes(r.division)
      && ids.map(String).includes(String(r.project_id))
      && (!from || r.date >= from) && (!to || r.date <= to)));
  }
  return Promise.resolve([]);
}

// The job readers and the financial builder, swapped for fixtures.
const realDeps = Object.assign({}, jobsMod._deps);
let readThrows = new Set();
let finThrows = new Set();
let readsAsked = [];
let finAsked = [];
jobsMod._deps.jobDivision = key => {
  const real = realDeps.jobDivision(key);
  if (!real) return null;
  return {
    key: real.key, name: real.name,
    read: async (s, co) => {
      readsAsked.push({ key, co });
      if (readThrows.has(key)) throw new Error('blob store unavailable');
      return co === COMPANY ? JSON.parse(JSON.stringify(PROJECTS[key] || [])) : [];
    },
  };
};
jobsMod._deps.buildFinancials = async (s, co, d, projects) => {
  finAsked.push({ co, d });
  if (finThrows.has(d)) throw new Error('financials unavailable');
  const perProject = new Map();
  for (const p of projects) {
    // bid, actual, projected per job.
    const f = { t1: [2500, 760, 2600], t2: [0, 0, 0], p1: [16500, 2500, 15000], k1: [800000, 400000, 820000], m1: [0, 0, 0] }[p.id];
    if (f) perProject.set(p.id, { bid: f[0], actual: f[1], projected: f[2] });
  }
  return { perProject };
};

function ctx(authz) { return { sql, companyCode: authz.companyCode, authz, division: null }; }
async function q(authz, input, opts = {}) {
  statements = []; readsAsked = []; finAsked = []; sqlOpts = opts.sql || {};
  readThrows = new Set(opts.readThrows || []); finThrows = new Set(opts.finThrows || []);
  return data.runQuery(ctx(authz), input);
}

(async () => {

// ── 1. The catalogue ──────────────────────────────────────────────────────
console.log('\n══════════ the catalogue ══════════');
{
  const keys = [...data.registry.keys()];
  assert('the job datasets are registered', ['jobs', 'bid_lines', 'daily_entries'].every(k => keys.includes(k)), keys.join(', '));
  let ok = true, why = '';
  for (const ds of data.registry.values()) {
    try { engine.checkDataset(ds); } catch (e) { ok = false; why = e.message; }
  }
  assert('  and every registered dataset passes its own definition check', ok, why);

  // A field whose level is BELOW the dataset's floor would be a field the
  // floor is meant to keep out; the check refuses it at registration.
  let threw = false;
  try {
    engine.checkDataset({ key: 'x', label: 'X', about: 'x', load() {}, divisions: ['turf'], minTier: 'basic', tabs: 'any',
      fields: { division: { type: 'text' }, name: { type: 'text', need: 'sales' } } });
  } catch { threw = true; }
  assert('  a field that needs less than its dataset\'s floor is refused at registration', threw);

  const mixed = data.catalogFor(MIXED).map(d => d.key);
  assert('a mixed-level login is offered every job dataset', ['jobs', 'bid_lines', 'daily_entries'].every(k => mixed.includes(k)), mixed.join(', '));

  // Other modules add datasets a sales login may read (the CRM, which the
  // pages show sales); of the JOB datasets, only the job list.
  const JOB_DS = ['jobs', 'bid_lines', 'daily_entries'];
  const sales = data.catalogFor(SALES).filter(d => JOB_DS.includes(d.key));
  assert('a sales login is offered the job list and no other job dataset',
    sales.map(d => d.key).join(',') === 'jobs', sales.map(d => d.key).join(','));
  const salesFields = (sales[0] && sales[0].fields) || [];
  const MONEY = ['contract', 'bid_budget', 'cost_to_date', 'projected_final_cost', 'variance',
                 'projected_profit', 'projected_margin_pct', 'gp_earned_to_date', 'percent_complete'];
  assert('  and is not even told the money fields exist',
    !salesFields.some(f => MONEY.includes(f.split(' ')[0])) && salesFields.includes('client') && salesFields.includes('location'),
    salesFields.join(', '));
  // The owner's call of 2026-12-21: a job's people and terms are the card's,
  // level 1 up only. Sales keeps the job's identity (client, place, dates).
  const CARD = ['gc', 'pm', 'superintendent', 'estimator', 'contract_type', 'prevailing_wage'];
  assert('  nor told a job\'s people and terms exist (GC, PM, superintendent, estimator, contract type, prevailing wage)',
    !salesFields.some(f => CARD.includes(f.split(' ')[0])), salesFields.join(', '));

  const basicDaily = data.catalogFor(BASIC).find(d => d.key === 'daily_entries');
  assert('a level 2 login is told daily entries exist, without the pay rate or any cost field',
    basicDaily && !basicDaily.fields.some(f => /^(rate|labor_cost|equip_cost|material_cost|total_cost)\b/.test(f)),
    basicDaily && basicDaily.fields.join(', '));
  // The owner's call of 2026-12-21: who worked and as what are Daily
  // Tracking's and Daily Entry's, which level 1 and 2 open.
  assert('  and is told who worked each entry and as what (employee, job class)',
    basicDaily && ['employee', 'job_class'].every(k => basicDaily.fields.some(f => f.split(' ')[0] === k)),
    basicDaily && basicDaily.fields.join(', '));

  assert('a login with no job division is offered no job dataset',
    !data.catalogFor(NONE).some(d => ['jobs', 'bid_lines', 'daily_entries'].includes(d.key)),
    data.catalogFor(NONE).map(d => d.key).join(', '));
}

// ── 2. Levels, per division ───────────────────────────────────────────────
console.log('\n══════════ levels, per division ══════════');
{
  assert('level 3 is the full level', engine.tierIn(MIXED, 'turf') === 'full');
  assert('level 2 is the basic level', engine.tierIn(MIXED, 'paving') === 'basic');
  assert('sales is the sales level', engine.tierIn(MIXED, 'kiewit') === 'sales');
  assert('no role is no level at all', engine.tierIn(MIXED, 'mansio') === null);
  assert('a platform admin is full everywhere', engine.tierIn(ADMIN, 'mansio') === 'full');

  // Totalling labor cost touches a level-3 field. Turf qualifies; Paving is
  // read at level 2 and is left out, BY NAME, with the reason. Pinetree is
  // HELD, at the sales level, below the dataset's floor: it is left out too
  // and named with its own reason — the user holds it, so it is theirs to be
  // told about. Mansio, which they do not hold, is never named.
  const r = await q(MIXED, { dataset: 'daily_entries', group_by: ['employee'], metrics: [{ fn: 'sum', field: 'labor_cost' }] });
  const d = r.digest;
  assert('a pay-level grouping runs over the divisions held at pay level', d && d.divisions.join() === 'Turf Management', JSON.stringify(d && d.divisions));
  const exPaving = d && d.excludedDivisions.find(e => e.division === 'Paving');
  assert('  and names the division it left out, with the reason',
    // Named by the field's label, as the page names it (never its id).
    exPaving && /\bLabor cost needs\b/.test(exPaving.reason) && /level 3/.test(exPaving.reason),
    JSON.stringify(d && d.excludedDivisions));
  // REGRESSION (levels-engine-jobs-planning-1). A division held below the
  // dataset's floor once vanished from excludedDivisions, so a total read as
  // covering everything the user holds.
  const exPine = d && d.excludedDivisions.find(e => e.division === 'Kiewit Pinetree');
  assert('  and names the division it holds below the dataset\'s floor, with the level it holds',
    d && d.excludedDivisions.length === 2 && exPine
      && exPine.reason === 'Daily entries needs level 1 or above in this division; this login holds the sales level',
    JSON.stringify(d && d.excludedDivisions));
  assert('  never mentioning a division the login does not hold',
    !JSON.stringify(d).includes('Mansio') && !JSON.stringify(d).includes('mansio'));
  assert('  and no Paving name reached the rows', d && !d.rows.some(x => x.employee === 'Ray'), JSON.stringify(d && d.rows));
  assert('  the read itself never asked for the left-out division',
    statements.every(s => !/daily_tracking/.test(s.text) || !s.values[1].includes('paving')),
    JSON.stringify(statements.map(s => s.values[1])));

  // Who worked and for how long, grouped by person, is level 1 and 2's as
  // much as level 3's (the owner's call of 2026-12-21): the same mixed login
  // now covers Turf AND Paving, and no rate or cost comes with it.
  const who = await q(MIXED, { dataset: 'daily_entries', group_by: ['employee', 'job_class'], metrics: [{ fn: 'sum', field: 'labor_hours' }] });
  const wd = who.digest;
  assert('who worked and their hours, grouped by person, runs over every division held at level 1 and up',
    wd && wd.divisions.join() === 'Turf Management,Paving', JSON.stringify(wd && wd.divisions) + ' ' + JSON.stringify(wd && wd.excludedDivisions));
  const ray = wd && wd.rows.find(x => x.employee === 'Ray');
  assert('  with the level-2 division\'s people and hours in it', ray && ray.sum_labor_hours === 50, JSON.stringify(wd && wd.rows));
  assert('  and no rate or cost anywhere in it',
    wd && !/rate|cost|1500|2500/.test(JSON.stringify({ columns: wd.columns, rows: wd.rows, totals: wd.totals })), JSON.stringify(wd && wd.rows));

  // The same field in a filter, a sort and a list is the same field.
  const byWho = await q(BASIC, { dataset: 'daily_entries', filters: [{ field: 'employee', op: 'eq', value: 'Ray' }], columns: ['date', 'employee', 'job_class', 'labor_hours'] });
  assert('a level 2 login filtering on who worked is answered, with names and hours only',
    byWho.digest && byWho.digest.rows.length === 2 && byWho.digest.rows.every(x => x.employee === 'Ray' && x.labor_hours > 0)
      && !JSON.stringify(byWho.digest.rows).includes('1500'), JSON.stringify(byWho).slice(0, 300));
  const byFilter = await q(BASIC, { dataset: 'daily_entries', filters: [{ field: 'rate', op: 'gt', value: 0 }] });
  assert('a level 2 login filtering on a pay rate is refused, not answered with blanks',
    byFilter.error && /access level/.test(byFilter.error), JSON.stringify(byFilter).slice(0, 200));
  const bySort = await q(BASIC, { dataset: 'daily_entries', columns: ['date', 'quantity'], sort: { by: 'rate', dir: 'desc' } });
  assert('  sorting on a pay rate is refused the same way', bySort.error && /access level/.test(bySort.error));
  const byCol = await q(BASIC, { dataset: 'daily_entries', columns: ['date', 'total_cost'] });
  assert('  asking for the cost column is refused the same way', byCol.error && /access level/.test(byCol.error));
  const byRatio = await q(BASIC, { dataset: 'daily_entries', group_by: ['cost_code'], metrics: [{ fn: 'ratio', field: 'quantity', per: 'labor_cost' }] });
  assert('  hiding a pay field in a ratio\'s divisor is refused the same way', byRatio.error && /access level/.test(byRatio.error));
  for (const r2 of [byFilter, bySort, byCol, byRatio]) {
    if (JSON.stringify(r2).includes('Ray') || JSON.stringify(r2).includes('1500')) {
      assert('  and no refused figure is in any refusal', false, JSON.stringify(r2));
    }
  }

  // The default list, with no columns named, shows only what the caller may
  // see in EVERY division — so leaving columns out never costs a division.
  const plain = await q(MIXED, { dataset: 'daily_entries' });
  const cols = plain.digest.columns.map(c => c.key);
  assert('a plain list with no columns named leaves out the cost column for a mixed login',
    !cols.includes('total_cost') && !cols.includes('rate'), cols.join(', '));
  assert('  and keeps who worked, which both levels see',
    cols.includes('employee'), cols.join(', '));
  assert('  and so keeps every division they hold at the dataset\'s floor',
    plain.digest.divisions.join() === 'Turf Management,Paving'
      && plain.digest.excludedDivisions.length === 1 && plain.digest.excludedDivisions[0].division === 'Kiewit Pinetree',
    JSON.stringify(plain.digest.divisions) + ' ' + JSON.stringify(plain.digest.excludedDivisions));
  assert('  and every row carries only the columns shown',
    plain.digest.rows.every(r => Object.keys(r).every(k => cols.includes(k))));

  // Sales: names, never money.
  const salesList = await q(SALES, { dataset: 'jobs' });
  const sk = salesList.digest.columns.map(c => c.key);
  assert('a sales login\'s job list carries no money column',
    !sk.some(k => /contract|cost|profit|variance|percent/.test(k)), sk.join(', '));
  assert('  and the financials were never even computed for it', finAsked.length === 0, JSON.stringify(finAsked));
  const salesMoney = await q(SALES, { dataset: 'jobs', columns: ['job', 'contract'] });
  assert('  asking a sales login\'s list for the contract is refused', salesMoney.error && /access level/.test(salesMoney.error));
  const salesGroup = await q(SALES, { dataset: 'jobs', group_by: ['division'], metrics: [{ fn: 'sum', field: 'projected_profit' }] });
  assert('  and so is totalling profit', salesGroup.error && /access level/.test(salesGroup.error));
  const salesBid = await q(SALES, { dataset: 'bid_lines' });
  assert('  and bid lines are not available to it at all', salesBid.error && /not available/.test(salesBid.error));

  const none = await q(NONE, { dataset: 'daily_entries' });
  assert('a login with no job division gets a refusal that names no division',
    none.error && !/turf|paving|pinetree|mansio/i.test(none.error), none.error);
}

// ── 3. Nothing the model writes reaches SQL ───────────────────────────────
console.log('\n══════════ nothing the model writes reaches SQL ══════════');
{
  // A baseline: the statements an ordinary query on each dataset makes (the
  // job list reads each job's Construction Schedule as well).
  const baseline = new Set();
  for (const plainQ of [
    { dataset: 'daily_entries', group_by: ['cost_code'], metrics: [{ fn: 'sum', field: 'quantity' }] },
    { dataset: 'jobs' }, { dataset: 'bid_lines' },
    // A job name that matches nothing also reads the archived jobs' names
    // (to answer "that job is archived"), in statements of its own fixed text.
    { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Nothing Like Any Job' }] },
  ]) {
    await q(ADMIN, plainQ);
    statements.forEach(s => baseline.add(s.strings.join('\u0000')));
  }

  const attempts = [
    { dataset: 'daily_entries', filters: [{ field: 'employee', op: 'eq', value: HOSTILE }] },
    { dataset: 'daily_entries', filters: [{ field: 'cost_code', op: 'in', value: [HOSTILE, 'x'] }] },
    { dataset: 'daily_entries', filters: [{ field: 'job', op: 'contains', value: HOSTILE }], group_by: ['job'] },
    { dataset: 'daily_entries', group_by: ['cost_code'], metrics: [{ fn: 'sum', field: 'quantity' }], sort: { by: 'sum_quantity', dir: HOSTILE } },
    { dataset: 'jobs', filters: [{ field: 'pm', op: 'starts_with', value: HOSTILE }] },
    { dataset: 'bid_lines', filters: [{ field: 'description', op: 'ne', value: HOSTILE }] },
  ];
  let allFixed = true, leaked = [];
  for (const a of attempts) {
    await q(ADMIN, a);
    for (const s of statements) {
      if (!baseline.has(s.strings.join('\u0000'))) allFixed = false;
      if (JSON.stringify(s.values).includes('DROP TABLE')) leaked.push(s.text.slice(0, 60));
    }
  }
  assert('a filter written by the model changes no statement\'s text', allFixed);
  assert('  and none of its values is bound into any statement', leaked.length === 0, leaked.join(' | '));

  const badField = await q(ADMIN, { dataset: 'daily_entries', group_by: [`cost_code; ${HOSTILE}`] });
  assert('an unknown field name is refused, naming the fields that do exist',
    badField.error && /is not a field of daily_entries/.test(badField.error) && /cost_code/.test(badField.error), badField.error);
  assert('  before anything is read', statements.length === 0, statements.map(s => s.text).join(' | '));

  const badDate = await q(ADMIN, { dataset: 'daily_entries', date_from: `2026-01-01'; ${HOSTILE}` });
  assert('a date that is not a date is refused before anything is read',
    badDate.error && /YYYY-MM-DD/.test(badDate.error) && statements.length === 0, badDate.error);

  const badDs = await q(ADMIN, { dataset: 'users' });
  assert('a dataset that is not in the catalogue does not exist', badDs.error && /no dataset called "users"/.test(badDs.error));
  const badOp = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'job', op: 'regex', value: '.*' }] });
  assert('an operator that is not on the list is refused', badOp.error && /is not a filter/.test(badOp.error));
  const badFn = await q(ADMIN, { dataset: 'jobs', metrics: [{ fn: 'stddev', field: 'contract' }] });
  assert('a metric that is not on the list is refused', badFn.error && /is not a metric/.test(badFn.error));

  // The window that DOES reach SQL is the validated one.
  await q(ADMIN, { dataset: 'daily_entries', date_from: '2026-12-02', date_to: '2026-12-10' });
  const st = statements.find(s => /daily_tracking/.test(s.text));
  assert('the date window is bound as values, after validation',
    st && st.values.includes('2026-12-02') && st.values.includes('2026-12-10'), JSON.stringify(st && st.values));
}

// ── 4. The company, on every statement ────────────────────────────────────
console.log('\n══════════ the company, on every statement ══════════');
{
  await q(ADMIN, { dataset: 'daily_entries', group_by: ['division'] });
  const daily = statements.filter(s => /daily_tracking/.test(s.text));
  assert('the daily read is scoped to the company in its WHERE',
    daily.length === 1 && /WHERE company_code = \?/.test(daily[0].text) && daily[0].values[0] === COMPANY,
    daily[0] && daily[0].text);
  assert('  and to the divisions and jobs this caller may read, bound as lists',
    Array.isArray(daily[0].values[1]) && Array.isArray(daily[0].values[2])
      && /division = ANY\(\?\)/.test(daily[0].text) && /project_id = ANY\(\?\)/.test(daily[0].text));
  assert('  and stops at its ceiling', daily[0].values[daily[0].values.length - 1] === jobsMod.DAILY_ROW_CAP + 1);
  assert('every job list was read for this company', readsAsked.length > 0 && readsAsked.every(r => r.co === COMPANY), JSON.stringify(readsAsked));

  // Another company's login reads its own company — the code comes from the
  // caller's account, not from anything in the query.
  const other = authzOf({ turf: 'level3' }, { companyCode: 'ZZ' });
  await q(other, { dataset: 'daily_entries', companyCode: COMPANY, company_code: COMPANY });
  assert('a company named in the query is ignored; the caller\'s own is used',
    readsAsked.every(r => r.co === 'ZZ'), JSON.stringify(readsAsked));
}

// ── 5. Unknown is not zero ────────────────────────────────────────────────
console.log('\n══════════ unknown is not zero ══════════');
{
  // Striping-style entries: hours, no quantity.
  const r = await q(ADMIN, { dataset: 'daily_entries', filters: [{ field: 'field_type', op: 'eq', value: 'equipment' }],
    group_by: ['equipment'], metrics: [{ fn: 'sum', field: 'quantity' }, { fn: 'ratio', field: 'quantity', per: 'site_hours' }, { fn: 'sum', field: 'equip_hours' }] });
  const row = r.digest.rows[0];
  assert('a total of nothing but blanks is null, not 0', row.sum_quantity === null, JSON.stringify(row));
  assert('  a rate with nothing to divide by is null, not 0 or infinite', row.quantity_per_site_hours === null, JSON.stringify(row));
  assert('  while the figure that WAS recorded is there', row.sum_equip_hours === 6);

  // A filter on a value asks something of it; a blank answers nothing.
  const lt = await q(ADMIN, { dataset: 'daily_entries', filters: [{ field: 'quantity', op: 'lt', value: 500 }], columns: ['date', 'quantity'] });
  assert('"quantity under 500" does not sweep in the entries with no quantity',
    lt.digest.rows.every(x => x.quantity != null), JSON.stringify(lt.digest.rows));

  // One division unreadable: named, and the figures are the others'.
  const part = await q(ADMIN, { dataset: 'jobs', group_by: ['division'], metrics: [{ fn: 'count' }] }, { readThrows: ['paving'] });
  assert('a division whose job list could not be read is named as unreadable',
    part.digest && part.digest.unreadable.includes('Paving'), JSON.stringify(part.digest && part.digest.unreadable));
  assert('  and not shown as a division with no jobs',
    !part.digest.rows.some(x => x.division === 'paving'), JSON.stringify(part.digest.rows));

  const finFail = await q(ADMIN, { dataset: 'jobs', columns: ['job', 'contract'] }, { finThrows: ['turf'] });
  assert('a division whose figures could not be built is unreadable, not a list of blank figures',
    finFail.digest.unreadable.includes('Turf Management') && !finFail.digest.rows.some(x => x.job === 'Field House'),
    JSON.stringify(finFail.digest));

  const allFail = await q(BASIC, { dataset: 'jobs' }, { readThrows: ['paving'] });
  assert('when nothing could be read, the answer is an error that says so, never an empty table',
    allFail.error && /could not be read/.test(allFail.error) && /never as zero/.test(allFail.error), JSON.stringify(allFail));

  const thrown = await q(ADMIN, { dataset: 'daily_entries' }, { sql: { dailyThrows: true } });
  assert('a read that fails outright is an error, not an empty result',
    thrown.error && /could not be read just now/.test(thrown.error), JSON.stringify(thrown));

  // A job with no contract: profit and margin unknown, not zero, not a loss.
  const nc = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'No Contract Yet' }],
    columns: ['job', 'contract', 'projected_profit', 'projected_margin_pct'] });
  const ncRow = nc.digest.rows[0] || {};
  assert('a job with no contract has no contract, profit or margin — null, not 0',
    ncRow.contract === null && ncRow.projected_profit === null && ncRow.projected_margin_pct === null, JSON.stringify(ncRow));

  // An unpriced bid line: no budget, rather than a free one.
  const bl = await q(ADMIN, { dataset: 'bid_lines', filters: [{ field: 'job', op: 'eq', value: 'Field House' }],
    columns: ['cost_code', 'quantity', 'unit_cost', 'budget'] });
  const unpriced = bl.digest.rows.find(x => x.cost_code === '200');
  assert('REGRESSION: a bid line with no unit cost has an unknown budget, not $0',
    unpriced && unpriced.unit_cost === null && unpriced.budget === null && unpriced.quantity === 50, JSON.stringify(unpriced));
  const blSum = await q(ADMIN, { dataset: 'bid_lines', filters: [{ field: 'job', op: 'eq', value: 'Field House' }],
    metrics: [{ fn: 'sum', field: 'budget' }] });
  assert('  and the job\'s budget total is still the page\'s: the priced lines\' sum',
    blSum.digest.rows[0].sum_budget === 2500, JSON.stringify(blSum.digest.rows));

  // A load that hit its ceiling says its totals are a floor.
  const many = Array.from({ length: jobsMod.DAILY_ROW_CAP + 1 }, (_, i) =>
    dailyRow({ date: '2026-11-01', quantity: 1, labor_hours: 1, employee: 'E' + (i % 3) }));
  const capped = await q(ADMIN, { dataset: 'daily_entries', metrics: [{ fn: 'sum', field: 'quantity' }] }, { sql: { dailyRows: many } });
  assert('a read that hit its ceiling says so', capped.digest.loadCapped === true);
  assert('  and its total covers only the rows kept, never the extra one',
    capped.digest.totals.sum_quantity === jobsMod.DAILY_ROW_CAP, JSON.stringify(capped.digest.totals));
}

// ── 6. The arithmetic ─────────────────────────────────────────────────────
console.log('\n══════════ the arithmetic ══════════');
{
  // Production rate by job and cost code — the question this was built for.
  const r = await q(ADMIN, { dataset: 'daily_entries', group_by: ['job', 'cost_code'],
    metrics: [{ fn: 'sum', field: 'quantity' }, { fn: 'sum', field: 'labor_hours' },
              { fn: 'ratio', field: 'quantity', per: 'site_hours' }, { fn: 'per_day', field: 'quantity' }],
    sort: { by: 'job', dir: 'asc' } });
  const fh = r.digest.rows.find(x => x.job === 'Field House');
  const r9 = r.digest.rows.find(x => x.job === 'Route 9');
  assert('units put in place are summed per job and cost code', fh.sum_quantity === 300 && r9.sum_quantity === 1500, JSON.stringify(r.digest.rows));
  // No hauling rows here, so site hours are the labor hours (section 8 has the hauling case).
  assert('  units per man-hour is total quantity over total site hours', near(fh.quantity_per_site_hours, 10) && near(r9.quantity_per_site_hours, 30));
  // Field House worked 3 days (the equipment entry shares the 3rd), Route 9 two.
  assert('  units per day is total quantity over the days with entries', near(fh.quantity_per_day, 100) && near(r9.quantity_per_day, 750),
    JSON.stringify([fh.quantity_per_day, r9.quantity_per_day]));
  assert('  sorted as asked', r.digest.rows[0].job === 'Field House');
  assert('  and the totals row is a ratio of totals, not an average of rates',
    near(r.digest.totals.quantity_per_site_hours, 1800 / 80), JSON.stringify(r.digest.totals));

  // REGRESSION: two metrics on one field used to add the field in twice.
  const both = await q(ADMIN, { dataset: 'daily_entries', group_by: ['job'],
    metrics: [{ fn: 'sum', field: 'labor_hours' }, { fn: 'avg', field: 'labor_hours' }, { fn: 'max', field: 'labor_hours' }] });
  const fh2 = both.digest.rows.find(x => x.job === 'Field House');
  assert('REGRESSION: a sum and an average of the same field do not count it twice',
    fh2.sum_labor_hours === 30 && near(fh2.avg_labor_hours, 10) && fh2.max_labor_hours === 12, JSON.stringify(fh2));

  // REGRESSION: a division named by its label used to match nothing — rows
  // carry the key, and "Turf Management" is not "turf".
  const byLabel = await q(ADMIN, { dataset: 'daily_entries', filters: [{ field: 'division', op: 'eq', value: 'Turf Management' }],
    metrics: [{ fn: 'sum', field: 'quantity' }] });
  assert('REGRESSION: a division filtered by its name ("Turf Management") finds its rows',
    byLabel.digest && byLabel.digest.totals.sum_quantity === 300, JSON.stringify(byLabel));
  assert('  and reads only that division', byLabel.digest && byLabel.digest.divisions.join() === 'Turf Management');
  const byLabel2 = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'division', op: 'in', value: ['Kiewit Pinetree', 'mansio'] }],
    columns: ['division', 'job'] });
  assert('  by full name or key, in a list', byLabel2.digest.rows.map(x => x.job).sort().join() === 'Mansio Lot,Pinetree Yard',
    JSON.stringify(byLabel2.digest.rows));

  // REGRESSION: sorting a date grouping by the field's own name.
  const weekly = await q(ADMIN, { dataset: 'daily_entries', group_by: ['date:week'],
    metrics: [{ fn: 'sum', field: 'quantity' }], sort: { by: 'date', dir: 'asc' } });
  assert('REGRESSION: a weekly grouping sorts by "date" as asked',
    weekly.digest && weekly.digest.rows.map(x => x.date_week).join() === '2026-11-30,2026-12-07',
    JSON.stringify(weekly));
  // 2026-12-13 is a Sunday: it belongs to the week that began Monday the 7th.
  assert('  a week starts on Monday, and a Sunday belongs to the week before it',
    engine.bucketDate('2026-12-13', 'week') === '2026-12-07' && engine.bucketDate('2026-12-14', 'week') === '2026-12-14');
  assert('  months and quarters bucket by the calendar',
    engine.bucketDate('2026-12-13', 'month') === '2026-12' && engine.bucketDate('2026-12-13', 'quarter') === '2026-Q4');

  // Job money as the page has it.
  const j = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Route 9' }],
    columns: ['contract', 'bid_budget', 'cost_to_date', 'projected_final_cost', 'variance', 'projected_profit', 'projected_margin_pct'] });
  const jr = j.digest.rows[0];
  assert('a job\'s profit is contract minus projected final cost', jr.projected_profit === 235000, JSON.stringify(jr));
  assert('  its margin is that over the contract, in percent', near(jr.projected_margin_pct, 94), JSON.stringify(jr));
  assert('  and its variance is bid budget minus cost to date', jr.variance === 14000);

  // Change orders are in a bid line's quantity, as the page reads it.
  const co = await q(ADMIN, { dataset: 'bid_lines', filters: [{ field: 'job', op: 'eq', value: 'Route 9' }],
    columns: ['original_quantity', 'change_order_quantity', 'quantity', 'budget'] });
  assert('a bid line\'s quantity includes its change orders, and so does its budget',
    co.digest.rows[0].quantity === 5500 && co.digest.rows[0].budget === 16500, JSON.stringify(co.digest.rows));

  // Grouped totals cover everything matched, not just the rows shown.
  const top1 = await q(ADMIN, { dataset: 'daily_entries', group_by: ['job'], metrics: [{ fn: 'sum', field: 'quantity' }], limit: 1 });
  assert('a grouped result cut to one row says so', top1.digest.truncated && top1.digest.groupCount === 2 && top1.digest.shown === 1);
  assert('  and its totals still cover both groups', top1.digest.totals.sum_quantity === 1800);

  // count_distinct and min/max of a date.
  const span = await q(ADMIN, { dataset: 'daily_entries', group_by: ['division'],
    metrics: [{ fn: 'count_distinct', field: 'employee' }, { fn: 'min', field: 'date' }, { fn: 'max', field: 'date' }] });
  const t = span.digest.rows.find(x => x.division === 'turf');
  assert('distinct people and the first and last day are counted per group',
    t.count_distinct_employee === 2 && t.min_date === '2026-12-01' && t.max_date === '2026-12-03', JSON.stringify(t));

  // Limits are limits.
  const many = await q(ADMIN, { dataset: 'jobs', limit: 100000 });
  assert('a list is never longer than its ceiling', many.digest && many.digest.query.limit === engine.MAX_RAW_ROWS);
  const tooMany = await q(ADMIN, { dataset: 'jobs', filters: Array.from({ length: 13 }, () => ({ field: 'job', op: 'not_empty' })) });
  assert('  and a query cannot carry unbounded filters', tooMany.error && /At most 12 filters/.test(tooMany.error));
}

// ── 7. The tool, as the model is offered it ───────────────────────────────
console.log('\n══════════ the tool ══════════');
{
  // The widget says it can draw the query table (lane B's `renders`); an
  // older copy that cannot is not offered the tool at all.
  const R = { renders: ['query'] };
  const withAuthz = tools_.toolsFor(['turf', 'paving'], 'turf', MIXED, R).map(t => t.name);
  assert('query_data is offered to a login that can read a dataset', withAuthz.includes('query_data'), withAuthz.join(', '));
  const noAuthz = tools_.toolsFor(['turf', 'paving'], 'turf', undefined, R).map(t => t.name);
  assert('  and never without the caller\'s levels to build it from', !noAuthz.includes('query_data'));
  const qd = tools_.toolsFor(['turf', 'paving'], 'turf', SALES, R).find(t => t.name === 'query_data');
  const dsEnum = qd && qd.input_schema && qd.input_schema.properties.dataset.enum;
  assert('  whose dataset list is exactly what this login can read',
    Array.isArray(dsEnum) && dsEnum.join() === data.catalogFor(SALES).map(d => d.key).join()
      && !dsEnum.includes('bid_lines') && !dsEnum.includes('daily_entries'), JSON.stringify(dsEnum));

  statements = [];
  const viaTool = await tools_.runTool(ctx(BASIC), 'query_data', { dataset: 'daily_entries', columns: ['rate'] });
  assert('the tool re-checks the level itself — the enum is not the check',
    viaTool.error && /access level/.test(viaTool.error), JSON.stringify(viaTool));
}
{
  // REGRESSION. The tool schema is prompt text the model can quote back, so a
  // division a login does not hold is never named in it — the rule the
  // division tools already keep. Dataset descriptions once listed "(Turf,
  // Paving, Kiewit Pinetree, Kiewit Mansio)" and "the Turf and Paving CRMs"
  // to everyone, and a key read "job_trucking" beside the Trucking division.
  //
  // REGRESSION (levels-engine-jobs-planning-3). The same holds for what a
  // query sends back: scheduler_assignments once described the board as
  // "turf, paving, Kiewit, dust, EES … trucking" to a scheduler-only login,
  // and the CRM limits named Turf to a Paving sales login. So every login
  // below — each job division, the other divisions with datasets, and the
  // Scheduler, at every level — is checked against the schema it is offered
  // AND the about/limits/everything-but-the-rows of a real query on every
  // dataset it can read.
  //
  // REGRESSION (VA-6). This scan was once case-sensitive and partial
  // (/\bTurf\b/, /Dust Control/, a lower-case-only /\btrucking\b/, nothing
  // for the Scheduler, Executive or EES): "turf, paving, dust, EES … the
  // Trucking hauls" put back into a description passed it, and so did "the
  // Executive division" in the equipment limits, "the Scheduler" in
  // driver_reports and "the Trucking DIVISION's haul log" in job_trucks. Now
  // every name is matched as a word in any case. The only phrases let
  // through are named here, each because it is not a division: a job's own
  // "Trucking tab", the CRM's "turf product" (the grass, a field of the
  // record), and EES, which is Dust Control's own billing.
  const NAMES = {
    turf: /\bturf\b/i, paving: /\bpaving\b/i, kiewit: /\bpinetree\b|\bkiewit\b(?!\s+mansio)/i, mansio: /\bmansio\b/i,
    quarry: /\bquarr(?:y|ies)\b/i, dust: /\bdust\b/i, intercompany: /\bintercompany\b/i, trucking: /\btrucking\b/i,
    scheduler: /\bscheduler\b/i, executive: /\bexecutive\b/i, safety: /\bsafety\b/i, ees: /\bees\b/i,
  };
  const OWNER = { ees: 'dust' };
  const HARMLESS = [/\btrucking tabs?\b/gi, /\bturf product\b/gi];
  // Decision 9 (PR 7C): Trucking and Dust Control logins read the
  // intercompany list their pages read and send into, whose every entry
  // came from one of the two, and dust.html names Intercompany beside the
  // lines it sends there ("Auto-sends to Intercompany"). So those names, and
  // only those, are that dataset's own: its about line in the schema, and its
  // digest; and "Intercompany" in dust_billing's billed_through. Any other
  // division named there is still a leak.
  const OWN_NAMES = { intercompany_billing: new Set(['intercompany', 'trucking', 'dust', 'ees']), dust_billing: new Set(['intercompany']) };
  const OWN_SCHEMA_LINE = /- intercompany_billing:.*?(?=\\n|")/g;
  const R = { renders: ['query'] };
  const leaks = [];
  let schemas = 0, digests = 0, answered = 0;
  const answeredKeys = new Set();
  const scan = (d, level, where, raw) => {
    let text = HARMLESS.reduce((t, re) => t.replace(re, m => '·'.repeat(m.length)), raw);
    const own = OWN_NAMES[where] || new Set();
    if (where === 'schema' && ['trucking', 'dust'].includes(d)) {
      // The intercompany list's own line: checked for every other name below.
      const line = (raw.match(OWN_SCHEMA_LINE) || []).join(' ');
      text = text.replace(OWN_SCHEMA_LINE, m => '·'.repeat(m.length));
      if (line) scan(d, level, 'intercompany_billing', line);
    }
    for (const [other, re] of Object.entries(NAMES)) {
      if ((OWNER[other] || other) === d || own.has(other)) continue;
      const m = re.exec(text);
      if (m) leaks.push(`${d}/${level} ${where} → ${other}: …${raw.slice(Math.max(0, m.index - 50), m.index + 30)}…`);
    }
  };
  // The equipment readers call sql(text, params), which the stub above does
  // not answer; here every call answers with no rows, so those datasets come
  // back as digests (limits and all) to be scanned, not as a failed read.
  const scanSql = (s, ...v) => (Array.isArray(s) ? sql(s, ...v) : Promise.resolve([]));
  // Intercompany is left out on purpose: its one dataset is the bills other
  // divisions sent it, and every row says which division sent it, as its
  // page does.
  for (const d of ['turf', 'paving', 'kiewit', 'mansio', 'quarry', 'dust', 'trucking', 'scheduler', 'safety']) {
    for (const level of ['sales', 'level1', 'level2', 'level3', 'admin']) {
      const who = authzOf({ [d]: level }, { role: level });
      const qd = tools_.toolsFor([d], d, who, R).find(t => t.name === 'query_data');
      if (qd) { schemas++; scan(d, level, 'schema', JSON.stringify(qd)); }
      for (const entry of data.catalogFor(who)) {
        statements = []; sqlOpts = {};
        const r = await data.runQuery(Object.assign(ctx(who), { sql: scanSql }), { dataset: entry.key });
        // Everything the model is told but the rows themselves (whose values
        // are the records this login may read).
        const told = r.digest ? Object.assign({}, r.digest, { rows: undefined }) : r;
        digests++;
        if (r.digest) { answered++; answeredKeys.add(entry.key); }
        scan(d, level, entry.key, JSON.stringify(told));
      }
    }
  }
  assert('the query_data schema names no division the login does not hold', !leaks.some(l => / schema → /.test(l)),
    leaks.filter(l => / schema → /.test(l)).slice(0, 3).join(' | '));
  assert('  nor does any digest a real query returns — about, limits, refusals and all — for any division\'s login, the Scheduler\'s included',
    !leaks.length, `${leaks.length}: ` + leaks.slice(0, 4).join(' | '));
  assert('  (and the check looked: schemas and digests were actually read)', schemas >= 40 && digests >= 200,
    `${schemas} schemas, ${digests} digests`);
  const mustAnswer = ['equipment_register', 'equipment_utilization', 'equipment_hours', 'job_trucks', 'driver_reports', 'scheduler_assignments', 'crm_companies'];
  assert('  (and most were real digests with their limits, the equipment ones included, not refusals or failed reads)',
    answered >= 150 && mustAnswer.every(k => answeredKeys.has(k)),
    `${answered} answered; missing: ${mustAnswer.filter(k => !answeredKeys.has(k)).join(', ')}`);
  const sched = authzOf({ scheduler: 'level1' });
  assert('  a Scheduler-only login is offered the board, so its text was among them',
    data.catalogFor(sched).some(e => e.key === 'scheduler_assignments'), data.catalogFor(sched).map(e => e.key).join(', '));
}
{
  // REGRESSION. The engine once trusted every loader to read only the
  // divisions it was given. A loader that forgets to narrow now loses the
  // rows it should not have read, rather than answering with them.
  const careless = {
    key: 'careless', label: 'Careless', about: 'a loader that ignores its divisions',
    divisions: ['turf', 'paving'], minTier: 'basic', tabs: ['po'],
    fields: { division: { type: 'text' }, job: { type: 'text' }, amount: { type: 'money' } },
    async load() {
      return [
        { division: 'paving', job: 'Ours',   amount: 100 },
        { division: 'turf',   job: 'Theirs', amount: 900 },
        { division: null,     job: 'Nobody', amount: 50 },
      ];
    },
  };
  engine.checkDataset(careless);
  const reg = new Map([['careless', careless]]);
  const realError = console.error;
  console.error = () => {};
  let listed, summed;
  try {
    listed = await engine.runQuery(ctx(BASIC), reg, { dataset: 'careless' });
    summed = await engine.runQuery(ctx(BASIC), reg, { dataset: 'careless', metrics: [{ fn: 'sum', field: 'amount' }] });
  } finally { console.error = realError; }
  const jobsShown = listed.digest ? listed.digest.rows.map(r => r.job) : [];
  assert('a row from a division the caller does not hold never reaches an answer',
    jobsShown.join() === 'Ours', JSON.stringify(jobsShown));
  assert('  nor any total',
    summed.digest && summed.digest.totals && Object.values(summed.digest.totals)[0] === 100,
    JSON.stringify(summed.digest && summed.digest.totals));
}

// ── 8. Review fixes ───────────────────────────────────────────────────────
console.log('\n══════════ review fixes ══════════');
{
  // REGRESSION (levels-engine-jobs-planning-1). A division the login HOLDS,
  // but below a dataset's floor, is named in excludedDivisions with what it
  // needs and what they hold — and a filter that names it gets that reason,
  // not "none of the divisions that filter names are available".
  // Paving at level 2 reads bid lines; Turf, held at the sales level, is
  // below the dataset's level-1 floor.
  const TP = authzOf({ turf: 'sales', paving: 'level2' });
  for (const key of ['bid_lines', 'daily_entries']) {
    const label = data.registry.get(key).label;
    // Bid lines' schedule is open from level 1 (the Job Summary Report on the
    // Project Dashboard), so the reason names the dataset's level-1 floor.
    const floor = 'level 1 or above';
    const want = `${label} needs ${floor} in this division; this login holds the sales level`;
    const r = await q(TP, { dataset: key });
    const d = r.digest;
    assert(`${key}: a division held at the sales level is named as left out, with the level it holds`,
      d && d.divisions.join() === 'Paving' && d.excludedDivisions.length === 1
        && d.excludedDivisions[0].division === 'Turf Management' && d.excludedDivisions[0].reason === want,
      JSON.stringify(d ? d.excludedDivisions : r));
    assert(`${key}:   and no division the login does not hold is named`,
      !/Pinetree|Mansio|kiewit|mansio/.test(JSON.stringify(r)), JSON.stringify(r).slice(0, 200));
    const f = await q(TP, { dataset: key, filters: [{ field: 'division', op: 'eq', value: 'Turf Management' }] });
    assert(`${key}:   a filter naming it gets that reason, not "not available"`,
      f.error && f.error.includes(want) && !/None of the divisions/.test(f.error), JSON.stringify(f));
  }
  const PT = authzOf({ turf: 'level1', paving: 'sales' });
  const crmWant = 'CRM opportunities needs the sales level, level 3 or admin (the CRM tab is hidden at level 1 and level 2) in this division; this login holds level 1';
  const crm = await q(PT, { dataset: 'crm_opportunities' });
  assert('crm_opportunities: a division whose CRM tab is hidden at the login\'s level is named, with the level it holds',
    crm.digest && crm.digest.divisions.join() === 'Paving' && crm.digest.excludedDivisions.length === 1
      && crm.digest.excludedDivisions[0].division === 'Turf Management' && crm.digest.excludedDivisions[0].reason === crmWant,
    JSON.stringify(crm.digest ? crm.digest.excludedDivisions : crm));
  const crmF = await q(PT, { dataset: 'crm_opportunities', filters: [{ field: 'division', op: 'eq', value: 'turf' }] });
  assert('  and a filter naming it gets that reason', crmF.error && crmF.error.includes(crmWant) && !/None of the divisions/.test(crmF.error),
    JSON.stringify(crmF));
  const unheld = await q(authzOf({ kiewit: 'level1' }), { dataset: 'crm_opportunities' });
  assert('  while a login that holds neither CRM\'s division is refused without either being named',
    unheld.error && /not available/.test(unheld.error) && !/Turf|Paving/.test(unheld.error), JSON.stringify(unheld));
  const unheldF = await q(TP, { dataset: 'bid_lines', filters: [{ field: 'division', op: 'eq', value: 'mansio' }] });
  assert('  and a filter naming a division the login does not hold still names nothing',
    unheldF.error && /None of the divisions/.test(unheldF.error) && !/Mansio|Turf/.test(unheldF.error), JSON.stringify(unheldF));
}
{
  // REGRESSION (levels-engine-jobs-planning-5). What could not be read is
  // named — and a job's name in it is whatever a colleague typed: control
  // characters out, capped, in the digest AND in the error that says nothing
  // could be read.
  const longName = 'Job \u0007' + 'x'.repeat(380);
  const mk = rows => ({
    key: 'unread_t', label: 'Unread', about: 'x', divisions: ['turf', 'paving'], minTier: 'basic', tabs: 'any',
    fields: { division: { type: 'text' }, job: { type: 'text' } },
    async load() { return { rows, unreadable: [`turf — ${longName}`] }; },
  });
  const reg1 = new Map([['unread_t', mk([{ division: 'paving', job: 'Ok' }])]]);
  const part = await engine.runQuery(ctx(ADMIN), reg1, { dataset: 'unread_t' });
  const u = part.digest && part.digest.unreadable[0];
  assert('an unreadable entry is made safe and capped before the model sees it',
    typeof u === 'string' && u.length <= 120 && !/[\u0000-\u001f]/.test(u) && u.endsWith('…'), JSON.stringify(u));
  const reg2 = new Map([['unread_t', Object.assign(mk([]), { divisions: ['turf'] })]]);
  const all = await engine.runQuery(ctx(ADMIN), reg2, { dataset: 'unread_t' });
  assert('  and so is the error that says nothing could be read',
    all.error && !/\u0007/.test(all.error) && !all.error.includes('x'.repeat(200)), JSON.stringify(all).slice(0, 300));
}
{
  // REGRESSION (figures-correctness-1). A job's projection reads its
  // Construction Schedule as the Executive tiers do (report.js
  // buildTierDivision): a bid line whose sub code has every schedule task
  // Complete settles at its actual cost. The verifier's case: contract
  // 200,000; one line 10 × 10,000; 30,000 booked over 5 units; the sub code's
  // only task Complete. The page projects 30,000; without the schedule the
  // line projects 60,000.
  const proj = { id: 'c1', 'project-name': 'CS Field', 'job-number': 'C-1', status: 'In Progress', 'contract-value': 200000,
    bidItems: [{ cost_code: '100', sub_code: 'A', description: 'Sod', unit: 'U', quantity: 10, unit_cost: 10000 }] };
  const csBlob = { rows: [{ kind: 'task', code: '100', subcode: 'A', status: 'Complete', pct: 100 }] };
  let csFails = false;
  const asked = [];
  const csSql = (strings, ...values) => {
    const t = strings.join('?');
    if (/FROM daily_tracking/.test(t) && /GROUP BY project_id, cost_code, sub_code/.test(t)) {
      return Promise.resolve([{ project_id: 'c1', cost_code: '100', sub_code: 'A', actual: 30000, range_actual: 0, range_rows: 0, rqty: 5, equip_actual: 0 }]);
    }
    if (/FROM app_data WHERE key = ANY/.test(t)) {
      asked.push(values[0]);
      if (csFails) return Promise.reject(new Error('schedule store down'));
      return Promise.resolve(values[0].includes(`${COMPANY}:fct_conschedule_c1`) ? [{ key: `${COMPANY}:fct_conschedule_c1`, value: csBlob }] : []);
    }
    return Promise.resolve([]);
  };
  const saved = Object.assign({}, jobsMod._deps);
  jobsMod._deps.buildFinancials = realDeps.buildFinancials;
  jobsMod._deps.readCsComplete = realDeps.readCsComplete;
  jobsMod._deps.jobDivision = key => ({ key, name: key, read: async () => (key === 'turf' || key === 'kiewit' ? [Object.assign({}, proj)] : []) });
  const realError = console.error;
  let r, kiewitKeys, failed1, failed2;
  try {
    r = await data.runQuery({ sql: csSql, companyCode: COMPANY, authz: ADMIN }, { dataset: 'jobs',
      filters: [{ field: 'division', op: 'eq', value: 'turf' }], columns: ['job', 'projected_final_cost', 'projected_profit'] });
    asked.length = 0;
    await data.runQuery({ sql: csSql, companyCode: COMPANY, authz: ADMIN }, { dataset: 'jobs',
      filters: [{ field: 'division', op: 'eq', value: 'kiewit' }], columns: ['job'] });
    kiewitKeys = asked.slice();
    csFails = true;
    console.error = () => {};
    failed1 = await data.runQuery({ sql: csSql, companyCode: COMPANY, authz: ADMIN }, { dataset: 'jobs',
      filters: [{ field: 'division', op: 'eq', value: 'turf' }], columns: ['job', 'projected_final_cost'] });
    failed2 = await data.runQuery({ sql: csSql, companyCode: COMPANY, authz: ADMIN }, { dataset: 'jobs',
      filters: [{ field: 'division', op: 'in', value: ['turf', 'paving'] }], columns: ['division', 'job', 'projected_final_cost'] });
  } finally {
    console.error = realError;
    Object.assign(jobsMod._deps, saved);
  }
  const row = r.digest && r.digest.rows[0];
  assert('a line whose sub code\'s schedule tasks are all Complete projects at its actual cost, as the page does (30,000, not 60,000)',
    row && row.projected_final_cost === 30000 && row.projected_profit === 170000, JSON.stringify(r.digest ? r.digest.rows : r));
  assert('  each division\'s schedule is read under its own prefix',
    kiewitKeys.length === 1 && JSON.stringify(kiewitKeys[0]) === JSON.stringify([`${COMPANY}:fct_kiewit_conschedule_c1`]), JSON.stringify(kiewitKeys));
  assert('  a schedule that could not be read fails the division, never a projection without it',
    failed1.error && /could not be read/.test(failed1.error) && /Turf Management/.test(failed1.error), JSON.stringify(failed1));
  assert('  and beside a division that keeps no schedule, it is named unreadable while the other answers',
    failed2.digest && failed2.digest.unreadable.join() === 'Turf Management'
      && failed2.digest.divisions.includes('Paving') && !failed2.digest.rows.some(x => x.division === 'turf'),
    JSON.stringify(failed2.digest || failed2).slice(0, 300));
  assert('  and the limits say a line settles on its schedule',
    r.digest && r.digest.limits.some(l => /Construction Schedule task on its sub code is Complete/.test(l)));
}
{
  // REGRESSION (figures-correctness-4). A per-unit price is kept to four
  // decimals, compared at four, and its min/max/avg stay a price.
  const PRICED = [{ id: 'pr1', 'project-name': 'Priced', status: 'In Progress', bidItems: [
    { cost_code: '500', sub_code: 'S', description: 'Seed', unit: 'LB', quantity: 40000, unit_cost: 0.045 },
    { cost_code: '510', sub_code: 'T', description: 'Topsoil', unit: 'TON', quantity: 1000, unit_cost: 1.875 },
  ] }];
  const saved = jobsMod._deps.jobDivision;
  jobsMod._deps.jobDivision = key => ({ key, name: key, read: async () => (key === 'turf' ? JSON.parse(JSON.stringify(PRICED)) : []) });
  let list, grp, lt;
  try {
    list = await q(ADMIN, { dataset: 'bid_lines', filters: [{ field: 'job', op: 'eq', value: 'Priced' }], columns: ['cost_code', 'quantity', 'unit_cost', 'budget'] });
    grp = await q(ADMIN, { dataset: 'bid_lines', filters: [{ field: 'job', op: 'eq', value: 'Priced' }], group_by: ['job'],
      metrics: [{ fn: 'min', field: 'unit_cost' }, { fn: 'max', field: 'unit_cost' }, { fn: 'avg', field: 'unit_cost' }] });
    lt = await q(ADMIN, { dataset: 'bid_lines', filters: [{ field: 'unit_cost', op: 'lt', value: 0.05 }], columns: ['cost_code', 'unit_cost'] });
  } finally { jobsMod._deps.jobDivision = saved; }
  const by = c => list.digest.rows.find(x => x.cost_code === c) || {};
  assert('a unit cost of $0.045 and $1.875 comes back as it is, not $0.05 and $1.88',
    by('500').unit_cost === 0.045 && by('510').unit_cost === 1.875, JSON.stringify(list.digest && list.digest.rows));
  assert('  while the budget, a total, is unchanged', by('500').budget === 1800 && by('510').budget === 1875);
  assert('  and the column is typed price', list.digest.columns.find(c => c.key === 'unit_cost').type === 'price');
  const g = grp.digest.rows[0] || {};
  assert('  the lowest unit cost is $0.045, and min/max/avg of a price are typed price',
    g.min_unit_cost === 0.045 && g.max_unit_cost === 1.875 && near(g.avg_unit_cost, 0.96)
      && grp.digest.columns.filter(c => /unit_cost/.test(c.key)).every(c => c.type === 'price'), JSON.stringify(grp.digest));
  assert('  and a filter under $0.05 finds the $0.045 line', lt.digest.rows.map(x => x.cost_code).join() === '500', JSON.stringify(lt.digest.rows));
  assert('  a price is cleaned to four decimals', engine.cleanValue('price', '1.23456') === 1.2346 && engine.cleanValue('money', '1.23456') === 1.23);
}
{
  // REGRESSION (figures-correctness-3). A total that means nothing is refused
  // with the method that does — a refusal the model reads.
  const sumPct = await q(ADMIN, { dataset: 'jobs', metrics: [{ fn: 'sum', field: 'percent_complete' }] });
  assert('sum of percent_complete is refused, naming the ratio that is the group\'s %',
    sumPct.error && /refused/.test(sumPct.error) && /ratio cost_to_date per projected_final_cost/.test(sumPct.error), JSON.stringify(sumPct));
  const sumUnit = await q(ADMIN, { dataset: 'bid_lines', metrics: [{ fn: 'sum', field: 'unit_cost' }] });
  assert('  sum of a unit cost is refused, naming budget per quantity', sumUnit.error && /ratio budget per quantity/.test(sumUnit.error), JSON.stringify(sumUnit));
  const perDayPct = await q(ADMIN, { dataset: 'jobs', metrics: [{ fn: 'per_day', field: 'percent_complete' }] });
  assert('  so is per_day of it (a per-day total is a sum)', perDayPct.error && /refused/.test(perDayPct.error), JSON.stringify(perDayPct));
  const ratioOver = await q(ADMIN, { dataset: 'bid_lines', metrics: [{ fn: 'ratio', field: 'budget', per: 'unit_cost' }] });
  assert('  and so is dividing by a total of one', ratioOver.error && /refused/.test(ratioOver.error), JSON.stringify(ratioOver));
  const avgUnit = await q(ADMIN, { dataset: 'bid_lines', metrics: [{ fn: 'avg', field: 'unit_cost' }, { fn: 'min', field: 'unit_cost' }] });
  assert('  while avg (and min) of a unit cost is allowed', avgUnit.digest && avgUnit.digest.totals.avg_unit_cost != null, JSON.stringify(avgUnit).slice(0, 200));
  const okMargin = await q(ADMIN, { dataset: 'jobs', metrics: [{ fn: 'ratio', field: 'projected_profit', per: 'contract' }] });
  assert('  and the ratio the refusal names runs', okMargin.digest && okMargin.digest.totals.projected_profit_per_contract != null);
  const base = { key: 'nt', label: 'NT', about: 'x', load() {}, divisions: ['turf'], minTier: 'basic', tabs: ['cost'] };
  const refuses = fields => { try { engine.checkDataset(Object.assign({}, base, { fields: Object.assign({ division: { type: 'text' } }, fields) })); return false; } catch { return true; } };
  assert('a dataset cannot register a reading, a rate or a percent without saying which totals make sense',
    refuses({ odometer: { type: 'number' } }) && refuses({ unit_cost: { type: 'money' } }) && refuses({ haul_rate: { type: 'money' } })
      && refuses({ win_pct: { type: 'number' } }) && refuses({ price_each: { type: 'price', noSum: '' } }));
  assert('  nor a price without noSum', refuses({ each: { type: 'price' } }));
  assert('  and one that says so registers', !refuses({ odometer: { type: 'number', noSum: 'a reading', noAvg: 'a reading' },
    unit_cost: { type: 'price', noSum: 'a price' }, weighted_pct: { type: 'number', additive: 'made to add' } }));
  assert('  every price field registered says noSum', [...data.registry.values()].every(ds =>
    Object.values(ds.fields).every(f => f.type !== 'price' || f.noSum)));
}
{
  // Production rates (review 10). site_hours is the page's labor less its
  // hauling hours (tracker.html rowHaulHours / HAUL_FIELD_TYPE_RE), so units
  // per man-hour is quantity per site_hours; planned_rate is the bid's
  // Plan / Day (_bidPlanRateValue).
  const HAUL = [
    dailyRow({ date: '2026-12-01', sub_code: 'A', field_type: 'Labor', quantity: 100, labor_hours: 10 }),
    dailyRow({ date: '2026-12-01', sub_code: 'A', field_type: 'Haul — On Site', quantity: 0, labor_hours: 4 }),
    dailyRow({ date: '2026-12-02', sub_code: 'A', field_type: '  haul - To/From Site ', quantity: 0, labor_hours: 2 }),
    dailyRow({ date: '2026-12-02', sub_code: 'A', field_type: 'Haul Off', quantity: 30, labor_hours: 3 }),
    dailyRow({ date: '2026-12-02', sub_code: 'A', field_type: 'Material', quantity: 5, labor_hours: 0 }),
    dailyRow({ date: '2026-12-03', sub_code: 'H', field_type: 'Haul — To/From Site', quantity: 12, labor_hours: 6 }),
  ];
  const rows = await q(ADMIN, { dataset: 'daily_entries', columns: ['date', 'sub_code', 'field_type', 'labor_hours', 'site_hours'] }, { sql: { dailyRows: HAUL } });
  const site = (rows.digest ? rows.digest.rows : []).map(x => x.site_hours);
  assert('a hauling row (field type "Haul — …", any dash, any case, trimmed) has no site hours; any other row\'s are its labor hours',
    rows.digest && rows.digest.rows.length === 6
      && JSON.stringify(rows.digest.rows.map(x => [x.field_type, x.site_hours]).sort()) === JSON.stringify([
        ['haul - To/From Site', null], ['Haul Off', 3], ['Haul — On Site', null], ['Haul — To/From Site', null], ['Labor', 10], ['Material', null],
      ].sort()), JSON.stringify(rows.digest ? rows.digest.rows : rows));
  const g = await q(ADMIN, { dataset: 'daily_entries', group_by: ['sub_code'],
    metrics: [{ fn: 'sum', field: 'quantity' }, { fn: 'sum', field: 'labor_hours' }, { fn: 'sum', field: 'site_hours' },
              { fn: 'ratio', field: 'quantity', per: 'site_hours' }] },
    { sql: { dailyRows: HAUL } });
  const a = g.digest.rows.find(x => x.sub_code === 'A') || {};
  const h = g.digest.rows.find(x => x.sub_code === 'H') || {};
  // The page: rqty 135 (every row's quantity), labor 19, haul 6, site 13 → 135 / 13.
  assert('  summed, site hours are the page\'s labor − haul hours (19 − 6 = 13)', a.sum_labor_hours === 19 && a.sum_site_hours === 13, JSON.stringify(a));
  assert('  and quantity per site_hours is the page\'s units per man-hour (135 / 13)',
    near(a.quantity_per_site_hours, 135 / 13), JSON.stringify(a));
  // REGRESSION (VA-1). The prompt once taught "units per man-hour is
  // quantity over labor_hours", and the engine ran it: 135 / 19 = 7.1, with
  // the drivers' hauling hours in, where Cost Tracking shows 135 / 13 = 10.4.
  // The engine now refuses that pairing (either way up) and names the one the
  // page uses, whatever the prompt says.
  const perLabor = await q(ADMIN, { dataset: 'daily_entries', group_by: ['sub_code'],
    metrics: [{ fn: 'ratio', field: 'quantity', per: 'labor_hours' }] }, { sql: { dailyRows: HAUL } });
  assert('  a ratio of quantity per labor_hours is refused, naming quantity per site_hours — never run as a rate no page shows',
    !perLabor.digest && perLabor.error && /refused/.test(perLabor.error) && /ratio quantity per site_hours/.test(perLabor.error)
      && /hauling/.test(perLabor.error), JSON.stringify(perLabor).slice(0, 300));
  const laborPer = await q(ADMIN, { dataset: 'daily_entries',
    metrics: [{ fn: 'ratio', field: 'labor_hours', per: 'quantity' }] }, { sql: { dailyRows: HAUL } });
  assert('  and so is labor_hours per quantity, naming site_hours per quantity',
    !laborPer.digest && laborPer.error && /refused/.test(laborPer.error) && /ratio site_hours per quantity/.test(laborPer.error),
    JSON.stringify(laborPer).slice(0, 300));
  const wage = await q(ADMIN, { dataset: 'daily_entries', metrics: [{ fn: 'ratio', field: 'labor_cost', per: 'labor_hours' }] }, { sql: { dailyRows: HAUL } });
  assert('  while other ratios over labor_hours (labor_cost per labor_hours, the weighted rate) still run',
    wage.digest && 'labor_cost_per_labor_hours' in wage.digest.totals, JSON.stringify(wage).slice(0, 300));
  // REGRESSION (VA-4). A correction row (negative labor) can leave a group's
  // site hours below zero: +8 and −10 on the work, 3 on a haul row. The page
  // has labor 1, haul 3, site max(0, 1 − 3) = 0 and shows no rate (—). The
  // engine once divided anyway: 100 / −2 = −50 units per man-hour.
  const NEG = [
    dailyRow({ date: '2026-12-01', sub_code: 'N', field_type: 'Labor', quantity: 100, labor_hours: 8 }),
    dailyRow({ date: '2026-12-02', sub_code: 'N', field_type: 'Labor', quantity: 0, labor_hours: -10 }),
    dailyRow({ date: '2026-12-02', sub_code: 'N', field_type: 'Haul — On Site', quantity: 0, labor_hours: 3 }),
    dailyRow({ date: '2026-12-03', sub_code: 'Z', field_type: 'Labor', quantity: 40, labor_hours: 4 }),
    dailyRow({ date: '2026-12-03', sub_code: 'Z', field_type: 'Labor', quantity: 0, labor_hours: -4 }),
  ];
  const neg = await q(ADMIN, { dataset: 'daily_entries', group_by: ['sub_code'],
    metrics: [{ fn: 'sum', field: 'site_hours' }, { fn: 'ratio', field: 'quantity', per: 'site_hours' }, { fn: 'ratio', field: 'site_hours', per: 'quantity' }] },
    { sql: { dailyRows: NEG } });
  const n = (neg.digest ? neg.digest.rows : []).find(x => x.sub_code === 'N') || {};
  const z = (neg.digest ? neg.digest.rows : []).find(x => x.sub_code === 'Z') || {};
  assert('  where correction rows leave site hours below zero, units per man-hour is null (the page shows —), never −50',
    n.sum_site_hours === -2 && n.quantity_per_site_hours === null, JSON.stringify(n));
  assert('  and so is man-hours per unit over them; a total of exactly zero is null too',
    n.site_hours_per_quantity === null && z.sum_site_hours === 0 && z.quantity_per_site_hours === null, JSON.stringify([n, z]));
  assert('  and the total across both groups, whose site hours sum to −2, is null as well (140 / −2 is no rate)',
    neg.digest && neg.digest.totals.quantity_per_site_hours === null, JSON.stringify(neg.digest && neg.digest.totals));
  const base2 = { key: 'np', label: 'NP', about: 'x', load() {}, divisions: ['turf'], minTier: 'basic', tabs: ['cost'] };
  const refuses2 = fields => { try { engine.checkDataset(Object.assign({}, base2, { fields: Object.assign({ division: { type: 'text' } }, fields) })); return false; } catch { return true; } };
  assert('  a refused pairing must name a real field and say why; rateNeedsPositive must say why',
    refuses2({ q: { type: 'number', notPer: { nope: 'x' } } }) && refuses2({ q: { type: 'number', notPer: { h: '' } }, h: { type: 'number' } })
      && refuses2({ h: { type: 'number', rateNeedsPositive: true } }) && refuses2({ t: { type: 'text', notPer: { h: 'x' } }, h: { type: 'number' } })
      && !refuses2({ q: { type: 'number', notPer: { h: 'why' } }, h: { type: 'number', rateNeedsPositive: 'why' } }));
  assert('  a group of nothing but hauling has no rate — the page shows —, never 0', h.quantity_per_site_hours === null && h.sum_site_hours === null, JSON.stringify(h));
  const lim = (rows.digest && rows.digest.limits.join(' ')) || '';
  assert('  the limits say quantity per site_hours, never per labor_hours, and per_day against planned_rate',
    /ratio quantity per site_hours/.test(lim) && /NEVER quantity per labor_hours/.test(lim) && /planned_rate/.test(lim) && /per_day of quantity/.test(lim));
  assert('the pages\' hauling test, word for word', jobsMod.isHaulRow('Haul – On Site') && jobsMod.isHaulRow('HAUL-x') === false
    && jobsMod.isHaulRow('Haul -x') === false && jobsMod.isHaulRow('haul -  x') && !jobsMod.isHaulRow('Hauling'));

  const P = jobsMod.planRateOf;
  assert('planned_rate is read as the page reads Plan / Day: blanks, typos and negatives are none, 0 is 0',
    P(120) === 120 && P('1,250') === 1250 && P(' 7.5 ') === 7.5 && P('') === null && P('  ') === null && P(null) === null
      && P(undefined) === null && P('abc') === null && P('-5') === null && P(-5) === null && P(0) === 0 && P('0') === 0
      && P('1e2') === 100 && P('.') === null && P(NaN) === null && P(Infinity) === null,
    JSON.stringify([P(120), P('1,250'), P(''), P('abc'), P(-5), P(0), P('1e2'), P('.')]));
  const PLAN = [{ id: 'pl1', 'project-name': 'Planned', status: 'In Progress', bidItems: [
    { cost_code: '600', sub_code: 'P', description: 'Pave', unit: 'TON', quantity: 900, unit_cost: 80, planned_rate: '300' },
    { cost_code: '610', sub_code: 'Q', description: 'Base', unit: 'TON', quantity: 100, unit_cost: 20, planned_rate: '' },
    { cost_code: '620', sub_code: 'R', description: 'Curb', unit: 'LF', quantity: 50, unit_cost: 9, planned_rate: 'fast' },
  ] }];
  const saved = jobsMod._deps.jobDivision;
  jobsMod._deps.jobDivision = key => ({ key, name: key, read: async () => (key === 'paving' ? JSON.parse(JSON.stringify(PLAN)) : []) });
  let bl;
  try { bl = await q(ADMIN, { dataset: 'bid_lines', filters: [{ field: 'job', op: 'eq', value: 'Planned' }], columns: ['cost_code', 'planned_rate'] }); }
  finally { jobsMod._deps.jobDivision = saved; }
  assert('  and bid_lines carries it per line (300; a blank and a typo are null, not 0)',
    bl.digest && JSON.stringify(bl.digest.rows.map(x => [x.cost_code, x.planned_rate]).sort()) === JSON.stringify([['600', 300], ['610', null], ['620', null]]),
    JSON.stringify(bl.digest ? bl.digest.rows : bl));
  const sumPlan = await q(ADMIN, { dataset: 'bid_lines', metrics: [{ fn: 'sum', field: 'planned_rate' }] });
  assert('  and plans of different lines are never added', sumPlan.error && /refused/.test(sumPlan.error));
}
{
  // CONTRACT WITH LANE B (review 11): each catalogue entry says the highest
  // tier this login holds within the dataset's reach.
  const cat = data.catalogFor(authzOf({ paving: 'sales', quarry: 'level3' }));
  const jobsEntry = cat.find(e => e.key === 'jobs');
  assert('catalogue entries carry bestTier: a quarry level 3 with Paving sales is "sales" on jobs',
    jobsEntry && jobsEntry.bestTier === 'sales', JSON.stringify(jobsEntry));
  const mixedJobs = data.catalogFor(MIXED).find(e => e.key === 'jobs');
  assert('  and "full" for a login with level 3 in one of its divisions', mixedJobs && mixedJobs.bestTier === 'full');
  assert('  every entry carries one of the three tiers', data.catalogFor(ADMIN).every(e => ['sales', 'basic', 'full'].includes(e.bestTier)));
}
{
  // REGRESSION (figures-correctness-2/5). The office's day, not UTC's: at
  // 2026-12-17T01:30Z it is 8:30 pm on 2026-12-16 in the office.
  const RealDate = Date;
  const FROZEN = new RealDate('2026-12-17T01:30:00Z').getTime();
  class FrozenDate extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(FROZEN); }
    static now() { return FROZEN; }
  }
  global.Date = FrozenDate;
  let today;
  try { today = engine.officeToday(); } finally { global.Date = RealDate; }
  assert('at 8:30 pm Eastern on the 16th (01:30 UTC on the 17th) the office\'s today is the 16th', today === '2026-12-16', today);
  assert('  a stamp is the office\'s day of it', engine.officeDayOf('2026-12-17T01:30:00.000Z') === '2026-12-16'
    && engine.officeDayOf(new RealDate('2026-12-17T01:30:00Z')) === '2026-12-16' && engine.officeDayOf('2026-12-17 01:30:00+00') === '2026-12-16');
  assert('  a plain day stays as it is, and a date-only value at midnight UTC keeps its date',
    engine.calendarDay('2026-12-16') === '2026-12-16' && engine.calendarDay('2026-12-17T00:00:00.000Z') === '2026-12-17'
      && engine.calendarDay('2026-12-17T01:30:00Z') === '2026-12-16');
}

// ── Match the pages (the owner's decision, 2026-12-16) ───────────────────
// Level 1 and 2 get what their job-page tabs show — job info and contract,
// purchase orders, Procurement, trucking, documents, the schedule (level 1
// too, as the Job Summary Report prints it)
// — and no projected cost or profit, bid budgets, unit costs or daily-entry
// costs. Level 3 and admin keep everything; sales is as it was.
console.log('\n══════════ match the pages: level 1 and 2 get no job money ══════════');
{
  const JOB_DIVS = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' };
  const LEVEL_SAYS = { level1: 'level 1', level2: 'level 2' };
  for (const [d, name] of Object.entries(JOB_DIVS)) {
    for (const lvl of ['level1', 'level2']) {
      const who = authzOf({ [d]: lvl }, { role: lvl });
      const tag = `${d} ${lvl}`;
      const others = Object.values(JOB_DIVS).filter(n => n !== name);
      const namesNoOther = r => !others.some(n => JSON.stringify(r).includes(n));
      const tabWhy = new RegExp(`is on the Cost Tracking and Financials tabs, none of which ${LEVEL_SAYS[lvl]} opens in ${name}`);

      const profit = await q(who, { dataset: 'jobs', columns: ['job', 'projected_profit'] });
      assert(`${tag}: projected profit is refused, the exclusion named with the tab reason`,
        !!profit.error && /Projected profit/.test(profit.error) && tabWhy.test(profit.error) && namesNoOther(profit),
        JSON.stringify(profit).slice(0, 300));
      assert(`${tag}:   and the financials were never built for it`, finAsked.length === 0, JSON.stringify(finAsked));
      const budget = await q(who, { dataset: 'jobs', group_by: ['division'], metrics: [{ fn: 'sum', field: 'bid_budget' }] });
      assert(`${tag}: a bid budget total is refused the same way`,
        !!budget.error && /Bid budget/.test(budget.error) && tabWhy.test(budget.error), JSON.stringify(budget).slice(0, 300));
      const margin = await q(who, { dataset: 'jobs', metrics: [{ fn: 'ratio', field: 'projected_profit', per: 'contract' }] });
      assert(`${tag}: and so is profit hidden in a ratio`, !!margin.error && tabWhy.test(margin.error), JSON.stringify(margin).slice(0, 300));

      const unit = await q(who, { dataset: 'bid_lines', columns: ['job', 'cost_code', 'unit_cost', 'budget'] });
      const unitWhy = new RegExp(`Unit cost and Budget are on the Cost Tracking and Financials tabs, none of which ${lvl === 'level1' ? 'level 1' : 'level 2'} opens in ${name}`);
      assert(`${tag}: a bid line's unit cost and budget are refused, with why`,
        !!unit.error && unitWhy.test(unit.error) && !/2\.5|"3"|1066/.test(JSON.stringify(unit)), JSON.stringify(unit).slice(0, 300));

      const daily = await q(who, { dataset: 'daily_entries', columns: ['date', 'total_cost', 'labor_cost'] });
      assert(`${tag}: what a daily entry cost is refused`,
        !!daily.error && /needs level 3 or admin/.test(daily.error) && !/1500|300/.test(JSON.stringify(daily).replace(/level 3/g, '')), JSON.stringify(daily).slice(0, 300));

      // What they DO get: the job list with its contract, never a money column.
      const list = await q(who, { dataset: 'jobs' });
      const cols = list.digest ? list.digest.columns.map(c => c.key) : [];
      assert(`${tag}: the job list still answers, with the contract and no other money column`,
        !!list.digest && cols.includes('contract') && !cols.some(k => /cost|profit|budget|variance|percent|margin|gp_/.test(k))
          && list.digest.rows.every(r => !('projected_profit' in r) && !('cost_to_date' in r)),
        JSON.stringify(list.digest ? { cols, rows: list.digest.rows } : list).slice(0, 300));
    }
  }

  // Level 2 opens the Schedule tab: a bid line's codes, quantities and dates.
  const l2 = await q(authzOf({ turf: 'level2' }, { role: 'level2' }), { dataset: 'bid_lines', columns: ['job', 'cost_code', 'quantity', 'planned_rate', 'target_date'] });
  assert('turf level 2 reads the schedule fields of its bid lines',
    l2.digest && l2.digest.rows.some(r => r.cost_code === '100' && r.quantity === 1000), JSON.stringify(l2).slice(0, 300));
  const l2p = await q(authzOf({ paving: 'level2' }, { role: 'level2' }), { dataset: 'bid_lines', columns: ['job', 'quantity', 'change_order_quantity'] });
  assert('  and Paving level 2 too, change orders included',
    l2p.digest && l2p.digest.rows.some(r => r.quantity === 5500 && r.change_order_quantity === 500), JSON.stringify(l2p).slice(0, 300));
  // REGRESSION (final review, F4). Level 1 was refused bid lines outright,
  // so Paving level 1 — no Construction Schedule — had no schedule at all,
  // though every job's Project Dashboard prints the bid items' schedule in
  // its Job Summary Report, and the owner kept the schedule open to level 1.
  // Plan / Day is the Bid Items view's (Turf level 2 up; the others level 3
  // up) and Cost Tracking's: level 1 reads the schedule without it.
  for (const div of ['turf', 'paving', 'kiewit', 'mansio']) {
    const l1 = await q(authzOf({ [div]: 'level1' }), { dataset: 'bid_lines', columns: ['job', 'cost_code', 'unit', 'quantity', 'status', 'start_date', 'target_date'] });
    assert(`  ${div} level 1 reads its bid lines' schedule: codes, quantities, status and dates`,
      // The fixture has bid lines on Turf's and Paving's jobs only: Kiewit and
      // Mansio must answer (no refusal), with whatever lines they have.
      !!l1.digest && (['kiewit', 'mansio'].includes(div) || l1.digest.rows.length > 0), l1.error || JSON.stringify(l1.digest && l1.digest.rows));
  }
  const l1all = await q(authzOf({ paving: 'level1' }), { dataset: 'bid_lines' });
  const l1cols = l1all.digest ? l1all.digest.columns.map(c => c.key) : [];
  assert('  and with no columns named it gets the schedule columns, never a unit cost or budget',
    !!l1all.digest && l1cols.includes('cost_code') && !l1cols.some(k => k === 'unit_cost' || k === 'budget')
      && l1all.digest.rows.every(r => !('unit_cost' in r) && !('budget' in r)),
    l1all.error || JSON.stringify({ cols: l1cols, row: l1all.digest && l1all.digest.rows[0] }));
  const l1sum = await q(authzOf({ paving: 'level1' }), { dataset: 'bid_lines', metrics: [{ fn: 'sum', field: 'budget' }] });
  assert('  and a budget total is still refused at level 1', !!l1sum.error && /Cost Tracking and Financials/.test(l1sum.error), l1sum.error || JSON.stringify(l1sum.digest && l1sum.digest.totals));

  // Mixed: Turf level 1 and Paving level 3. Paving's money, Turf named.
  const mixed = await q(authzOf({ turf: 'level1', paving: 'level3' }), { dataset: 'jobs', columns: ['job', 'projected_profit'] });
  const mx = mixed.digest;
  assert('turf level 1 + paving level 3: projected profit comes from Paving only',
    mx && mx.divisions.join() === 'Paving' && mx.rows.length === 1 && mx.rows[0].projected_profit === 235000,
    JSON.stringify(mx ? { d: mx.divisions, r: mx.rows } : mixed));
  assert('  and Turf is named as left out, with the tab reason',
    mx && mx.excludedDivisions.length === 1 && mx.excludedDivisions[0].division === 'Turf Management'
      && /Projected profit is on the Cost Tracking and Financials tabs, none of which level 1 opens in Turf Management/.test(mx.excludedDivisions[0].reason),
    JSON.stringify(mx && mx.excludedDivisions));
  assert('  and no Turf figure reached the rows or the totals', !/97400|Field House/.test(JSON.stringify(mixed)), JSON.stringify(mixed).slice(0, 300));
  const mixedList = await q(authzOf({ turf: 'level1', paving: 'level3' }), { dataset: 'jobs' });
  assert('  a plain job list keeps both divisions, with only the columns open in both',
    mixedList.digest && mixedList.digest.divisions.join() === 'Turf Management,Paving'
      && !mixedList.digest.columns.some(c => /profit|cost_to_date/.test(c.key)),
    JSON.stringify(mixedList.digest && { d: mixedList.digest.divisions, c: mixedList.digest.columns.map(c => c.key) }));
  assert('  and the financials were built for Paving only — Turf\'s money is never computed for a level 1',
    finAsked.length === 1 && finAsked[0].d === 'paving', JSON.stringify(finAsked));
  const listRow = mixedList.digest && mixedList.digest.rows.find(r => r.job === 'Field House');
  assert('  and Turf\'s row carries its contract, read off the job', listRow && listRow.contract === 100000, JSON.stringify(listRow));

  // Level 3 and admin: unchanged.
  const l3 = await q(authzOf({ turf: 'level3' }, { role: 'level3' }), { dataset: 'jobs', columns: ['job', 'projected_profit', 'bid_budget'] });
  assert('level 3 still reads projected profit and the bid budget',
    l3.digest && l3.digest.rows.some(r => r.job === 'Field House' && r.projected_profit === 97400 && r.bid_budget === 2500)
      && !l3.digest.excludedDivisions.length, JSON.stringify(l3).slice(0, 300));
  const adm = await q(ADMIN, { dataset: 'bid_lines', columns: ['job', 'unit_cost', 'budget'] });
  assert('  and admin every division\'s unit costs, none left out',
    adm.digest && adm.digest.rows.some(r => r.unit_cost === 2.5) && !adm.digest.excludedDivisions.length, JSON.stringify(adm).slice(0, 300));

  // Sales: as it was — names only, the CRM and the schedule.
  const s = await q(SALES, { dataset: 'jobs', columns: ['job', 'contract'] });
  assert('sales is refused the contract as before, by level', !!s.error && /Contract needs level 1 or above in this division; this login holds the sales level/.test(s.error), s.error);
  const sp = await q(SALES, { dataset: 'jobs', columns: ['job', 'projected_profit'] });
  assert('  and told projected profit needs level 3 or admin — not a level 1 or 2 that could not read it either',
    !!sp.error && /Projected profit needs level 3 or admin in this division/.test(sp.error) && !/projected_profit/.test(sp.error), sp.error);
  const salesCat = data.catalogFor(authzOf({ turf: 'sales' }, { role: 'sales' })).map(e => e.key);
  assert('  and still offered the CRM and the Construction Schedule',
    ['crm_opportunities', 'schedule_tasks', 'jobs', 'purchase_orders'].every(k => salesCat.includes(k)), salesCat.join(', '));

  // The catalogue matches: a level-1-only login reads jobs like sales, so a
  // page never offers it "Which jobs are projected to finish over budget?".
  const c1 = data.catalogFor(authzOf({ turf: 'level1' })).find(e => e.key === 'jobs');
  assert('catalogue: jobs is at sales for a level-1-only login, and lists the contract but no other money',
    c1 && c1.bestTier === 'sales' && c1.fields.some(f => /^contract/.test(f)) && !c1.fields.some(f => /profit|budget|cost_to_date/.test(f)),
    JSON.stringify(c1));
  const c2 = data.catalogFor(authzOf({ paving: 'level2' })).find(e => e.key === 'bid_lines');
  assert('  bid lines are at sales for level 2 (quantities, no unit cost or budget)',
    c2 && c2.bestTier === 'sales' && !c2.fields.some(f => /unit_cost|budget/.test(f)) && c2.fields.some(f => /^quantity/.test(f)),
    JSON.stringify(c2));
  const cm = data.catalogFor(authzOf({ turf: 'level1', paving: 'level3' })).find(e => e.key === 'jobs');
  assert('  and full for Turf level 1 with Paving level 3', cm && cm.bestTier === 'full' && cm.fields.some(f => /projected_profit/.test(f)), JSON.stringify(cm));

  // A new dataset cannot hand level 1 a dollar no tab of theirs carries: one
  // that reaches a job division must say which tabs its rows are on, and a
  // money field below level 3 there must name the tab that shows it.
  const refusedAt = ds => { try { engine.checkDataset(ds); return null; } catch (e) { return e.message; } };
  const base = { key: 't9', label: 'T9', about: 'x', load() {}, divisions: ['turf'], minTier: 'basic',
    fields: { division: { type: 'text' }, amount: { type: 'money' } } };
  assert('registration: a dataset reaching a job division with no tabs is refused', /needs tabs/.test(refusedAt(base) || ''), refusedAt(base));
  assert('  so is a money field below level 3 tied to no tab there',
    /must name the tab/.test(refusedAt(Object.assign({}, base, { tabs: 'any' })) || ''), refusedAt(Object.assign({}, base, { tabs: 'any' })));
  assert('  and a tab no job page has', /tabs/.test(refusedAt(Object.assign({}, base, { tabs: ['nope'] })) || ''));
  assert('  while one naming its tab registers', refusedAt(Object.assign({}, base, { tabs: ['po'] })) === null, refusedAt(Object.assign({}, base, { tabs: ['po'] })));
}

// ── 10. Over budget: only jobs that have a budget ─────────────────────────
// The owner's screenshot (2026-12-16): "Which jobs are projected to finish
// over budget?" must answer with the jobs over, and a job with no priced bid
// lines has no budget to be over — its $0 budget once made every such job
// "over budget" by its whole cost.
console.log('\n══════════ over budget ══════════');
{
  const UNBUDGETED = { id: 't3', 'project-name': 'Unbudgeted Repair', 'job-number': 'T-103', status: 'In Progress',
    'contract-value': 20000, 'start-date': '2026-10-01',
    // A line with a quantity and no unit cost: not a priced line.
    bidItems: [{ cost_code: '400', sub_code: '', description: 'Patch', unit: 'SF', quantity: 10 }] };
  const savedFin = jobsMod._deps.buildFinancials;
  PROJECTS.turf.push(UNBUDGETED);
  jobsMod._deps.buildFinancials = async (s, co, d, projects, x, o) => {
    const f = await savedFin(s, co, d, projects, x, o);
    // No budget (the page's total of no priced lines is 0), $5,000 spent.
    if (projects.some(p => p.id === 't3')) f.perProject.set('t3', { bid: 0, actual: 5000, projected: 5000 });
    return f;
  };
  try {
    const over = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'projected_overrun', op: 'gt', value: 0 }],
      columns: ['job', 'bid_budget', 'projected_final_cost', 'projected_overrun'], sort: { by: 'job', dir: 'asc' } });
    const names = over.digest ? over.digest.rows.map(r => r.job) : [];
    assert('REGRESSION: "projected to finish over budget" (projected_overrun gt 0) returns the budgeted jobs projected over',
      names.join() === 'Field House,Pinetree Yard', over.error || JSON.stringify(over.digest && over.digest.rows));
    assert('  a job with no priced bid lines is NOT returned by projected_overrun gt 0',
      !names.includes('Unbudgeted Repair') && !names.includes('No Contract Yet'), names.join());
    const fh = over.digest && over.digest.rows.find(r => r.job === 'Field House');
    assert('  and the overrun is projected final cost minus bid budget (2600 − 2500)',
      fh && fh.projected_overrun === 100 && fh.bid_budget === 2500, JSON.stringify(fh));
    assert('  labelled as the user reads it',
      over.digest && (over.digest.columns.find(c => c.key === 'projected_overrun') || {}).label === 'Projected over budget by',
      JSON.stringify(over.digest && over.digest.columns));

    const nb = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Unbudgeted Repair' }],
      columns: ['job', 'bid_budget', 'variance', 'projected_overrun', 'cost_to_date', 'projected_final_cost'] });
    const nbr = (nb.digest && nb.digest.rows[0]) || {};
    assert('REGRESSION: a job with no priced bid lines has a null bid budget, variance and overrun — not $0 and not −cost',
      nb.digest && nbr.bid_budget === null && nbr.variance === null && nbr.projected_overrun === null,
      nb.error || JSON.stringify(nbr));
    assert('  while its cost is still there', nbr.cost_to_date === 5000 && nbr.projected_final_cost === 5000, JSON.stringify(nbr));
    const under = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'variance', op: 'lt', value: 0 }], columns: ['job', 'variance'] });
    assert('  and "over budget to date" (variance lt 0) does not sweep it in either',
      under.digest && !under.digest.rows.some(r => r.job === 'Unbudgeted Repair'), JSON.stringify(under.digest && under.digest.rows));
    const below = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'projected_overrun', op: 'lt', value: 0 }], columns: ['job'] });
    assert('  nor does "projected under budget": only Route 9 is (15000 against 16500)',
      below.digest && below.digest.rows.map(r => r.job).join() === 'Route 9', JSON.stringify(below.digest && below.digest.rows));
    const sum = await q(ADMIN, { dataset: 'jobs', metrics: [{ fn: 'sum', field: 'bid_budget' }, { fn: 'count' }] });
    assert('  and a total of bid budgets is the budgeted jobs\' only (2500 + 16500 + 800000)',
      sum.digest && sum.digest.totals.sum_bid_budget === 819000, JSON.stringify(sum.digest && sum.digest.totals));

    // The overrun is job money: Cost Tracking's and Financials', not level 1 or 2's.
    const l2 = await q(BASIC, { dataset: 'jobs', filters: [{ field: 'projected_overrun', op: 'gt', value: 0 }], columns: ['job'] });
    assert('  level 2 asking for it is refused by its tabs, not answered with blanks',
      !!l2.error && /Cost Tracking and Financials/.test(l2.error), l2.error || JSON.stringify(l2.digest && l2.digest.rows));
    const salesCat = data.catalogFor(SALES).find(e => e.key === 'jobs');
    assert('  and a sales login is not even told it exists', salesCat && !salesCat.fields.some(f => /overrun/.test(f)), JSON.stringify(salesCat));
    const lim = (over.digest && over.digest.limits) || [];
    assert('  the limits say what "over budget" means and that a job with no budget is neither',
      lim.some(l => /projected_overrun gt 0/.test(l)) && lim.some(l => /neither over nor under budget/.test(l)), lim.join(' | ').slice(0, 300));
  } finally {
    PROJECTS.turf.pop();
    jobsMod._deps.buildFinancials = savedFin;
  }
}

// ── 11. A mistyped job name ───────────────────────────────────────────────
// "whats the info under change order #10 in haymker project": an exact
// filter on "haymker" finds nothing. The model is told the names that come
// close — only from rows this query read for this login — and asks again.
console.log('\n══════════ a mistyped job name ══════════');
{
  const extra = {
    turf: { id: 't5', 'project-name': 'Haymaker Park Fields', 'job-number': 'T-105', status: 'In Progress', 'contract-value': 1, bidItems: [] },
    kiewit: { id: 'k5', 'project-name': 'Haymaker Yard', 'job-number': 'K-5', status: 'In Progress', 'contract-value': 1, bidItems: [] },
    // The closest of all, in a division MIXED does not hold.
    mansio: { id: 'm5', 'project-name': 'Haymaker', status: 'In Progress', 'contract-value': 1, bidItems: [] },
  };
  // A real job with nothing booked to it, whose name sits inside one that has.
  const FIELD = { id: 't6', 'project-name': 'Field', 'job-number': 'T-106', status: 'Awarded', bidItems: [] };
  for (const [d, p] of Object.entries(extra)) PROJECTS[d].push(p);
  PROJECTS.turf.push(FIELD);
  try {
    const WANT = 'No job matches "haymker". The closest job names this user can read: "Haymaker Yard", "Haymaker Park Fields". '
      + 'Ask again with job eq the name you mean, and say in your answer which job you used.';
    const a = await q(MIXED, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'haymker' }], columns: ['job', 'status'] });
    assert('REGRESSION: a job name that matches nothing is an error naming the close jobs, in the agreed words',
      a.error === WANT && !a.digest, a.error || JSON.stringify(a.digest && a.digest.rows));
    assert('  a job in a division the login does not hold is never suggested, though it is the closest',
      !!a.error && !/"Haymaker"/.test(a.error) && !/mansio/i.test(a.error), a.error);
    const adm = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'haymker' }], columns: ['job'] });
    assert('  (control: a login that holds it is offered it first)',
      !!adm.error && /closest job names this user can read: "Haymaker", /.test(adm.error), adm.error);

    // Pinetree is held at the sales level (and Paving at level 2, whose tabs
    // do not open profit): a money query leaves both out and reads none of
    // their jobs. The job asked for may be one of theirs, so no correction is
    // made at all: the answer is the empty digest naming them as left out,
    // with the reason — never one of the read division's names.
    const m = await q(MIXED, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'haymker' }], columns: ['job', 'projected_profit'] });
    const mx = (m.digest && m.digest.excludedDivisions) || [];
    assert('  a query that left out a division the login holds is never corrected: the empty answer names what was left out',
      !m.error && !!m.digest && m.digest.rows.length === 0 && mx.some(e => e.division === 'Kiewit Pinetree')
        && !/Haymaker Park Fields|Yard/.test(JSON.stringify(m.digest)),
      m.error || JSON.stringify(m.digest && { rows: m.digest.rows, excludedDivisions: m.digest.excludedDivisions }));

    for (const [op, value] of [['contains', 'haymker'], ['starts_with', 'haymker'], ['in', ['haymker']]]) {
      const r = await q(MIXED, { dataset: 'jobs', filters: [{ field: 'job', op, value }], columns: ['job'] });
      assert(`  ${op} on the job name is corrected the same way`, r.error === WANT, r.error || JSON.stringify(r.digest && r.digest.rows));
    }
    const ne = await q(MIXED, { dataset: 'jobs', filters: [{ field: 'job', op: 'not_contains', value: 'haymker' },
      { field: 'job', op: 'ne', value: 'haymker' }, { field: 'status', op: 'eq', value: 'Nope' }], columns: ['job'] });
    assert('  a negative filter (ne, not_contains) is never "corrected"',
      !!ne.digest && ne.digest.rows.length === 0 && !ne.error, ne.error || JSON.stringify(ne.digest && ne.digest.rows));

    const none = await q(MIXED, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Zebra Stadium' }], columns: ['job'] });
    assert('nothing close: the normal empty result stands', !!none.digest && none.digest.rows.length === 0 && !none.error, none.error);
    const numeric = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'contract', op: 'gt', value: 999999999 }], columns: ['job'] });
    assert('a numeric filter that leaves nothing is untouched', !!numeric.digest && numeric.digest.rows.length === 0 && !numeric.error, numeric.error);
    const jobNo = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'job_number', op: 'eq', value: 'T-1O5' }], columns: ['job'] });
    assert('  and so is a text filter on a field that is not a job name', !!jobNo.digest && jobNo.digest.rows.length === 0, jobNo.error);
    const real = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'Field House' }, { field: 'status', op: 'eq', value: 'Complete' }], columns: ['job'] });
    assert('  and a job that exists, with nothing matching the rest, is an empty answer, not a correction',
      !!real.digest && real.digest.rows.length === 0 && !real.error, real.error);

    // Any dataset with a job name: daily entries carry the jobs that booked them.
    const de = await q(ADMIN, { dataset: 'daily_entries', filters: [{ field: 'job', op: 'eq', value: 'feild house' }], metrics: [{ fn: 'sum', field: 'quantity' }] });
    assert('  daily entries, grouped or not, are corrected from the jobs they read',
      !!de.error && /No job matches "feild house"\. The closest job names this user can read: "Field House"\./.test(de.error), de.error);

    // A read that failed in part, or stopped at its ceiling, could hold the job.
    const part = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'haymker' }], columns: ['job'] }, { readThrows: ['kiewit'] });
    assert('  not when part of the read failed — the digest names what could not be read instead',
      !!part.digest && part.digest.unreadable.includes('Kiewit Pinetree') && !part.error, part.error);

    // Candidates are the rows already read: the correction reads nothing more
    // than the archived jobs' names (a misspelt name may be an archived job's),
    // and a name that matches a listed job does not read even those.
    await q(ADMIN, { dataset: 'daily_entries', filters: [{ field: 'job', op: 'eq', value: 'Field House' }] });
    const hit = statements.map(s => s.text);
    await q(ADMIN, { dataset: 'daily_entries', filters: [{ field: 'job', op: 'eq', value: 'feild house' }] });
    const extra = statements.map(s => s.text);
    for (const t of hit) { const i = extra.indexOf(t); if (i >= 0) extra.splice(i, 1); }
    assert('  and it makes no read of its own but the archived jobs\' names',
      extra.length >= 1 && extra.every(t => /^SELECT (key, )?value FROM app_data WHERE key = /.test(t)) && !hit.some(t => /FROM app_data/.test(t)),
      JSON.stringify({ extra, hit }));

    // It reaches the model as a correction: query_data hands it back as an
    // error (api/ai/mathis.js sends every { error } as an is_error result).
    const viaTool = await tools_.runTool(ctx(MIXED), 'query_data', { dataset: 'jobs', filters: [{ field: 'job', op: 'eq', value: 'haymker' }], columns: ['job'] });
    assert('  through the query_data tool it is an error, not a digest', viaTool.error === WANT && !viaTool.digest, JSON.stringify(viaTool).slice(0, 200));
    assert('  built as a QueryError by the engine',
      engine.jobNameCorrection(data.registry.get('jobs'), { filters: [{ field: 'job', op: 'eq', value: 'haymker', type: 'text' }] },
        [{ job: 'Haymaker Yard' }]) instanceof engine.QueryError);

    // Every dataset with a job column marks it, so none is left exact-only.
    const unmarked = [...data.registry.values()].filter(ds => ds.fields.job && ds.fields.job.jobName !== true).map(ds => ds.key);
    assert('every dataset with a job column marks it as a job name', unmarked.length === 0, unmarked.join(', '));
    let threw = null;
    try { engine.checkDataset({ key: 'jn', label: 'JN', about: 'x', load() {}, access: () => 'full', fields: { n: { type: 'number', jobName: true } } }); }
    catch (e) { threw = e.message; }
    assert('  and registration refuses jobName on a field that is not text', /jobName/.test(threw || ''), threw);

    // REGRESSION (found in this lane's own review). Daily entries' rows hold
    // only the jobs with entries, so a listed job with none ("Field") once
    // read as a misspelling of "Field House", which has some. The loader's
    // job list says it is a real job: the empty answer stands.
    const real0 = await q(ADMIN, { dataset: 'daily_entries', filters: [{ field: 'job', op: 'eq', value: 'Field' }] });
    assert('a listed job with no rows here is an empty answer, never "no job matches" and another job\'s name',
      !!real0.digest && real0.digest.rows.length === 0 && !real0.error, real0.error);
    const typo0 = await q(ADMIN, { dataset: 'bid_lines', filters: [{ field: 'job', op: 'eq', value: 'haymker park fields' }] });
    assert('  and a job with no rows here is still offered for a misspelling of it, from the list the loader read',
      !!typo0.error && /closest job names this user can read: "Haymaker Park Fields"/.test(typo0.error), typo0.error || JSON.stringify(typo0.digest && typo0.digest.rows));
    let threwOn = null;
    const free = { key: 'free', label: 'Free', about: 'job typed as text, no job list', divisions: ['turf'], minTier: 'basic', tabs: ['po'],
      fields: { division: { type: 'text' }, job: { type: 'text', jobName: true } },
      async load() { return { rows: [{ division: 'turf', job: 'Haymaker Park' }] }; } };
    try { engine.checkDataset(free); } catch (e) { threwOn = e.message; }
    const fr = await engine.runQuery(ctx(MIXED), new Map([['free', free]]), { dataset: 'free', filters: [{ field: 'job', op: 'eq', value: 'haymker' }] });
    assert('  a dataset whose loader reads no job list is never corrected (a real job with no rows cannot be told from a typo)',
      threwOn === null && !!fr.digest && fr.digest.rows.length === 0 && !fr.error, threwOn || fr.error);
  } finally {
    for (const d of Object.keys(extra)) PROJECTS[d].pop();
    PROJECTS.turf.pop();
  }
}

// ── The job card's Field Type ─────────────────────────────────────────────
// "What was our average contract price for a football field": the job's own
// Field Type (Project Details, Turf and Paving), read at level 1 and up.
console.log('\n══════════ the job card\'s field type ══════════');
{
  const t1 = PROJECTS.turf.find(p => p.id === 't1');
  const p1 = PROJECTS.paving.find(p => p.id === 'p1');
  t1['field-type'] = 'Football';
  p1['field-type'] = '  Football ';        // stray spaces, as typed long ago
  try {
    const basicJobs = data.catalogFor(BASIC).find(d => d.key === 'jobs');
    assert('a level 2 login is told the jobs carry a field type',
      basicJobs && basicJobs.fields.some(f => f.split(' ')[0] === 'field_type'), basicJobs && basicJobs.fields.join(', '));
    const salesJobs = data.catalogFor(SALES).find(d => d.key === 'jobs');
    assert('  a sales login is not (it opens no job card)',
      salesJobs && !salesJobs.fields.some(f => f.split(' ')[0] === 'field_type'), salesJobs && salesJobs.fields.join(', '));

    const avg = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'field_type', op: 'eq', value: 'Football' }],
      metrics: [{ fn: 'avg', field: 'contract' }, { fn: 'count' }] });
    assert('the average contract of the football jobs is over those jobs alone',
      avg.digest && near(avg.digest.totals.avg_contract, 175000) && avg.digest.totals.count === 2, JSON.stringify(avg.digest || avg));
    assert('  across the divisions with a Field Type, the spaces round a stored type trimmed',
      avg.digest && avg.digest.divisions.includes('Turf Management') && avg.digest.divisions.includes('Paving'),
      JSON.stringify(avg.digest && avg.digest.divisions));

    const byType = await q(ADMIN, { dataset: 'jobs', group_by: ['field_type'], metrics: [{ fn: 'count' }, { fn: 'avg', field: 'contract' }] });
    const fb = byType.digest && byType.digest.rows.find(r => r.field_type === 'Football');
    const none = byType.digest && byType.digest.rows.find(r => r.field_type == null);
    assert('grouped by field type, football is its own group', fb && fb.count === 2 && near(fb.avg_contract, 175000), JSON.stringify(byType.digest && byType.digest.rows));
    assert('  and the jobs with none picked are a group of their own, not a type',
      none && none.count === 3, JSON.stringify(byType.digest && byType.digest.rows));

    const listed = await q(ADMIN, { dataset: 'jobs', columns: ['job', 'field_type'], sort: { by: 'job', dir: 'asc' } });
    const row = n => listed.digest && listed.digest.rows.find(r => r.job === n);
    assert('a job\'s row carries its own field type', row('Field House') && row('Field House').field_type === 'Football',
      JSON.stringify(listed.digest && listed.digest.rows));
    assert('  and a job with none is null, never an empty string', row('No Contract Yet') && row('No Contract Yet').field_type === null);

    // Level 1 opens the card in both divisions.
    const lvl1 = authzOf({ turf: 'level1', paving: 'level1' });
    const l1 = await q(lvl1, { dataset: 'jobs', columns: ['job', 'field_type'], filters: [{ field: 'field_type', op: 'eq', value: 'Football' }] });
    assert('a level 1 login can list jobs by field type',
      l1.digest && l1.digest.rows.map(r => r.job).sort().join() === 'Field House,Route 9', JSON.stringify(l1).slice(0, 300));

    // Sales: refused by name, with no type in the refusal.
    const s1 = await q(SALES, { dataset: 'jobs', columns: ['job', 'field_type'] });
    assert('a sales login asking for the field type is refused', !!s1.error && /access level/.test(s1.error), JSON.stringify(s1).slice(0, 300));
    const s2 = await q(SALES, { dataset: 'jobs', filters: [{ field: 'field_type', op: 'eq', value: 'Football' }] });
    assert('  and so is filtering on it', !!s2.error && /access level/.test(s2.error), JSON.stringify(s2).slice(0, 300));
    assert('  and the refusal carries no job\'s field type', !JSON.stringify(s1).includes('Football'), JSON.stringify(s1).slice(0, 300));
    const sList = await q(SALES, { dataset: 'jobs' });
    assert('  and a sales login\'s plain list carries no field type, even blank',
      sList.digest && sList.digest.rows.every(r => !('field_type' in r)), JSON.stringify(sList.digest && sList.digest.rows));
  } finally {
    delete t1['field-type'];
    delete p1['field-type'];
  }
}

// ── The job card's Scope of Work ──────────────────────────────────────────
// "What was our average contract for a full conversion": the job's own Scope
// of Work (Project Details, Turf and Paving), read at level 1 and up, as its
// Field Type is.
console.log('\n══════════ the job card\'s scope of work ══════════');
{
  const t1 = PROJECTS.turf.find(p => p.id === 't1');
  const p1 = PROJECTS.paving.find(p => p.id === 'p1');
  t1['scope-of-work'] = 'Full Conversion';
  t1['field-type'] = 'Football';
  t1.scope = 'Free text: not a scope of work';
  p1['scope-of-work'] = '  Full Conversion ';
  try {
    const basicJobs = data.catalogFor(BASIC).find(d => d.key === 'jobs');
    assert('a level 2 login is told the jobs carry a scope of work',
      basicJobs && basicJobs.fields.some(f => f.split(' ')[0] === 'scope_of_work'), basicJobs && basicJobs.fields.join(', '));
    const salesJobs = data.catalogFor(SALES).find(d => d.key === 'jobs');
    assert('  a sales login is not (it opens no job card)',
      salesJobs && !salesJobs.fields.some(f => f.split(' ')[0] === 'scope_of_work'), salesJobs && salesJobs.fields.join(', '));

    const avg = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'scope_of_work', op: 'eq', value: 'full conversion' }],
      metrics: [{ fn: 'avg', field: 'contract' }, { fn: 'count' }] });
    assert('the average contract of the full conversions is over those jobs alone, matched without regard to case',
      avg.digest && near(avg.digest.totals.avg_contract, 175000) && avg.digest.totals.count === 2, JSON.stringify(avg.digest || avg));

    const both = await q(ADMIN, { dataset: 'jobs', filters: [{ field: 'scope_of_work', op: 'eq', value: 'Full Conversion' },
      { field: 'field_type', op: 'eq', value: 'Football' }], columns: ['job', 'field_type', 'scope_of_work'] });
    assert('  and it combines with the field type: the football full conversions',
      both.digest && both.digest.rows.length === 1 && both.digest.rows[0].job === 'Field House', JSON.stringify(both.digest && both.digest.rows));

    const bySow = await q(ADMIN, { dataset: 'jobs', group_by: ['scope_of_work'], metrics: [{ fn: 'count' }] });
    const fc = bySow.digest && bySow.digest.rows.find(r => r.scope_of_work === 'Full Conversion');
    const none = bySow.digest && bySow.digest.rows.find(r => r.scope_of_work == null);
    assert('grouped by scope of work, full conversion is its own group', fc && fc.count === 2, JSON.stringify(bySow.digest && bySow.digest.rows));
    assert('  and the jobs with none picked are a group of their own', none && none.count === 3, JSON.stringify(bySow.digest && bySow.digest.rows));

    const listed = await q(ADMIN, { dataset: 'jobs', columns: ['job', 'scope_of_work'], sort: { by: 'job', dir: 'asc' } });
    const row = n => listed.digest && listed.digest.rows.find(r => r.job === n);
    assert('a job\'s row carries its own scope of work, not the free-text scope',
      row('Field House') && row('Field House').scope_of_work === 'Full Conversion', JSON.stringify(listed.digest && listed.digest.rows));
    assert('  and a job with none is null, never an empty string', row('No Contract Yet') && row('No Contract Yet').scope_of_work === null);

    const lvl1 = authzOf({ turf: 'level1', paving: 'level1' });
    const l1 = await q(lvl1, { dataset: 'jobs', columns: ['job', 'scope_of_work'], filters: [{ field: 'scope_of_work', op: 'eq', value: 'Full Conversion' }] });
    assert('a level 1 login can list jobs by scope of work',
      l1.digest && l1.digest.rows.map(r => r.job).sort().join() === 'Field House,Route 9', JSON.stringify(l1).slice(0, 300));

    const s1 = await q(SALES, { dataset: 'jobs', columns: ['job', 'scope_of_work'] });
    assert('a sales login asking for the scope of work is refused', !!s1.error && /access level/.test(s1.error), JSON.stringify(s1).slice(0, 300));
    assert('  and the refusal carries no job\'s scope', !JSON.stringify(s1).includes('Full Conversion'), JSON.stringify(s1).slice(0, 300));
    const sList = await q(SALES, { dataset: 'jobs' });
    assert('  and a sales login\'s plain list carries no scope of work, even blank',
      sList.digest && sList.digest.rows.every(r => !('scope_of_work' in r)), JSON.stringify(sList.digest && sList.digest.rows));
  } finally {
    delete t1['scope-of-work'];
    delete t1['field-type'];
    delete t1.scope;
    delete p1['scope-of-work'];
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
