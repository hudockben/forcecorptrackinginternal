#!/usr/bin/env node
'use strict';
/**
 * Every projection of a job's final cost reads its Construction Schedule.
 *
 * Run: node scripts/test-cs-projection.js
 *
 * A division page settles a bid line at its actual cost once the line is
 * complete, and it counts a line complete when the Schedule tab marks it so OR
 * every Construction Schedule task on its sub code is Complete
 * (bidItemComplete). report.buildFinancials settled a line on the schedule
 * only when its caller read the schedule and handed it in, and only the
 * Executive Report's tiers did. Mathis's division answers and its Executive
 * roll-up, the nightly job history and Intercompany ▸ Reports ▸ Financials
 * handed nothing in, so a line finished on the schedule alone was projected
 * as unfinished there. A line of 10 units at $10,000 with $30,000 booked over
 * 5 of them projected at $60,000 in those four places, against $30,000 on its
 * page: $30,000 of projected profit missing from one line.
 *
 * buildFinancials now reads the schedule itself unless it is handed one. The
 * checks drive each caller over the same job in every division that keeps a
 * schedule, with Paving, which keeps none, as the control.
 */

const fs   = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const root = f => path.join(ROOT, f);

process.env.JWT_SECRET   = process.env.JWT_SECRET || 'test-secret-for-cs-projection';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://fake/fake';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 0.5;

const CO = 'FORCECORP';
const DAY = '2026-12-15';

// ── The job ────────────────────────────────────────────────────────────────
// In progress on a $200,000 contract, with two bid lines:
//   2100-A  10 units at $10,000. $30,000 booked over 5 units. Its one
//           schedule task is Complete, and the Schedule tab's flag is not set:
//           complete on the schedule alone, so it settles at $30,000. Left
//           unfinished, the burn rate projects it at $60,000.
//   2200-B  2 units at $5,000, nothing booked. Two schedule tasks on its sub
//           code, one still In Progress: not complete, so it stays at its
//           $10,000 bid.
// Projected final cost: $40,000 read with the schedule, $70,000 without.
const WITH_CS = 40000, WITHOUT_CS = 70000, CONTRACT = 200000;
const SCHEDULE = { rows: [
  { kind: 'group', name: 'Site work' },
  // Written as the page may store it: case and spaces are the page's to ignore.
  { kind: 'task', code: '2100', subcode: 'a ', status: 'Complete', pct: 100 },
  { kind: 'task', code: '2200', subcode: 'B',  status: 'Complete', pct: 100 },
  { kind: 'task', code: '2200', subcode: 'B',  status: 'In Progress', pct: 50 },
  // No sub code: ignored, as on the page.
  { kind: 'task', code: '2300', subcode: '',   status: 'Complete', pct: 100 },
] };
const jobFor = (id, flagged) => ({
  id, 'project-name': 'Schedule Job', 'job-number': '26100', status: 'In Progress',
  'contract-amount': String(CONTRACT),
  bidItems: [
    { cost_code: '2100', sub_code: 'A', quantity: 10, unit_cost: 10000, ...(flagged ? { is_complete: true } : {}) },
    { cost_code: '2200', sub_code: 'B', quantity: 2,  unit_cost: 5000 },
  ],
});

// ── A recording sql ────────────────────────────────────────────────────────
const neonPath = require.resolve('@neondatabase/serverless');
let sqlImpl = null;
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { neon: () => (...args) => sqlImpl(...args) },
};

const report  = require(root('api/executive/report.js'));
const jobFin  = require(root('api/lib/job-financials.js'));
const digests = require(root('api/lib/mathis-digests.js'));
const snap    = require(root('api/cron/job-snapshot.js'));
const icFin   = require(root('api/executive/financials.js'));
const jwt     = require('jsonwebtoken');

const DIVS = report.TIER_DIVISIONS;
const idOf = d => `${d.key}1`;

let queries = [];
// blobs: bare key → value. failCs: a schedule read is refused, as a dropped
// connection would refuse it.
function makeSql({ blobs = {}, failCs = false } = {}) {
  queries = [];
  const bare = k => String(k).slice(CO.length + 1);
  return function sql(strings, ...values) {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    if (/FROM users u JOIN companies c/.test(text)) {
      const roles = { executive: 'level3', intercompany: 'level3' };
      DIVS.forEach(d => { roles[d.key] = 'level3'; });
      return Promise.resolve([{ division_roles: roles, divisions: null, role: 'level3',
        is_platform_admin: false, company_code: CO, allowed_divisions: null }]);
    }
    if (/SELECT value FROM app_data WHERE key =/.test(text)) {
      const k = bare(values[0]);
      return Promise.resolve(k in blobs ? [{ value: blobs[k] }] : []);
    }
    if (/SELECT key, value FROM app_data WHERE key = ANY/.test(text)) {
      const keys = values[0] || [];
      if (failCs && keys.some(k => /conschedule_/.test(k))) return Promise.reject(new Error('connection lost'));
      return Promise.resolve(keys.filter(k => bare(k) in blobs).map(k => ({ key: k, value: blobs[bare(k)] })));
    }
    // buildFinancials' cost groups: $30,000 over 5 units on 2100-A, for the
    // division's job, scoped as the query scopes it (company, division, ids).
    if (/FROM daily_tracking/.test(text) && /AS rqty/.test(text)) {
      const [company, division, ids] = values;
      const d = DIVS.find(x => x.key === division);
      if (company !== CO || !d || !(ids || []).includes(idOf(d))) return Promise.resolve([]);
      return Promise.resolve([{ project_id: idOf(d), cost_code: '2100', sub_code: 'A',
        actual: 30000, range_actual: 0, range_rows: 0, rqty: 5, equip_actual: 0 }]);
    }
    return Promise.resolve([]);
  };
}

// Every division's job, its list and, where the division keeps one, its schedule.
function world(opts = {}) {
  const blobs = {};
  DIVS.forEach(d => {
    const keys = report.PROJECT_KEYS[d.key];
    blobs[keys.index] = { ids: [idOf(d)] };
    blobs[keys.prefix + idOf(d)] = jobFor(idOf(d), opts.flagged);
    if (d.cs && !opts.noSchedule) blobs[d.cs + idOf(d)] = SCHEDULE;
  });
  return blobs;
}
const csReads = () => queries.filter(q => /SELECT key, value FROM app_data WHERE key = ANY/.test(q.text)
  && (q.values[0] || []).some(k => /conschedule_/.test(k)));
const expectFor = d => (d.cs ? WITH_CS : WITHOUT_CS);

(async () => {
  // ── 1. The pages' schedules are the ones read ────────────────────────────
  console.log('\n[the schedule buildFinancials reads is the one each page keeps]');
  {
    const pages = fs.readdirSync(ROOT).filter(f => f.endsWith('.html'));
    const kept = new Map();   // prefix → page
    pages.forEach(f => {
      const m = /const _csKey\s*=\s*id\s*=>\s*'([a-z_]+)'\s*\+\s*id/.exec(fs.readFileSync(root(f), 'utf8'));
      if (m) kept.set(m[1], f);
    });
    const read = DIVS.map(d => d.cs).filter(Boolean);
    // Called through a guard, so code without it fails here and the checks
    // below still run against it.
    const prefixFor = k => (typeof report.csPrefixFor === 'function' ? report.csPrefixFor(k) : undefined);
    assert('report.csPrefixFor says where a division keeps its schedules', typeof report.csPrefixFor === 'function');
    assert('some page keeps a Construction Schedule', kept.size > 0);
    kept.forEach((page, prefix) => assert(`${page}'s schedule (${prefix}) is read for its division`,
      read.includes(prefix) && prefixFor(DIVS.find(d => d.cs === prefix).key) === prefix,
      `read: ${read.join(', ')}`));
    read.forEach(prefix => assert(`  and ${prefix} is a schedule a page keeps`, kept.has(prefix)));
    DIVS.filter(d => !d.cs).forEach(d => assert(`${d.key} keeps none and is read without one`, prefixFor(d.key) === null));
    assert('a division that runs no jobs has no schedule', prefixFor('quarry') === null && prefixFor('') === null);
  }

  // ── 2. buildFinancials, with no schedule handed in ───────────────────────
  console.log('\n[buildFinancials reads the schedule itself]');
  for (const d of DIVS) {
    sqlImpl = makeSql({ blobs: world() });
    const fin = await report.buildFinancials(sqlImpl, CO, d.key, [jobFor(idOf(d))], null);
    const f = fin.perProject.get(idOf(d));
    if (d.cs) {
      assert(`${d.key}: a line complete on its schedule settles at its actual ($40,000, not $70,000)`,
        f && near(f.projected, WITH_CS), f && `projected $${f.projected}`);
      const reads = csReads();
      assert(`  read once, from ${d.cs}<job id> and nowhere else`,
        reads.length === 1 && reads[0].values[0].length === 1 && reads[0].values[0][0] === `${CO}:${d.cs}${idOf(d)}`,
        JSON.stringify(reads.map(r => r.values[0])));
    } else {
      assert(`${d.key}: keeps no schedule, so the line is projected unfinished ($70,000), as on its page`,
        f && near(f.projected, WITHOUT_CS), f && `projected $${f.projected}`);
      assert('  and no schedule is read for it', csReads().length === 0, JSON.stringify(csReads().map(r => r.values[0])));
    }
  }
  {
    // A sub code is done only when every task on it is: 2200-B's second task
    // keeps it open, so it is not settled at its $0 actual.
    const d = DIVS.find(x => x.cs);
    sqlImpl = makeSql({ blobs: world() });
    const fin = await report.buildFinancials(sqlImpl, CO, d.key, [jobFor(idOf(d))], null);
    assert('a sub code with one task still open stays at its bid', !near(fin.perProject.get(idOf(d)).projected, 30000));
    sqlImpl = makeSql({ blobs: world({ noSchedule: true }) });
    const none = await report.buildFinancials(sqlImpl, CO, d.key, [jobFor(idOf(d))], null);
    assert('a job with no schedule saved projects as before, on the Schedule tab alone',
      near(none.perProject.get(idOf(d)).projected, WITHOUT_CS), String(none.perProject.get(idOf(d)).projected));
  }
  for (const d of DIVS) {
    // The Schedule tab's flag settles the line in every division, schedule or none.
    sqlImpl = makeSql({ blobs: world({ flagged: true, noSchedule: true }) });
    const fin = await report.buildFinancials(sqlImpl, CO, d.key, [jobFor(idOf(d), true)], null);
    assert(`${d.key}: the Schedule tab's flag still settles a line`, near(fin.perProject.get(idOf(d)).projected, WITH_CS),
      String(fin.perProject.get(idOf(d)).projected));
  }

  // ── 3. A schedule handed in is used, and not read again ──────────────────
  console.log('\n[a caller that has read the schedule hands it in]');
  for (const d of DIVS.filter(x => x.cs)) {
    sqlImpl = makeSql({ blobs: world() });
    const handed = new Map([[idOf(d), report._csCompletionSet(SCHEDULE)]]);
    const fin = await report.buildFinancials(sqlImpl, CO, d.key, [jobFor(idOf(d))], null, { csComplete: handed });
    assert(`${d.key}: the set handed in is used`, near(fin.perProject.get(idOf(d)).projected, WITH_CS));
    assert('  and the schedule is not read a second time', csReads().length === 0, String(csReads().length));
    sqlImpl = makeSql({ blobs: world() });
    const empty = await report.buildFinancials(sqlImpl, CO, d.key, [jobFor(idOf(d))], null, { csComplete: new Map() });
    assert('  an empty one handed in wins over what is stored', near(empty.perProject.get(idOf(d)).projected, WITHOUT_CS) && csReads().length === 0);

    sqlImpl = makeSql({ blobs: world() });
    const tier = await report.buildTierDivision(sqlImpl, CO, d);
    assert(`  the Executive Report's tiers read ${d.key}'s schedules once and project the same`,
      csReads().length === 1 && tier.jobs.length === 1 && near(tier.jobs[0].projected, WITH_CS),
      `${csReads().length} reads, projected ${tier.jobs[0] && tier.jobs[0].projected}`);
  }

  // ── 4. Through each caller that handed none in ───────────────────────────
  console.log('\n[every caller projects the job as its page does]');
  const roles = { executive: 'level3', intercompany: 'level3' };
  DIVS.forEach(d => { roles[d.key] = 'level3'; });
  const authz = { userId: 7, username: 'exec', companyCode: CO, role: 'level3',
    divisionRoles: roles, allowedDivisions: Object.keys(roles), isPlatformAdmin: false };
  const ctxFor = (sql, division) => ({ sql, companyCode: CO, authz, division });

  for (const d of DIVS) {
    sqlImpl = makeSql({ blobs: world() });
    const jd = await digests.jobDigest(ctxFor(sqlImpl, d.key), d.key, {});
    const row = jd && jd.rows && jd.rows[0];
    assert(`Mathis, ${d.key}'s jobs: projected final cost $${expectFor(d).toLocaleString()}`,
      row && near(row.projectedFinalCost, expectFor(d)) && near(row.projectedProfit, CONTRACT - expectFor(d)),
      row && JSON.stringify({ projectedFinalCost: row.projectedFinalCost, projectedProfit: row.projectedProfit }));
  }
  {
    sqlImpl = makeSql({ blobs: world() });
    const ex = await digests.executiveDigest(ctxFor(sqlImpl, 'executive'));
    for (const d of DIVS) {
      const part = ex.divisions.find(x => x.division === d.key);
      const s = part && part.slice;
      assert(`Mathis, the Executive roll-up's ${d.key}: projected profit $${(CONTRACT - expectFor(d)).toLocaleString()}`,
        s && near(s.projectedProfit, CONTRACT - expectFor(d)), JSON.stringify(s));
    }
  }
  for (const d of DIVS) {
    sqlImpl = makeSql({ blobs: world() });
    const n = await snap.snapshotDivision(sqlImpl, CO, d.key, DAY);
    const ins = queries.find(q => /INSERT INTO mathis_job_facts/.test(q.text));
    // The INSERT's columns: … contract, bid, actual_cost, projected_cost,
    // variance, projected_profit, gp_earned.
    const V = ins ? ins.values : [];
    assert(`the nightly job history, ${d.key}: projected cost $${expectFor(d).toLocaleString()} written`,
      n === 1 && near(V[11], expectFor(d)) && near(V[13], CONTRACT - expectFor(d)) && near(V[8], CONTRACT),
      JSON.stringify(V.slice(8, 15)));
  }
  {
    sqlImpl = makeSql({ blobs: world() });
    const token = jwt.sign({ userId: 7, username: 'exec', companyCode: CO, role: 'level3',
      divisionRoles: roles, isPlatformAdmin: false }, process.env.JWT_SECRET);
    const res = mkRes();
    await icFin({ method: 'GET', query: {}, headers: { authorization: `Bearer ${token}` } }, res);
    assert('Intercompany ▸ Reports ▸ Financials answers', res.statusCode === 200, `${res.statusCode} ${JSON.stringify(res.body)}`);
    for (const d of DIVS) {
      const r = res.body && (res.body.rows || []).find(x => x.division === d.key);
      assert(`  ${d.key}: projected $${expectFor(d).toLocaleString()}, profit $${(CONTRACT - expectFor(d)).toLocaleString()}`,
        r && near(r.projected, expectFor(d)) && near(r.profit, CONTRACT - expectFor(d)),
        r && JSON.stringify({ projected: r.projected, profit: r.profit }));
    }
    assert('  covering every job division', jobFin.JOB_DIVISIONS.every(jd => (res.body.divisions || []).some(x => x.key === jd.key)));
  }

  // ── 5. A schedule that cannot be read ────────────────────────────────────
  // Not a job projected without it: that is the figure this fixes, shown as
  // if it were right. The division is reported as not read, as a failed cost
  // read already reports it.
  console.log('\n[a schedule that cannot be read is not a schedule with nothing done]');
  for (const d of DIVS.filter(x => x.cs)) {
    sqlImpl = makeSql({ blobs: world(), failCs: true });
    let threw = null;
    try { await report.buildFinancials(sqlImpl, CO, d.key, [jobFor(idOf(d))], null); }
    catch (e) { threw = e; }
    assert(`${d.key}: buildFinancials fails rather than projecting without it`, threw && /connection lost/.test(threw.message));

    sqlImpl = makeSql({ blobs: world(), failCs: true });
    let jdThrew = false;
    try { await digests.jobDigest(ctxFor(sqlImpl, d.key), d.key, {}); } catch { jdThrew = true; }
    assert('  Mathis\'s answer for the division fails, not its figures without the schedule', jdThrew);

    sqlImpl = makeSql({ blobs: world(), failCs: true });
    let snapThrew = false;
    try { await snap.snapshotDivision(sqlImpl, CO, d.key, DAY); } catch { snapThrew = true; }
    assert('  the night\'s job history writes nothing for it',
      snapThrew && !queries.some(q => /INSERT INTO mathis_job_facts/.test(q.text)));
  }
  {
    const quiet = console.error;
    console.error = () => {};
    let ex, res;
    try {
      sqlImpl = makeSql({ blobs: world(), failCs: true });
      ex = await digests.executiveDigest(ctxFor(sqlImpl, 'executive'));
      sqlImpl = makeSql({ blobs: world(), failCs: true });
      const token = jwt.sign({ userId: 7, username: 'exec', companyCode: CO, role: 'level3',
        divisionRoles: roles, isPlatformAdmin: false }, process.env.JWT_SECRET);
      res = mkRes();
      await icFin({ method: 'GET', query: {}, headers: { authorization: `Bearer ${token}` } }, res);
    } finally { console.error = quiet; }
    for (const d of DIVS) {
      const s = (ex.divisions.find(x => x.division === d.key) || {}).slice || {};
      const icDiv = (res.body.divisions || []).find(x => x.key === d.key) || {};
      const icRows = (res.body.rows || []).filter(x => x.division === d.key);
      if (d.cs) {
        assert(`the roll-up shows ${d.key} unavailable`, s.available === false, JSON.stringify(s));
        assert(`  and the Intercompany report marks ${d.key} failed, with none of its rows`, icDiv.error === true && icRows.length === 0,
          JSON.stringify(icDiv));
      } else {
        assert(`${d.key}, which keeps no schedule, stands in both`,
          near(s.projectedProfit, CONTRACT - WITHOUT_CS) && icDiv.error === false && icRows.length === 1, JSON.stringify(s));
      }
    }
  }
})().catch(e => { failed++; console.error('  ✗ threw —', e && e.stack || e); })
  .finally(() => {
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });

function mkRes() {
  const res = { statusCode: null, body: null, headers: {} };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = () => res;
  return res;
}
