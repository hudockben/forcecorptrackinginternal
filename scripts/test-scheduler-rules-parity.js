#!/usr/bin/env node
'use strict';
/**
 * The crew Scheduler's booking rules on the server (api/lib/scheduler-entries.js)
 * against the page's own functions, lifted from scheduler.html and run as they
 * are: keptOff and keptOffBooking, isBlockedOff (with isOff, offLabel and
 * offDayText), the one-a-day rule in placeOnJob, addEquipForOp, toggleHalf,
 * isForeign and foreignLocked, cleanNote and the note keys. Thirty invented
 * fixture bookings, offered to a day that already holds some, each answered
 * by both; a day off filed under a login is folded to its person first, as
 * the board does (foldLoginTimeOff in api/scheduler/board.js).
 *
 * No database. Run: node scripts/test-scheduler-rules-parity.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const { requireFn } = require(path.join(ROOT, 'scripts/lib/fn-source.js'));
const PAGE = fs.readFileSync(path.join(ROOT, 'scheduler.html'), 'utf8');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 900) : ''}`); }
}
let SE = null;
try { SE = require(path.join(ROOT, 'api/lib/scheduler-entries.js')); } catch (err) {
  if (err.code !== 'MODULE_NOT_FOUND' || !String(err.message).includes('scheduler-entries')) throw err;
}
let BOARD = null;
try { BOARD = require(path.join(ROOT, 'api/scheduler/board.js')); } catch { /* reported below */ }
if (!SE) {
  assert('api/lib/scheduler-entries.js is there (the change adds it)', false, 'missing');
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}
const R = SE.rules;
const clone = v => JSON.parse(JSON.stringify(v));

// ── The page, lifted ─────────────────────────────────────────────────────
const LIFT = ['shortDate', 'isOff', 'offHrsText', 'offLabel', 'isBlockedOff', 'offDayText', 'keptOff', 'keptOffBooking', 'keptOffWhy',
  'uid', 'dayList', 'cellAssignments', 'isForeign', 'foreignLocked', 'stampHaul', 'placeOnJob', 'addEquipForOp', 'toggleHalf',
  'noteKey', 'cleanNote', 'getJobNote', '_pairedEquip'];
function page(board, assignments, siteTimes = {}) {
  const ctx = vm.createContext({
    JSON, Object, Array, String, Number, Date, console,
    NOTE_MAX: 200, _clientTag: 'ctest', _uid: 0,
    state: { board, assignments, siteTimes },
    toasts: [], saves: 0, undos: 0,
    // A login whose Scheduler level changes every haul (scheduler.html
    // haulInReach): the rules compared here are the ones beside the level's.
    haulInReach: () => true, canTouch: () => true, haulLevelLine: () => '',
  });
  vm.runInContext('function toast(m) { toasts.push(m); } function saveAssignments() { saves++; } function pushUndo() { undos++; }\n'
    + LIFT.map(n => requireFn(PAGE, n, 'scheduler.html')).join('\n'), ctx);
  return ctx;
}

// ── Fixtures (all invented) ──────────────────────────────────────────────
const D1 = '2030-05-06', D2 = '2030-05-07', D3 = '2030-05-08';
const JOB_A = { division: 'turf', id: 'tj100', name: 'Test Job 100' };
const JOB_B = { division: 'turf', id: 'tj200', name: 'Test Job 200' };
const JOB_C = { division: 'paving', id: 'pj300', name: 'Test Job 300' };
const JOB_H = { division: 'other', id: 'shop::Test Yard', name: 'Test Yard', home: 'turf' };
const JOB_T = { division: 'trucking', id: 'fct_trucking_schedule¦test customer', name: 'Test Customer',
  src: { key: 'fct_trucking_schedule', project: 'Test Customer', projectId: '', customer: 'Test Customer' } };
const JOBS = { A: JOB_A, B: JOB_B, C: JOB_C, H: JOB_H };

// What the board hands the page, and the facts the server reads: the same.
// Pat Example's day off on D3 was filed under the field login se_field and
// is folded to him the way the board folds it.
const roster = { loginNames: { se_field: 'Pat Example' } };
const rawTimeOff = {
  'Max Vacation': { [D1]: { status: 'approved', type: 'vacation', hours: 8, partial: false } },
  'Jo Pending': { [D1]: { status: 'submitted', type: 'vacation', hours: 8, partial: false } },
  'Sam Partday': { [D1]: { status: 'approved', type: 'sick', hours: 4, partial: true } },
  'Zed Unpaid': { [D1]: { status: 'approved', type: 'vacation', hours: 0, partial: false } },
  'Amy Halfreq': { [D2]: { status: 'submitted', type: 'personal', hours: 2.5, partial: true } },
  se_field: { [D3]: { status: 'approved', type: 'vacation', hours: 8, partial: false } },
};
const timeOff = BOARD && typeof BOARD.foldLoginTimeOff === 'function'
  ? BOARD.foldLoginTimeOff(clone(rawTimeOff), roster)
  : (() => { const t = clone(rawTimeOff); t['Pat Example'] = t.se_field; delete t.se_field; return t; })();
const offScheduler = [{ name: 'Dee Offlist' }];
const board = { timeOff, offScheduler };
const facts = { timeOff, offScheduler };

// The day the offers land on.
const bk = (id, resource, job, costCode = '', extra = {}) => Object.assign(
  { id, resource, kind: 'emp', division: job.division, jobId: job.id, jobName: job.name, costCode, half: false }, extra);
const mc = (id, machine, op, job, costCode = '', extra = {}) => Object.assign(
  { id, resource: machine, kind: 'equip', op, division: job.division, jobId: job.id, jobName: job.name, costCode, half: false }, extra);
const BASE = {
  [D1]: [
    bk('b1', 'Lee Sample', JOB_A, '100'),
    bk('b2', 'Kim Placeholder', JOB_A),
    bk('b3', 'Ray Testman', JOB_B, '200'),
    mc('b4', 'Test Loader 10', 'Lee Sample', JOB_A, '100'),
    mc('b5', 'Test Truck 20', 'Ray Testman', JOB_B, '200'),
    bk('b6', 'Jo Pending', JOB_C),
    bk('b7', 'Ann Other', JOB_H, '', { home: 'turf' }),
    bk('b8', 'Dee Offlist', JOB_B),   // booked before she was kept off
    { id: 'tk¦fct_trucking_schedule¦h1', resource: 'Tom Driver', kind: 'emp', division: 'trucking', jobId: JOB_T.id, jobName: JOB_T.name,
      costCode: '', half: false, src: { key: 'fct_trucking_schedule', id: 'h1', jobId: JOB_T.id, row: { id: 'h1' } } },
    { id: 'tk¦fct_trucking_schedule¦h2', resource: 'Tim Driver', kind: 'emp', division: 'trucking', jobId: JOB_T.id, jobName: JOB_T.name,
      costCode: '', half: false, src: { key: 'fct_trucking_schedule', row: {} } },   // a haul filed with no id
  ],
  [D2]: [bk('b9', 'Lee Sample', JOB_C, 'P1'), mc('b10', 'Test Roller 30', 'Lee Sample', JOB_C, 'P1')],
};

// Thirty offers: [date, job, costCode, proto].
const E_ = (resource, extra = {}) => Object.assign({ resource, kind: 'emp' }, extra);
const M_ = (resource, op) => ({ resource, kind: 'equip', op });
const OFFERS = [
  [D1, 'A', '100', E_('Lee Sample')],            // 1  the same code: exists
  [D1, 'A', '', E_('Lee Sample')],               // 2  no code named: exists
  [D1, 'A', '300', E_('Lee Sample')],            // 3  a new code: retagged
  [D1, 'B', '', E_('Lee Sample')],               // 4  another job: added
  [D1, 'A', '', E_('Kim Placeholder')],          // 5  exists (no code)
  [D1, 'A', '400', E_('Kim Placeholder')],       // 6  retagged from no code
  [D1, 'B', '', E_('Max Vacation')],             // 7  approved whole day: blocked
  [D1, 'B', '', E_('Zed Unpaid')],               // 8  an unpaid whole day: blocked
  [D1, 'B', '', E_('Sam Partday')],              // 9  a part day: added, warned
  [D1, 'B', '', E_('Jo Pending')],               // 10 a request: added, warned
  [D1, 'C', '', E_('Jo Pending')],               // 11 a request, already there: exists
  [D1, 'A', '', E_('Dee Offlist')],              // 12 kept off: kept
  [D1, 'B', '', E_('Dee Offlist')],              // 13 kept off though booked: kept
  [D1, 'A', '100', M_('Test Loader 10', 'Lee Sample')],   // 14 the machine with him: exists
  [D1, 'A', '500', M_('Test Loader 10', 'Lee Sample')],   // 15 another code: retagged
  [D1, 'A', '100', M_('Test Loader 10', 'Kim Placeholder')], // 16 another operator: added
  [D1, 'A', '', M_('Test Loader 11', 'Dee Offlist')],     // 17 an operator kept off: kept
  [D1, 'B', '200', M_('Test Truck 20', 'Ray Testman')],   // 18 exists
  [D1, 'B', '', M_('Test Truck 20', 'Max Vacation')],     // 19 a machine never has days off: added
  [D2, 'B', '', E_('Max Vacation')],             // 20 another day: added
  [D2, 'C', 'P1', E_('Lee Sample')],             // 21 exists
  [D2, 'C', 'P2', E_('Lee Sample')],             // 22 retagged
  [D2, 'A', '', E_('Amy Halfreq')],              // 23 a part-day request: added, warned
  [D3, 'A', '', E_('Pat Example')],              // 24 a day off filed under his login: blocked
  [D2, 'A', '', E_('Pat Example')],              // 25 not that day: added
  [D1, 'H', '', E_('Ann Other', { home: 'turf' })],        // 26 other work: exists
  [D1, 'H', 'X', E_('Ann Other', { home: 'turf' })],       // 27 other work, a code: retagged
  [D1, 'H', '', E_('Bo Newhand', { home: 'turf' })],       // 28 other work: added
  [D3, 'C', '', E_('Max Vacation')],             // 29 off another day only: added
  [D1, 'C', '', M_('Test Roller 30', 'Lee Sample')],      // 30 a machine whose operator is elsewhere: added by the rules
];

function serverOutcome(date, job, costCode, proto, day) {
  const b = Object.assign({ division: job.division, jobId: job.id, jobName: job.name, costCode: costCode || '' }, proto);
  const refusal = R.ruleRefusal(facts, b, date);
  if (refusal) return { outcome: /is off the Scheduler/.test(refusal.body.detail) ? 'kept' : 'blocked', words: refusal.body.detail };
  const r = R.oneADay(day, b);
  return { outcome: r.outcome, id: r.entry ? r.entry.id : null, warning: R.softOff(facts, b, date) };
}

console.log('\n[the thirty offers: the page\'s placeOnJob (with keptOffBooking) and the server]');
assert('thirty fixture offers', OFFERS.length === 30, OFFERS.length);
const tally = {};
for (const [i, [date, jk, costCode, proto]] of OFFERS.entries()) {
  const n = i + 1;
  const job = JOBS[jk];
  const P = page(board, clone(BASE));
  // The page's paths that book a machine with its operator refuse by
  // keptOffBooking; placeOnJob itself asks keptOff of the resource.
  const pageOut = P.keptOffBooking(Object.assign({}, proto)) ? 'kept' : P.placeOnJob(date, job, costCode, Object.assign({}, proto));
  const day = clone(BASE[date] || []);
  const srv = serverOutcome(date, job, costCode, proto, day);
  tally[srv.outcome] = (tally[srv.outcome] || 0) + 1;
  assert(`#${n} ${proto.resource}${proto.op ? ' (' + proto.op + ')' : ''} on ${job.name} ${costCode || '—'} ${date}: page '${pageOut}', server '${srv.outcome}'`,
    pageOut === srv.outcome, JSON.stringify(srv));
  // The booking the page retagged or found is the one the server names.
  if (pageOut === 'retagged') {
    const was = clone(BASE[date]).find(a => a.id === srv.id);
    const now = P.state.assignments[date].find(a => a.id === srv.id);
    assert(`#${n} …retagged on the same booking (${srv.id}), now ${costCode}`, !!was && !!now && now.costCode === costCode && was.costCode !== costCode,
      JSON.stringify({ was, now }));
  }
  // The words: the page's toasts (onDrop 2880) and its offDayText for a soft day.
  if (pageOut === 'kept') {
    const name = proto.kind === 'equip' ? proto.op : proto.resource;
    assert(`#${n} …in the page's words`, srv.words === P.keptOffWhy(name), srv.words);
  }
  if (pageOut === 'blocked') assert(`#${n} …in the page's words`, srv.words === `${proto.resource} is approved off ${P.shortDate(date)}`, srv.words);
  if (pageOut === 'added' && proto.kind !== 'equip') {
    const o = P.isOff(proto.resource, date);
    const pageWarn = o && !P.isBlockedOff(proto.resource, proto.kind, date) ? P.offDayText({ date, off: o }) : null;
    assert(`#${n} …the same warning (${pageWarn || 'none'})`, srv.warning === pageWarn, JSON.stringify(srv.warning));
  }
}
assert('the offers cover every outcome', ['exists', 'retagged', 'added', 'blocked', 'kept'].every(k => tally[k] > 0), JSON.stringify(tally));

console.log('\n[keptOff, keptOffBooking and isBlockedOff on every fixture booking]');
{
  const P = page(board, clone(BASE));
  const all = [];
  for (const d of Object.keys(BASE)) for (const a of BASE[d]) all.push([d, a]);
  for (const [date, jk, costCode, proto] of OFFERS) all.push([date, Object.assign({ division: JOBS[jk].division, jobId: JOBS[jk].id, costCode }, proto)]);
  let same = 0;
  const diffs = [];
  for (const [d, a] of all) {
    for (const date of [D1, D2, D3]) {
      const page1 = [P.keptOff(a.resource, a.kind), P.keptOffBooking(a), P.isBlockedOff(a.resource, a.kind, date)];
      const srv1 = [R.keptOff(facts, a.resource, a.kind), R.keptOffBooking(facts, a), R.isBlockedOff(facts, a.resource, a.kind, date)];
      if (JSON.stringify(page1) === JSON.stringify(srv1)) same++; else diffs.push({ d, a: a.resource, date, page1, srv1 });
    }
    void d;
  }
  assert(`the same answers on ${all.length} bookings × 3 days`, diffs.length === 0 && same === all.length * 3, JSON.stringify(diffs.slice(0, 5)));
}

console.log('\n[addEquipForOp]');
{
  const cases = [
    [D1, JOB_A, 'Test Loader 10', 'Lee Sample', '100'],   // already with him there: 0
    [D1, JOB_B, 'Test Truck 20', 'Ray Testman', '200'],   // 0
    [D1, JOB_A, 'Test Loader 11', 'Lee Sample', '100'],   // a second machine: 1
    [D1, JOB_A, 'Test Truck 20', 'Kim Placeholder', ''],  // 1
    [D2, JOB_C, 'Test Roller 30', 'Lee Sample', 'P1'],    // 0
    [D2, JOB_C, 'Test Loader 10', 'Lee Sample', 'P1'],    // 1
  ];
  for (const [date, job, machine, operator, cc] of cases) {
    const P = page(board, clone(BASE));
    const got = P.addEquipForOp(date, machine, operator, job, cc);
    const b = { resource: machine, kind: 'equip', op: operator, division: job.division, jobId: job.id, costCode: cc };
    const day = clone(BASE[date]);
    const srv = R.oneADay(day, b);
    const inCell = R.operatorInCell(day, b);
    const ok = got === 0 ? srv.outcome === 'exists' && (srv.entry.costCode || '') === cc
      : srv.outcome !== 'exists' && inCell;
    assert(`addEquipForOp ${machine} with ${operator} on ${job.name} ${cc || '—'}: page ${got}, server '${srv.outcome}', operator in the cell ${inCell}`,
      ok, JSON.stringify(srv));
  }
}

console.log('\n[toggleHalf, isForeign and foreignLocked]');
{
  const all = [];
  for (const d of Object.keys(BASE)) for (const a of BASE[d]) all.push([d, a]);
  const diffs = [];
  for (const [d, a] of all) {
    const P = page(board, clone(BASE));
    P.toggleHalf(d, a.id);
    const now = P.state.assignments[d].find(x => x.id === a.id);
    const pageRefused = P.toasts.length > 0 && now.half === a.half;
    const srvRefused = R.isHaul(a);
    if (pageRefused !== srvRefused) diffs.push({ id: a.id, pageRefused, srvRefused });
    if (pageRefused) {
      if (P.toasts[0] !== 'Set a haul\u2019s hours in Trucking') diffs.push({ id: a.id, toast: P.toasts[0] });
    } else if (now.half !== !a.half) diffs.push({ id: a.id, half: now.half });
    if (P.foreignLocked(a) && !R.isHaul(a)) diffs.push({ id: a.id, locked: true });
  }
  assert(`toggleHalf refuses exactly the bookings the server calls hauls, on ${all.length} fixture bookings`, diffs.length === 0, JSON.stringify(diffs));
  const P = page(board, clone(BASE));
  const locked = BASE[D1].filter(a => P.foreignLocked(a));
  assert('a haul filed with no id is locked on the page, and a haul to the server', locked.length === 1 && R.isHaul(locked[0]), JSON.stringify(locked.map(a => a.id)));
  // A driver booked here on a trucking job becomes a haul on the page; the
  // server refuses the add with the dispatch board's words.
  const Q = page(board, clone(BASE));
  const r = Q.placeOnJob(D2, JOB_T, '', { resource: 'Lee Sample', kind: 'emp' });
  const made = Q.state.assignments[D2].find(a => a.division === 'trucking');
  assert('a booking on a trucking job: the page makes a haul (tk¦ id and src), which the server refuses as one',
    r === 'added' && !!made && Q.isForeign(made) && made.id.startsWith('tk\u00a6') && R.isHaul(made) && R.isHaul({ id: made.id }), JSON.stringify(made));
}

console.log('\n[the paired machines removePersonAssignment drops]');
{
  const P = page(board, clone(BASE));
  const diffs = [];
  for (const d of Object.keys(BASE)) {
    for (const a of BASE[d]) {
      const pageIds = P._pairedEquip(BASE[d], a).map(x => x.id).sort();
      const srvIds = a.kind === 'equip' ? [] : R.pairedWith(BASE[d], a).map(x => x.id).sort();
      if (JSON.stringify(pageIds) !== JSON.stringify(srvIds)) diffs.push({ id: a.id, pageIds, srvIds });
    }
  }
  assert('the same machines go with each person', diffs.length === 0, JSON.stringify(diffs));
}

console.log('\n[notes, times and words]');
{
  const P = page(board, clone(BASE));
  const strings = ['  Gate   code is 1000  ', 'a\tb\nc', '', null, undefined, 'x'.repeat(250), '\u{1F600}'.repeat(201), 'Bring the test screed'];
  const diffs = strings.filter(s => P.cleanNote(s) !== R.cleanNote(s));
  assert(`cleanNote: the same on ${strings.length} strings`, diffs.length === 0, JSON.stringify(diffs));
  const keys = [];
  for (const job of [JOB_A, JOB_C, JOB_H]) for (const line of [0, 1, 2]) keys.push(P.noteKey(job.division, job.id, line));
  assert('every note key the page makes (three lines, other work included) reads as a note on the server',
    keys.every(k => R.timeKeyForm(k) === 'note'), JSON.stringify(keys.map(k => [k, R.timeKeyForm(k)])));
  assert('the site and shop keys read as times; note1¦ is no key', R.timeKeyForm('turf::tj100') === 'time' && R.timeKeyForm('shop¦other::shop::Test Yard') === 'time'
    && R.timeKeyForm('note1¦turf::tj100') === null);
  const dates = ['2030-01-01', '2030-02-28', '2030-03-10', '2030-11-03', '2030-12-31', D1];
  const dd = dates.filter(d => P.shortDate(d) !== R.shortDate(d));
  assert(`shortDate: the same on ${dates.length} dates`, dd.length === 0, JSON.stringify(dd.map(d => [P.shortDate(d), R.shortDate(d)])));
  const offs = [
    { status: 'approved', type: 'vacation', hours: 8, partial: false },
    { status: 'submitted', type: 'sick', hours: 7.5, partial: true },
    { status: 'approved', type: 'personal', hours: 4.25, partial: true },
    { status: 'submitted', type: 'vacation', hours: 10, partial: true },
  ];
  const od = offs.filter(o => P.offDayText({ date: D1, off: o }) !== R.offDayText(D1, o));
  assert(`offDayText: the same on ${offs.length} days off`, od.length === 0, JSON.stringify(od));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
