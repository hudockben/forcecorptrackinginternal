#!/usr/bin/env node
'use strict';
/**
 * Who worked a job, and a job's people and terms, at each level.
 *
 * Run: node scripts/test-mathis-job-people-levels.js
 *
 * The owner's answers of 2026-12-21:
 *
 *   Q1 (yes). Level 1 and 2 get each daily entry's employee name, job class
 *      and hours, as Daily Tracking (opened from the job's card on the
 *      Project Dashboard) and Daily Entry show them. Never a pay rate, never
 *      what an entry cost: those stay level 3 and admin's.
 *   Q3 (level 1 up only). A job's GC, PM, superintendent, estimator, contract
 *      type and prevailing-wage setting, and the crew assigned to it, are the
 *      card's: level 1 and up. The sales level keeps the job's identity
 *      (name, number, client, city/state, dates, status) and is told its
 *      level does not include the rest — never "none" or "no crew".
 *
 * Every changed field and path, per level — the sales level, level 1, level
 * 2, level 3, admin (the division's and the platform's), a login without the
 * division and a 'sales' value outside Turf and Paving (no access) — in Turf,
 * Paving, Kiewit Pinetree and Kiewit Mansio: the jobs fields (each asked for
 * alone, so one field opened by mistake is never hidden behind another's
 * refusal), the daily entries' employee and job class with their hours and
 * never a rate or a cost, and the job digest's crew by job (get_division_
 * figures, whole and searched). A read that fails is "could not be read",
 * never no one, none or no crew. Then what the model is told about who
 * worked (the daily entries' description and limits, and the job figures'
 * pointer to them), the job list's own reader at the sales level, the rules
 * when a page's tabs change, and the Mathis page's starting questions
 * (mathis.html) against the catalogue each login is given.
 *
 * No database: the job readers are swapped through jobs.js's own _deps, and
 * `sql` answers from fixtures. Every name and figure here is invented.
 */

const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
// A tool result as the model and the browser get it: without `used`, the
// turn ledger's record of what the call read, which api/ai/mathis.js keeps
// and never sends (scripts/test-mathis-turn-sources.js holds it to that).
const J = x => JSON.stringify(x && typeof x === 'object' && Array.isArray(x.used) ? Object.assign({}, x, { used: undefined }) : x);

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
delete process.env.ANTHROPIC_API_KEY;
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { neon: () => () => Promise.reject(new Error('no database in this test')) },
};

const data    = require(root('api/lib/mathis-data'));
const jobsMod = require(root('api/lib/mathis-data/jobs.js'));
const tools_  = require(root('api/lib/mathis-tools.js'));
const digests = require(root('api/lib/mathis-digests.js'));
const mctx    = require(root('api/lib/mathis-context.js'));
const auth    = require(root('api/lib/auth.js'));

const COMPANY = 'FC';
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PAGE = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' };
// What a reply may never name for a division the login does not hold.
const NAMED = { turf: /Turf/i, paving: /Paving/i, kiewit: /Kiewit|Pinetree/i, mansio: /Mansio/i };

/** A login as the server builds one: the users row through accessFromRow (a
 *  'sales' value outside Turf and Paving is no access there), then authzFrom. */
function login(roles, opts = {}) {
  const row = { division_roles: roles, role: 'level1', is_platform_admin: !!opts.platformAdmin };
  return mctx.authzFrom({ userId: 7, username: 'tester', companyCode: COMPANY, ...auth.accessFromRow(row) });
}

// ── Fixtures: invented jobs, people and round figures ─────────────────────
const CARD = {
  turf:   { gc: 'Northwind Builders', pm: 'Avery Stone', super: 'Blake Rivers', estimator: 'Casey Lane', 'contract-type': 'Lump Sum' },
  paving: { gc: 'Eastgate Contractors', pm: 'Drew Hollow', super: 'Emery Banks', estimator: 'Finley Marsh', 'contract-type': 'Unit Price' },
  kiewit: { gc: 'Southpoint Constructors', pm: 'Gale Fenwick', super: 'Harper Quill', estimator: 'Indy Raines', 'contract-type': 'Time and Materials' },
  mansio: { gc: 'Westbrook General', pm: 'Jules Thorne', super: 'Kai Larkin', estimator: 'Lane Mercer', 'contract-type': 'Cost Plus' },
};
const JOB = { turf: 'Birch Park Courts', paving: 'Elm Street Lot', kiewit: 'Willow Pad', mansio: 'Aspen Yard' };
const ID  = { turf: 't1', paving: 'p1', kiewit: 'k1', mansio: 'm1' };
// The crew put on each job (the card's Assigned Employees), and each
// division's roster, kept apart so the one can be told from the other.
const CREW = {
  turf: ['Dana Field', 'Eli Brook'], paving: ['Mona Reed', 'Nico Dale'],
  kiewit: ['Opal Grant', 'Pax Hale'], mansio: ['Quinn Vale', 'Remy Shaw'],
};
const ROSTER = { turf: ['Sage Turner'], paving: ['Tate Young'], kiewit: ['Uma Vance'], mansio: ['Vic Ward'] };
const PROJECTS = Object.fromEntries(DIVS.map(d => [d, [{
  id: ID[d], 'project-name': JOB[d], 'job-number': ID[d].toUpperCase() + '-200', status: 'In Progress',
  client: 'Example County', 'city-state': 'Springfield, ST', 'start-date': '2026-09-01', 'end-date': '2027-03-01',
  'contract-value': '100000', prevailing_wage: true, assigned_employees: CREW[d].slice(), assigned_equipment: [],
  ...CARD[d], bidItems: [],
}]]));
// The card's six people and terms as Mathis names them, with the value each
// job holds.
const FIELDS = ['gc', 'pm', 'superintendent', 'estimator', 'contract_type', 'prevailing_wage'];
const LABEL = { gc: 'GC', pm: 'PM', superintendent: 'Superintendent', estimator: 'Estimator', contract_type: 'Contract type', prevailing_wage: 'Prevailing wage' };
const expected = (d, f) => (f === 'superintendent' ? CARD[d].super : f === 'contract_type' ? CARD[d]['contract-type']
  : f === 'prevailing_wage' ? true : CARD[d][f]);

// Rates and costs no level below 3 may see: odd figures, so a leak is plain.
const RATE = { Operator: 47.25, Laborer: 39.5 };
function entry(d, date, employee, jobClass, hours) {
  const rate = RATE[jobClass];
  return { date, division: d, project_id: ID[d], cost_code: '100', sub_code: 'A', field_type: 'labor',
    quantity: 0, labor_hours: hours, crew_size: 0, equipment: null, equip_hours: 0, material: null, supplier: null,
    po_num: null, units_purchased: 0, employee, job_class: jobClass, rate,
    labor_cost: hours * rate, equip_cost: 0, material_cost: 0, total_cost: hours * rate };
}
// Last week is Monday 2026-12-14 to Sunday 2026-12-20.
const DAILY = DIVS.flatMap(d => [
  entry(d, '2026-12-15', CREW[d][0], 'Operator', 8),
  entry(d, '2026-12-16', CREW[d][0], 'Operator', 8),
  entry(d, '2026-12-15', CREW[d][1], 'Laborer', 10),
  entry(d, '2026-12-07', CREW[d][0], 'Operator', 6),   // the week before
]);
// Every rate and cost figure in the fixture, as text.
const MONEY_TEXT = [...new Set(DAILY.flatMap(r => [r.rate, r.labor_cost, r.total_cost]))].map(String);
const moneyIn = s => MONEY_TEXT.filter(m => s.includes(m));

// ── The stubbed database and job readers ──────────────────────────────────
const KEYS = {
  turf:   { index: 'fct_projects_index', prefix: 'fct_project_', lists: 'fct_lists' },
  paving: { index: 'fct_paving_projects_index', prefix: 'fct_paving_project_', lists: 'fct_paving_lists' },
  kiewit: { index: 'fct_kiewit_projects_index', prefix: 'fct_kiewit_project_', lists: 'fct_kiewit_lists' },
  mansio: { index: 'fct_mansio_projects_index', prefix: 'fct_mansio_project_', lists: 'fct_mansio_lists' },
};
let opts = {};
const sql = (strings, ...values) => {
  const text = (Array.isArray(strings) ? strings.join('?') : String(strings)).replace(/\s+/g, ' ');
  if (/FROM daily_tracking/.test(text) && /employee, job_class/.test(text)) {
    if (opts.dailyThrows) return Promise.reject(new Error('connection reset'));
    // values: company, divisions, ids, from, from, to, to, cap.
    const [co, divs, ids, from, , to] = values;
    return Promise.resolve(DAILY.filter(r => co === COMPANY && divs.includes(r.division)
      && ids.map(String).includes(String(r.project_id)) && (!from || r.date >= from) && (!to || r.date <= to))
      .map(r => ({ ...r })));
  }
  if (/SELECT value FROM app_data/.test(text)) {
    const key = String(values[0] || '');
    for (const d of DIVS) {
      if (key === `${COMPANY}:${KEYS[d].index}`) return Promise.resolve([{ value: { ids: [ID[d]] } }]);
      if (key === `${COMPANY}:${KEYS[d].lists}`) {
        if (opts.listsThrow) return Promise.reject(new Error('connection reset'));
        return Promise.resolve([{ value: { employees: ROSTER[d].map(name => ({ name, job_class: 'Operator', prevailing_rate: 61.75, non_prevailing_rate: 43.25 })) } }]);
      }
    }
    return Promise.resolve([]);
  }
  if (/SELECT key, value FROM app_data/.test(text)) {
    return Promise.resolve((values[0] || []).map(k => {
      const s = String(k);
      const d = DIVS.find(x => s.startsWith(`${COMPANY}:${KEYS[x].prefix}`));
      if (!d) return null;
      const p = PROJECTS[d].find(x => x.id === s.slice(`${COMPANY}:${KEYS[d].prefix}`.length));
      return p ? { key: k, value: JSON.parse(JSON.stringify(p)) } : null;
    }).filter(Boolean));
  }
  return Promise.resolve([]);
};
const realDeps = Object.assign({}, jobsMod._deps);
jobsMod._deps.jobDivision = key => {
  const real = realDeps.jobDivision(key);
  if (!real) return null;
  return {
    key: real.key, name: real.name,
    read: async (s, co) => {
      if ((opts.readThrows || []).includes(key)) throw new Error('blob store unavailable');
      return co === COMPANY ? JSON.parse(JSON.stringify(PROJECTS[key] || [])) : [];
    },
  };
};
jobsMod._deps.readCsComplete = async () => new Map();
jobsMod._deps.buildFinancials = async (s, co, d, projects) => ({ perProject: new Map(projects.map(p => [p.id, { bid: 80000, actual: 40000, projected: 90000 }])) });
jobsMod._deps.readFinSettings = async () => null;
jobsMod._deps.readOvertime = async () => new Map();
jobsMod._deps.readManHours = async () => new Map();
jobsMod._deps.readArchived = async () => [];
jobsMod._deps.readArchivedEntries = async () => new Map();

const ctxOf = (authz, division = null) => ({ sql, companyCode: COMPANY, authz, division });
async function quiet(fn) {
  const realErr = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = realErr; }
}
async function q(authz, input, o = {}) {
  opts = o;
  try { return await quiet(() => data.runQuery(ctxOf(authz), input)); } finally { opts = {}; }
}
async function figures(authz, division, input = {}, o = {}) {
  opts = o;
  try { return await quiet(() => tools_.runTool(ctxOf(authz, division), 'get_division_figures', { division, ...input })); } finally { opts = {}; }
}

// The levels each division is checked at. Kiewit has no sales grant: a
// 'sales' value there is no access (auth.accessFromRow).
const OPEN = ['level1', 'level2', 'level3', 'admin'];
const levelsFor = d => (d === 'turf' || d === 'paving' ? ['sales', ...OPEN] : OPEN);
const who = (d, level) => login({ [d]: level });
const PLATFORM = login({}, { platformAdmin: true });
const NONE = login({ quarry: 'level3' });
const otherOf = d => (d === 'turf' ? 'paving' : 'turf');

(async () => {

// ── 1. A job's people and terms ───────────────────────────────────────────
console.log('\n══════════ 1. a job\'s people and terms, per level ══════════');
for (const d of DIVS) {
  for (const level of levelsFor(d)) {
    const a = who(d, level);
    for (const f of FIELDS) {
      const r = await q(a, { dataset: 'jobs', columns: ['job', f] });
      const row = (r.digest && r.digest.rows || [])[0] || {};
      if (level === 'sales') {
        const val = String(expected(d, f));
        assert(`${PAGE[d]} sales: ${LABEL[f]} is refused as the level's, by its label, and never sent`,
          !!r.error && /access level/.test(r.error) && new RegExp(`${LABEL[f]} needs level 1`).test(r.error)
            && !r.error.includes(f === 'prevailing_wage' || f === 'contract_type' ? f : '\u0000')
            && (f === 'prevailing_wage' || !J(r).includes(val)),
          J(r).slice(0, 400));
      } else {
        assert(`${PAGE[d]} ${level}: ${LABEL[f]} is given`,
          !r.error && row.job === JOB[d] && row[f] === expected(d, f), J(r).slice(0, 400));
      }
    }
  }
  // The platform admin, and the logins that do not hold the division.
  const pa = await q(PLATFORM, { dataset: 'jobs', columns: ['job', ...FIELDS], filters: [{ field: 'division', op: 'eq', value: d }] });
  const prow = ((pa.digest && pa.digest.rows) || [])[0] || {};
  assert(`${PAGE[d]} platform admin: all six are given`, FIELDS.every(f => prow[f] === expected(d, f)), J(prow));
}
for (const d of DIVS) {
  const people = [CARD[d].gc, CARD[d].pm, CARD[d].super, CARD[d].estimator, CARD[d]['contract-type']];
  const blockers = [['a login without the division', NONE], ['a login holding only another job division', login({ [otherOf(d)]: 'level3' })]];
  if (d === 'kiewit' || d === 'mansio') blockers.push([`a 'sales' value on ${PAGE[d]} (no access)`, login({ [d]: 'sales', [otherOf(d)]: 'level1' })]);
  for (const [name, a] of blockers) {
    for (const f of FIELDS) {
      const r = await q(a, { dataset: 'jobs', columns: ['job', f] });
      const s = J(r);
      assert(`${PAGE[d]}, ${name}: ${LABEL[f]} never reaches it, and the division is never named`,
        people.every(p => !s.includes(p)) && !s.includes(JOB[d]) && !NAMED[d].test(s), s.slice(0, 300));
    }
  }
}
{
  // The sales level keeps the job's identity: name, number, client,
  // city/state, dates and status.
  for (const d of ['turf', 'paving']) {
    const r = await q(who(d, 'sales'), { dataset: 'jobs', columns: ['job', 'job_number', 'status', 'client', 'location', 'start_date', 'end_date'] });
    const row = ((r.digest && r.digest.rows) || [])[0] || {};
    assert(`${PAGE[d]} sales: the job's name, number, status, client, city/state and dates are still given`,
      row.job === JOB[d] && row.job_number === 'T1-200'.replace('T1', ID[d].toUpperCase()) && row.status === 'In Progress'
        && row.client === 'Example County' && row.location === 'Springfield, ST' && row.start_date === '2026-09-01' && row.end_date === '2027-03-01',
      J(r).slice(0, 400));
    // Its plain list, and a list naming no columns, carry none of the card.
    const plain = await q(who(d, 'sales'), { dataset: 'jobs' });
    const s = J(plain);
    assert(`${PAGE[d]} sales: its plain job list carries none of the people or terms`,
      !!plain.digest && [CARD[d].gc, CARD[d].pm, CARD[d].super, CARD[d].estimator, CARD[d]['contract-type']].every(p => !s.includes(p))
        && !(plain.digest.columns || []).some(c => FIELDS.includes(c.key)), s.slice(0, 300));
    // Filtering, grouping or sorting on one is refused just the same.
    const byFilter = await q(who(d, 'sales'), { dataset: 'jobs', filters: [{ field: 'pm', op: 'eq', value: CARD[d].pm }] });
    const byGroup = await q(who(d, 'sales'), { dataset: 'jobs', group_by: ['superintendent'], metrics: [{ fn: 'count' }] });
    const bySort = await q(who(d, 'sales'), { dataset: 'jobs', columns: ['job'], sort: { by: 'gc', dir: 'asc' } });
    assert(`${PAGE[d]} sales: a filter, a grouping or a sort on them is refused the same way`,
      [byFilter, byGroup, bySort].every(x => !!x.error && /access level/.test(x.error))
        && ![byFilter, byGroup, bySort].some(x => J(x).includes(CARD[d].super) || J(x).includes(CARD[d].gc)),
      J([byFilter.error, byGroup.error, bySort.error]));
  }
  // A login with the sales level on Turf and level 1 on Paving: Paving's
  // superintendent, Turf left out by name with the level as the reason.
  const mixed = login({ turf: 'sales', paving: 'level1' });
  const r = await q(mixed, { dataset: 'jobs', columns: ['job', 'superintendent'] });
  const ex = ((r.digest && r.digest.excludedDivisions) || []).find(e => e.division === 'Turf Management');
  assert('Turf sales with Paving level 1: Paving\'s superintendent is given',
    r.digest && r.digest.rows.length === 1 && r.digest.rows[0].superintendent === CARD.paving.super, J(r).slice(0, 400));
  assert('  and Turf is left out with its level as the reason — never as having no superintendent',
    ex && /Superintendent needs level 1 or above in this division; this login holds the sales level/.test(ex.reason)
      && !J(r).includes(CARD.turf.super), J(r && r.digest && r.digest.excludedDivisions));
  assert('  and the model is told to say the level does not include it, never none',
    r.digest && (r.digest.limits || []).some(l => /tell the user their level does not include a job's people or terms in that division — never that the job has none, no PM or no superintendent/.test(l)));
  // A job list that could not be read is not a job with no superintendent.
  const down = await q(who('paving', 'level1'), { dataset: 'jobs', columns: ['job', 'superintendent'] }, { readThrows: ['paving'] });
  assert('a job list that could not be read is named as unreadable — never a job with no superintendent',
    !!down.error && /could not be read/.test(down.error) && !/no superintendent|none/i.test(down.error), J(down).slice(0, 300));
}

// ── 2. Who worked, as what, for how many hours ────────────────────────────
console.log('\n══════════ 2. who worked and their hours, per level ══════════');
const WEEK = { date_from: '2026-12-14', date_to: '2026-12-20' };
for (const d of DIVS) {
  for (const level of levelsFor(d)) {
    const a = who(d, level);
    const r = await q(a, { dataset: 'daily_entries', group_by: ['employee', 'job_class'],
      metrics: [{ fn: 'sum', field: 'labor_hours' }], filters: [{ field: 'job', op: 'eq', value: JOB[d] }], ...WEEK });
    const s = J(r);
    if (level === 'sales') {
      assert(`${PAGE[d]} sales: who worked is not given — refused, no name, hour or rate in it`,
        !!r.error && CREW[d].every(n => !s.includes(n)) && !moneyIn(s).length, s.slice(0, 300));
      continue;
    }
    const rows = (r.digest && r.digest.rows) || [];
    const by = Object.fromEntries(rows.map(x => [x.employee, x]));
    assert(`${PAGE[d]} ${level}: who worked last week, their job class and hours`,
      rows.length === 2 && by[CREW[d][0]] && by[CREW[d][0]].job_class === 'Operator' && by[CREW[d][0]].sum_labor_hours === 16
        && by[CREW[d][1]] && by[CREW[d][1]].job_class === 'Laborer' && by[CREW[d][1]].sum_labor_hours === 10,
      s.slice(0, 400));
    assert(`${PAGE[d]} ${level}:   with no rate or cost anywhere in it`,
      !!r.digest && !moneyIn(s).length && !(r.digest.columns || []).some(c => /rate|cost/.test(c.key)) && !s.includes('$'),
      J(moneyIn(s)) + ' ' + J(r.digest && r.digest.columns));
    // Each entry, listed.
    const list = await q(a, { dataset: 'daily_entries', columns: ['date', 'employee', 'job_class', 'labor_hours'], ...WEEK,
      filters: [{ field: 'employee', op: 'eq', value: CREW[d][0] }] });
    assert(`${PAGE[d]} ${level}:   and each entry listed by name, filtered by who worked`,
      list.digest && list.digest.rows.length === 2 && list.digest.rows.every(x => x.employee === CREW[d][0] && x.labor_hours === 8)
        && !moneyIn(J(list)).length, J(list).slice(0, 300));
    const rate = await q(a, { dataset: 'daily_entries', columns: ['employee', 'rate'] });
    const cost = await q(a, { dataset: 'daily_entries', group_by: ['employee'], metrics: [{ fn: 'sum', field: 'labor_cost' }] });
    const total = await q(a, { dataset: 'daily_entries', group_by: ['employee'], metrics: [{ fn: 'sum', field: 'total_cost' }] });
    if (level === 'level1' || level === 'level2') {
      assert(`${PAGE[d]} ${level}:   a pay rate, labor cost or total cost by person is refused as the level's`,
        [rate, cost, total].every(x => !!x.error && /access level/.test(x.error) && /needs level 3 or admin/.test(x.error))
          && ![rate, cost, total].some(x => moneyIn(J(x)).length), J([rate.error, cost.error, total.error]));
    } else {
      const rr = ((rate.digest && rate.digest.rows) || []).find(x => x.employee === CREW[d][1]);
      assert(`${PAGE[d]} ${level}:   the pay rate and labor cost are given`,
        rr && rr.rate === RATE.Laborer && cost.digest && cost.digest.rows.length === 2, J(rate).slice(0, 300));
    }
  }
  const pa = await q(PLATFORM, { dataset: 'daily_entries', group_by: ['employee'], metrics: [{ fn: 'sum', field: 'labor_cost' }],
    filters: [{ field: 'division', op: 'eq', value: d }] });
  assert(`${PAGE[d]} platform admin: who worked and what it cost`, pa.digest && pa.digest.rows.length === 2, J(pa).slice(0, 300));

  const blockers = [['a login without the division', NONE], ['a login holding only another job division', login({ [otherOf(d)]: 'level3' })]];
  if (d === 'kiewit' || d === 'mansio') blockers.push([`a 'sales' value on ${PAGE[d]} (no access)`, login({ [d]: 'sales', [otherOf(d)]: 'level1' })]);
  for (const [name, a] of blockers) {
    const r = await q(a, { dataset: 'daily_entries', group_by: ['employee', 'job_class'], metrics: [{ fn: 'sum', field: 'labor_hours' }],
      filters: [{ field: 'job', op: 'eq', value: JOB[d] }] });
    const s = J(r);
    assert(`${PAGE[d]}, ${name}: none of its crew or hours, and the division is never named`,
      CREW[d].every(n => !s.includes(n)) && !moneyIn(s).length && !NAMED[d].test(s), s.slice(0, 300));
  }
}
{
  // A read that fails is "could not be read" — never that nobody worked.
  const down = await q(who('turf', 'level1'), { dataset: 'daily_entries', group_by: ['employee'], metrics: [{ fn: 'sum', field: 'labor_hours' }] },
    { dailyThrows: true });
  assert('a daily read that fails is an error that says it could not be read — never no one worked',
    !!down.error && /could not be read just now/.test(down.error) && !down.digest, J(down).slice(0, 300));
}

// ── 3. The crew assigned to each job (the job digest) ─────────────────────
console.log('\n══════════ 3. the crew assigned to each job, per level ══════════');
for (const d of DIVS) {
  for (const level of levelsFor(d)) {
    const a = who(d, level);
    for (const search of [null, JOB[d]]) {
      const r = await figures(a, d, search ? { job: search } : {});
      const dg = r.digest || {};
      const em = dg.employees || null;
      const s = J(dg);
      const how = search ? 'searched' : 'whole';
      if (level === 'sales') {
        assert(`${PAGE[d]} sales (${how}): the crew by job is absent and marked as the level's, never an empty list`,
          !!em && em.assignedVisible === false && !('byJob' in em) && CREW[d].every(n => !s.includes(n)), J(em));
        assert(`${PAGE[d]} sales (${how}):   and none of the job's people or terms is in the digest`,
          [CARD[d].gc, CARD[d].pm, CARD[d].super, CARD[d].estimator, CARD[d]['contract-type']].every(p => !s.includes(p)), s.slice(0, 300));
        assert(`${PAGE[d]} sales (${how}):   its covers and limits say the level does not include them — never no crew`,
          (dg.covers || []).some(c => /who is assigned to each job/.test(c) && /NOT here/.test(c) && /access level \(sales\)/.test(c))
            && (dg.covers || []).some(c => /GC, PM, superintendent, estimator, contract type, prevailing-wage setting, the crew assigned to it/.test(c))
            && (dg.limits || []).some(l => /say their access level does not include it/.test(l) && /Never say the job has no crew, nobody assigned, no PM or no superintendent/.test(l)),
          J({ covers: dg.covers }));
      } else {
        const row = em && em.byJob && (em.byJob.rows || []).find(x => x.job === JOB[d]);
        assert(`${PAGE[d]} ${level} (${how}): the crew assigned to the job is given`,
          !!row && J(row.assigned.rows) === J(CREW[d]) && em.assignedVisible !== false, J(em));
        if (level === 'level1' || level === 'level2') {
          assert(`${PAGE[d]} ${level} (${how}):   with no pay rate, and pointed to the daily entries for who worked and their hours`,
            !s.includes('61.75') && !s.includes('43.25') && em.worked === null
              && (dg.covers || []).some(c => /pay rates and labor cost are NOT here/.test(c) && /who worked each day, their job class and their hours are in the daily entries/.test(c)),
            J({ em, covers: dg.covers }));
        }
      }
    }
  }
  const blockers = [['a login without the division', NONE], ['a login holding only another job division', login({ [otherOf(d)]: 'level3' })]];
  if (d === 'kiewit' || d === 'mansio') blockers.push([`a 'sales' value on ${PAGE[d]} (no access)`, login({ [d]: 'sales', [otherOf(d)]: 'level1' })]);
  for (const [name, a] of blockers) {
    const r = await figures(a, d);
    const s = J(r);
    assert(`${PAGE[d]}, ${name}: no digest, no crew, and the division is never named`,
      !!r.error && !r.digest && CREW[d].every(n => !s.includes(n)) && !NAMED[d].test(s), s.slice(0, 300));
  }
}
{
  // The crew roster that could not be read is named as unread — the sales
  // level's limit still says why the crew by job is not there.
  const r = await figures(who('turf', 'sales'), 'turf', {}, { listsThrow: true });
  const dg = r.digest || {};
  assert('a crew roster that could not be read is named as unread, and the sales level is still told its level leaves the crew out',
    (dg.unavailableParts || []).includes('the crew roster') && !dg.employees
      && (dg.limits || []).some(l => /Never say the job has no crew/.test(l)), J({ un: dg.unavailableParts, em: dg.employees }));
  // The platform admin gets the crew by job too.
  const pa = await figures(PLATFORM, 'paving');
  const row = pa.digest && pa.digest.employees && pa.digest.employees.byJob && pa.digest.employees.byJob.rows[0];
  assert('the platform admin gets the crew by job', !!row && J(row.assigned.rows) === J(CREW.paving), J(pa.digest && pa.digest.employees));
}

// ── 4. What each level is told exists ─────────────────────────────────────
console.log('\n══════════ 4. what each level is told exists ══════════');
for (const d of DIVS) {
  for (const level of levelsFor(d)) {
    const cat = data.catalogFor(who(d, level));
    const jobsFields = ((cat.find(x => x.key === 'jobs') || {}).fields || []).map(f => f.split(' ')[0]);
    const dailyFields = ((cat.find(x => x.key === 'daily_entries') || {}).fields || []).map(f => f.split(' ')[0]);
    if (level === 'sales') {
      assert(`${PAGE[d]} sales: told of the job's identity, not of its people and terms, and not of daily entries`,
        ['client', 'location', 'start_date'].every(f => jobsFields.includes(f)) && !FIELDS.some(f => jobsFields.includes(f)) && !dailyFields.length,
        J({ jobsFields, dailyFields }));
    } else if (level === 'level1' || level === 'level2') {
      assert(`${PAGE[d]} ${level}: told of the people and terms, and of who worked and as what — not of rates or costs`,
        FIELDS.every(f => jobsFields.includes(f)) && ['employee', 'job_class', 'labor_hours'].every(f => dailyFields.includes(f))
          && !['rate', 'labor_cost', 'total_cost'].some(f => dailyFields.includes(f)), J({ jobsFields, dailyFields }));
    } else {
      assert(`${PAGE[d]} ${level}: told of all of it, rates and costs included`,
        FIELDS.every(f => jobsFields.includes(f)) && ['employee', 'job_class', 'rate', 'labor_cost'].every(f => dailyFields.includes(f)),
        J({ jobsFields, dailyFields }));
    }
  }
}

// ── 5. What the model is told about who worked ────────────────────────────
// REGRESSION (review T-F2, 2026-12-21). The words handed to the model are
// what lets it answer "who worked": a daily-entries description or limit that
// still called employee and job class level 3's, or a job digest that no
// longer pointed level 1 and 2 to the daily entries, would have it refuse or
// hedge a question their level is given — and no scripted chat would notice.
console.log('\n══════════ 5. what the model is told about who worked ══════════');
for (const d of DIVS) {
  for (const level of ['level1', 'level2']) {
    const a = who(d, level);
    const about = (data.catalogFor(a).find(x => x.key === 'daily_entries') || {}).about || '';
    assert(`${PAGE[d]} ${level}: the daily entries are described as who worked each entry and as what`,
      /who worked it \(employee\) and as what \(job class\)/.test(about) && /who worked a job and how many hours is this dataset/.test(about)
        && !/at level 3 and admin also who worked/i.test(about), about.slice(0, 400));
    const r = await q(a, { dataset: 'daily_entries', group_by: ['employee'], metrics: [{ fn: 'sum', field: 'labor_hours' }], ...WEEK });
    const lim = (r.digest && r.digest.limits) || [];
    assert(`${PAGE[d]} ${level}:   and its limits give employee and job class from level 1 up, a rate and a cost at level 3`,
      lim.some(l => /employee and job_class are given from level 1 up/.test(l) && /rate and every cost field .*are level 3 and admin only/.test(l))
        && !lim.some(l => /employee, job_class, rate and every cost field are level 3/.test(l)),
      J(lim.filter(l => /employee|job_class/.test(l))));
    const f = await figures(a, d);
    const flim = (f.digest && f.digest.limits) || [];
    assert(`${PAGE[d]} ${level}:   and the job figures send it to the daily entries for who worked — never that it is withheld`,
      flim.some(l => /payVisible/.test(l) && /not withheld: read it from the daily entries/.test(l))
        && !flim.some(l => /no pay rates and no worked hours in this digest/.test(l)),
      J(flim.filter(l => /payVisible/.test(l))));
  }
}

// ── 6. The job list's reader, and the rules when a page's tabs change ────
// REGRESSION (review T-F4, 2026-12-21). The engine's per-field rule refuses
// the card's fields to the sales level; the job list's reader must not read
// them into its rows either, so nothing past the rule ever holds them. And
// each rule follows the page's tabs, not today's coincidences: these checks
// change a page's tab set (mathis-context.js JOB_PAGE_TABS) for the length of
// one check, as a page that stopped opening a tab would.
console.log('\n══════════ 6. the job list\'s reader, and the rules when a page\'s tabs change ══════════');
{
  const jobsDs = jobsMod.datasets.find(x => x.key === 'jobs');
  for (const d of ['turf', 'paving']) {
    const people = [CARD[d].gc, CARD[d].pm, CARD[d].super, CARD[d].estimator, CARD[d]['contract-type']];
    const load = (level, tier) => quiet(() => jobsDs.load(ctxOf(who(d, level)),
      { divisions: [d], from: null, to: null, tiers: new Map([[d, tier]]), fields: ['job', ...FIELDS] }));
    const s = await load('sales', 'sales');
    const sRows = Array.isArray(s) ? s : (s && s.rows) || [];
    assert(`${PAGE[d]} sales: the job list's reader leaves the people and terms out of its rows — never read in to be cut later`,
      sRows.length === 1 && sRows[0].job === JOB[d] && FIELDS.every(f => !(f in sRows[0])) && people.every(p => !J(sRows).includes(p)),
      J(sRows).slice(0, 400));
    const b = await load('level1', 'basic');
    const bRows = Array.isArray(b) ? b : (b && b.rows) || [];
    assert(`${PAGE[d]} level 1:   while level 1's rows carry them`,
      bRows.length === 1 && FIELDS.every(f => bRows[0][f] === expected(d, f)), J(bRows).slice(0, 400));
  }
}
{
  const TABS = mctx.JOB_PAGE_TABS.turf;
  const saved = { level1: TABS.level1, sales: TABS.sales };
  const a = () => who('turf', 'level1');
  try {
    // A level 1 page that no longer opened the Project Dashboard (the card),
    // keeping Daily Entry.
    TABS.level1 = ['schedule', 'po', 'mob-entry'];
    const gc = await q(a(), { dataset: 'jobs', columns: ['job', 'gc'] });
    assert('a level 1 page without the card: the job\'s people and terms are refused there, by the tab',
      !!gc.error && /GC/.test(gc.error) && !J(gc).includes(CARD.turf.gc), J(gc).slice(0, 300));
    const f = await figures(a(), 'turf');
    const em = f.digest && f.digest.employees;
    assert('  and the crew by job is absent and marked as not given — never an empty list',
      !!em && em.assignedVisible === false && !('byJob' in em) && CREW.turf.every(n => !J(f.digest).includes(n)), J(em));
    const w = await q(a(), { dataset: 'daily_entries', group_by: ['employee'], metrics: [{ fn: 'sum', field: 'labor_hours' }], ...WEEK });
    assert('  while who worked is still given, from Daily Entry',
      !!w.digest && w.digest.rows.length === 2 && CREW.turf.every(n => w.digest.rows.some(x => x.employee === n)), J(w).slice(0, 300));

    // A level 1 page with the card and Daily Entry but no Schedule tab.
    TABS.level1 = ['info', 'po', 'mob-entry'];
    const w2 = await q(a(), { dataset: 'daily_entries', group_by: ['employee', 'job_class'], metrics: [{ fn: 'sum', field: 'labor_hours' }], ...WEEK });
    assert('a level 1 page without the Schedule tab still gives who worked and as what — the card and Daily Entry show it',
      !!w2.digest && w2.digest.rows.length === 2 && w2.digest.rows.every(x => !!x.employee && !!x.job_class), J(w2).slice(0, 300));

    // A level 1 page whose only daily view was the Schedule tab's production.
    TABS.level1 = ['schedule', 'po'];
    const hours = await q(a(), { dataset: 'daily_entries', group_by: ['job'], metrics: [{ fn: 'sum', field: 'labor_hours' }], ...WEEK });
    const w3 = await q(a(), { dataset: 'daily_entries', group_by: ['employee'], metrics: [{ fn: 'sum', field: 'labor_hours' }], ...WEEK });
    assert('a level 1 page whose only daily view is the Schedule: the hours by job are given',
      !!hours.digest && hours.digest.rows.length === 1 && hours.digest.rows[0].sum_labor_hours === 26, J(hours).slice(0, 300));
    assert('  but who worked is refused there, by the tab — no name reaches it',
      !!w3.error && /Employee/.test(w3.error) && CREW.turf.every(n => !J(w3).includes(n)), J(w3).slice(0, 300));

    // A sales page that opened the card: the owner's answer is level 1 up
    // only, whatever the sales level's tabs.
    TABS.level1 = saved.level1;
    TABS.sales = [...saved.sales, 'info'];
    const s = who('turf', 'sales');
    const sf = await figures(s, 'turf');
    const sem = sf.digest && sf.digest.employees;
    const sgc = await q(s, { dataset: 'jobs', columns: ['job', 'pm'] });
    assert('a sales page that opened the card still gets no crew by job, marked as its level\'s',
      !!sem && sem.assignedVisible === false && !('byJob' in sem) && CREW.turf.every(n => !J(sf.digest).includes(n)), J(sem));
    assert('  and no PM', !!sgc.error && /PM needs level 1/.test(sgc.error) && !J(sgc).includes(CARD.turf.pm), J(sgc).slice(0, 300));
  } finally {
    TABS.level1 = saved.level1;
    TABS.sales = saved.sales;
  }
}

// ── 7. The Mathis page's starting questions, per level ────────────────────
// REGRESSION (review T-F1, 2026-12-21). The page offers a starting question
// only where the catalogue says the login can read what it needs, "so a
// suggestion is never a question that will be refused". Since a job's PM is
// level 1 up, "Active jobs with their start dates and PMs" was offered to
// every Turf and Paving sales login and then refused. The page's own STARTS
// and startsFor, against the catalogue the server builds for each login: no
// jobs question offered names a job field the login is not given (by its
// label: a word match, so only the job list, whose labels are the card's
// own; "production rates" elsewhere is not the pay Rate).
console.log('\n══════════ 7. the Mathis page\'s starting questions, per level ══════════');
{
  const fs = require('fs');
  const moduleApi = require(root('api/ai/mathis-module.js'));
  const html = fs.readFileSync(root('mathis.html'), 'utf8');
  const pick = re => { const m = html.match(re); if (!m) throw new Error(`mathis.html no longer has ${re}`); return m[0]; };
  const page = new Function(`${pick(/const STARTS = \[[\s\S]*?\];/)}\n${pick(/const RANK = \{[^}]*\};/)}\n`
    + `${pick(/function startsFor\(c\) \{[\s\S]*?\n    \}/)}\nreturn { STARTS, startsFor };`)();
  // The catalogue as GET ?catalog builds it (api/ai/mathis-module.js).
  const catalogueOf = authz => ({
    fieldOnly: false,
    divisions: moduleApi.levelsFor(authz, mctx.divisionScope(authz)),
    datasets: data.catalogFor(authz).map(x => ({ key: x.key, bestTier: x.bestTier })),
  });
  const wordsOf = label => new RegExp(`\\b${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}s?\\b`, 'i');
  const logins = [];
  for (const d of DIVS) for (const level of levelsFor(d)) logins.push([`${PAGE[d]} ${level}`, who(d, level)]);
  logins.push(['Turf sales with Paving level 1', login({ turf: 'sales', paving: 'level1' })]);
  for (const [name, a] of logins) {
    const offered = page.startsFor(catalogueOf(a));
    const cat = data.catalogFor(a);
    const bad = [];
    for (const question of offered) {
      const s = page.STARTS.find(x => x.q === question);
      if (s.ds !== 'jobs') continue;
      const ds = data.registry.get(s.ds);
      const given = new Set(((cat.find(x => x.key === s.ds) || {}).fields || []).map(f => f.split(' ')[0]));
      for (const [key, f] of Object.entries(ds.fields)) {
        if (!given.has(key) && f.label && wordsOf(f.label).test(question)) bad.push(`${question} → ${f.label}`);
      }
    }
    assert(`${name}: every jobs question offered asks only for what the login is given`, !bad.length, J({ offered, bad }));
  }
  for (const d of ['turf', 'paving']) {
    const a = who(d, 'sales');
    const offered = page.startsFor(catalogueOf(a));
    const jobsQ = offered.filter(x => (page.STARTS.find(s => s.q === x) || {}).ds === 'jobs');
    assert(`${PAGE[d]} sales: a jobs question is still offered, and it is not the PM one`,
      jobsQ.length === 1 && !/\bPMs?\b/.test(jobsQ[0]), J(offered));
    const r = await q(a, { dataset: 'jobs', columns: ['job', 'start_date', 'client'], filters: [{ field: 'status', op: 'eq', value: 'In Progress' }] });
    assert(`${PAGE[d]} sales:   and asked, it is answered — the job, its start date and its client`,
      !!r.digest && r.digest.rows.length === 1 && r.digest.rows[0].client === 'Example County' && r.digest.rows[0].start_date === '2026-09-01',
      J(r).slice(0, 300));
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
