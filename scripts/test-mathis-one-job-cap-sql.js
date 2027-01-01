#!/usr/bin/env node
'use strict';
/**
 * One-job reads at production size: the daily read's 25,000-row ceiling.
 *
 * Run:
 *   PG_TEST_URL=postgres://fct_test_user:test@localhost/<db>_test \
 *     node scripts/test-mathis-one-job-cap-sql.js
 * Load auth-schema.sql then neon-schema.sql into the test database first.
 *
 * daily_entries reads at most DAILY_ROW_CAP (25,000) entries, newest first
 * (mathis-data/jobs.js). It used to read every listed job's entries and keep
 * the asked-for job's afterwards, so on a company with more entries than
 * that, a question about one job lost the job's entries older than the
 * company's 25,000th newest — and the answer said only that the read had
 * reached its ceiling. Now the read takes only the jobs the query's job
 * filter can match (engine.js jobsWantedFor), so the ceiling counts those
 * jobs' entries:
 *
 *   - 31,500 invented entries over 121 jobs; "Sample Field Job A" (Turf) has
 *     1,500, of which 1,200 are dated before every other entry, so in the
 *     read's order they come after row 25,000.
 *   - Asked as production asks it (the engine's switch as it loads, on),
 *     the job keeps all 1,500 and reads only that name's jobs.
 *   - The whole read (the engine's test-only switch off) drops them: 300 of
 *     1,500, loadCapped. The narrowed read returns all 1,500, every figure
 *     the database's own sum, and is not capped.
 *   - Where the narrowed read itself passes the ceiling (a name half the
 *     company's jobs carry), it says so (loadCapped), and what it returns is
 *     the newest 25,000 of those jobs' entries.
 *   - Under the ceiling (a window), the two reads give the same answer, byte
 *     for byte, at this size too; and labor (no ceiling) likewise.
 *   - The time of each read, before and after, is printed (local Postgres:
 *     not production's figures, and not asserted).
 *
 * No model is called. Every name and figure is invented.
 */

const path = require('path');
const { Pool } = require('pg');

const url = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (url.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
delete process.env.ANTHROPIC_API_KEY;

const ROOT = path.resolve(__dirname, '..');
const FX = require('./lib/onejob-fixture');
const data = require(path.join(ROOT, 'api/lib/mathis-data'));
const engine = require(path.join(ROOT, 'api/lib/mathis-data/engine.js'));
const jobsData = require(path.join(ROOT, 'api/lib/mathis-data/jobs.js'));
const mctx = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const auth = require(path.join(ROOT, 'api/lib/auth.js'));
const CO = 'OJCAP';
const CAP = jobsData.DAILY_ROW_CAP;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`); }
}

const pool = new Pool({ connectionString: url, max: 6 });
const q = (text, params) => pool.query(text, params).then(r => r.rows);
let statements = [];
function sqlShim(strings, ...vals) {
  let text, params;
  if (typeof strings === 'string') { text = strings; params = vals[0] || []; }
  else { text = strings.reduce((t, x, i) => t + x + (i < vals.length ? '$' + (i + 1) : ''), ''); params = vals; }
  statements.push({ text, params });
  return q(text, params);
}
const dailyIds = () => {
  const s = statements.find(x => /FROM daily_tracking/.test(x.text) && /ORDER BY date DESC, id DESC/.test(x.text));
  return s ? s.params[2].map(String) : null;
};

function login(roles, opts = {}) {
  const row = { division_roles: roles, role: 'level1', is_platform_admin: !!opts.platformAdmin };
  return mctx.authzFrom({ userId: 7, username: 'tester', companyCode: CO, ...auth.accessFromRow(row) });
}
const ADMIN = login({}, { platformAdmin: true });
const L1 = login({ turf: 'level1', paving: 'level1' });
const EXEC = login({ turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3', executive: 'level3' });

// narrow: true or false sets the engine's test-only switch for this question
// (and puts it back after); undefined leaves it as it is, as in production.
async function ask(who, input, narrow) {
  const sw = engine._oneJobReads;
  const was = sw ? sw.on : undefined;
  if (sw && narrow !== undefined) sw.on = narrow;
  statements = [];
  const c = { sql: sqlShim, companyCode: CO, authz: who, memo: new Map() };
  const t = process.hrtime.bigint();
  try {
    const out = await data.runQuery(c, input);
    return { out, ms: Number(process.hrtime.bigint() - t) / 1e6, ids: dailyIds() };
  } finally { if (sw) sw.on = was; }
}
async function median(who, input, narrow, n = 5) {
  const ts = [];
  for (let i = 0; i < n; i++) ts.push((await ask(who, input, narrow)).ms);
  ts.sort((a, b) => a - b);
  return ts[Math.floor(n / 2)];
}
const J = (field, op, value) => ({ field, op, value });
const SFA = 'Sample Field Job A';
const close = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6;

async function main() {
  const fx = FX.build({ others: 30000, sfaRecent: 300, sfaOld: 1200 });
  await FX.load(q, CO, fx);
  console.log(`Fixture: ${fx.rows.length} daily entries over ${FX.DIVS.map(d => fx.jobs[d].length).reduce((a, b) => a + b, 0)} jobs; the ceiling is ${CAP}`);

  console.log('\n══════════ the fixture is what the test needs ══════════');
  const [{ n: total }] = await q(`SELECT COUNT(*)::int AS n FROM daily_tracking WHERE company_code = $1`, [CO]);
  assert(`more than 30,000 entries (${total})`, total > 30000, total);
  const [pos] = await q(`
    SELECT MIN(rn)::int AS first_old, COUNT(*) FILTER (WHERE rn > $2)::int AS past
      FROM (SELECT project_id, date, ROW_NUMBER() OVER (ORDER BY date DESC, id DESC) AS rn
              FROM daily_tracking WHERE company_code = $1) x
     WHERE project_id = 'sfa' AND date < '2025-01-01'`, [CO, CAP]);
  assert(`every old entry of "${SFA}" lies past row ${CAP} of the company's read (first at ${pos.first_old})`,
    pos.first_old > CAP && pos.past === 1200, pos);
  const [want] = await q(`
    SELECT COUNT(*)::int AS n, SUM(labor_hours)::float8 AS hours, SUM(quantity)::float8 AS qty, MIN(date)::text AS first
      FROM daily_tracking WHERE company_code = $1 AND division = 'turf' AND project_id = 'sfa'`, [CO]);

  console.log('\n══════════ one job past the ceiling ══════════');
  // Asked by name, as a question would ask it: the name is Turf's job and
  // Paving's, so the answer is read per division and Turf's row checked.
  const one = { dataset: 'daily_entries', filters: [J('job', 'eq', SFA)],
    group_by: ['division', 'date:year'], metrics: [{ fn: 'count' }, { fn: 'sum', field: 'labor_hours' }, { fn: 'sum', field: 'quantity' }], sort: { by: 'date_year', dir: 'asc' } };
  const turfRows = out => out.digest.rows.filter(r => r.division === 'turf');
  const sumOf = (out, k) => turfRows(out).reduce((t, r) => t + (r[k] || 0), 0);
  // As in production: the engine's switch as it loads, never touched.
  assert('the engine narrows one-job reads by default', engine._oneJobReads && engine._oneJobReads.on === true, engine._oneJobReads);
  const asIs = await ask(ADMIN, one, undefined);
  assert(`asked as production asks it, the job keeps every one of its ${want.n} entries, not capped, and only that name's two jobs are read`,
    asIs.out.digest && sumOf(asIs.out, 'count') === want.n && asIs.out.digest.loadCapped === false && canonIds(asIs.ids) === canonIds(['sfa', 'sfap']),
    asIs.out.digest && { count: sumOf(asIs.out, 'count'), capped: asIs.out.digest.loadCapped, ids: asIs.ids });
  const whole = await ask(ADMIN, one, false);
  assert('the whole read (every listed job) drops the job\'s older entries: 300 of 1,500, and says it was capped',
    whole.out.digest && sumOf(whole.out, 'count') === 300 && whole.out.digest.loadCapped === true, whole.out.digest);
  const narrow = await ask(ADMIN, one, true);
  const d = narrow.out.digest;
  assert(`the narrowed read keeps every one of the job's ${want.n} entries`, d && sumOf(narrow.out, 'count') === want.n, d && d.rows);
  assert('  its labor hours and quantity are the database\'s own sums', d && close(sumOf(narrow.out, 'sum_labor_hours'), want.hours) && close(sumOf(narrow.out, 'sum_quantity'), want.qty),
    { got: d && d.totals, want });
  assert('  2024 and 2026 are both there', d && turfRows(narrow.out).map(r => r.date_year).join(',') === '2024,2026', d && d.rows);
  const pavingN = d ? d.rows.filter(r => r.division === 'paving').reduce((t, r) => t + r.count, 0) : null;
  assert('  and the Paving job of the same name keeps every one of its entries too', pavingN === fx.rows.filter(r => r.project_id === 'sfap').length, pavingN);
  assert('  and it is not capped: nothing was left out', d && d.loadCapped === false, d && d.loadCapped);
  assert('  it read the two jobs of that name only (Turf\'s and Paving\'s)', canonIds(narrow.ids) === canonIds(['sfa', 'sfap']), narrow.ids);

  const list = await ask(ADMIN, { dataset: 'daily_entries', filters: [J('job', 'eq', SFA)], sort: { by: 'date', dir: 'asc' }, limit: 5 }, true);
  assert(`a plain list of the job, oldest first, starts at its first entry (${want.first}) and matches every entry of both jobs of that name`,
    list.out.digest && list.out.digest.rows[0].date === want.first
      && list.out.digest.matchedRows === fx.rows.filter(r => r.project_id === 'sfa' || r.project_id === 'sfap').length,
    list.out.digest && { first: list.out.digest.rows[0], matched: list.out.digest.matchedRows });
  const l1 = await ask(L1, one, true);
  assert('level 1 gets the same 1,500 entries (hours, not cost)', l1.out.digest && sumOf(l1.out, 'count') === want.n && l1.out.digest.loadCapped === false, l1.out);
  const num = await ask(ADMIN, { dataset: 'daily_entries', filters: [J('job_number', 'eq', fx.named.SFA['job-number'])], group_by: ['job'], metrics: [{ fn: 'count' }] }, true);
  assert('asked by its job number: the same 1,500', num.out.digest && num.out.digest.rows.length === 1 && num.out.digest.rows[0].count === want.n && !num.out.digest.loadCapped, num.out.digest);

  console.log('\n══════════ a narrowed read that itself passes the ceiling ══════════');
  // "Sample" is in every job's name but the two untitled ones.
  const many = { dataset: 'daily_entries', filters: [J('job', 'contains', 'Sample')], group_by: ['division'], metrics: [{ fn: 'count' }] };
  const m = await ask(ADMIN, many, true);
  const [mine] = await q(`SELECT COUNT(*)::int AS n FROM daily_tracking WHERE company_code = $1 AND project_id = ANY($2)`, [CO, m.ids || []]);
  const listedIds = new Set(FX.DIVS.flatMap(dv => fx.listed(dv).map(p => String(p.id))));
  assert(`it read only the jobs the name can match (${(m.ids || []).length}, not the untitled ones), every one of them a listed job`,
    m.ids && !m.ids.includes('unt1') && !m.ids.includes('unt2') && m.ids.includes('sfa') && m.ids.every(id => listedIds.has(id)), m.ids && m.ids.filter(id => !listedIds.has(id)));
  assert(`their entries (${mine.n}) pass the ceiling, and the answer says so: loadCapped`, mine.n > CAP && m.out.digest && m.out.digest.loadCapped === true && m.out.digest.matchedRows === CAP,
    m.out.digest && { capped: m.out.digest.loadCapped, matched: m.out.digest.matchedRows });
  const [edge] = await q(`
    SELECT date::text AS d FROM daily_tracking WHERE company_code = $1 AND project_id = ANY($2)
     ORDER BY date DESC, id DESC OFFSET ${CAP - 1} LIMIT 1`, [CO, m.ids || []]);
  const oldest = await ask(ADMIN, { dataset: 'daily_entries', filters: [J('job', 'contains', 'Sample')], group_by: ['job'], metrics: [{ fn: 'min', field: 'date' }], sort: { by: 'min_date', dir: 'asc' }, limit: 1 }, true);
  assert(`  what it returns is those jobs' newest ${CAP} entries (oldest kept: ${edge && edge.d})`,
    oldest.out.digest && oldest.out.digest.rows[0] && oldest.out.digest.rows[0].min_date === edge.d, oldest.out.digest && oldest.out.digest.rows);
  const two = await ask(ADMIN, { dataset: 'daily_entries', filters: [J('job', 'in', [SFA, 'Sample Closed Job'])], group_by: ['job'], metrics: [{ fn: 'count' }] }, true);
  assert('a few jobs under the ceiling: not capped', two.out.digest && two.out.digest.loadCapped === false, two.out.digest);

  console.log('\n══════════ under the ceiling, at this size: the same answer ══════════');
  const win = { date_from: '2026-07-01' };
  const [{ n: inWin }] = await q(`SELECT COUNT(*)::int AS n FROM daily_tracking WHERE company_code = $1 AND date >= '2026-07-01'`, [CO]);
  assert(`the window holds ${inWin} entries, under the ceiling`, inWin < CAP, inWin);
  const same = [
    ['one job, by cost code', { dataset: 'daily_entries', ...win, filters: [J('job', 'eq', SFA)], group_by: ['cost_code', 'sub_code'], metrics: [{ fn: 'sum', field: 'quantity' }, { fn: 'ratio', field: 'quantity', per: 'site_hours' }, { fn: 'per_day', field: 'quantity' }] }],
    ['one job, the newest 40', { dataset: 'daily_entries', ...win, filters: [J('job', 'eq', SFA)] }],
    ['one job\'s cost', { dataset: 'daily_entries', ...win, filters: [J('job', 'eq', SFA)], group_by: ['division'], metrics: [{ fn: 'sum', field: 'total_cost' }, { fn: 'sum', field: 'labor_cost' }] }],
    ['a partial name', { dataset: 'daily_entries', ...win, filters: [J('job', 'contains', 'field job')], group_by: ['job', 'division'], metrics: [{ fn: 'count' }, { fn: 'count_distinct', field: 'employee' }] }],
    ['several jobs', { dataset: 'daily_entries', ...win, filters: [J('job', 'in', [SFA, 'Sample Closed Job', 'SAMPLE FIELD JOB C'])], group_by: ['job'], metrics: [{ fn: 'sum', field: 'labor_hours' }] }],
    ['a job number', { dataset: 'daily_entries', ...win, filters: [J('job_number', 'eq', fx.named.SFAP['job-number'])], group_by: ['employee'], metrics: [{ fn: 'sum', field: 'labor_hours' }], limit: 200 }],
  ];
  for (const who of [['admin', ADMIN], ['level 1', L1]]) {
    for (const [label, input] of same) {
      const a = await ask(who[1], input, false), b = await ask(who[1], input, true);
      assert(`${who[0]}: ${label}: the same answer`, JSON.stringify(a.out) === JSON.stringify(b.out), { old: JSON.stringify(a.out).slice(0, 300), new: JSON.stringify(b.out).slice(0, 300) });
    }
  }
  for (const [label, input] of [
    ['labor: one job, every row', { dataset: 'labor', filters: [J('job', 'eq', SFA)], limit: 100 }],
    ['labor: one job, 10 rows (ties on last worked)', { dataset: 'labor', filters: [J('job', 'eq', SFA)], limit: 10 }],
    ['labor: one job by employee', { dataset: 'labor', filters: [J('job', 'eq', SFA)], group_by: ['employee'], metrics: [{ fn: 'sum', field: 'hours' }, { fn: 'ratio', field: 'labor_cost', per: 'hours' }], limit: 200 }],
    ['labor: one job in 2024', { dataset: 'labor', filters: [J('job', 'eq', SFA)], date_from: '2024-01-01', date_to: '2024-12-31', sort: { by: 'hours', dir: 'desc' } }],
  ]) {
    const a = await ask(EXEC, input, false), b = await ask(EXEC, input, true);
    assert(`${label}: the same answer`, JSON.stringify(a.out) === JSON.stringify(b.out), { old: JSON.stringify(a.out).slice(0, 300), new: JSON.stringify(b.out).slice(0, 300) });
  }

  console.log('\n══════════ time (local Postgres, median of 5; not production, not asserted) ══════════');
  const timed = [
    ['daily_entries, one job, no window', ADMIN, one],
    ['daily_entries, one job, a window under the ceiling', ADMIN, { ...same[0][1] }],
    ['labor, one job', EXEC, { dataset: 'labor', filters: [J('job', 'eq', SFA)], limit: 100 }],
  ];
  for (const [label, who, input] of timed) {
    const before = await median(who, input, false), after = await median(who, input, true);
    console.log(`  ${label}: every listed job ${before.toFixed(0)} ms, narrowed ${after.toFixed(0)} ms`);
  }
}
const canonIds = ids => JSON.stringify((ids || []).slice().sort());

// Row ids are one key across companies, and the two one-job suites share the
// fixture's: a run that stops part way must not leave its rows behind.
async function cleanup() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${CO}:%`]);
}

main()
  .catch(err => { failed++; console.error('  ✗ crashed:', err && err.stack || err); })
  .finally(async () => {
    await cleanup().catch(err => { failed++; console.error('  ✗ cleanup:', err && err.message); });
    await pool.end().catch(() => {});
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
