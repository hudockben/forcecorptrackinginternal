#!/usr/bin/env node
'use strict';
/**
 * The Payroll page on a day payroll split across jobs: the detail line, the
 * Excel export, and Reports ▸ Projects (screen and workbook).
 *
 * Run: node scripts/test-split-day-payroll-page.js
 *
 * The owner's rule (2026-12-29): when payroll's split sends part of a day to
 * another job, the hours of each part are prevailing or standard by THAT
 * job's flag, as the job cost tab prices them. The server works the figures
 * out (api/lib/split-prevailing.js); this file checks that every place the
 * page prints a day's prevailing hours reads them, and that the Projects
 * report, which is by job, posts each part to the job it went to: a standard
 * job never shows prevailing hours it did not have, and the prevailing-wage
 * job the hours went to shows them.
 *
 * The page's own functions are lifted whole (scripts/lib/fn-source.js), so a
 * copy of the rule is never what is tested.
 *
 * Invented data only: Sample Field Job A (standard), Sample Field Job B
 * (prevailing wage), Sample Company A, testworker.
 */

const fs   = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { requireFn } = require(path.resolve(__dirname, 'lib/fn-source.js'));
const PAGE = fs.readFileSync(path.join(ROOT, 'payroll.html'), 'utf8');

let JSDOM;
try { ({ JSDOM } = require(path.join(ROOT, 'node_modules/jsdom'))); }
catch { console.log('jsdom not installed — skipping split-day page checks'); process.exit(0); }

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); }
}
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

function slice(startMark, endMark) {
  const a = PAGE.indexOf(startMark);
  const b = PAGE.indexOf(endMark, a + 1);
  if (a < 0 || b < 0) throw new Error(`could not slice payroll.html between "${startMark}" and "${endMark}"`);
  return PAGE.slice(a, b + endMark.length);
}
function line(re) {
  const m = PAGE.match(re);
  if (!m) throw new Error(`could not find ${re} in payroll.html`);
  return m[0];
}

// ── The week ────────────────────────────────────────────────────────────────
// One worker, Mon 2026-11-02 → Fri 2026-11-06, each day 9 work + 1 travel = 10,
// so Friday (past the fortieth hour) is all overtime.
const FROM = '2026-11-02', TO = '2026-11-08';
const JOB_A = { division: 'turf', job_id: 'job-a', job_label: 'Sample Field Job A' };
const JOB_B = { division: 'turf', job_id: 'job-b', job_label: 'Sample Field Job B' };
const day = (id, work_date, job, over = {}) => Object.assign({
  id, username: 'testworker', entry_type: 'daily', status: 'approved', work_date,
  computed_hours: 9, travel_hours: 1, travel_to_site_hours: 0.5, travel_to_shop_hours: 0.5,
  prevailing_wage: job === JOB_B, haul_type: null, haul_hours: null, lunch_break: true, operated_equipment: false,
  created_at: `${work_date}T12:00:00Z`,
}, job, over);
// What the server sends on a split day (api/lib/split-prevailing.js).
const part = (job, hours, pw) => ({ division: job.division, job_id: job.job_id, job_label: job.job_label, hours, travel: 0, truck: 0, pw });
const ENTRIES = [
  // Monday on standard Job A, 4 h sent to prevailing-wage Job B: 4 prevailing.
  day('1', '2026-11-02', JOB_A, { split_pw_hours: 4, split_pw_haul_hours: 0, split_parts: [part(JOB_B, 4, 4)] }),
  // Tuesday on Job B, nobody split it: 9 prevailing.
  day('2', '2026-11-03', JOB_B),
  // Wednesday on Job B, 6 h sent to Job A: 3 prevailing.
  day('3', '2026-11-04', JOB_B, { split_pw_hours: 3, split_pw_haul_hours: 0, split_parts: [part(JOB_A, 6, 0)] }),
  // Thursday on Job A, nobody split it: none.
  day('4', '2026-11-05', JOB_A),
  // Friday on Job A, 2 h sent to Job B: 2 prevailing, and the whole day overtime.
  day('5', '2026-11-06', JOB_A, { split_pw_hours: 2, split_pw_haul_hours: 0, split_parts: [part(JOB_B, 2, 2)] }),
];

// The page's own report, detail, export and Projects functions over `entries`.
const FNS = ['escapeHtml', 'prettyDate', 'prettyDateShort', 'prettyDiv', 'prettyOff',
  'dayFlagHtml', 'equipUsedPieces', 'equipUsedNames',
  'isOffSiteHaul', 'offSiteHaulWork', 'prevailingWorkHours', 'haulWorkHours',
  'weekStartOf', 'weekEndOf', 'stampKey', 'compareIds', 'byEntryOrder',
  'timeOffPayHours', 'leaveHoursOf', 'offDayTitle', 'timeOffCell', 'lunchHolders', 'lunchNoTitle',
  'weeklyOvertime', 'detailColumnsRowHtml', 'weekBandHtml', 'reportDetailHtml',
  'buildReportModel', 'renderReport',
  'projectKeyOf', 'splitPartsOf', 'buildProjectsModel',
  'colLetter', 'excelDateSerial', 'xmlEsc', 'xlsxRow', 'xlsxSheetXml',
  'reportDetailSheetXml', 'projectSummarySheetXml'];
function liftPage(entries, from, to) {
  const CONSTS = [
    slice('    const XS = {', "const cNum = (v, s) => ({ t: 'n', v, s });"),
    line(/const OT_WEEKLY_THRESHOLD = \d+;/),
    line(/const PAID_LEAVE_HOURS = \d+;/),
    line(/const MAX_LEAVE_HOURS = \d+;/),
    slice('    const PROJ_NUM_KEYS = [', '];'),
    slice('    const PROJ_COLUMNS = [', '];'),
    slice("    const FULL = '", ';'),
    slice('    const DETAIL_COLUMNS = [', '];'),
  ].join('\n');
  const dom = new JSDOM(`<!doctype html><body>
    <input id="flt-from" value="${from}"><input id="flt-to" value="${to}">
    <select id="flt-division"><option value="" selected></option></select>
    <input id="flt-user" value=""><input id="flt-supervisor" value="">
    <div id="reportWrap"></div></body>`);
  const lifted = new Function('document', 'filtered', 'user', 'expandedReportUsers', 'loadedScope', 'allEntries', `
    ${CONSTS}
    ${FNS.map(n => requireFn(PAGE, n, 'payroll.html')).join('\n')}
    return { ${FNS.join(', ')} };
  `)(dom.window.document, entries, { companyName: 'Sample Company A', companyCode: 'SA' },
     new Set(['testworker']), { from, to, division: '' }, entries);
  lifted.document = dom.window.document;
  return lifted;
}

let api = null, liftError = null;
try { api = liftPage(ENTRIES, FROM, TO); } catch (err) { liftError = err.message; }

assert('the page\'s report, detail, export and Projects functions lift whole (with the split-day helpers)', api !== null, liftError);
if (!api) { console.log(`\n${passed} passed, ${failed} failed`); process.exit(1); }

// ── The Hours Report ────────────────────────────────────────────────────────
const base = api.buildReportModel();
console.log('\n[the Hours Report counts each split day by its parts]');
assert('18 prevailing hours in the week (4 + 9 + 3 + 0 + 2), 32 standard', near(base.tot.pwHours, 18) && near(base.tot.stdHours, 32),
  { pw: base.tot.pwHours, std: base.tot.stdHours });

console.log('\n[the detail line under the worker\'s row]');
{
  api.renderReport();
  const doc = api.document;
  // Each week's band is followed by the columns' own header row (week-cols),
  // then one line per day.
  const heads = [...doc.querySelectorAll('.report-detail-table tr.week-cols th')].map(th => th.textContent.replace(/\s+/g, ' ').trim());
  const pwAt = heads.indexOf('Prevailing Hrs');
  const lines = [...doc.querySelectorAll('.report-detail-table > tbody > tr')]
    .filter(tr => !tr.classList.contains('week-cols') && tr.querySelectorAll(':scope > td').length === heads.length);
  assert('the detail table has a Prevailing Hrs column', pwAt >= 0, heads);
  const pwCol = lines.map(r => r.children[pwAt] ? r.children[pwAt].textContent.trim() : null);
  assert('each day\'s line: 4.00, 9.00, 3.00, 0.00, 2.00', JSON.stringify(pwCol) === JSON.stringify(['4.00', '9.00', '3.00', '0.00', '2.00']), pwCol);
}

// ── The Excel export ────────────────────────────────────────────────────────
function cells(xml) {
  const out = new Map();
  for (const m of xml.matchAll(/<c r="([A-Z]+)(\d+)"(?: s="(\d+)")?(?: t="inlineStr")?\s*(?:\/>|>(.*?)<\/c>)/g)) {
    const inner = m[4] || '';
    const num = inner.match(/<v>(.*?)<\/v>/);
    const txt = inner.match(/<t[^>]*>(.*?)<\/t>/);
    out.set(m[1] + m[2], { col: m[1], row: Number(m[2]), v: num ? Number(num[1]) : (txt ? txt[1] : null) });
  }
  return out;
}
const find = (c, text) => [...c.values()].find(x => x.v === text) || null;
const at = (c, col, row) => (c.get(col + row) || {}).v;

console.log('\n[the Excel export\'s row per submission]');
{
  const c = cells(api.reportDetailSheetXml(base));
  const head = find(c, 'Prevailing Hrs (work only)');
  assert('the sheet has a prevailing column', head !== null);
  if (head) {
    const col = [1, 2, 3, 4, 5].map(i => at(c, head.col, head.row + i));
    assert('each day\'s cell: 4, 9, 3, 0, 2', col.every((v, i) => near(v, [4, 9, 3, 0, 2][i])), col);
  }
}

// ── Reports ▸ Projects ──────────────────────────────────────────────────────
console.log('\n[Projects posts each part of a split day to the job it went to]');
const model = api.buildProjectsModel();
const byName = Object.fromEntries(model.projects.map(p => [p.name, p]));
const A = byName['Sample Field Job A'], B = byName['Sample Field Job B'];
assert('two jobs', model.projects.length === 2 && A && B, model.projects.map(p => p.name));
if (A && B) {
  assert('standard Sample Field Job A shows no prevailing hours (it had none): 30 h, 0 prevailing',
    near(A.totalHours, 30) && near(A.pwHours, 0), { total: A.totalHours, pw: A.pwHours });
  assert('prevailing-wage Sample Field Job B shows the 18 prevailing hours paid on it, with the 4 h and 2 h sent to it: 20 h',
    near(B.totalHours, 20) && near(B.pwHours, 18), { total: B.totalHours, pw: B.pwHours });
  assert('Friday\'s overtime goes with its parts: 8 h on Job A, 2 h (prevailing) on Job B',
    near(A.otHours, 8) && near(A.otPwHours, 0) && near(B.otHours, 2) && near(B.otPwHours, 2),
    { A: [A.otHours, A.otPwHours], B: [B.otHours, B.otPwHours] });
  assert('the jobs still add up to the Hours Report: hours, prevailing, overtime',
    near(A.totalHours + B.totalHours, 50) && near(A.pwHours + B.pwHours, base.tot.pwHours) && near(A.otHours + B.otHours, base.tot.otHours));
  assert('  each job\'s labour + haul + travel is its total, and prevailing + standard too',
    [A, B].every(p => near(p.workHours + p.truckHours + p.travelHours, p.totalHours) && near(p.pwHours + p.stdHours, p.totalHours)));
  assert('a split day is an entry on each job it went to, and still five entries in all',
    A.entries === 4 && B.entries === 4 && model.tot.entries === 5, { A: A.entries, B: B.entries, tot: model.tot.entries });
  assert('  the three split days are counted for the note under the report', model.splitDays === 3, model.splitDays);
}

// Reports ▸ Projects over `entries`, drawn by the page's own renderer, as
// test-payroll-projects does: its text.
function projectsText(entries, from, to) {
  const PFNS = ['escapeHtml', 'prettyDiv', 'prettyOff', 'prettyDateShort',
    'isOffSiteHaul', 'offSiteHaulWork', 'prevailingWorkHours', 'haulWorkHours', 'timeOffPayHours', 'leaveHoursOf',
    'weekStartOf', 'weekEndOf', 'stampKey', 'compareIds', 'byEntryOrder', 'weeklyOvertime',
    'buildReportModel', 'projectKeyOf', 'splitPartsOf', 'buildProjectsModel',
    'projRoomTitle', 'projEmployeeRowHtml', 'projColumnsHtml', 'projBlockHtml',
    'projBarsHtml', 'projChartHtml',
    'ccWeeksShown', 'ccWeekRelation', 'ccWeekTrusted', 'ccWindow', 'ccWeekLabel',
    'ccStanding', 'ccOrdered', 'ccStatus', 'ccScaleMax', 'ccCellHtml', 'ccRowHtml', 'ccHeadHtml', 'projCapacityHtml',
    'projPartTools', 'printPieceState', 'printPickerHtml', 'renderProjectsReport'];
  const rdom = new JSDOM(`<!doctype html><body>
    <input id="flt-from" value="${from}"><input id="flt-to" value="${to}">
    <select id="flt-division"><option value="" selected></option></select>
    <input id="flt-user" value=""><input id="flt-supervisor" value="">
    <div id="projectsWrap"></div></body>`);
  const consts = [
    slice('    const XS = {', "const cNum = (v, s) => ({ t: 'n', v, s });"),
    line(/const OT_WEEKLY_THRESHOLD = \d+;/), line(/const PAID_LEAVE_HOURS = \d+;/), line(/const MAX_LEAVE_HOURS = \d+;/),
    slice('    const PROJ_NUM_KEYS = [', '];'), slice('    const PROJ_COLUMNS = [', '];'),
    line(/const CC_WEEKS_SHOWN = \d+;/), line(/const CC_AT = [\d.]+;/), line(/const CC_NEAR = [\d.]+;/),
    slice('    const PRINT_PIECES = [', '];'), line(/const PRINT_PREF_KEY = [^\n]+/),
  ].join('\n');
  new Function('document', 'user', 'filtered', 'loadedScope', 'localStorage',
    `${PFNS.map(n => requireFn(PAGE, n, 'payroll.html')).join('\n')}
     ${consts}
     return renderProjectsReport;`)(rdom.window.document, { companyName: 'Sample Company A', companyCode: 'SA' },
    entries, { from, to, division: '' }, { getItem: () => null })();
  return rdom.window.document.getElementById('projectsWrap').textContent.replace(/\s+/g, ' ');
}

console.log('\n[the Projects report on screen]');
{
  let html = null, err = null;
  try { html = projectsText(ENTRIES, FROM, TO); } catch (e) { err = e.message; }
  assert('the report renders', html !== null, err);
  if (html !== null) {
    assert('the note under the head: "3 days were split across jobs by payroll: each job shows the hours sent to it, with the prevailing hours they were paid."',
      html.includes('3 days were split across jobs by payroll: each job shows the hours sent to it, with the prevailing hours they were paid.'), html.slice(0, 600));
    assert('the head counts five entries, not one per job each split day went to', /\b5 entries\b/.test(html) && !/\b8 entries\b/.test(html));
    assert('  and no day is said to be shown whole: every split day was broken out', !/could not be broken out/.test(html));
  }
}

console.log('\n[the Projects workbook says the same]');
{
  const c = cells(api.projectSummarySheetXml(model));
  const head = find(c, 'Prevailing Hrs (work only)');
  const rowOf = name => { const x = find(c, name); return x ? x.row : null; };
  assert('the job sheet has a prevailing column', head !== null);
  if (head) {
    assert('Sample Field Job A: 0 prevailing; Sample Field Job B: 18',
      near(at(c, head.col, rowOf('Sample Field Job A')), 0) && near(at(c, head.col, rowOf('Sample Field Job B')), 18),
      [at(c, head.col, rowOf('Sample Field Job A')), at(c, head.col, rowOf('Sample Field Job B'))]);
  }
}

console.log('\n[a page from before the parts, or parts that cannot be the day\'s]');
{
  const v = { workHours: 9, truckHours: 0, travelHours: 1, totalHours: 10, pwHours: 4, stdHours: 6 };
  const none = x => Array.isArray(x) && x.length === 0;
  assert('no parts sent: none, and the day stays whole on its own job', none(api.splitPartsOf({ split_pw_hours: 4 }, v, 0)));
  assert('parts on a day nobody split are not used', none(api.splitPartsOf({ split_parts: [part(JOB_B, 4, 4)] }, v, 0)));
  assert('parts with more hours than the day cannot be its own (null: the day stays whole, and is counted)',
    api.splitPartsOf({ split_pw_hours: 4, split_parts: [part(JOB_B, 11, 4)] }, v, 0) === null);
  assert('  nor with more prevailing hours than the day has',
    api.splitPartsOf({ split_pw_hours: 4, split_parts: [part(JOB_B, 5, 5)] }, v, 0) === null);
  assert('  nor leaving its own job more prevailing hours than hours (a prevailing day, 9 of 10 h sent to a standard job)',
    api.splitPartsOf({ split_pw_hours: 9, split_parts: [part(JOB_A, 9, 0)] }, Object.assign({}, v, { pwHours: 9, stdHours: 1 }), 0) === null);
  const p = api.splitPartsOf({ status: 'approved', split_pw_hours: 4, split_parts: [part(JOB_B, 4, 4)] }, v, 0.5)[0];
  assert('a part that fits: its own hours, and half its hours overtime at the day\'s half',
    p && near(p.v.totalHours, 4) && near(p.v.pwHours, 4) && near(p.v.otHours, 2) && near(p.v.otPwHours, 2) && near(p.v.approvedHours, 4), p);
  assert('  nor with a tenth of an hour more than the day (10.1 of 10): the server keeps each part to the cent, so it is not a hair over',
    api.splitPartsOf({ split_pw_hours: 4, split_parts: [part(JOB_B, 10.1, 4)] }, v, 0) === null);
  const over = api.splitPartsOf({ status: 'approved', split_pw_hours: 4, split_parts: [part(JOB_B, 3, 3.5)] }, v, 0);
  assert('a part with more prevailing hours than hours (3 h, 3.5 prevailing): given its 3, never more prevailing than it has, nor less than no standard',
    over && over.length === 1 && near(over[0].v.pwHours, 3) && near(over[0].v.stdHours, 0) && over[0].v.pwHours <= over[0].v.totalHours + 0.0005,
    over && over[0] && over[0].v);
  const t = api.splitPartsOf({ split_pw_hours: 0, split_parts: [Object.assign(part(JOB_B, 4, 0), { truck: 4 })] },
    { workHours: 9, truckHours: 0, travelHours: 1, totalHours: 10, pwHours: 0, stdHours: 10 }, 0)[0];
  assert('truck time the day itself does not have is not given to a part', t && near(t.v.truckHours, 0) && near(t.v.workHours, 4), t);
  // A prevailing-wage day of 8 work and 2 travel, 6 of the work in the truck on
  // the site, 3 prevailing kept on its own job; 6 h sent to a standard job all
  // stamped haul, one of them the drive booked as work. That hour is the
  // drive, so the part has 5 h of work, and no more than 5 of truck.
  const tr = api.splitPartsOf({ status: 'approved', split_pw_hours: 3, split_parts: [Object.assign(part(JOB_A, 6, 0), { truck: 6 })] },
    { workHours: 2, truckHours: 6, travelHours: 2, totalHours: 10, pwHours: 3, stdHours: 7 }, 0);
  assert('a part\'s time in the truck is never more than its work (5 of work, 5 in the truck, the 6th hour the drive)',
    tr && tr.length === 1 && near(tr[0].v.truckHours, 5) && near(tr[0].v.travelHours, 1) && near(tr[0].v.workHours, 0)
      && tr[0].v.workHours >= -0.0005, tr && tr[0] && tr[0].v);
  // The server keeps each part to the cent; a part a hair over the day's
  // prevailing hours is the day's, scaled to them, so the jobs add up exactly.
  const hair = api.splitPartsOf({ split_pw_hours: 4, split_parts: [part(JOB_B, 4.009, 4.009)] }, v, 0);
  assert('a part with 4.009 prevailing hours on a day with 4: used, and given the day\'s 4, not 4.009',
    hair && hair.length === 1 && Math.abs(hair[0].v.pwHours - 4) < 0.0005, hair && hair[0] && hair[0].v.pwHours);
}

console.log('\n[the drive is the day\'s answer, not the rows\']');
{
  // A day filed with no travel (the boxes are optional), 9 work hours.
  const noDrive = { workHours: 9, truckHours: 0, travelHours: 0, totalHours: 9, pwHours: 4, stdHours: 5 };
  let x = api.splitPartsOf({ split_pw_hours: 4, split_parts: [Object.assign(part(JOB_B, 5, 4), { travel: 1 })] }, noDrive, 0);
  assert('filed with no travel, the drive booked to Job B on a travel row (5 h, 1 travel, 4 prevailing): used, all 5 work',
    x && x.length === 1 && near(x[0].v.totalHours, 5) && near(x[0].v.travelHours, 0) && near(x[0].v.workHours, 5) && near(x[0].v.pwHours, 4), x);
  // A day of 9 work and 1 travel, with 2 h of it booked as travel to Job B.
  const v = { workHours: 9, truckHours: 0, travelHours: 1, totalHours: 10, pwHours: 4, stdHours: 6 };
  x = api.splitPartsOf({ split_pw_hours: 4, split_parts: [Object.assign(part(JOB_B, 2, 0), { travel: 2 })] }, v, 0);
  assert('2 h of travel to Job B on a day with 1: used, 1 travel and 1 work',
    x && x.length === 1 && near(x[0].v.travelHours, 1) && near(x[0].v.workHours, 1), x);
  // The whole day (9 work, 1 travel) sent to prevailing-wage Job B as work.
  const whole = { workHours: 9, truckHours: 0, travelHours: 1, totalHours: 10, pwHours: 9, stdHours: 1 };
  x = api.splitPartsOf({ split_pw_hours: 9, split_parts: [part(JOB_B, 10, 9)] }, whole, 0);
  assert('the whole day sent to Job B as 10 h of work: used, 9 work (all prevailing) and 1 travel',
    x && x.length === 1 && near(x[0].v.totalHours, 10) && near(x[0].v.workHours, 9) && near(x[0].v.travelHours, 1) && near(x[0].v.pwHours, 9), x);
  // Two parts over the day's work: what is over comes off work that was not prevailing.
  x = api.splitPartsOf({ split_pw_hours: 3, split_parts: [part(JOB_B, 6, 3), part({ division: 'turf', job_id: 'job-c', job_label: 'Sample Field Job C' }, 4, 0)] },
    { workHours: 8, truckHours: 0, travelHours: 2, totalHours: 10, pwHours: 3, stdHours: 7 }, 0);
  assert('  two parts with 10 h of work on a day of 8: 2 h of it is the drive, none of it prevailing, and each part keeps its prevailing hours as work',
    x && x.length === 2 && near(x[0].v.workHours + x[1].v.workHours, 8) && near(x[0].v.travelHours + x[1].v.travelHours, 2)
      && near(x[0].v.pwHours, 3) && x[0].v.workHours >= 3 - 0.005, x && x.map(y => y.v));
}

// ── A standard part with its drive, on a day past the fortieth hour ─────────
// One worker, Mon 2026-11-23 → Fri 2026-11-27 on prevailing-wage Job B: four
// days of 8 work + 1 travel (36 h), then Friday's 9 work + 1 travel, 6 of its
// 10 h past the fortieth. Friday's split kept 5 h of work on Job B and sent
// 4 h of work and the 1 h drive to standard Job A, as the server sends it.
console.log('\n[a standard part with its drive, on a day past the fortieth hour]');
{
  const FROM3 = '2026-11-23', TO3 = '2026-11-29';
  const WEEK3 = [1, 2, 3, 4].map(i => day(`4${i}`, `2026-11-2${2 + i}`, JOB_B, { computed_hours: 8 }))
    .concat(day('45', '2026-11-27', JOB_B, { split_pw_hours: 5, split_pw_haul_hours: 0,
      split_parts: [Object.assign(part(JOB_A, 5, 0), { travel: 1 })] }));
  let api3 = null, err = null;
  try { api3 = liftPage(WEEK3, FROM3, TO3); } catch (e) { err = e.message; }
  assert('the page lifts over the week', api3 !== null, err);
  if (api3) {
    const m = api3.buildProjectsModel();
    const by = Object.fromEntries(m.projects.map(x => [x.name, x]));
    const A3 = by['Sample Field Job A'], B3 = by['Sample Field Job B'];
    const fig = x => x && { total: x.totalHours, pw: x.pwHours, std: x.stdHours, travel: x.travelHours, ot: x.otHours, otPw: x.otPwHours, otStd: x.otStdHours };
    assert('Friday is 6 h of overtime, 3 of it prevailing (its 5 prevailing hours at the day\'s 6 in 10)',
      near(m.tot.otHours, 6) && near(m.tot.otPwHours, 3) && near(m.tot.otStdHours, 3), fig(m.tot));
    assert('standard Job A has the 5 h sent to it with its drive: 5 standard, 1 of them travel, and 3 h of overtime, none of it prevailing',
      A3 && near(A3.totalHours, 5) && near(A3.pwHours, 0) && near(A3.stdHours, 5) && near(A3.travelHours, 1)
        && near(A3.otHours, 3) && near(A3.otPwHours, 0) && near(A3.otStdHours, 3), fig(A3));
    assert('Job B keeps the rest: 41 h, 37 prevailing, and Friday\'s prevailing overtime (3), all of it',
      B3 && near(B3.totalHours, 41) && near(B3.pwHours, 37) && near(B3.otHours, 3) && near(B3.otPwHours, 3) && near(B3.otStdHours, 0), fig(B3));
    assert('  on each job standard is hours less prevailing, and standard overtime is overtime less prevailing overtime',
      [A3, B3].every(x => x && near(x.stdHours, x.totalHours - x.pwHours) && near(x.otStdHours, x.otHours - x.otPwHours)),
      [fig(A3), fig(B3)]);
    assert('  and the worker under each job says the same',
      [A3, B3].every(x => x && x.employees.length === 1 && near(x.employees[0].stdHours, x.stdHours) && near(x.employees[0].otPwHours, x.otPwHours)
        && near(x.employees[0].otStdHours, x.otStdHours)), [A3 && A3.employees[0], B3 && B3.employees[0]].map(fig));
    assert('the jobs add up to the Hours Report: 46 h, 37 prevailing, 6 overtime',
      near(m.projects.reduce((t, x) => t + x.totalHours, 0), 46) && near(m.projects.reduce((t, x) => t + x.pwHours, 0), 37)
        && near(m.projects.reduce((t, x) => t + x.otHours, 0), 6) && near(m.projects.reduce((t, x) => t + x.otPwHours, 0), 3));
  }
}

// ── A second week: a day sent away whole, the drive, the truck ───────────────
// One worker, Mon 2026-11-09 → Thu 2026-11-12.
const FROM2 = '2026-11-09', TO2 = '2026-11-15';
const JOB_C = { division: 'turf', job_id: 'job-c', job_label: 'Sample Field Job C' };
const JOB_D = { division: 'turf', job_id: 'job-d', job_label: 'Sample Field Job D' };
const WEEK2 = [
  // Monday filed on standard Job D, the whole day (9 work, 1 travel) sent to
  // prevailing-wage Job B as 10 h of work.
  day('21', '2026-11-09', JOB_D, { split_pw_hours: 9, split_pw_haul_hours: 0, split_parts: [part(JOB_B, 10, 9)] }),
  // Tuesday filed on Job A with no travel, 5 h to prevailing-wage Job C with
  // the drive booked there on a travel row.
  day('22', '2026-11-10', JOB_A, { travel_hours: 0, travel_to_site_hours: 0, travel_to_shop_hours: 0,
    split_pw_hours: 4, split_pw_haul_hours: 0, split_parts: [Object.assign(part(JOB_C, 5, 4), { travel: 1 })] }),
  // Wednesday filed on Job A, 6 of its 9 work hours in the truck on the site;
  // 5 h sent to Job B, whose rows say none of them was the truck.
  day('23', '2026-11-11', JOB_A, { haul_type: 'on_site', haul_hours: 6,
    split_pw_hours: 5, split_pw_haul_hours: 0, split_parts: [part(JOB_B, 5, 5)] }),
  // Thursday filed on prevailing-wage Job B, with parts that cannot be its
  // own (they leave Job B more prevailing hours than hours).
  day('24', '2026-11-12', JOB_B, { split_pw_hours: 9, split_pw_haul_hours: 0, split_parts: [part(JOB_A, 9, 0)] }),
];
console.log('\n[a second week: a day sent away whole, the drive, the truck]');
{
  let api2 = null, err = null;
  try { api2 = liftPage(WEEK2, FROM2, TO2); } catch (e) { err = e.message; }
  assert('the page lifts over the second week', api2 !== null, err);
  if (api2) {
    const m = api2.buildProjectsModel();
    const by = Object.fromEntries(m.projects.map(x => [x.name, x]));
    const A2 = by['Sample Field Job A'], B2 = by['Sample Field Job B'], C2 = by['Sample Field Job C'];
    assert('the day sent away whole leaves nothing on the job it was filed on: no Sample Field Job D row',
      !by['Sample Field Job D'], m.projects.map(x => [x.name, x.totalHours, x.entries]));
    assert('  Job B has its 10 h, 9 prevailing and 1 the drive (with Wednesday\'s 5 and Thursday whole: 25 h, 23 prevailing, 2 travel)',
      B2 && near(B2.totalHours, 25) && near(B2.pwHours, 23) && near(B2.travelHours, 2), B2);
    assert('Tuesday\'s drive booked to Job C on a day filed with none: Job C 5 h, all of it work, 4 prevailing',
      C2 && near(C2.totalHours, 5) && near(C2.travelHours, 0) && near(C2.pwHours, 4), C2);
    assert('Wednesday\'s 6 h in the truck, which its part\'s rows do not have, is spread over the day\'s work: no job has less than no work, and the 6 h are all there',
      m.projects.every(x => x.workHours >= -0.005) && near(m.projects.reduce((t, x) => t + x.truckHours, 0), 6),
      m.projects.map(x => [x.name, x.workHours, x.truckHours]));
    assert('  Job A keeps its share of it (6 × 4/9 h), not all 6',
      A2 && near(A2.truckHours, 6 * 4 / 9) && A2.workHours >= -0.005, A2 && [A2.workHours, A2.truckHours]);
    assert('Thursday, whose parts cannot be its own, is posted whole to Job B and counted; the other three are split days',
      m.wholeSplitDays === 1 && m.splitDays === 3, { whole: m.wholeSplitDays, split: m.splitDays });
    assert('the jobs still add up to the Hours Report: hours and prevailing',
      near(m.projects.reduce((t, x) => t + x.totalHours, 0), 39) && near(m.projects.reduce((t, x) => t + x.pwHours, 0), m.tot.pwHours)
        && near(m.tot.totalHours, 39), { total: m.tot.totalHours, pw: m.tot.pwHours });
    const who = (m.employees || []).find(w => w.username === 'testworker');
    assert('the worker\'s Jobs Worked counts the jobs the hours went to (A, B, C), not the jobs filed on (A, B, D)',
      who && who.jobs === 3, who && who.jobs);
    // A week with one day, filed on Job A, 4 h of it sent to Job B: two jobs
    // worked, though one was filed on.
    const one = liftPage([day('31', '2026-11-16', JOB_A, { split_pw_hours: 4, split_pw_haul_hours: 0, split_parts: [part(JOB_B, 4, 4)] })],
      '2026-11-16', '2026-11-22').buildProjectsModel();
    const who1 = (one.employees || []).find(w => w.username === 'testworker');
    assert('  one day on Job A with 4 h sent to Job B: two jobs worked, not one', who1 && who1.jobs === 2, who1 && who1.jobs);
    const room = A2 && A2.employees[0] && A2.employees[0].room;
    const week = room && room.byWeek && [...room.byWeek.values()][0];
    assert('the crew board\'s week lists the jobs the hours went to, the parts\' among them, and not Job D',
      week && ['Sample Field Job A', 'Sample Field Job B', 'Sample Field Job C'].every(n => week.has(n)) && !week.has('Sample Field Job D'),
      week && [...week]);
    let html = null, rerr = null;
    try { html = projectsText(WEEK2, FROM2, TO2); } catch (e) { rerr = e.message; }
    assert('the report renders', html !== null, rerr);
    if (html !== null) {
      assert('the note says a split day is shown whole: "1 split day could not be broken out by job and is shown whole on the job it was filed on."',
        html.includes('1 split day could not be broken out by job and is shown whole on the job it was filed on.'), html.slice(0, 900));
      assert('  and still counts the 3 days that were', html.includes('3 days were split across jobs by payroll'));
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
