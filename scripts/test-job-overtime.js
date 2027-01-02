#!/usr/bin/env node
'use strict';
/**
 * Tests for GET /api/job-overtime — the OT Hours column on Analytics ▸
 * Financials.
 *
 * Run: node scripts/test-job-overtime.js
 *
 * The rule that matters: overtime is measured over an EMPLOYEE'S week, across
 * every job and division, and only then credited to the jobs the hours past
 * forty were worked on. Measuring each job's hours against forty on its own
 * would find no overtime on a job that only took a man past the line.
 *
 * The arithmetic (jobOvertime) is exercised directly; the handler is run with
 * the real auth module — only the token check is stood in for — and a mocked
 * database, to pin who may read it and what it reads.
 *
 * A day payroll split across jobs posts its overtime as Payroll ▸ Reports ▸
 * Projects does (the owner's yes, 2027-01-01): each part that went to another
 * job takes its own hours at the day's share of overtime, and the day's own
 * job keeps the rest. Checked here against the page's own splitPartsOf, lifted
 * from payroll.html; scripts/test-split-day-overtime-sql.js runs the whole
 * Projects report beside the column and Mathis over real approvals.
 */

const path   = require('path');
const Module = require('module');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

// ── Database and auth stand-ins ────────────────────────────────────────────
let ROWS = [];
let DB_FAILS = false;
let SPLIT_FAILS = false;   // only the read of a split day's parts fails
const QUERIES = [];
let AUTH = null;

const realAuth = require(path.resolve(__dirname, '..', 'api', 'lib', 'auth.js'));
const origLoad = Module._load;
Module._load = function (request, parent) {
  const fromHandler = parent && /job-overtime\.js$/.test(parent.filename);
  if (fromHandler && request === '@neondatabase/serverless') {
    return { neon: () => (strings, ...vals) => {
      const text = strings.join('?').replace(/\s+/g, ' ');
      QUERIES.push({ text, vals });
      return DB_FAILS || (SPLIT_FAILS && /'row' AS kind/.test(text)) ? Promise.reject(new Error('db down')) : Promise.resolve(ROWS);
    } };
  }
  if (fromHandler && request === './lib/auth') {
    // requireDivision as it ships, over a stubbed token check: the division
    // rules and the role lookup under test are the real ones.
    return {
      ...realAuth,
      requireDivision: async (req, res, options = {}) => {
        if (!AUTH) { res.status(401).json({ error: 'Unauthorized' }); return null; }
        const division = realAuth.normalizeDivision(req.query && req.query.division);
        if (!division && options.required) { res.status(400).json({ error: 'division query param is required' }); return null; }
        if (!realAuth.hasDivisionAccess(AUTH, division)) { res.status(403).json({ error: 'no access' }); return null; }
        return { payload: AUTH, division };
      },
    };
  }
  return origLoad.apply(this, arguments);
};
const handler = require(path.resolve(__dirname, '..', 'api', 'job-overtime.js'));
Module._load = origLoad;
const { jobOvertime } = handler;

// The Payroll page's own split-day functions, lifted whole (scripts/lib/fn-source.js).
const fs = require('fs');
const { requireFn } = require('./lib/fn-source');
const PAGE = fs.readFileSync(path.resolve(__dirname, '..', 'payroll.html'), 'utf8');
const PAGE_FNS = ['isOffSiteHaul', 'offSiteHaulWork', 'prevailingWorkHours', 'haulWorkHours', 'splitPartsOf'];
const page = new Function(`${PAGE_FNS.map(n => requireFn(PAGE, n, 'payroll.html')).join('\n')}\nreturn { ${PAGE_FNS.join(', ')} };`)();

const call = (query, method = 'GET') => new Promise(resolve => {
  const res = {
    setHeader() {}, status(c) { this._c = c; return this; },
    json(o) { resolve({ code: this._c || 200, body: o }); }, end() { resolve({ code: this._c || 200 }); },
  };
  handler({ method, query, headers: {} }, res);
});

// A counted day: work hours, optional travel, on a job in a division.
let nextId = 1;
const day = (username, date, hours, division, job_id, extra = {}) => ({
  id: String(nextId++), username, entry_type: 'daily', status: 'approved', work_date: date,
  created_at: `${date}T17:00:00Z`, division, job_id, computed_hours: hours, travel_hours: 0, ...extra,
});
// A Monday–Friday run of days from a Monday.
const week = (username, monday, hoursEach, division, job_id) => [0, 1, 2, 3, 4].map(i => {
  const d = new Date(monday + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + i);
  return day(username, d.toISOString().slice(0, 10), hoursEach, division, job_id);
});

(async () => {
  console.log('\n[the fortieth hour is the employee\'s, not the job\'s]');
  // 38 hours on a turf job Monday to Thursday, then 6 on a paving job Friday:
  // the paving job took him past forty, so it carries the 4 hours.
  const cross = [
    day('sam', '2026-09-21', 9.5, 'turf', 'T1'), day('sam', '2026-09-22', 9.5, 'turf', 'T1'),
    day('sam', '2026-09-23', 9.5, 'turf', 'T1'), day('sam', '2026-09-24', 9.5, 'turf', 'T1'),
    day('sam', '2026-09-25', 6, 'paving', 'P1'),
  ];
  const pav = jobOvertime(cross, 'paving');
  assert('the job that took him past forty carries the overtime', pav.P1 && pav.P1.otHours === 4, JSON.stringify(pav));
  assert('  the turf job, under forty on its own, carries none', JSON.stringify(jobOvertime(cross, 'turf')) === '{}');
  assert('  and another division\'s jobs are not reported', !('P1' in jobOvertime(cross, 'turf')));

  console.log('\n[it adds up week over week]');
  const two = [...week('sam', '2026-09-07', 9, 'turf', 'T1'),     // 45 → 5
               ...week('sam', '2026-09-14', 8.4, 'turf', 'T1')];  // 42 → 2
  const acc = jobOvertime(two, 'turf').T1;
  assert('two weeks of overtime on one job add up', acc && acc.otHours === 7, JSON.stringify(acc));
  assert('  counting the weeks it came from', acc.weeks === 2);
  assert('  and naming the latest one and what it added', acc.lastWeek === '2026-09-14' && acc.lastWeekOt === 2, JSON.stringify(acc));
  const under = week('dale', '2026-09-07', 8, 'turf', 'T1');      // exactly 40
  assert('a week of exactly forty is no overtime', JSON.stringify(jobOvertime(under, 'turf')) === '{}');

  console.log('\n[several employees on one job]');
  const crew = [...week('sam', '2026-09-07', 9, 'turf', 'T1'), ...week('ray', '2026-09-07', 10, 'turf', 'T1')];
  assert('their overtime is summed', jobOvertime(crew, 'turf').T1.otHours === 15);
  assert('  but each is measured against his own forty, not the crew\'s',
    jobOvertime([...week('sam', '2026-09-07', 4, 'turf', 'T1'), ...week('ray', '2026-09-07', 5, 'turf', 'T1')], 'turf').T1 === undefined);

  console.log('\n[which hours count, payroll\'s rule]');
  const travel = [...week('sam', '2026-09-07', 8, 'turf', 'T1')];
  travel[4].travel_hours = 1.5;
  assert('travel time on the clock counts toward the forty', jobOvertime(travel, 'turf').T1.otHours === 1.5);
  const draft = [...week('sam', '2026-09-07', 8, 'turf', 'T1'), day('sam', '2026-09-12', 5, 'turf', 'T1', { status: 'draft' })];
  assert('a draft day does not count', JSON.stringify(jobOvertime(draft, 'turf')) === '{}');
  const off = [...week('sam', '2026-09-07', 8, 'turf', 'T1').slice(0, 4),
               { ...day('sam', '2026-09-11', 8, 'turf', 'T1'), entry_type: 'time_off' },
               day('sam', '2026-09-12', 4, 'turf', 'T1')];
  assert('a day off is paid but never pushes the week past forty', JSON.stringify(jobOvertime(off, 'turf')) === '{}');
  const submitted = week('sam', '2026-09-07', 9, 'turf', 'T1').map(e => ({ ...e, status: 'submitted' }));
  assert('submitted days count, as on the payroll reports', jobOvertime(submitted, 'turf').T1.otHours === 5);

  console.log('\n[the day that crosses the line]');
  // 36 hours on T1, then Friday split into two blocks on two jobs. The block
  // created first keeps the regular hours; the later one takes the overtime.
  const split = [
    ...week('sam', '2026-09-07', 9, 'turf', 'T1').slice(0, 4),
    day('sam', '2026-09-11', 3, 'turf', 'T2', { created_at: '2026-09-11T10:00:00Z' }),
    day('sam', '2026-09-11', 5, 'turf', 'T3', { created_at: '2026-09-11T15:00:00Z' }),
  ];
  const sp = jobOvertime(split, 'turf');
  assert('the block filed first keeps its regular hours under forty', !('T2' in sp), JSON.stringify(sp));
  assert('  and the later one takes the hours past it', sp.T3 && sp.T3.otHours === 4, JSON.stringify(sp));
  assert('a day with no job is left off every project row',
    JSON.stringify(jobOvertime(week('sam', '2026-09-07', 9, 'turf', ''), 'turf')) === '{}');
  assert('a Sunday belongs to the week that began the Monday before',
    jobOvertime([...week('sam', '2026-09-07', 8, 'turf', 'T1'), day('sam', '2026-09-13', 2, 'turf', 'T1')], 'turf').T1.otHours === 2);

  console.log('\n[a day payroll split across jobs: each part takes its share of the day\'s overtime]');
  // What attachPrevailingWage (api/lib/split-prevailing.js) puts on a split day.
  const part = (division, job_id, hours, pw = 0) => ({ division, job_id, job_label: job_id, hours, travel: 0, truck: 0, pw });
  const tens = (username, dates, job = 'T1') => dates.map(d => day(username, d, 9, 'turf', job, { travel_hours: 1 }));
  const splitFri = (username, date, pwHours, parts, over = {}) =>
    day(username, date, 9, 'turf', 'T1', Object.assign({ travel_hours: 1, split_pw_hours: pwHours, split_pw_haul_hours: 0, split_parts: parts }, over));
  // Forty hours Monday to Thursday, so all of Friday's ten are overtime.
  const fortyThen = (monday, fri) => {
    const d = i => { const t = new Date(monday + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + i); return t.toISOString().slice(0, 10); };
    return tens('sam', [d(0), d(1), d(2), d(3)]).concat([fri(d(4))]);
  };
  // The page's own posting of one day's overtime, as buildProjectsModel posts
  // it: splitPartsOf's parts each to their job, the day's own job the rest (none
  // when every hour went away), or the whole day to its own job when the parts
  // cannot be the day's (null).
  const pagePosts = (e, otHours) => {
    const work = Number(e.computed_hours || 0), travel = Number(e.travel_hours || 0), total = work + travel;
    const haul = page.haulWorkHours(e, work), pw = page.prevailingWorkHours(e, work);
    const v = { workHours: work - haul, truckHours: haul, travelHours: travel, totalHours: total, pwHours: pw, otHours };
    const parts = page.splitPartsOf(e, v, total > 0.000001 ? otHours / total : 0) || [];
    const own = { key: `${e.division}:${e.job_id}`, total, ot: otHours };
    for (const p of parts) { own.total -= p.v.totalHours; own.ot -= p.v.otHours; }
    return (parts.length && own.total < 0.005 ? [] : [own]).concat(parts.map(p => ({ key: `${p.division}:${p.job_id}`, ot: p.v.otHours })));
  };
  const flat = (...divs) => {
    const out = {};
    for (const [d, jobs] of divs) for (const [id, j] of Object.entries(jobs)) out[`${d}:${id}`] = j.otHours;
    return out;
  };
  const sameAsPage = (entries, fri) => {
    const want = {};
    for (const p of pagePosts(fri, 10)) if (p.ot > 0) want[p.key] = Math.round(((want[p.key] || 0) + p.ot) * 100) / 100;
    // Monday to Thursday are under forty: none of theirs.
    const got = flat(['turf', jobOvertime(entries, 'turf')], ['paving', jobOvertime(entries, 'paving')], ['trucking', jobOvertime(entries, 'trucking')]);
    return { ok: JSON.stringify(Object.keys(got).sort()) === JSON.stringify(Object.keys(want).sort()) && Object.keys(want).every(k => Math.abs(got[k] - want[k]) < 0.005), got, want };
  };

  const across = fortyThen('2026-10-05', d => splitFri('sam', d, 4, [part('turf', 'T2', 4, 4), part('paving', 'P1', 3, 0)]));
  const acT = jobOvertime(across, 'turf'), acP = jobOvertime(across, 'paving');
  assert('Friday on T1 sent 4 h to T2 and 3 h to Paving\'s P1: T1 keeps 3 (its 2 h of work and the drive), T2 4',
    acT.T1 && acT.T1.otHours === 3 && acT.T2 && acT.T2.otHours === 4 && Object.keys(acT).length === 2, JSON.stringify(acT));
  assert('  and Paving\'s column carries P1\'s 3', acP.P1 && acP.P1.otHours === 3 && Object.keys(acP).length === 1, JSON.stringify(acP));
  let cmp = sameAsPage(across, across[4]);
  assert('  exactly as the Payroll page\'s Projects posts it', cmp.ok, JSON.stringify(cmp));

  // 35 hours to Thursday, then the split Friday crosses the line: half of it.
  const half = [...tens('sam', ['2026-10-12', '2026-10-13', '2026-10-14']), day('sam', '2026-10-15', 5, 'turf', 'T1'),
    splitFri('sam', '2026-10-16', 5, [part('turf', 'T2', 5, 5)])];
  const hf = jobOvertime(half, 'turf');
  assert('a split day across the fortieth hour: each part takes its own hours at the day\'s share (5 of 10): T2 2.5, T1 2.5',
    hf.T1 && hf.T1.otHours === 2.5 && hf.T2 && hf.T2.otHours === 2.5, JSON.stringify(hf));
  {
    const fri = half[4], want = {};
    for (const p of pagePosts(fri, 5)) if (p.ot > 0) want[p.key] = p.ot;
    assert('  exactly as the Payroll page posts it', Object.keys(want).length === 2 && JSON.stringify(Object.keys(hf).sort()) === JSON.stringify(['T1', 'T2'])
      && Math.abs(want['turf:T1'] - hf.T1.otHours) < 0.005 && Math.abs(want['turf:T2'] - hf.T2.otHours) < 0.005, JSON.stringify({ want, hf }));
  }

  const away = fortyThen('2026-10-19', d => splitFri('sam', d, 9, [part('turf', 'T2', 10, 9)]));
  const aw = jobOvertime(away, 'turf');
  assert('a day that sent every hour to T2 puts all 10 h there, and leaves T1 none (not a row of 0)',
    aw.T2 && aw.T2.otHours === 10 && !('T1' in aw), JSON.stringify(aw));
  cmp = sameAsPage(away, away[4]);
  assert('  exactly as the Payroll page posts it', cmp.ok, JSON.stringify(cmp));

  const trucks = fortyThen('2026-10-26', d => splitFri('sam', d, 0, [part('trucking', 'Sample Customer A', 3, 0)]));
  const tr = jobOvertime(trucks, 'turf');
  assert('hours sent to Truck Tracking take their share with them: T1 keeps 7 of the 10, and no Turf job gets the 3',
    tr.T1 && tr.T1.otHours === 7 && Object.keys(tr).length === 1, JSON.stringify(tr));
  cmp = sameAsPage(trucks, trucks[4]);
  assert('  exactly as the Payroll page posts it', cmp.ok, JSON.stringify(cmp));

  // Parts that cannot be the day's: the page posts the day whole, and so must this.
  const NOT_THE_DAYS = [
    ['with more hours than the day has (10.5 of 10)', 0, [part('turf', 'T2', 10.5, 0)]],
    ['with more prevailing hours than the day paid (5, the day 3)', 3, [part('turf', 'T2', 5, 5)]],
    ['that leave its own job more prevailing hours than hours (9 prevailing, 5 h left)', 9, [part('turf', 'T2', 5, 0)]],
  ];
  let monday = '2026-11-02';
  for (const [what, pwHours, parts] of NOT_THE_DAYS) {
    const wk = fortyThen(monday, d => splitFri('sam', d, pwHours, parts));
    const r = jobOvertime(wk, 'turf');
    const fit = page.splitPartsOf(wk[4], { workHours: 9, truckHours: 0, travelHours: 1, totalHours: 10, pwHours: page.prevailingWorkHours(wk[4], 9) }, 1);
    assert(`parts ${what}: the day stays whole on T1, as the page posts it (its parts: null)`,
      fit === null && r.T1 && r.T1.otHours === 10 && Object.keys(r).length === 1, JSON.stringify({ r, fit }));
    const t = new Date(monday + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + 7); monday = t.toISOString().slice(0, 10);
  }
  const oldList = fortyThen('2026-11-30', d => splitFri('sam', d, undefined, [part('turf', 'T2', 4, 0)]));
  delete oldList[4].split_pw_hours;
  assert('parts with no split figures beside them (no split_pw_hours) are not posted: the day is whole on T1, as the page reads it',
    JSON.stringify(jobOvertime(oldList, 'turf')) === JSON.stringify({ T1: { otHours: 10, weeks: 1, lastWeek: '2026-11-30', lastWeekOt: 10 } }), JSON.stringify(jobOvertime(oldList, 'turf')));
  // A week across the new year is one week: the 2027 day's part is overtime because of the 2026 days.
  const ny = [...tens('sam', ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31']),
    splitFri('sam', '2027-01-01', 4, [part('turf', 'T2', 4, 4)])];
  const nyr = jobOvertime(ny, 'turf');
  assert('a week across the new year: New Year\'s Day\'s 4 h part is all overtime on T2, in the week of 28 December 2026',
    nyr.T2 && nyr.T2.otHours === 4 && nyr.T2.lastWeek === '2026-12-28' && nyr.T1 && nyr.T1.otHours === 6, JSON.stringify(nyr));

  // The server keeps each part to the cent, so parts can come to a cent or so
  // more than the day: up to half a cent for each part and the day, the page
  // still breaks the day out, and so must this. Past that it is whole.
  {
    const cent = fortyThen('2026-12-07', d => splitFri('sam', d, 0, [part('turf', 'T2', 3.34), part('turf', 'T3', 3.34), part('turf', 'T4', 3.33)]));
    const r = jobOvertime(cent, 'turf');
    const fit = page.splitPartsOf(cent[4], { workHours: 9, truckHours: 0, travelHours: 1, totalHours: 10, pwHours: 0 }, 1);
    assert('parts kept to the cent that come to a cent over the day (3.34 + 3.34 + 3.33 of 10): the page breaks the day out',
      Array.isArray(fit) && fit.length === 3, JSON.stringify(fit));
    assert('  and so does this: T2 3.34, T3 3.34, T4 3.33, and T1, which sent every hour away, none',
      r.T2 && Math.abs(r.T2.otHours - 3.34) < 0.005 && r.T3 && Math.abs(r.T3.otHours - 3.34) < 0.005
        && r.T4 && Math.abs(r.T4.otHours - 3.33) < 0.005 && !('T1' in r), JSON.stringify(r));
    cmp = sameAsPage(cent, cent[4]);
    assert('  exactly as the Payroll page posts it', cmp.ok, JSON.stringify(cmp));
    const two = fortyThen('2026-12-14', d => splitFri('sam', d, 0, [part('turf', 'T2', 10.02)]));
    const r2 = jobOvertime(two, 'turf');
    const fit2 = page.splitPartsOf(two[4], { workHours: 9, truckHours: 0, travelHours: 1, totalHours: 10, pwHours: 0 }, 1);
    assert('  a part two cents over the day (10.02 of 10) is past that: the day stays whole on T1, as the page posts it',
      fit2 === null && r2.T1 && r2.T1.otHours === 10 && Object.keys(r2).length === 1, JSON.stringify({ r2, fit2 }));
  }

  // A day that sent every hour away, whose parts' shares of its overtime do
  // not add back to it exactly in floating point: 33 hours before it, so 3 of
  // its 10 are overtime, and 0.3 h and 9.7 h sent to T2 and T3.
  {
    const wk = [...tens('sam', ['2026-12-21', '2026-12-22', '2026-12-23']), day('sam', '2026-12-24', 3, 'turf', 'T1'),
      splitFri('sam', '2026-12-25', 0, [part('turf', 'T2', 0.3), part('turf', 'T3', 9.7)])];
    const share = 3 / 10;
    assert('(the case) the parts\' shares leave a float residue on the day\'s own job', 3 - (0.3 * share + 9.7 * share) > 0, 3 - (0.3 * share + 9.7 * share));
    const r = jobOvertime(wk, 'turf');
    assert('a day that sent every hour away puts no row on its own job, not even one of no overtime: T2 0.09, T3 2.91, T1 absent',
      !('T1' in r) && r.T2 && Math.abs(r.T2.otHours - 0.09) < 0.005 && r.T3 && Math.abs(r.T3.otHours - 2.91) < 0.005, JSON.stringify(r));
    const want = {};
    for (const p of pagePosts(wk[4], 3)) if (p.ot > 0) want[p.key] = p.ot;
    assert('  exactly as the Payroll page posts it (the page leaves the day\'s own job out too)',
      JSON.stringify(Object.keys(want).sort()) === JSON.stringify(['turf:T2', 'turf:T3']), JSON.stringify(want));
  }

  console.log('\n[the endpoint]');
  ROWS = cross;
  AUTH = { companyCode: 'ACME', divisionRoles: { paving: 'admin', turf: 'level3' } };
  QUERIES.length = 0;
  const ok = await call({ division: 'paving' });
  assert('a division admin gets the division\'s overtime per job',
    ok.code === 200 && ok.body.division === 'paving' && ok.body.jobs.P1 && ok.body.jobs.P1.otHours === 4, JSON.stringify(ok));
  assert('  and nothing about who worked it', !/sam/.test(JSON.stringify(ok.body)));
  const q = QUERIES[0] || { text: '', vals: [] };
  assert('it reads one company\'s timesheets only: every table it reads is held to the company',
    /company_code = \?/.test(q.text) && q.vals.filter(v => v === 'ACME').length === (q.text.match(/company_code\s*=\s*\?/g) || []).length
      && !q.vals.some(v => typeof v === 'string' && /^(?!ACME$)[A-Z]{3,}$/.test(v)), q.text);
  assert('  counted daily entries only', /entry_type = 'daily'/.test(q.text) && /status IN \('submitted', 'approved'\)/.test(q.text));
  // The division narrows WHO is read, never WHICH days: his days on other
  // divisions' jobs are what take him past forty.
  const outer = q.text.slice(0, q.text.indexOf('username IN'));
  assert('  for every employee who has worked the division, on every division\'s jobs',
    /username IN \( SELECT username FROM timesheet_entries/.test(q.text) && q.vals.includes('paving')
    && !/division =/.test(outer), q.text);
  assert('  with the columns weeklyOvertime orders a shared date by', /\bcreated_at\b/.test(q.text) && /\bid\b/.test(q.text));
  // A worker whose split day sent hours to one of the division's jobs can put
  // it into overtime without ever filing a day on it.
  const inner = q.text.slice(q.text.indexOf('username IN'));
  assert('  and every employee whose split day sent labour hours to one of its jobs: its cost rows, linked or by row id, of approved days',
    /FROM daily_tracking dt/.test(inner) && /JOIN timesheet_entries te/.test(inner) && /dt\.division\s*=\s*\?/.test(inner)
      && /dt\.labor_hours\s*>\s*0/.test(inner) && /timesheet_entry_id/.test(inner) && /row_id/.test(inner) && /te\.status\s*=\s*'approved'/.test(inner)
      && q.vals.filter(v => v === 'paving').length === 2, inner);
  // The split figures are read for the days with overtime on them, and only those.
  const splitRead = QUERIES[1] || { text: '', vals: [] };
  assert('  the parts of a split day are read for the approved days with overtime, and only those (Friday\'s)',
    QUERIES.length === 3 && /'row' AS kind/.test(splitRead.text) && JSON.stringify(splitRead.vals.find(Array.isArray)) === JSON.stringify([cross[4].id]),
    JSON.stringify(QUERIES.map(x => x.text.slice(0, 60))));
  // Those days are all of a company's history, so each job's record is read
  // for its flag, name and number, never whole (bid items, invoices, old rows).
  const flagRead = QUERIES[2] || { text: '' };
  assert('  and the jobs those days touched are read for their flag, name and number only, not their whole record',
    /FROM app_data WHERE key = ANY/.test(flagRead.text) && /value->'prevailing_wage'/.test(flagRead.text)
      && /value->'project-name'/.test(flagRead.text) && /value->'job-number'/.test(flagRead.text)
      && !/SELECT key, value FROM app_data/.test(flagRead.text), flagRead.text);
  ROWS = under;
  QUERIES.length = 0;
  await call({ division: 'turf' });
  assert('  a week of exactly forty has none to read', QUERIES.length === 1, QUERIES.length);
  ROWS = cross;

  const lvl3 = await call({ division: 'turf' });
  assert('level 3 can read it, as it can open Financials', lvl3.code === 200, JSON.stringify(lvl3));
  AUTH = { companyCode: 'ACME', divisionRoles: { turf: 'level2' } };
  assert('level 2, which is not shown Financials, cannot', (await call({ division: 'turf' })).code === 403);
  AUTH = { companyCode: 'ACME', divisionRoles: { turf: 'sales' } };
  assert('  nor sales', (await call({ division: 'turf' })).code === 403);
  AUTH = { companyCode: 'ACME', divisionRoles: { turf: 'level1' } };
  assert('  nor level 1', (await call({ division: 'turf' })).code === 403);
  AUTH = { companyCode: 'ACME', divisionRoles: { turf: 'admin', paving: 'no_access' } };
  assert('no access to the division is refused', (await call({ division: 'paving' })).code === 403);
  AUTH = { companyCode: 'ACME', isPlatformAdmin: true };
  assert('a division without jobs is refused', (await call({ division: 'dust' })).code === 400);
  assert('  as is a request that names no division', (await call({})).code === 400);
  assert('  and anything but a read', (await call({ division: 'turf' }, 'POST')).code === 405);
  AUTH = null;
  assert('signed out is refused', (await call({ division: 'turf' })).code === 401);
  AUTH = { companyCode: 'ACME', isPlatformAdmin: true };
  DB_FAILS = true;
  const down = await call({ division: 'turf' });
  assert('a database failure says so rather than answering no overtime', down.code === 500 && !down.body.jobs, JSON.stringify(down));
  DB_FAILS = false;
  SPLIT_FAILS = true;
  ROWS = cross;
  const noParts = await call({ division: 'paving' });
  assert('  so does a failed read of the split days\' parts, rather than answering with each day whole on the job it was filed on',
    noParts.code === 500 && !noParts.body.jobs, JSON.stringify(noParts));
  SPLIT_FAILS = false;

  // ── Through the real database driver ─────────────────────────────────────
  // The mock above hands back whatever the fixtures hold, and the fixtures hold
  // dates as text. The real driver does not: it parses each column by its
  // Postgres type, and a DATE comes back as a JS Date that weekStartOf cannot
  // read — every day dropped, every job "no overtime", a clean 200. So the
  // handler is run once more on the real @neondatabase/serverless, with only
  // Neon's HTTP answer faked, typing each column the way Postgres would given
  // the casts the query actually asks for.
  console.log('\n[through the real database driver]');
  {
    const { neonConfig } = require('@neondatabase/serverless');
    let sent = '';
    neonConfig.fetchFunction = async (url, init) => {
      const { query } = JSON.parse(init.body);
      // The first statement is the read of the days; the days with overtime
      // then have their split read.
      if (!sent) sent = query;
      const cast = (col, to) => new RegExp(`\\b${col}::${to}\\b`).test(query);
      const fields = [
        ['id', 20], ['username', 25], ['entry_type', 25], ['status', 25], ['division', 25], ['job_id', 25],
        ['work_date', cast('work_date', 'text') ? 25 : 1082],            // DATE unless cast
        ['created_at', cast('created_at', 'text') ? 25 : 1184],           // TIMESTAMPTZ unless cast
        ['computed_hours', cast('computed_hours', 'float') ? 701 : 1700], // NUMERIC (a string) unless cast
        ['travel_hours', cast('travel_hours', 'float') ? 701 : 1700],
      ];
      const days = ['2026-08-31', '2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04'];
      const body = {
        command: 'SELECT', rowCount: days.length, rowAsArray: true,
        fields: fields.map(([name, dataTypeID]) => ({ name, dataTypeID })),
        rows: days.map((d, i) => [String(i + 1), 'sam', 'daily', 'approved', 'turf', '101', d, `${d} 17:00:00+00`, '10', '0']),
      };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const prevUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgres://u:p@ep-test.us-east-2.aws.neon.tech/db';
    const handlerPath = path.resolve(__dirname, '..', 'api', 'job-overtime.js');
    delete require.cache[handlerPath];
    Module._load = function (request, parent) {
      if (parent && /job-overtime\.js$/.test(parent.filename) && request === './lib/auth') {
        return { ...realAuth, requireDivision: async () => ({ payload: { companyCode: 'ACME', isPlatformAdmin: true }, division: 'turf' }) };
      }
      return origLoad.apply(this, arguments);
    };
    const live = require(handlerPath);
    Module._load = origLoad;
    const out = await new Promise(resolve => {
      const res = { setHeader() {}, status(c) { this._c = c; return this; }, json(o) { resolve({ code: this._c || 200, body: o }); }, end() {} };
      live({ method: 'GET', query: { division: 'turf' }, headers: {} }, res);
    });
    assert('a week of 50 hours read through the real driver posts its 10 hours of overtime',
      out.code === 200 && out.body.jobs['101'] && out.body.jobs['101'].otHours === 10, JSON.stringify(out));
    assert('  because the query asks for the dates as text', /work_date::text\s+AS work_date/.test(sent), sent.slice(0, 200));
    process.env.DATABASE_URL = prevUrl;
    delete neonConfig.fetchFunction;
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
