#!/usr/bin/env node
'use strict';
/**
 * One-job reads: a question about one job reads only that job's entries, and
 * gets exactly the answer the whole read gave.
 *
 * Run:
 *   PG_TEST_URL=postgres://fct_test_user:test@localhost/<db>_test \
 *     node scripts/test-mathis-one-job-reads-sql.js
 * Load auth-schema.sql then neon-schema.sql into the test database first.
 *
 * Mathis's daily_entries and labor reads used to read every listed job's
 * rows and keep the asked-for job's after the load (mathis-data/engine.js).
 * They now leave out of the read the jobs whose own name and number fail
 * the query's job filters (engine.js jobsWantedFor, the rule in its
 * comment). This suite holds that narrowing to the answer the whole read
 * gives:
 *
 *   (a) every shape of question below — one job, a partial name, several
 *       jobs, a job number, a job in two divisions, case and spaces, a long
 *       name, negations, ranges, blanks, other filters beside the job, date
 *       windows, group-bys, totals, sorts, limits — run twice on the same
 *       rows: once the way every listed job is read (the engine's test-only
 *       switch off, or, with ONEJOB_BASE_TREE=<a checkout of the commit
 *       before>, that commit's own code), once narrowed. Every digest, row,
 *       total, note and error must be the same, byte for byte.
 *   (c) the same for every kind of login: admin, level 3, level 1, level 2,
 *       the sales level, central purchasing, intercompany, a login without
 *       the job's division, Executive with and without level 3 — and the
 *       narrowed read never asks for a job the whole read did not.
 *   (d) names: one name that matches two jobs, an archived job, a job
 *       number, a misspelling, an unknown name — answered as before, and a
 *       name that matches no listed job is read whole, as before.
 *   and that the narrowing happened where the rule says it can (fewer job
 *   ids in the SQL), and nowhere else.
 *   (e) labor: the people come in the whole read's order (a sort every row
 *       of a division shares shows it, over entries the Labor tab leaves out
 *       or folds), read in ONE statement, so an entry saved while the
 *       narrowed read runs gives a whole read's answer, before or after it.
 *   (f) the engine: it narrows by default, re-reads whole (not narrowed)
 *       when a loader narrows with other names than it hands back, and its
 *       job test keeps a job it is handed no record for.
 *
 * The production-size ceiling test is scripts/test-mathis-one-job-cap-sql.js.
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
const BASE = process.env.ONEJOB_BASE_TREE ? path.resolve(process.env.ONEJOB_BASE_TREE) : null;
const FX = require('./lib/onejob-fixture');
const CO = 'OJEQV';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`); }
}

const pool = new Pool({ connectionString: url, max: 6 });
const q = (text, params) => pool.query(text, params).then(r => r.rows);

// The driver the engine gets: neon's tagged template and its (text, params)
// form, each statement recorded.
let statements = [];
function sqlShim(strings, ...vals) {
  let text, params;
  if (typeof strings === 'string') { text = strings; params = vals[0] || []; }
  else { text = strings.reduce((t, x, i) => t + x + (i < vals.length ? '$' + (i + 1) : ''), ''); params = vals; }
  statements.push({ text, params });
  return q(text, params);
}
// The job ids a read asked for: daily_entries' project_id list, labor's
// division|id keys (its figures' read: the whole read's, or the narrowed
// read's jobs and, in the same statement, the jobs each person's hours are
// read over), and how many statements read labor entries.
const isLabor = s => /FROM\s+daily_tracking dt/.test(s.text) && /labor_hours > 0/.test(s.text);
function idsRead(list) {
  const daily = list.filter(s => /FROM daily_tracking/.test(s.text) && /ORDER BY date DESC, id DESC/.test(s.text));
  const labor = list.filter(s => isLabor(s) && /GROUPING SETS|UNION ALL/.test(s.text));
  const people = list.filter(s => isLabor(s) && /UNION ALL/.test(s.text));
  return {
    daily: daily.length ? daily.map(s => s.params[2].map(String).sort()) : null,
    labor: labor.length ? labor.map(s => s.params[1].map(String).sort()) : null,
    people: people.length ? people.map(s => s.params[4].map(String).sort()) : null,
    laborStatements: list.filter(isLabor).length,
  };
}

function loadTree(root) {
  return {
    data: require(path.join(root, 'api/lib/mathis-data')),
    engine: require(path.join(root, 'api/lib/mathis-data/engine.js')),
    mctx: require(path.join(root, 'api/lib/mathis-context.js')),
    auth: require(path.join(root, 'api/lib/auth.js')),
  };
}
const NEW = loadTree(ROOT);
const OLD = BASE ? loadTree(BASE) : NEW;

function login(T, roles, opts = {}) {
  const row = { division_roles: roles, role: 'level1', is_platform_admin: !!opts.platformAdmin };
  return T.mctx.authzFrom({ userId: 7, username: 'tester', companyCode: CO, ...T.auth.accessFromRow(row) });
}
const LOGINS = [
  ['a platform admin', {}, { platformAdmin: true }],
  ['level 3 in every job division, with Executive', { turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3', executive: 'level3' }],
  ['Turf admin with Executive level 1', { turf: 'admin', executive: 'level1' }],
  ['Turf level 1', { turf: 'level1' }],
  ['Turf and Paving level 2', { turf: 'level2', paving: 'level2' }],
  ['the sales level in Turf and Paving', { turf: 'sales', paving: 'sales' }],
  ['Turf sales with Paving level 1', { turf: 'sales', paving: 'level1' }],
  ['central purchasing only', { purchase_orders: 'level3' }],
  ['intercompany only', { intercompany: 'level3' }],
  ['a login without Turf (Paving level 3, Kiewit level 1)', { paving: 'level3', kiewit: 'level1' }],
  ['Executive admin with Turf level 1', { executive: 'admin', turf: 'level1' }],
];

// Each answer as the model and the browser get it, and what it drew on.
const canon = out => JSON.stringify(out);

async function ask(T, who, input, narrow, sql = sqlShim) {
  const sw = T.engine._oneJobReads;
  const was = sw ? sw.on : undefined;
  if (sw) sw.on = narrow;
  statements = [];
  const c = { sql, companyCode: CO, authz: who, memo: new Map() };
  let out;
  try { out = await T.data.runQuery(c, input); }
  finally { if (sw) sw.on = was; }
  return { out, ids: idsRead(statements) };
}

const J = (field, op, value) => ({ field, op, ...(value === undefined ? {} : { value }) });

// Does every job name the query asks for (job eq / in / contains /
// starts_with) match a job on the lists this login's read took (the whole
// read's ids, `ids`), each named as its rows carry it? Worked here from the
// fixture, lower-cased and trimmed as the engine compares text.
function namesListed(fx, input, ids, k) {
  const lc = v => String(v == null ? '' : v).trim().toLowerCase();
  const names = [];
  for (const d of FX.DIVS) {
    for (const p of fx.jobs[d]) {
      if (p.archived || !ids.includes(k === 'labor' ? `${d}|${p.id}` : String(p.id))) continue;
      const raw = k === 'labor' ? (String(p['project-name'] || '').trim() || p.id) : (String(p['project-name'] || '').trim() || 'Untitled');
      names.push(lc(NEW.engine.cleanValue('text', raw)));
    }
  }
  const hit = (op, v) => names.some(n => (op === 'contains' ? n.includes(lc(v)) : op === 'starts_with' ? n.startsWith(lc(v)) : n === lc(v)));
  return (input.filters || []).filter(f => f.field === 'job' && ['eq', 'in', 'contains', 'starts_with'].includes(f.op))
    .every(f => (Array.isArray(f.value) ? f.value : [f.value]).every(v => hit(f.op === 'in' ? 'eq' : f.op, v)));
}
const SFA = 'Sample Field Job A';
const sub = (a, b) => a.every(x => b.includes(x));

function shapes(fx) {
  const num = p => p['job-number'];
  // As the pulse names them: each job as its rows carry it (mathis-pulse.js groupedOverJobs).
  const fifty = fx.jobs.turf.concat(fx.jobs.paving).filter(p => !p.archived).slice(0, 50)
    .map(p => NEW.engine.cleanValue('text', String(p['project-name'] || '').trim() || 'Untitled'));
  const D = 'daily_entries', L = 'labor';
  // [label, input, narrows: true (fewer ids) | false (the whole read) | null (not asserted), exact ids read narrowed]
  return [
    // One job, by name.
    ['one job in two divisions, a plain list', { dataset: D, filters: [J('job', 'eq', SFA)] }, true, ['sfa', 'sfap']],
    ['the same name typed in lower case, grouped and totalled', { dataset: D, filters: [J('job', 'eq', SFA.toLowerCase())], group_by: ['division'], metrics: [{ fn: 'count' }, { fn: 'sum', field: 'labor_hours' }, { fn: 'sum', field: 'quantity' }] }, true, ['sfa', 'sfap']],
    ['the name with spaces round it', { dataset: D, filters: [J('job', 'eq', `  ${SFA}  `)], group_by: ['division'], metrics: [{ fn: 'count' }] }, true, ['sfa', 'sfap']],
    ['a partial name (contains)', { dataset: D, filters: [J('job', 'contains', 'field job a')], group_by: ['job', 'division'], metrics: [{ fn: 'count' }, { fn: 'sum', field: 'labor_hours' }] }, true, ['sfa', 'sfab', 'sfap']],
    ['the start of a name (starts_with)', { dataset: D, filters: [J('job', 'starts_with', 'Sample Field')], group_by: ['job'], metrics: [{ fn: 'count' }], limit: 200 }, true],
    ['several jobs (in)', { dataset: D, filters: [J('job', 'in', [SFA, 'Sample Closed Job', 'Sample Lot 003'])], group_by: ['job', 'division'], metrics: [{ fn: 'count' }, { fn: 'count_distinct', field: 'employee' }] }, true],
    ['fifty jobs, as the pulse asks (in)', { dataset: D, filters: [J('division', 'in', ['turf', 'paving']), J('job', 'in', fifty)], group_by: ['job', 'cost_code', 'sub_code'], metrics: [{ fn: 'sum', field: 'quantity' }, { fn: 'per_day', field: 'quantity' }], limit: 200 }, true],
    ['one name up to case and spaces in two divisions', { dataset: D, filters: [J('job', 'eq', 'SAMPLE FIELD JOB C')], group_by: ['division', 'job'], metrics: [{ fn: 'count' }] }, true, ['sfc', 'sfck']],
    ['a closed (Complete) job', { dataset: D, filters: [J('job', 'eq', 'Sample Closed Job')], columns: ['date', 'job', 'cost_code', 'labor_hours', 'employee'], limit: 100 }, true, ['done']],
    ['two untitled jobs', { dataset: D, filters: [J('job', 'eq', 'Untitled')], group_by: ['division'], metrics: [{ fn: 'count' }] }, true, ['unt1', 'unt2']],
    ['a long name, by its start', { dataset: D, filters: [J('job', 'contains', 'Sample Long Named Job')], group_by: ['job'], metrics: [{ fn: 'count' }] }, true, ['long']],
    ['a long name typed in full (no row carries it whole)', { dataset: D, filters: [J('job', 'eq', fx.named.LONG['project-name'])], group_by: ['job'], metrics: [{ fn: 'count' }] }, false],
    // Every job but the untitled ones, and the archived job's name too: its
    // entries are never read (the lists leave it out), narrowed or not.
    ['every job whose name starts "Sample"', { dataset: D, filters: [J('job', 'starts_with', 'Sample')], group_by: ['job'], metrics: [{ fn: 'count' }], limit: 200 }, null],
    // A job number.
    ['a job number', { dataset: D, filters: [J('job_number', 'eq', num(fx.named.SFA))], group_by: ['job', 'division'], metrics: [{ fn: 'count' }, { fn: 'sum', field: 'labor_hours' }] }, true, ['sfa']],
    ['the start of a job number', { dataset: D, filters: [J('job_number', 'starts_with', '7001')], group_by: ['job', 'job_number'], metrics: [{ fn: 'count' }] }, true, [fx.jobs.kiewit[0].id, 'numd'].sort()],
    ['a name and a job number that never meet', { dataset: D, filters: [J('job', 'eq', SFA), J('job_number', 'eq', '7001')] }, true, null],
    ['a name and its Paving number', { dataset: D, filters: [J('job', 'eq', SFA), J('job_number', 'eq', num(fx.named.SFAP))], group_by: ['division'], metrics: [{ fn: 'count' }] }, true, ['sfap']],
    ['a job number that is no job\'s', { dataset: D, filters: [J('job_number', 'eq', '99999')] }, true, null],
    // Names no listed job carries: read whole, answered as before.
    ['an archived job', { dataset: D, filters: [J('job', 'eq', 'Sample Archived Job')] }, false],
    ['a misspelt job', { dataset: D, filters: [J('job', 'eq', 'Sample Feild Job A')] }, false],
    // The closest names come from every row read, in read order, and keep the
    // first spelling seen of a name spelt two ways ("  sample field job c  ",
    // "SAMPLE FIELD JOB C"): a narrowed read would offer the other one.
    ['a misspelling of a name spelt two ways', { dataset: D, filters: [J('job', 'eq', 'Sample Feild Job C')] }, false],
    ['a name like no job', { dataset: D, filters: [J('job', 'eq', 'Nothing Like Any Job At All')] }, false],
    ['one listed and one misspelt (in)', { dataset: D, filters: [J('job', 'in', [SFA, 'Sample Feild Job AB'])], group_by: ['job'], metrics: [{ fn: 'count' }] }, false],
    ['a listed name with nothing else matching', { dataset: D, filters: [J('job', 'eq', SFA), J('cost_code', 'eq', 'none such')] }, true, ['sfa', 'sfap']],
    // Filters the job record cannot decide: read whole.
    ['not this job (ne)', { dataset: D, filters: [J('job', 'ne', SFA)], group_by: ['division'], metrics: [{ fn: 'count' }, { fn: 'sum', field: 'labor_hours' }] }, false],
    ['none of these jobs (not_in)', { dataset: D, filters: [J('job', 'not_in', [SFA, 'Sample Closed Job'])], group_by: ['division'], metrics: [{ fn: 'count' }] }, false],
    ['names without a word (not_contains)', { dataset: D, filters: [J('job', 'not_contains', 'field')], group_by: ['division'], metrics: [{ fn: 'count' }] }, false],
    ['a job name range (gt)', { dataset: D, filters: [J('job', 'gt', 'Sample Lot')], group_by: ['division'], metrics: [{ fn: 'count' }] }, false],
    ['a blank job number (is_empty)', { dataset: D, filters: [J('job_number', 'is_empty')], group_by: ['division'], metrics: [{ fn: 'count' }] }, false],
    ['any job (not_empty)', { dataset: D, filters: [J('job', 'not_empty')], group_by: ['division'], metrics: [{ fn: 'count' }] }, false],
    ['no job filter at all', { dataset: D, group_by: ['division'], metrics: [{ fn: 'count' }, { fn: 'sum', field: 'labor_hours' }] }, false],
    ['a cost code only', { dataset: D, filters: [J('cost_code', 'eq', '120')], group_by: ['division'], metrics: [{ fn: 'count' }] }, false],
    // One job beside other filters, windows, groups, totals, sorts, limits.
    ['one job and a cost code, by sub code', { dataset: D, filters: [J('job', 'eq', SFA), J('cost_code', 'eq', '120')], group_by: ['sub_code'], metrics: [{ fn: 'sum', field: 'quantity' }, { fn: 'ratio', field: 'quantity', per: 'site_hours' }] }, true],
    ['one job in an old window', { dataset: D, filters: [J('job', 'eq', SFA)], date_from: '2024-03-01', date_to: '2024-06-30', group_by: ['date:month'], metrics: [{ fn: 'count' }, { fn: 'sum', field: 'labor_hours' }] }, true],
    ['one job, one employee, by cost code', { dataset: D, filters: [J('job', 'eq', SFA), J('employee', 'eq', 'Test Foreman One')], group_by: ['cost_code'], metrics: [{ fn: 'sum', field: 'labor_hours' }, { fn: 'count' }] }, true],
    ['one job in Turf only (division and job)', { dataset: D, filters: [J('division', 'eq', 'Turf Management'), J('job', 'eq', SFA)], group_by: ['date:year'], metrics: [{ fn: 'count' }] }, true],
    ['one job by month, oldest first', { dataset: D, filters: [J('job', 'eq', SFA)], group_by: ['date:month'], metrics: [{ fn: 'count' }], sort: { by: 'date_month', dir: 'asc' }, limit: 200 }, true],
    ['one job, most labor first, 100 rows', { dataset: D, filters: [J('job', 'eq', SFA)], sort: { by: 'labor_hours', dir: 'desc' }, limit: 100 }, true],
    ['one job, the default list (newest first, 40 rows, truncated)', { dataset: D, filters: [J('job', 'contains', 'Sample Field Job')] }, true],
    ['one job\'s cost columns', { dataset: D, filters: [J('job', 'eq', SFA)], columns: ['date', 'job', 'job_number', 'employee', 'rate', 'labor_cost', 'total_cost'], limit: 60 }, true],
    ['one job\'s total cost by division', { dataset: D, filters: [J('job', 'eq', SFA)], group_by: ['division'], metrics: [{ fn: 'sum', field: 'total_cost' }, { fn: 'sum', field: 'equip_cost' }, { fn: 'ratio', field: 'labor_cost', per: 'labor_hours' }] }, true],
    ['who worked one job (employee, job class)', { dataset: D, filters: [J('job', 'eq', SFA)], group_by: ['employee', 'job_class'], metrics: [{ fn: 'sum', field: 'labor_hours' }], limit: 200 }, true],
    ['one job by day, with per-day quantity', { dataset: D, filters: [J('job', 'eq', SFA)], group_by: ['job'], metrics: [{ fn: 'per_day', field: 'quantity' }, { fn: 'min', field: 'date' }, { fn: 'max', field: 'date' }] }, true],
    ['one job\'s equipment', { dataset: D, filters: [J('job', 'eq', SFA), J('equipment', 'not_empty')], group_by: ['equipment'], metrics: [{ fn: 'sum', field: 'equip_hours' }, { fn: 'sum', field: 'equip_min_hours' }] }, true],
    // Labor (the Executive division's, level 3 and admin only).
    ['labor: one job, the default list', { dataset: L, filters: [J('job', 'eq', SFA)], limit: 100 }, true],
    ['labor: one job, 5 rows (truncated, ties on last worked)', { dataset: L, filters: [J('job', 'eq', SFA)], limit: 5 }, true],
    ['labor: one job by employee', { dataset: L, filters: [J('job', 'eq', SFA)], group_by: ['employee'], metrics: [{ fn: 'sum', field: 'hours' }, { fn: 'sum', field: 'labor_cost' }], limit: 200 }, true],
    ['labor: a partial name', { dataset: L, filters: [J('job', 'contains', 'field job a')], group_by: ['job', 'division'], metrics: [{ fn: 'sum', field: 'hours' }, { fn: 'ratio', field: 'labor_cost', per: 'hours' }] }, true],
    ['labor: a job number', { dataset: L, filters: [J('job_number', 'eq', num(fx.named.SFA))], columns: ['employee', 'job', 'hours', 'avg_rate', 'min_rate', 'max_rate', 'days', 'first_worked', 'last_worked'] }, true],
    ['labor: one job in a window', { dataset: L, filters: [J('job', 'eq', SFA)], date_from: '2024-01-01', date_to: '2024-12-31', sort: { by: 'hours', dir: 'desc' } }, true],
    ['labor: several jobs', { dataset: L, filters: [J('job', 'in', [SFA, 'Sample Closed Job', 'sample field job c'])], group_by: ['division', 'job'], metrics: [{ fn: 'sum', field: 'hours' }, { fn: 'max', field: 'max_rate' }, { fn: 'min', field: 'min_rate' }] }, true],
    ['labor: a misspelt job', { dataset: L, filters: [J('job', 'eq', 'Sample Feild Job A')] }, false],
    ['labor: a misspelling of a name spelt two ways', { dataset: L, filters: [J('job', 'eq', 'Sample Feild Job C')] }, false],
    ['labor: every job whose name starts "Sample"', { dataset: L, filters: [J('job', 'starts_with', 'Sample')], group_by: ['job'], metrics: [{ fn: 'sum', field: 'hours' }], limit: 200 }, null],
    // Sorted by a column every row of a division shares, the rows keep the
    // order they were loaded in: the division's people by their hours over
    // EVERY listed job (the fixture's odd entries move those hours), then
    // each person's jobs.
    ['labor: one job sorted by division (the people in the whole read\'s order)', { dataset: L, filters: [J('job', 'eq', SFA)], sort: { by: 'division', dir: 'asc' }, limit: 200 }, true],
    ['labor: one job in a window, sorted by division', { dataset: L, filters: [J('job', 'eq', SFA)], date_from: '2026-01-01', sort: { by: 'division', dir: 'asc' }, limit: 200 }, true],
    ['labor: an archived job', { dataset: L, filters: [J('job', 'eq', 'Sample Archived Job')] }, false],
    ['labor: not this job', { dataset: L, filters: [J('job', 'ne', SFA)], group_by: ['division'], metrics: [{ fn: 'sum', field: 'hours' }] }, false],
    ['labor: no job filter', { dataset: L, group_by: ['division'], metrics: [{ fn: 'sum', field: 'hours' }, { fn: 'sum', field: 'labor_cost' }] }, false],
    ['labor: one job and one employee', { dataset: L, filters: [J('job', 'eq', SFA), J('employee', 'starts_with', 'Test Laborer')], sort: { by: 'employee', dir: 'asc' }, limit: 100 }, true],
  ];
}

async function main() {
  // The engine narrows unless a test turns it off (engine.js oneJobReads):
  // read before any question here touches the switch.
  assert('the engine narrows one-job reads by default', NEW.engine._oneJobReads && NEW.engine._oneJobReads.on === true, NEW.engine._oneJobReads);
  const fx = FX.build({ others: 6000, sfaRecent: 150, sfaOld: 300, seed: 7, odd: true });
  await FX.load(q, CO, fx);
  console.log(`Fixture: ${fx.rows.length} daily entries over ${FX.DIVS.map(d => fx.jobs[d].length).reduce((a, b) => a + b, 0)} jobs (${BASE ? `the old path is ${BASE}` : 'the old path is the engine with one-job reads switched off'})`);
  const list = shapes(fx);

  console.log('\n══════════ (a)(c)(d) every shape, every login: the same answer ══════════');
  let cases = 0, narrowedCases = 0;
  for (const [who, roles, opts] of LOGINS) {
    console.log(`\n── ${who}`);
    const oldWho = login(OLD, roles, opts), newWho = login(NEW, roles, opts);
    for (const [label, input, narrows, exact] of list) {
      const a = await ask(OLD, oldWho, input, false);
      const b = await ask(NEW, newWho, input, true);
      cases++;
      const same = canon(a.out) === canon(b.out);
      assert(`${label}: the same answer${b.out && b.out.error ? ' (refused or corrected alike)' : ''}`, same,
        same ? undefined : { old: canon(a.out).slice(0, 400), new: canon(b.out).slice(0, 400) });
      for (const k of ['daily', 'labor']) {
        if (!a.ids[k] && !b.ids[k]) continue;
        const A = a.ids[k] ? a.ids[k][0] : [], B = b.ids[k] ? b.ids[k][0] : [];
        assert(`  ${k}: the narrowed read asks for no job the whole read did not`, sub(B, A), { old: A.length, new: B });
        // A name this login's lists do not carry is read whole (the rule).
        if (narrows === true && !namesListed(fx, input, A, k)) {
          assert(`  ${k}: a name this login's job lists do not carry: read whole, as before`, canon(A) === canon(B), { old: A.length, new: B.length });
        } else if (narrows === true) {
          assert(`  ${k}: and reads fewer jobs (${B.length} of ${A.length})`, B.length < A.length, { old: A.length, new: B.length });
          if (exact !== undefined && k === 'daily') {
            assert(`  ${k}: exactly ${exact ? exact.join(', ') : 'none'}`, exact ? canon(B) === canon(exact.filter(id => A.includes(id))) : !b.ids.daily, B);
          }
          if (B.length < A.length) narrowedCases++;
        } else if (narrows === false) {
          assert(`  ${k}: read whole, as before`, canon(A) === canon(B), { old: A.length, new: B.length });
        }
      }
      if (b.ids.people) {
        assert('  labor: each person\'s hours are read over every listed job', canon(b.ids.people[0]) === canon(a.ids.labor ? a.ids.labor[0] : []));
      }
      if (b.ids.laborStatements) {
        assert('  labor: one statement reads the entries (one snapshot)', b.ids.laborStatements === 1, b.ids.laborStatements);
      }
    }
  }
  console.log(`\n  (${cases} question shapes × logins compared; ${narrowedCases} read fewer jobs)`);
  assert('the narrowing was used (some reads asked for fewer jobs)', narrowedCases > 50, narrowedCases);

  console.log('\n══════════ (d) the answers themselves ══════════');
  const admin = login(NEW, {}, { platformAdmin: true });
  const run = input => ask(NEW, admin, input, true);
  {
    const r = await run({ dataset: 'daily_entries', filters: [J('job', 'eq', SFA)], group_by: ['division', 'job'], metrics: [{ fn: 'count' }] });
    const want = fx.rows.filter(x => x.project_id === 'sfa' || x.project_id === 'sfap');
    const got = r.out.digest.rows;
    assert('one name, two divisions: both jobs\' entries, each in its division',
      got.length === 2 && got.every(x => x.job === SFA) && got.reduce((t, x) => t + x.count, 0) === want.length, got);
  }
  {
    const r = await run({ dataset: 'daily_entries', filters: [J('job', 'eq', 'Sample Archived Job')] });
    assert('an archived job: said to be archived, and none of its entries',
      r.out.digest && canon(r.out.digest.archivedJobs) === canon(['Sample Archived Job']) && r.out.digest.matchedRows === 0, r.out);
  }
  {
    const r = await run({ dataset: 'daily_entries', filters: [J('job_number', 'eq', fx.named.SFA['job-number'])], group_by: ['job'], metrics: [{ fn: 'count' }] });
    assert('a job number: that job only, every entry',
      r.out.digest.rows.length === 1 && r.out.digest.rows[0].job === SFA && r.out.digest.rows[0].count === fx.rows.filter(x => x.project_id === 'sfa').length, r.out.digest.rows);
  }
  {
    const r = await run({ dataset: 'daily_entries', filters: [J('job', 'eq', 'Sample Feild Job A')] });
    assert('a misspelling: the closest names, never another job\'s rows',
      r.out.error && /No job matches "Sample Feild Job A"/.test(r.out.error) && /"Sample Field Job A"/.test(r.out.error), r.out);
  }
  {
    const r = await run({ dataset: 'daily_entries', filters: [J('job', 'eq', 'Nothing Like Any Job At All')] });
    assert('a name like no job: unmatchedJobs, empty', r.out.digest && canon(r.out.digest.unmatchedJobs) === canon(['Nothing Like Any Job At All']) && r.out.digest.matchedRows === 0, r.out);
  }
  {
    const who = login(NEW, { paving: 'level3', kiewit: 'level1' });
    const r = await ask(NEW, who, { dataset: 'daily_entries', filters: [J('job', 'eq', 'Sample Field Job AB')] }, true);
    const offered = r.out.error ? r.out.error.replace('No job matches "Sample Field Job AB"', '') : '';
    assert('a Turf job asked by a login without Turf: no entry, and the job is never offered back',
      (r.out.error ? !offered.includes('"Sample Field Job AB"') : r.out.digest.matchedRows === 0), r.out);
    assert('  (its read never named a Turf job)', !r.ids.daily || r.ids.daily[0].every(id => !fx.jobs.turf.some(p => p.id === id)), r.ids);
  }

  console.log('\n══════════ labor: an entry saved while the narrowed read runs ══════════');
  {
    // The narrowed labor read takes a job's rows and each person's hours
    // over every listed job. Read in two statements, an entry saved between
    // them could give a person rows on the job but no hours (ranked as NaN),
    // an order that matches the data neither before nor after the save.
    // Here every labor statement of the question is held until all are
    // asked, then run one at a time, last asked first, with the entry saved
    // after the first: the answer must be a whole read's, before the save or
    // after it.
    const exec = login(NEW, { turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3', executive: 'level3' });
    const input = { dataset: 'labor', filters: [J('job', 'eq', SFA)], sort: { by: 'division', dir: 'asc' }, limit: 200 };
    const save = () => q(`INSERT INTO daily_tracking (company_code, row_id, division, project_id, date, field_type, employee, labor_hours, rate)
                          VALUES ($1, 'oj-race-1', 'turf', 'sfa', '2026-12-20', 'Labor', 'Test Laborer 99', 900, 30)`, [CO]);
    const before = await ask(NEW, exec, input, false);
    let held = [], saved = false;
    const drain = async () => {
      const go = held.reverse(); held = [];
      for (const h of go) {
        try { h.resolve(await q(h.text, h.params)); } catch (err) { h.reject(err); }
        if (!saved) { saved = true; await save(); }
      }
    };
    const racing = (strings, ...vals) => {
      let text, params;
      if (typeof strings === 'string') { text = strings; params = vals[0] || []; }
      else { text = strings.reduce((t, x, i) => t + x + (i < vals.length ? '$' + (i + 1) : ''), ''); params = vals; }
      statements.push({ text, params });
      if (!isLabor({ text })) return q(text, params);
      return new Promise((resolve, reject) => {
        held.push({ text, params, resolve, reject });
        if (held.length === 1) setTimeout(drain, 20);
      });
    };
    try {
      const raced = await ask(NEW, exec, input, true, racing);
      const after = await ask(NEW, exec, input, false);
      const order = o => (o && o.digest ? o.digest.rows.map(r => `${r.employee}(${r.hours})`).join(' > ') : JSON.stringify(o));
      assert('  (the save took place mid-read, and moved the whole read\'s answer)', saved && canon(before.out) !== canon(after.out));
      assert('the narrowed read\'s answer is a whole read\'s, before the save or after it',
        canon(raced.out) === canon(before.out) || canon(raced.out) === canon(after.out),
        { raced: order(raced.out), before: order(before.out), after: order(after.out) });
    } finally {
      await q(`DELETE FROM daily_tracking WHERE company_code = $1 AND row_id = 'oj-race-1'`, [CO]);
    }
  }

  console.log('\n══════════ the engine holds a loader to the names it narrowed with ══════════');
  {
    const E = NEW.engine;
    if (typeof E.jobsWantedFor !== 'function') {
      assert('the engine narrows one-job reads (jobsWantedFor)', false, 'no jobsWantedFor in this engine');
    } else {
      // Each load records whether it was handed the job test. This loader
      // narrows with other names than it hands back, and narrows wrongly
      // (keeps nothing), so only a re-read that is NOT narrowed answers.
      const loads = [];
      const fake = {
        key: 'oj_fake', label: 'Fake', about: 'a test dataset', divisions: ['turf'], minTier: 'basic', tabs: 'any',
        jobFields: ['job'],
        fields: { division: { type: 'text' }, job: { type: 'text', jobName: true }, n: { type: 'number', additive: 'a count of things, which adds up' } },
        async load(c, scope) {
          loads.push(typeof scope.jobsWanted);
          const all = [{ division: 'turf', job: 'One', n: 1 }, { division: 'turf', job: 'Two', n: 2 }];
          const wanted = typeof scope.jobsWanted === 'function' ? scope.jobsWanted(['One', 'Two', 'Three']) : null;
          return { rows: wanted ? [] : all, jobNames: ['One', 'Two'] };
        },
      };
      E.checkDataset(fake);
      const reg = new Map([['oj_fake', fake]]);
      const who = login(NEW, { turf: 'level3' });
      // These two are about the narrowing itself, so the switch is on for them
      // (the default is checked at the top), and put back after.
      const sw = E._oneJobReads, was = sw.on;
      sw.on = true;
      try {
        const out = await E.runQuery({ sql: sqlShim, companyCode: CO, authz: who }, reg, { dataset: 'oj_fake', filters: [J('job', 'eq', 'One')], group_by: ['job'], metrics: [{ fn: 'sum', field: 'n' }] });
        assert('a loader that narrowed with other names than it hands back is read again, whole (not narrowed)',
          canon(loads) === canon(['function', 'undefined']) && out.digest && out.digest.rows.length === 1 && out.digest.rows[0].sum_n === 1, { loads, out });
        // The job test keeps a job it cannot read rather than drop it.
        const wanted = E.jobsWantedFor(NEW.data.registry.get('daily_entries'), { filters: [{ field: 'job', op: 'eq', value: SFA, type: 'text' }] });
        const test = wanted && wanted([SFA]);
        assert('the job test keeps a job it is handed no record for', !!test && test(null) === true && test(undefined) === true && test({ job: 'Sample Lot 001' }) === false,
          test ? [test(null), test(undefined)] : 'no job test');
      } finally { sw.on = was; }
      let threw = null;
      try { E.checkDataset(Object.assign({}, fake, { jobFields: ['n'] })); } catch (err) { threw = err.message; }
      assert('jobFields must name text fields of the dataset', threw && /jobFields/.test(threw), threw);
    }
  }
}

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
