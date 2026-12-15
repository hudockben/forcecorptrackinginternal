#!/usr/bin/env node
'use strict';
/**
 * Labor analytics for the Executive division's Labor tab
 * (api/labor-analytics.js, api/lib/labor-metrics.js), over a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-labor-analytics-sql.js
 *
 * Checked:
 *   - it ties to each division's own Labor Analytics tab: the pages'
 *     _buildLaborAgg (word for word the same on Turf, Paving and Kiewit) is
 *     run over the same daily entries, read as the pages read them, and
 *     every employee's hours, cost, average rate, rate range, days, last
 *     day, jobs, top job class, and the job, cost-code, job-class and month
 *     breakdowns match, for all time, a year and a range of dates;
 *   - which entries count: a name with spaces around it is the same name;
 *     no name, no hours or negative hours is no entry; a rate of 0 counts
 *     the hours but not the rate; only jobs on the division's job list
 *     (its index, or the old single list where there is none), not an
 *     archived Turf job, a deleted job or a job off the list;
 *   - the company: one person across divisions when the names match with
 *     case and spacing folded, and each employee's other divisions;
 *   - one employee's daily entries on one job, in the period; a job off
 *     the list, an unknown division or no name is refused;
 *   - a division whose jobs cannot be read is marked, and the others stand;
 *   - who may read it: the Executive division only; the period's checks.
 *
 * Only this test's rows (company TESTLABR) are written, and they are taken off.
 */

const fs     = require('fs');
const vm     = require('vm');
const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const url = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (url.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }
const CO = 'TESTLABR';

let passed = 0, failed = 0;
function ok(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`); }
}
const near = (a, b, eps) => a != null && b != null && Math.abs(a - b) <= (eps || 1e-6);

const pool = new Pool({ connectionString: url, max: 4 });
const lazy = (text, params) => {
  let p = null;
  const go = () => (p = p || pool.query(text, params).then(r => r.rows));
  return { then: (a, b) => go().then(a, b), catch: b => go().catch(b) };
};
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return lazy(strings, vals[0] || []);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return lazy(text, vals);
};

const EXEC = { companyCode: CO, userId: 1, username: 'exec', role: 'level1', isPlatformAdmin: false, divisionRoles: { executive: 'level1' } };
let PAYLOAD = EXEC;
const AUTH = path.join(ROOT, 'api/lib/auth.js');
const realAuth = require(AUTH);
const authStub = Object.assign({}, realAuth, { requireAuth: async () => PAYLOAD });
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === AUTH) return authStub;
  return orig.apply(this, arguments);
};
process.env.DATABASE_URL = url;
const handler = require(path.join(ROOT, 'api/labor-analytics.js'));
const L = require(path.join(ROOT, 'api/lib/labor-metrics.js'));

const call = query => new Promise((resolve, reject) => {
  const req = { method: 'GET', query: query || {}, headers: { authorization: 'Bearer t' }, body: {} };
  const res = {
    setHeader() {}, status(c) { this._c = c; return this; },
    json(o) { resolve({ code: this._c || 200, body: o }); return this; },
    end() { resolve({ code: this._c || 200, body: null }); return this; },
  };
  Promise.resolve(handler(req, res)).catch(reject);
});
const q = (text, params) => pool.query(text, params || []).then(r => r.rows);
const seed = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [`${CO}:${key}`, JSON.stringify(value)]);

async function cleanup() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [`${CO}:%`]);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
}

// ── The division pages' own figures: _buildLaborAgg, from the pages ──
const PAGES = { turf: 'tracker.html', paving: 'paving.html', kiewit: 'kiewit-pinetree.html', mansio: 'kiewit-mansio.html' };
function lift(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const a = src.indexOf('function _buildLaborAgg(');
  const b = src.indexOf('\nfunction _laborSetSort(', a);
  return a < 0 || b < 0 ? null : src.slice(a, b);
}
const LIFTED = Object.fromEntries(Object.entries(PAGES).map(([d, f]) => [d, lift(f)]));
// The page's own read of a daily row (api/daily-rows.js dbRowToFrontend):
// the numbers as Postgres's text, the date as YYYY-MM-DD.
const asPageRow = r => ({
  _projectId: r.project_id, date: r.date, employee: r.employee || '', cost_code: r.cost_code || '', sub_code: r.sub_code || '',
  job_class: r.job_class || '', rate: r.rate != null ? String(r.rate) : '', labor_hours: r.labor_hours != null ? String(r.labor_hours) : '',
});
async function pageAgg(division, jobs, filters) {
  const rows = await q(`SELECT project_id, TO_CHAR(date, 'YYYY-MM-DD') AS date, employee, cost_code, sub_code, job_class, rate, labor_hours
    FROM daily_tracking WHERE company_code = $1 AND division = $2 ORDER BY project_id, date, id`, [CO, division]);
  const projectsList = jobs.map(j => Object.assign({}, j, { dailyRows: rows.filter(r => r.project_id === j.id).map(asPageRow) }));
  const ctx = vm.createContext({ projectsList });
  vm.runInContext(`${LIFTED[division]}\nthis.__agg = _buildLaborAgg(${JSON.stringify(filters || {})});`, ctx);
  return ctx.__agg;
}

// ── The company ──
// Turf: on its index t1, t2, an archived t3 and a deleted tdel; tgone has
// entries but is on no list. Paving has no index, only the old single list.
const TURF_JOBS = [
  { id: 't1', 'project-name': 'Hempfield Softball', 'job-number': '26101', status: 'In Progress' },
  { id: 't2', 'project-name': 'Maple Ave Fields', 'job-number': '', job_number: '26102', status: 'Complete' },   // the old field
];
const PAVING_JOBS = [{ id: 'p1', 'project-name': 'Route 30 Overlay', 'job-number': '26201', status: 'Active' }];
const KIEWIT_JOBS = [{ id: 'k1', 'project-name': 'Pinetree Haul Road', 'job-number': '26301', status: 'In Progress' }];
// Kiewit Mansio: k1 has Pinetree's job's id on purpose, and is a job of its own.
const MANSIO_JOBS = [
  { id: 'k1', 'project-name': 'Mansio Lots 1-10', 'job-number': '26401', status: 'In Progress' },
  { id: 'm2', 'project-name': 'Mansio Lots 11-20', 'job-number': '26402', status: 'Awarded' },
];
const MARKUP = 'Ann <b>Lee</b> & $1';

// [division, job, date, employee, hours, rate, cost code, job class]
const ENTRIES = [
  ['turf', 't1', '2025-11-03', 'Sam Ortiz', 8, 45, '0100', 'Hourly'],
  ['turf', 't1', '2026-03-02', 'Sam Ortiz', 8, 45, '0100', 'Hourly'],
  ['turf', 't1', '2026-03-03', ' Sam Ortiz  ', 6.5, 50, '0200', '  Hourly '],   // spaces round the name and class
  ['turf', 't2', '2026-03-03', 'Sam Ortiz', 2, 45, '0300', 'Operator'],        // the same day on another job
  ['turf', 't2', '2026-04-10', 'Sam Ortiz', 3, 0, '0300', 'Operator'],         // no rate: hours, no cost
  ['turf', 't2', '2026-04-11', 'Sam Ortiz', 4, 45, '', ''],                    // no cost code, no class
  ['turf', 't1', '2026-05-04', MARKUP, 10, 30.25, ' 0100', 'Laborer'],              // a cost code with a space: as typed
  ['turf', 't1', '2026-05-05', MARKUP, 0, 30, '0100', 'Laborer'],                    // no hours
  ['turf', 't1', '2026-05-06', MARKUP, -2, 30, '0100', 'Laborer'],                   // negative hours
  ['turf', 't1', '2026-05-07', '', 9, 30, '0100', 'Laborer'],                        // no name
  ['turf', 't1', '2026-05-08', '   ', 9, 30, '0100', 'Laborer'],                     // only spaces
  ['turf', 't3', '2026-05-04', 'Sam Ortiz', 50, 45, '0100', 'Hourly'],         // archived job
  ['turf', 'tdel', '2026-05-04', 'Sam Ortiz', 60, 45, '0100', 'Hourly'],       // deleted job
  ['turf', 'tgone', '2026-05-04', 'Sam Ortiz', 70, 45, '0100', 'Hourly'],      // a job on no list
  ['turf', 'p1', '2026-05-04', 'Sam Ortiz', 80, 45, '0100', 'Hourly'],         // a paving job's id, in Turf
  ['paving', 'p1', '2026-03-03', 'sam  ortiz', 5, 40, 'P100', 'Raker'],        // the same person, case and spacing
  ['paving', 'p1', '2026-06-01', 'Dana Pierce', 7.25, 45, 'P100', 'Screed'],
  ['paving', 'p1', '2026-06-02', 'Dana Pierce', 8, 47.5, 'P200', 'Screed'],
  ['kiewit', 'k1', '2026-07-01', 'Lee Moreno', 10, 55, 'K1', 'Operator'],
  ['kiewit', 'k1', '2027-01-04', 'Lee Moreno', 9, 55, 'K1', 'Operator'],           // next year
  ['mansio', 'k1', '2026-07-02', 'Lee Moreno', 6, 52, 'M1', 'Setter'],             // Pinetree's Lee, on Mansio's k1
  ['mansio', 'm2', '2026-07-03', 'Rae Quinn', 8, 48, 'M2', 'Setter'],
  ['mansio', 'p1', '2026-07-06', 'Rae Quinn', 30, 48, 'M2', 'Setter'],             // a paving job's id, in Mansio
];
// The jobs on each division's list: an entry counts only on one of these.
const ON_LIST = { turf: ['t1', 't2'], paving: ['p1'], kiewit: ['k1'], mansio: ['k1', 'm2'] };

async function seedAll() {
  await seed('fct_projects_index', ['t1', 't2', 't3', 'tdel', 'tmissing']);   // tmissing: on the index, no record
  for (const j of TURF_JOBS) await seed(`fct_project_${j.id}`, j);
  await seed('fct_project_t3', { id: 't3', 'project-name': 'Old Field', archived: true });
  await seed('fct_project_tdel', null);
  await seed('fct_project_tgone', { id: 'tgone', 'project-name': 'Off the list' });
  await seed('fct_paving_projects', PAVING_JOBS);
  await seed('fct_kiewit_projects_index', { ids: ['k1'] });                      // the index's other shape
  await seed('fct_kiewit_project_k1', KIEWIT_JOBS[0]);
  await seed('fct_mansio_projects_index', MANSIO_JOBS.map(j => j.id));
  for (const j of MANSIO_JOBS) await seed(`fct_mansio_project_${j.id}`, j);
  for (const [d, job, date, emp, h, rate, cc, jc] of ENTRIES) {
    await q(`INSERT INTO daily_tracking (company_code, division, project_id, date, employee, labor_hours, rate, cost_code, job_class, sub_code, field_type, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Sub','Production',NOW())`, [CO, d, job, date, emp, h, rate, cc, jc]);
  }
}

// One employee of the API against the page's figures for them.
function compare(label, apiPerson, page) {
  const avg = page.rates.length ? page.rates.reduce((s, v) => s + v, 0) / page.rates.length : null;
  const topJC = Object.entries(page.jobClasses).sort((x, y) => y[1].hours - x[1].hours)[0];
  const bad = [];
  const chk = (what, a, b) => { if (!(a === b || near(a, b))) bad.push(`${what}: api ${JSON.stringify(a)} page ${JSON.stringify(b)}`); };
  chk('hours', apiPerson.hours, page.hours);
  chk('cost', apiPerson.cost, page.cost);
  chk('avgRate', apiPerson.avgRate, avg);
  chk('minRate', apiPerson.minRate, page.rates.length ? Math.min(...page.rates) : null);
  chk('maxRate', apiPerson.maxRate, page.rates.length ? Math.max(...page.rates) : null);
  chk('days', apiPerson.days, page.dates.size);
  chk('last', apiPerson.last, page.lastWorked);
  chk('jobs', apiPerson.jobs, page.projects.size);
  chk('topJobClass', apiPerson.topJobClass, topJC ? topJC[0] : null);
  const by = (list, key) => Object.fromEntries(list.map(x => [x[key], { hours: x.hours, cost: x.cost }]));
  const same = (what, a, b) => {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
      if (!a[k] || !b[k]) { bad.push(`${what} ${JSON.stringify(k)}: api ${JSON.stringify(a[k])} page ${JSON.stringify(b[k])}`); continue; }
      chk(`${what} ${k} hours`, a[k].hours, b[k].hours);
      chk(`${what} ${k} cost`, a[k].cost, b[k].cost);
    }
  };
  same('job', by(apiPerson.jobList, 'name'), page.projectDetail);
  same('cost code', by(apiPerson.costCodes, 'name'), page.costCodeDetail);
  same('job class', by(apiPerson.jobClasses, 'name'), page.jobClasses);
  same('month', by(apiPerson.months, 'month'), page.monthlyData);
  ok(label, !bad.length, bad);
}

async function tieOut(title, query, filters) {
  console.log(`\nThe division tabs' own figures, ${title}`);
  const r = await call(query);
  ok(`${title}: answered`, r.code === 200 && r.body.ok, r.body);
  if (!(r.code === 200 && r.body.ok)) return null;
  const jobsFor = { turf: TURF_JOBS, paving: PAVING_JOBS, kiewit: KIEWIT_JOBS, mansio: MANSIO_JOBS };
  for (const d of r.body.divisions) {
    const agg = await pageAgg(d.key, jobsFor[d.key], filters);
    const names = Object.keys(agg).sort();
    ok(`${title}, ${d.name}: the same employees as its tab (${names.length})`,
      JSON.stringify(d.people.map(p => p.name).sort()) === JSON.stringify(names), { api: d.people.map(p => p.name), page: names });
    for (const p of d.people) if (agg[p.name]) compare(`${title}, ${d.name}, ${p.name}: every figure as its tab has it`, p, agg[p.name]);
    const th = names.reduce((s, n) => s + agg[n].hours, 0), tc = names.reduce((s, n) => s + agg[n].cost, 0);
    ok(`${title}, ${d.name}: its totals are its tab's (${th} hrs, $${tc.toFixed(2)})`, near(d.hours, th) && near(d.cost, tc), { hours: d.hours, cost: d.cost });
    ok(`${title}, ${d.name}: its employee count is its tab's`, d.employees === names.length, d.employees);
  }
  return r.body;
}

(async () => {
  try { await pool.query('SELECT 1 FROM daily_tracking LIMIT 1'); }
  catch (err) {
    console.log(`no test Postgres at ${url.replace(/:[^:@/]*@/, ':***@')} (${err.message.split('\n')[0]}) — skipping`);
    await pool.end();
    return;
  }
  try {
    await cleanup();
    await seedAll();

    console.log('\nThe four pages');
    ok('Turf, Paving, Kiewit Pinetree and Kiewit Mansio have _buildLaborAgg, word for word the same',
      LIFTED.turf && LIFTED.turf === LIFTED.paving && LIFTED.turf === LIFTED.kiewit && LIFTED.turf === LIFTED.mansio);

    console.log('\nThe job lists, as the Executive report reads them');
    const report = require(path.join(ROOT, 'api/executive/report.js'));
    const shape = list => list.map(p => [String(p.id), p['project-name'], report.projJob(p), report.projStatus(p)]);
    for (const d of L.LABOR_DIVISIONS) {
      const light = await L.readJobList(neonShim(), CO, d.key);
      const full = await report.TIER_DIVISIONS.find(x => x.key === d.key).read(neonShim(), CO);
      ok(`${d.name}: the light reader lists what readProjectBlobs lists (${full.length} job${full.length === 1 ? '' : 's'})`,
        full.length > 0 && JSON.stringify(shape(light)) === JSON.stringify(shape(full)), { light: shape(light), full: shape(full) });
    }
    ok('…Turf: t1 and t2, not the archived, deleted or missing ones', shape(await L.readJobList(neonShim(), CO, 'turf')).map(j => j[0]).join(',') === 't1,t2');
    ok('…the old job-number field read as the report reads it', shape(await L.readJobList(neonShim(), CO, 'turf'))[1][2] === '26102');

    const all = await tieOut('all time', {}, {});
    await tieOut('2026', { year: '2026' }, { dateFrom: '2026-01-01', dateTo: '2026-12-31' });
    await tieOut('2026-03-03 to 2026-06-01', { from: '2026-03-03', to: '2026-06-01' }, { dateFrom: '2026-03-03', dateTo: '2026-06-01' });
    await tieOut('from 2026-04-01', { from: '2026-04-01' }, { dateFrom: '2026-04-01' });

    console.log('\nWhich entries count');
    const turf = all.divisions.find(d => d.key === 'turf');
    const sam = turf.people.find(p => p.name === 'Sam Ortiz');
    ok('a name with spaces round it is the same employee', turf.people.filter(p => /Sam/.test(p.name)).length === 1 && sam.hours === 31.5, turf.people.map(p => [p.name, p.hours]));
    ok('an archived job, a deleted job and a job on no list are not counted', sam.jobList.map(j => j.id).sort().join(',') === 't1,t2', sam.jobList);
    ok('another division\'s job id is not counted in Turf', !sam.jobList.some(j => j.id === 'p1'));
    ok('a rate of 0 counts its hours but not its rate: $45–$50, avg of the rates above 0',
      sam.minRate === 45 && sam.maxRate === 50 && near(sam.avgRate, (45 * 4 + 50) / 5) && near(sam.cost, 8 * 45 + 8 * 45 + 6.5 * 50 + 2 * 45 + 4 * 45), sam);
    ok('the same day on two jobs is one day worked', sam.days === 5, sam.days);
    ok('a job class with spaces round it is the same class', sam.jobClasses.map(c => c.name).join('|') === 'Hourly|Operator', sam.jobClasses);
    const ann = turf.people.find(p => p.name === MARKUP);
    ok('no hours, negative hours, no name and only spaces are no entry', ann && ann.hours === 10 && turf.employees === 2, turf.people.map(p => p.name));
    ok('a cost code is as typed', ann.costCodes.map(c => c.name).join('|') === ' 0100', ann.costCodes);
    const t1 = sam.jobList.find(j => j.id === 't1');
    ok('each job carries its name, number, status, days and dates',
      JSON.stringify(Object.assign({}, t1, { avgRate: 0 })) === JSON.stringify({ id: 't1', name: 'Hempfield Softball', number: '26101', status: 'In Progress',
        hours: 22.5, cost: 1045, days: 3, first: '2025-11-03', last: '2026-03-03', avgRate: 0, minRate: 45, maxRate: 50 }) && near(t1.avgRate, (45 + 45 + 50) / 3), t1);
    ok('jobs, cost codes and classes most hours first; months newest first',
      sam.jobList[0].id === 't1' && sam.costCodes[0].name === '0100' && sam.months.map(m => m.month).join(',') === '2026-04,2026-03,2025-11', sam);
    ok('the old single list counts where a division has no index', all.divisions.find(d => d.key === 'paving').jobs === 1);
    const pineD = all.divisions.find(d => d.key === 'kiewit'), manD = all.divisions.find(d => d.key === 'mansio');
    const pineLee = pineD.people.find(p => p.name === 'Lee Moreno'), manLee = manD.people.find(p => p.name === 'Lee Moreno');
    const rae = manD.people.find(p => p.name === 'Rae Quinn');
    ok('Kiewit Mansio counts its own entries on its own jobs: Lee\'s 6 hours on its k1, not Pinetree\'s 19 on Pinetree\'s',
      manLee && manLee.hours === 6 && JSON.stringify(manLee.jobList.map(j => [j.id, j.name])) === '[["k1","Mansio Lots 1-10"]]'
      && pineLee && pineLee.hours === 19 && JSON.stringify(pineLee.jobList.map(j => [j.id, j.name])) === '[["k1","Pinetree Haul Road"]]',
      { manLee, pineLee });
    ok('…and not an entry on another division\'s job id: Rae\'s 8 hours, not the 30 on a Paving job\'s id',
      rae && rae.hours === 8 && manD.hours === 14 && manD.employees === 2, { rae, hours: manD.hours });

    console.log('\nThe company');
    const c = all.company;
    ok('one person across divisions when the names match with case and spacing folded: 5 employees, not 6', c.employees === 5, c.employees);
    ok('Turf\'s Sam is also in Paving, and Paving\'s in Turf',
      JSON.stringify(sam.elsewhere) === '["paving"]' && JSON.stringify(all.divisions.find(d => d.key === 'paving').people.find(p => /sam/.test(p.name)).elsewhere) === '["turf"]');
    ok('Kiewit Pinetree\'s Lee is also in Kiewit Mansio, and Mansio\'s in Pinetree',
      JSON.stringify(pineLee.elsewhere) === '["mansio"]' && JSON.stringify(manLee.elsewhere) === '["kiewit"]', { pine: pineLee.elsewhere, man: manLee.elsewhere });
    ok('the company\'s totals are its divisions\'', near(c.hours, all.divisions.reduce((s, d) => s + d.hours, 0)) && near(c.cost, all.divisions.reduce((s, d) => s + d.cost, 0)), c);
    ok('most hours: Sam, both divisions together (36.5 hrs)', c.mostHours.name === 'Sam Ortiz' && c.mostHours.hours === 36.5
      && c.mostHours.divisions.join(',') === 'turf,paving', c.mostHours);
    ok('days worked across the company', c.days === new Set(ENTRIES.filter(e => e[4] > 0 && e[3].trim() && ON_LIST[e[0]].includes(e[1]))
      .map(e => e[2])).size, c.days);
    ok('the divisions in the report\'s order, with its names', all.divisions.map(d => d.name).join('|') === 'Turf Management|Paving|Kiewit Pinetree|Kiewit Mansio');
    ok('the years run from the first entry to this year', all.years[all.years.length - 1] === 2025 && all.years[0] === Number(all.today.slice(0, 4)), all.years);

    console.log('\nOne employee\'s entries on one job');
    let e = await call({ entries: '1', division: 'turf', job: 't1', employee: 'Sam Ortiz' });
    ok('every entry, oldest first, the padded name\'s too', e.code === 200 && e.body.entries.map(x => x.date).join(',') === '2025-11-03,2026-03-02,2026-03-03', e.body);
    ok('…each with its cost code, sub code, class, hours, rate and cost',
      JSON.stringify(e.body.entries[2]) === JSON.stringify({ date: '2026-03-03', cost_code: '0200', sub_code: 'Sub', job_class: 'Hourly', field_type: 'Production', hours: 6.5, rate: 50, cost: 325, from_payroll: false }),
      e.body.entries[2]);
    e = await call({ entries: '1', division: 'turf', job: 't1', employee: 'Sam Ortiz', year: '2026' });
    ok('…in the period', e.body.entries.length === 2, e.body);
    e = await call({ entries: '1', division: 'turf', job: 't1', employee: MARKUP });
    ok('a name with markup is matched as stored', e.body.entries.length === 1 && e.body.entries[0].hours === 10, e.body);
    e = await call({ entries: '1', division: 'turf', job: 't3', employee: 'Sam Ortiz' });
    ok('an archived job\'s entries are refused: it is not on the list', e.code === 404, e);
    e = await call({ entries: '1', division: 'turf', job: 'tgone', employee: 'Sam Ortiz' });
    ok('…and a job on no list', e.code === 404, e);
    e = await call({ entries: '1', division: 'turf', job: 'tdel', employee: 'Sam Ortiz' });
    ok('…and a deleted job', e.code === 404, e);
    e = await call({ entries: '1', division: 'paving', job: 'p1', employee: 'Dana Pierce' });
    ok('a job on the old single list is read', e.code === 200 && e.body.entries.length === 2, e.body);
    e = await call({ entries: '1', division: 'kiewit', job: 'k1', employee: 'Lee Moreno', year: '2027' });
    ok('…and one on an index of the other shape, in the period', e.code === 200 && e.body.entries.length === 1 && e.body.entries[0].date === '2027-01-04', e.body);
    e = await call({ entries: '1', division: 'mansio', job: 'k1', employee: 'Lee Moreno' });
    ok('Kiewit Mansio\'s job gives its own entries, not those of Pinetree\'s job of the same id',
      e.code === 200 && e.body.entries.map(x => [x.date, x.hours]).join('|') === '2026-07-02,6', e.body);
    e = await call({ entries: '1', division: 'mansio', job: 'p1', employee: 'Rae Quinn' });
    ok('…and a job that is not on its list is refused', e.code === 404, e);
    e = await call({ entries: '1', division: 'quarry', job: 't1', employee: 'Sam Ortiz' });
    ok('an unknown division is refused', e.code === 400, e);
    e = await call({ entries: '1', division: 'turf', job: 't1', employee: '  ' });
    ok('no name is refused', e.code === 400, e);

    console.log('\nA division whose jobs cannot be read');
    const kd = L.LABOR_DIVISIONS.find(d => d.key === 'kiewit');
    const realRead = kd.read;
    kd.read = async () => { throw new Error('read failed'); };
    let r = await call({});
    kd.read = realRead;
    ok('it is marked, with nothing in it, and the others stand',
      r.code === 200 && r.body.divisions.find(d => d.key === 'kiewit').failed === true && r.body.divisions.find(d => d.key === 'kiewit').people.length === 0
      && near(r.body.divisions.find(d => d.key === 'turf').hours, turf.hours), r.body.divisions.map(d => [d.key, d.failed, d.hours]));
    const md = L.LABOR_DIVISIONS.find(d => d.key === 'mansio');
    const realMansio = md.read;
    md.read = async () => { throw new Error('read failed'); };
    r = await call({});
    md.read = realMansio;
    ok('Kiewit Mansio failing leaves Kiewit Pinetree standing, with Lee\'s 19 hours',
      r.code === 200 && r.body.divisions.find(d => d.key === 'mansio').failed === true && r.body.divisions.find(d => d.key === 'mansio').people.length === 0
      && !r.body.divisions.find(d => d.key === 'kiewit').failed && r.body.divisions.find(d => d.key === 'kiewit').hours === 19,
      r.body.divisions.map(d => [d.key, d.failed, d.hours]));

    console.log('\nWho may read it, and the period');
    PAYLOAD = { companyCode: CO, userId: 2, username: 'turfboss', role: 'level3', isPlatformAdmin: false, divisionRoles: { turf: 'admin', paving: 'admin', executive: 'no_access' } };
    r = await call({});
    ok('a division\'s admin without the Executive division is refused (pay rates)', r.code === 403, r);
    PAYLOAD = { companyCode: CO, userId: 3, username: 'owner', role: 'admin', isPlatformAdmin: false, divisionRoles: { turf: 'admin' } };
    r = await call({});
    ok('…and a company admin without it, as the Executive report refuses them', r.code === 403, r);
    PAYLOAD = { companyCode: CO, userId: 4, username: 'platform', role: 'admin', isPlatformAdmin: true, divisionRoles: {} };
    r = await call({});
    ok('a platform admin may read it', r.code === 200 && r.body.ok, r);
    PAYLOAD = EXEC;
    for (const [query, why] of [[{ year: 'abc' }, 'a year that is not one'], [{ year: '1999' }, 'a year before 2000'],
      [{ from: '2026-02-30' }, 'a date that is not one'], [{ from: '2026-05-01', to: '2026-04-01' }, 'a start after the end']]) {
      r = await call(query);
      ok(`${why} is refused`, r.code === 400 && /./.test(r.body.error), r);
    }
    r = await call({ year: '2027' });
    ok('next year: only its entries', r.code === 200 && r.body.company.hours === 9 && r.body.period.label === (Number(r.body.today.slice(0, 4)) === 2027 ? '2027 to date' : '2027'), r.body.company);
    r = await call({ from: '2030-01-01' });
    ok('a period with no entries: every division there, with nothing in it',
      r.code === 200 && r.body.divisions.length === 4 && r.body.divisions.every(d => d.hours === 0 && !d.people.length) && r.body.company.employees === 0, r.body);
  } catch (err) {
    failed++;
    console.error('  ✗ threw:', err.stack);
  } finally {
    await cleanup().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
