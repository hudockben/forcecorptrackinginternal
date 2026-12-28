#!/usr/bin/env node
'use strict';
/**
 * The Schedule tab's sums follow a daily entry changed where it stands
 * (ontology plan F1, owner's question 2, answer A).
 *
 * Run: node scripts/test-sched-pace-fresh.js
 *
 * _schedPaceForProject sums a job's daily rows by cost code and sub code for
 * the Schedule tab and everything else that reads its pace: the Job Summary's
 * schedule section, All Projects, the Daily PM report and its payload, the
 * Schedule and Gantt PDFs and the Projection Planner. It kept its sums per job
 * keyed on how many rows the job had, so a row changed in place (an edit here,
 * a colleague's change the live feed applies with Object.assign, the server's
 * corrected 0s for an older phone form) kept the old Running Qty, %, pace,
 * gap, status and Est. Hours Remaining until a row was added or removed. Bid
 * Items worked its figures out from the rows each time and did not.
 *
 * On each of the four job pages (tracker.html, paving.html,
 * kiewit-pinetree.html, kiewit-mansio.html), the page's own functions lifted
 * with scripts/lib/fn-source.js:
 *   - draw a line (_schedPaceForProject, then _schedCalcRow), change a row's
 *     quantity in place, draw it again: the new Running Qty, %, units left
 *     and status; the same for its hours (units per hour), its date (days
 *     worked) and its cost code (the row leaves the line); the rows replaced
 *     by a read of the same length; a row added and one removed still count;
 *   - the sums are a fresh object each time (nothing kept between draws), and
 *     no row-count cache is left on the page;
 *   - every reader on the page asks _schedPaceForProject for the job it draws;
 *   - 2,000 rows: the time one draw's sums take on this machine (reported).
 *
 * dailyRowCost is stood in for (each row's total_cost): what a row costs is
 * not what this checks. No database, no network. Invented names only.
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
  '_schedPaceForProject', '_ppWorkingDaysRemaining', '_schedStatus', '_schedCalcRow'];

function pageCtx(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const ctx = { console };
  vm.createContext(ctx);
  vm.runInContext([
    'var _holidayCache = {};',
    // No Projection Planner open: every line on working days.
    'var _pp = { projId: null, open: false, schedule: {} };',
    'function dailyRowCost(row) { return parseFloat(row.total_cost) || 0; }',
    // A page from before the fix kept its sums here: declared too, so this
    // test runs on one and fails there on the figures, not on a missing name.
    ...(/const _schedPaceCache = new WeakMap\(\);/.test(src) ? ['var _schedPaceCache = new WeakMap();'] : []),
    ...LIFT.map(n => requireFn(src, n, file)),
  ].join('\n'), ctx, { filename: file });
  return { src, ctx };
}

// Dates relative to today, so the line is never past its target.
const day = n => { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const row = (id, n, qty, over = {}) => Object.assign({
  id, date: day(n), cost_code: 'Site', sub_code: 'Grade', quantity: String(qty), labor_hours: '24',
  equip_hours: '8', total_cost: '900', employee: 'Test Foreman One', equipment: 'Test Dozer 1',
}, over);
const BID = { id: 'b1', cost_code: 'Site', sub_code: 'Grade', quantity: '2000', unit: 'SY', target_date: day(40) };

for (const file of PAGES) {
  console.log(`\n[${file}]`);
  let page;
  try { page = pageCtx(file); }
  catch (e) { assert(`${file}: the Schedule tab's functions lift`, false, e.message); continue; }
  const { src, ctx } = page;
  const draw = proj => ctx._schedCalcRow(BID, ctx._schedPaceForProject(proj), null, null);
  const proj = { id: 'j1', 'project-name': 'Sample Field Job A',
    dailyRows: [row('r1', -9, 300), row('r2', -8, 100), row('r3', -7, 100), row('r4', -6, 50, { cost_code: 'Paving', sub_code: 'Base' })] };

  const before = draw(proj);
  assert('drawn: Running Qty 500 on Site / Grade (the Paving row is its own line)', before.runningQty === 500 && before.daysWorked === 3,
    `${before.runningQty} ${before.daysWorked}`);

  // The live feed's in-place change (Object.assign onto the row held).
  Object.assign(proj.dailyRows[0], { quantity: '100' });
  const afterQty = draw(proj);
  assert('a row\'s quantity changed in place (300 → 100, same number of rows): Running Qty 300 at the next draw',
    afterQty.runningQty === 300, String(afterQty.runningQty));
  assert('  and its %, units left and required pace follow it',
    Math.abs(afterQty.pct - 15) < 1e-9 && afterQty.unitsLeft === 1700 && Math.abs(before.pct - 25) < 1e-9,
    `${before.pct} → ${afterQty.pct}, units left ${afterQty.unitsLeft}`);

  Object.assign(proj.dailyRows[1], { labor_hours: '4' });
  const afterHours = draw(proj);
  assert('its hours changed in place: units per hour follows (300 SY / 52 h)', Math.abs(afterHours.unitsPerHour - 300 / 52) < 1e-9,
    String(afterHours.unitsPerHour));

  Object.assign(proj.dailyRows[2], { date: proj.dailyRows[1].date });
  const afterDate = draw(proj);
  assert('its date changed in place onto another row\'s day: days worked 2', afterDate.daysWorked === 2, String(afterDate.daysWorked));

  Object.assign(proj.dailyRows[2], { cost_code: 'Paving', sub_code: 'Base' });
  const afterCode = draw(proj);
  const paving = ctx._schedPaceForProject(proj)['Paving||Base'];
  assert('its cost code changed in place: it leaves Site / Grade (200) and joins Paving / Base (150)',
    afterCode.runningQty === 200 && paving && paving.running_qty === 150, `${afterCode.runningQty} ${paving && paving.running_qty}`);

  // A read that replaces the rows with as many as before (the server's
  // corrected copy of a crew day: the quantity once, the other rows 0).
  proj.dailyRows = proj.dailyRows.map(r => Object.assign({}, r, r.id === 'r2' ? { quantity: '0' } : {}));
  assert('the rows replaced by a read of the same length, one now 0: Running Qty 100', draw(proj).runningQty === 100, String(draw(proj).runningQty));

  proj.dailyRows.push(row('r5', -2, 400));
  assert('a row added still counts (500)', draw(proj).runningQty === 500, String(draw(proj).runningQty));
  proj.dailyRows = proj.dailyRows.filter(r => r.id !== 'r1');
  assert('and one removed (400)', draw(proj).runningQty === 400, String(draw(proj).runningQty));

  const a1 = ctx._schedPaceForProject(proj), a2 = ctx._schedPaceForProject(proj);
  assert('the sums are worked out afresh at every call (a new object each time, the same figures)',
    a1 !== a2 && JSON.stringify(Object.keys(a1)) === JSON.stringify(Object.keys(a2))
      && a1['Site||Grade'].running_qty === a2['Site||Grade'].running_qty);
  const fn = requireFn(src, '_schedPaceForProject', file);
  assert('no row-count cache is left: no _schedPaceCache on the page, no WeakMap or rowCount in the function',
    !/_schedPaceCache/.test(src) && !/WeakMap|rowCount|\.get\(proj\)/.test(fn), fn.slice(0, 200));

  // Every reader on the page asks for the job it draws.
  // (less the definition, `function _schedPaceForProject(proj)`)
  const callers = (src.match(/_schedPaceForProject\(proj\)/g) || []).length - 1;
  const anyCall = (src.match(/_schedPaceForProject\(/g) || []).length - 1;
  assert(`every reader on the page asks _schedPaceForProject for the job it draws (${callers} calls)`,
    callers >= 12 && callers === anyCall, `${callers} of ${anyCall}`);

  // 2,000 rows across ten lines, sixty days.
  const big = { id: 'j2', dailyRows: [] };
  for (let i = 0; i < 2000; i++) {
    big.dailyRows.push(row('b' + i, -(i % 60) - 1, 10 + (i % 7), {
      sub_code: 'Line ' + (i % 10), employee: 'Test Worker ' + (i % 25), equipment: 'Test Machine ' + (i % 12) }));
  }
  for (let i = 0; i < 20; i++) ctx._schedPaceForProject(big);   // warm up
  const times = [];
  for (let i = 0; i < 60; i++) {
    const t0 = process.hrtime.bigint();
    ctx._schedPaceForProject(big);
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((x, y) => x - y);
  const median = times[30], worst = times[59];
  console.log(`  (measured) 2,000 rows: ${median.toFixed(2)} ms a draw's sums (median of 60), ${worst.toFixed(2)} ms the slowest`);
  assert('2,000 rows: a draw\'s sums take well under 100 ms on this machine (median under 25 ms)', median < 25, `${median.toFixed(2)} ms`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
