#!/usr/bin/env node
'use strict';
/**
 * A job's Schedule lines read that job's own Projection Planner days
 * (ontology plan F2, owner's question 3, answer A).
 *
 * Run: node scripts/test-sched-planner-days.js
 *
 * _ppWorkingDaysRemaining counted the planned working days left on a cost
 * code from the page's one planner (_pp.schedule), whatever job was being
 * drawn. The planner holds the days of the job it was last opened on (and the
 * Schedule tab's draw moves _pp.projId to the job it draws without loading
 * that job's days), so a job drawn after another job's planner had been
 * opened took that job's days for a cost code both jobs have: its required
 * pace, gap and status with them. The Scheduler board reads each job's saved
 * days (proj.ppSchedule).
 *
 * The lines now take the drawn job's days (_schedPlannerDays): the planner's
 * own days while it is open on that job (a day changed there counts at once,
 * as before), else the days saved on the job, as the board reads them.
 *
 * On each of the four job pages (tracker.html, paving.html,
 * kiewit-pinetree.html, kiewit-mansio.html), the page's own functions lifted
 * with scripts/lib/fn-source.js (the planner's open and close too):
 *   - Job A's line: At Risk on its own saved planner days (4.5 days left);
 *   - Job B's planner (every remaining day no work, same cost code) opened in
 *     the same page: A's line unchanged, B's line on B's days (0 left);
 *   - B's planner closed and A drawn on the Schedule tab (which moves the
 *     planner's job to A without loading A's days): A unchanged;
 *   - A's planner open: A's line on the planner's own days, the days it fills
 *     in included, and a day there marked no work counts at once; B's line
 *     keeps B's saved days;
 *   - a job with no planner days: its calendar days, whatever planner is open;
 *   - every reader on the page passes the drawn job's days (no call left on
 *     the page's one planner), and the Schedule tab's dead reset line is gone.
 * And the parity with the Scheduler board (api/scheduler/board.js, its
 * buildSubCode lifted): for the same saved planner the tab and the board give
 * the same planned days left, days left, and status, line by line, past days,
 * days after the line's target, half days and no-work days included.
 *
 * No database, no network. Invented names only.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { requireFn } = require('./lib/fn-source');

const ROOT = path.resolve(__dirname, '..');
const PAGES = ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'];

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined && detail !== '' ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600) : ''}`); }
}

const LIFT = ['_localDateStr', '_usHolidays', '_isHoliday', '_schedDaysRemaining', '_workingDaysBetween',
  '_schedGetDeadline', '_schedPaceForProject', '_schedPlannerDays', '_ppWorkingDaysRemaining', '_schedStatus',
  '_schedCalcRow', '_ppProd', '_ppAutoFill', '_ppOpen', '_ppClose'];

const day = n => { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const KEY = 'Site||Grade';
const planDay = (o = {}) => Object.assign({ employees: ['Test Worker One'], equipment: [], crew: {}, halfDay: false, noWork: false, noWorkReason: '', notes: '' }, o);

function jobs() {
  // A: 500 of 1,000 SY in five days (100 a day); 4.5 planned days left → 111/day needed: At Risk.
  const A = { id: 'jA', 'project-name': 'Sample Field Job A', 'end-date': day(60),
    bidItems: [{ id: 'a1', cost_code: 'Site', sub_code: 'Grade', quantity: '1000', unit: 'SY' }],
    dailyRows: [-5, -4, -3, -2, -1].map((n, i) => ({ id: 'ra' + i, date: day(n), cost_code: 'Site', sub_code: 'Grade',
      quantity: '100', labor_hours: '8', employee: 'Test Worker One' })),
    ppSchedule: { [KEY]: { [day(1)]: planDay(), [day(2)]: planDay(), [day(3)]: planDay(), [day(4)]: planDay(), [day(5)]: planDay({ halfDay: true }) } } };
  // B: the same cost code, no rows, every remaining day no work.
  const bDays = {};
  for (let n = 1; n <= 10; n++) bDays[day(n)] = planDay({ employees: [], noWork: true, noWorkReason: 'Rain' });
  const B = { id: 'jB', 'project-name': 'Sample Field Job B', 'end-date': day(10),
    bidItems: [{ id: 'b1', cost_code: 'Site', sub_code: 'Grade', quantity: '800', unit: 'SY' }], dailyRows: [], ppSchedule: { [KEY]: bDays } };
  // C: the same cost code, rows, no planner days at all.
  const C = { id: 'jC', 'project-name': 'Sample Field Job C', 'end-date': day(60),
    bidItems: [{ id: 'c1', cost_code: 'Site', sub_code: 'Grade', quantity: '1000', unit: 'SY' }],
    dailyRows: A.dailyRows.map(r => Object.assign({}, r, { id: r.id.replace('ra', 'rc') })) };
  return { A, B, C };
}

function pageCtx(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const ctx = { console };
  vm.createContext(ctx);
  vm.runInContext([
    'var _holidayCache = {};',
    'var _schedDeadlines = [];',
    'var _pp = { projId: null, biKey: null, open: false, schedule: {}, touched: new Set() };',
    'var projectsList = [];',
    'function getProj(id) { return projectsList.find(p => String(p.id) === String(id)) || null; }',
    'function _ppRender() {}',
    'var document = { getElementById() { return null; } };',
    'function dailyRowCost(row) { return 0; }',
    ...LIFT.map(n => requireFn(src, n, file)),
  ].join('\n'), ctx, { filename: file });
  return { src, ctx };
}

for (const file of PAGES) {
  console.log(`\n[${file}]`);
  let page;
  try { page = pageCtx(file); }
  catch (e) { assert(`${file}: the Schedule tab's and the planner's functions lift`, false, e.message); continue; }
  const { src, ctx } = page;
  const { A, B, C } = jobs();
  ctx.projectsList.push(A, B, C);
  // A line as every reader on the page draws it.
  const line = proj => {
    const deadline = ctx._schedGetDeadline(proj);
    return ctx._schedCalcRow(proj.bidItems[0], ctx._schedPaceForProject(proj), ctx._schedDaysRemaining(deadline), deadline, ctx._schedPlannerDays(proj));
  };
  const brief = r => ({ status: r.status, usingPPDays: r.usingPPDays, effectiveDaysLeft: r.effectiveDaysLeft });
  // The Schedule tab's draw of a job (renderScheduleTab): the planner's job moves to it.
  const tabDraws = proj => { ctx._pp.projId = proj.id; return line(proj); };

  const a0 = brief(tabDraws(A));
  assert('Job A drawn: At Risk on its own planner days (4.5 days left)',
    a0.status === 'at-risk' && a0.usingPPDays === true && a0.effectiveDaysLeft === 4.5, a0);

  tabDraws(B);
  ctx._ppOpen();
  assert('Job B\'s planner opened in the same page (its days: every remaining day no work)',
    ctx._pp.open === true && String(ctx._pp.projId) === 'jB' && Object.values(ctx._pp.schedule[KEY] || {}).every(d => d.noWork), ctx._pp.projId);
  const aOpenB = brief(line(A));
  assert('  Job A\'s line unchanged: At Risk, 4.5 days left (it took B\'s days: 0 left, On Track)',
    JSON.stringify(aOpenB) === JSON.stringify(a0), aOpenB);
  const bOpen = brief(line(B));
  assert('  Job B\'s line on B\'s days: 0 planned days left', bOpen.usingPPDays === true && bOpen.effectiveDaysLeft === 0, bOpen);

  ctx._ppClose();
  const aAfter = brief(tabDraws(A));
  assert('B\'s planner closed, then the Schedule tab draws A (the planner\'s job moves to A, B\'s days still held): A unchanged',
    ctx._pp.open === false && String(ctx._pp.projId) === 'jA' && JSON.stringify(aAfter) === JSON.stringify(a0), { aAfter, held: Object.keys(ctx._pp.schedule[KEY] || {}).length });

  ctx._ppOpen();
  // Opened, the planner fills in the days the crew still needs (here one
  // more): they count while it is open, as they always did.
  const aOpen = brief(line(A));
  const filled = ctx._ppWorkingDaysRemaining(KEY, A['end-date'], ctx._pp.schedule);
  assert('A\'s planner open: A\'s line on the planner\'s own days, the days it fills in included (5.5 left)',
    aOpen.usingPPDays === true && aOpen.effectiveDaysLeft === filled && filled === 5.5, { aOpen, filled });
  ctx._pp.schedule[KEY][day(5)] = planDay({ employees: [], noWork: true, noWorkReason: 'Rain' });
  const aLive = brief(line(A));
  assert('  a half day there marked no work: A\'s line takes it at once (5 left)',
    aLive.usingPPDays === true && aLive.effectiveDaysLeft === 5, aLive);
  const bLive = brief(line(B));
  assert('  and B\'s line keeps B\'s saved days (0 left)', bLive.usingPPDays === true && bLive.effectiveDaysLeft === 0, bLive);
  const cLive = brief(line(C));
  const cCal = ctx._schedDaysRemaining(ctx._schedGetDeadline(C));
  assert('a job with no planner days: its calendar days, whatever planner is open',
    cLive.usingPPDays === false && cLive.effectiveDaysLeft === cCal, { cLive, cCal });
  ctx._ppClose();

  // Every reader passes the drawn job's days; nothing reads the page's one planner.
  const calls = (src.match(/_schedCalcRow\(/g) || []).length;
  const withDays = src.split('_schedCalcRow(bi, agg, daysLeft, deadline, _schedPlannerDays(proj))').length - 1;
  const def = src.split('function _schedCalcRow(bi, agg, daysLeft, deadline, plannerDays) {').length - 1;
  assert(`every reader on the page passes the drawn job's planner days (${withDays} calls)`,
    withDays === 12 && def === 1 && calls === withDays + def, { calls, withDays, def });
  const wdr = requireFn(src, '_ppWorkingDaysRemaining', file);
  assert('_ppWorkingDaysRemaining reads only the days passed to it (not _pp)', !/_pp\b/.test(wdr), wdr.slice(0, 200));
  assert('the Schedule tab\'s dead reset line is gone (_pp.projId set, then compared with itself)',
    !/if \(_pp\.projId !== proj\.id\) \{ _pp\.days = \{\}; _pp\.biKey = null; \}/.test(src) && /_pp\.projId = proj\.id;/.test(src));
}

// ── Parity with the Scheduler board ──────────────────────────────────────────
console.log('\n[the Scheduler board and the Schedule tab, the same saved planner]');
{
  const bsrc = fs.readFileSync(path.join(ROOT, 'api/scheduler/board.js'), 'utf8');
  const bctx = { console };
  vm.createContext(bctx);
  vm.runInContext(['pad', 'dateStrOf', 'nthWeekday', 'lastWeekday', 'usHolidays'].map(n => requireFn(bsrc, n, 'board.js')).join('\n')
    + '\nvar _holidayCache = {};\n'
    + ['isHoliday', 'workingDaysBetween', 'ppProd', 'ppWorkingDaysRemaining', 'schedStatus', 'aggOf', 'aggregateDailyRows', 'summaryOf', 'buildSubCode', 'round2']
      .map(n => requireFn(bsrc, n, 'board.js')).join('\n'), bctx, { filename: 'board.js' });

  // One job, several lines: past days, days after the line's target, half days, no-work days.
  const job = { id: 'jP', 'project-name': 'Sample Field Job P', 'end-date': day(30), bidItems: [], dailyRows: [], ppSchedule: {} };
  const lines = [
    { code: 'L1', target: null, days: { [-2]: {}, [-1]: {}, 1: {}, 2: { halfDay: true }, 3: { noWork: true }, 4: {}, 40: {} } },
    { code: 'L2', target: day(3), days: { 1: {}, 2: {}, 3: {}, 4: {}, 5: { halfDay: true } } },
    { code: 'L3', target: null, days: { 1: { noWork: true }, 2: { noWork: true } } },
    { code: 'L4', target: null, days: { [-3]: {}, [-1]: { halfDay: true } } },
    { code: 'L5', target: day(12), days: { 0: {}, 6: { halfDay: true }, 7: { halfDay: true }, 12: {}, 13: {} } },
    { code: 'L6', target: null, days: null },
  ];
  lines.forEach((l, i) => {
    job.bidItems.push({ id: 'p' + i, cost_code: 'Area', sub_code: l.code, quantity: String(400 + i * 50), unit: 'SY', target_date: l.target || undefined });
    [-6, -5, -4, -3, -2].forEach((n, k) => job.dailyRows.push({ id: `rp${i}${k}`, date: day(n), cost_code: 'Area', sub_code: l.code,
      quantity: String(10 + i * 7 + k), labor_hours: '8', employee: 'Test Worker ' + (k % 2 ? 'One' : 'Two') }));
    if (l.days) {
      const d = {};
      Object.entries(l.days).forEach(([n, o]) => { d[day(Number(n))] = planDay(o); });
      job.ppSchedule['Area||' + l.code] = d;
    }
  });

  for (const file of PAGES) {
    let page;
    try { page = pageCtx(file); }
    catch (e) { assert(`${file}: lifted`, false, e.message); continue; }
    const { ctx } = page;
    const proj = JSON.parse(JSON.stringify(job));
    ctx.projectsList.push(proj);
    // Another job's planner opened in the page and closed (its days still
    // held), then the Schedule tab draws this job: they must not count here.
    const other = { id: 'jQ', 'end-date': day(30), bidItems: proj.bidItems.slice(0, 1), dailyRows: [],
      ppSchedule: { 'Area||L1': { [day(1)]: planDay({ noWork: true }) } } };
    ctx.projectsList.push(other);
    ctx._pp.projId = 'jQ';
    ctx._ppOpen();
    ctx._ppClose();
    ctx._pp.projId = 'jP';
    const today = ctx._localDateStr();
    const deadline = ctx._schedGetDeadline(proj);
    const pageAgg = ctx._schedPaceForProject(proj);
    const boardAgg = bctx.aggregateDailyRows(proj.dailyRows);
    const diffs = [];
    proj.bidItems.forEach(bi => {
      const k = bi.cost_code + '||' + bi.sub_code;
      const t = ctx._schedCalcRow(bi, pageAgg, ctx._schedDaysRemaining(deadline), deadline, ctx._schedPlannerDays(proj));
      const b = bctx.buildSubCode(bi, boardAgg[k] ? bctx.summaryOf(boardAgg[k]) : null, proj.ppSchedule[k] || null, proj['end-date'], today);
      const tDays = ctx._ppWorkingDaysRemaining(k, bi.target_date || deadline, ctx._schedPlannerDays(proj));
      const same = tDays === b.ppPlannedDaysRemaining && t.usingPPDays === b.usingPPDays
        && (!b.usingPPDays || (t.effectiveDaysLeft === b.effectiveDaysLeft && t.status === b.status));
      if (!same) diffs.push({ k, tab: [tDays, t.usingPPDays, t.effectiveDaysLeft, t.status], board: [b.ppPlannedDaysRemaining, b.usingPPDays, b.effectiveDaysLeft, b.status] });
    });
    const used = proj.bidItems.filter(bi => proj.ppSchedule[bi.cost_code + '||' + bi.sub_code]).length;
    assert(`${file}: the tab and the board give the same planned days left, days left and status on all ${proj.bidItems.length} lines (${used} with planner days), another job's planner opened before`,
      diffs.length === 0, diffs);
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
