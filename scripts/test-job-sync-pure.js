#!/usr/bin/env node
'use strict';
/**
 * The job saves' re-apply (actions spec 2.9 and 2.10), its pure half, lifted
 * out of tracker.html: the block between "JOB SAVES: begin" and "JOB SAVES:
 * end", run in a vm with the page's own invoice helpers beside it.
 *
 * Run: node scripts/test-job-sync-pure.js
 *
 * Checked here, with times made up so every case is exact:
 *   - values compared as the page and the server keep them ('10' = 10, the
 *     empties, trimmed strings, a bid line's dates by their first ten);
 *   - rule 8 by elapsed times (T17, T40): a person's change made after the
 *     record's last write wins, one made before keeps the stored value and
 *     is listed;
 *     the same with the page's clock 5 minutes fast or slow throughout; the
 *     wall clock set 2 minutes forward between the change and the read (the
 *     safe side), set 2 minutes back with the monotonic clock steady (as a
 *     true clock), drifting 40 ppm fast over two days (as a true clock); a
 *     record stamped ahead (negative age) keeps the stored value;
 *   - lists by key: a line changed, an invoice added and a line deleted in
 *     two tabs all stand; a change to a line deleted meanwhile dropped and
 *     listed; a delete against a newer change kept and listed, against an
 *     older one taken; the year 2027 or invoiced-to-date added in both tabs
 *     one entry; lines with a shared id or none left as fresh has them, a
 *     change to one listed;
 *   - Invoiced to Date in the legacy view: a job with no invoice lines, its
 *     figure changed in one tab and an invoice added in another (T25);
 *   - an invoice changed while another tab adds a contract year (T25);
 *   - pctBasis at level 3: a line whose quantity the person changed loses it
 *     (T44);
 *   - a renamed machine removed in both its places (renames, T45);
 *   - planner days filled and not touched (soft) only where fresh has none;
 *     a new day stored whole, its empty lists with it;
 *   - a schedule's row order moved on the page, a colleague's new row after
 *     its own predecessor;
 *   - rule 0: archived, restored or deleted since;
 *   - a lost answer settled part by part (N-J11, T38); a field it carried
 *     that a colleague changed since: perhaps saved, and said so;
 *   - a box changed twice: weighed by when it was last changed (its stamp
 *     kept with its value);
 *   - a copy read as the sales level (a login moved down): the contract and
 *     invoices the person changed go on as made, not told as someone else's;
 *   - the words of what was not kept (a new entry in words, not its data);
 *   - the block word for word on Paving, Kiewit and Mansio, each with its
 *     own key line before it and its own filing and redraw hooks after it.
 */
const fs   = require('fs');
const path = require('path');
const vm   = require('vm');
const { requireFn, sliceSource, evalSlice } = require('./lib/fn-source');

const ROOT = path.resolve(__dirname, '..');
const src  = fs.readFileSync(path.join(ROOT, 'tracker.html'), 'utf8');

let passed = 0, failed = 0;
const ok = (label, cond, detail) => {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ ' + label + (detail !== undefined ? '  — ' + String(detail).slice(0, 800) : '')); }
};
const J = v => JSON.stringify(v);

// ── The block, lifted ────────────────────────────────────────────────────
const block = sliceSource(src, '/* ══ JOB SAVES: begin', '/* ══ JOB SAVES: end', 'the job saves block',
  ['function _jobReapplyCore', 'function _jobSettleLost', 'function _jobAdoptRead']);
const helpers = ['_invAmount', '_invCents', '_invLines', '_invTotal', '_invSync', '_projBlob']
  .map(n => requireFn(src, n, 'tracker.html')).join('\n');
const legacyId = /const INV_LEGACY_ID = '[^']+';/.exec(src);
if (!legacyId) throw new Error('INV_LEGACY_ID not found in tracker.html');

const noop = () => {};
const ctx = vm.createContext({
  console, JSON, Math, Number, String, Object, Array, Set, Map, Promise, Date, Infinity, isFinite, parseFloat,
  setTimeout, clearTimeout, setInterval: noop,
  performance: { now: () => 0 },
  window: { addEventListener: noop },
  document: { addEventListener: noop, getElementById: () => null, createElement: () => ({ style: {}, dataset: {} }) },
  localStorage: { setItem: noop, getItem: () => null },
  perm: { canSeeJobCost: true },
  projectsList: [], archivedProjects: [], PROJECTS_KEY: 'k', API_BASE: '/api', fctToken: 't',
  _loggingOut: false, _saveProjTimers: {}, _biSavePending: {}, _biSaveTimers: {},
  getProj: () => null, getArchivedProj: () => null, _projCopy: p => p, _fctSessionOver: () => false,
  _JOB_KEY: 'fct_project_',
});
evalSlice(legacyId[0] + '\n' + helpers + '\n' + block +
  '\n;this.__ = { _jobCanon, _jobSameAt, _jobNewer, _jobElapsed, _jobDiff, _jobReapplyCore, _jobLeft, _jobSettleLost, _jobNotKeptText, _jobPrep, _jobOpKey, _jobPathKey, _jobStampOps, _JOB_SHAPE, _CS_SHAPE, _BONUS_SHAPE };',
  ctx, 'the job saves block');
const B = ctx.__;

// Stamps from times: { wall, mono } in ms. `at` is when a read's answer came.
const T = (wall, mono) => ({ wall, mono: mono === undefined ? wall : mono });
// The since stamps of every change of diff(base, page), all made at `t`.
const sinceAll = (base, page, t, shape) => {
  const s = shape || B._JOB_SHAPE;
  const pre = x => (s === B._JOB_SHAPE ? B._jobPrep(x) : x);
  const out = {};
  B._jobDiff(pre(base), pre(page), s, [], []).forEach(op => { out[B._jobOpKey(op)] = t; });
  return out;
};
const reapply = (base, page, fresh, o) => B._jobReapplyCore(base, page, fresh, Object.assign({ since: sinceAll(base, page, (o && o.t) || T(0)) }, o || {}));

// ── Canonical values ─────────────────────────────────────────────────────
console.log('\n══════════ values compared as kept ══════════');
ok("'10' and 10 the same; '10.0' too", B._jobCanon('10') === B._jobCanon(10) && B._jobCanon('10.0') === B._jobCanon(10));
ok("'', null, absent, [] and {} all empty", ['', null, undefined, [], {}].every(v => B._jobCanon(v) === ''));
ok('strings trimmed; booleans kept apart from text', B._jobCanon(' Done ') === B._jobCanon('Done') && B._jobCanon(true) !== B._jobCanon('true'));
ok("a bid line's start_date by its first ten characters", B._jobSameAt('start_date', '2026-05-01T00:00:00.000Z', '2026-05-01')
  && !B._jobSameAt('notes', '2026-05-01T00:00:00.000Z', '2026-05-01'));

// ── Rule 8 ───────────────────────────────────────────────────────────────
console.log('\n══════════ rule 8: the newer change, by elapsed times ══════════');
const job = (o) => Object.assign({ id: 'j', 'project-name': 'Union HS', status: 'Bid', notes: '' }, o);
// The person set status at t=0; the read's answer came at t=60 s.
// `age`: how long before the read the record was last written.
const sameField = (stamp, at, age) => reapply(job(), job({ status: 'Active' }), job({ status: 'Complete' }), { t: stamp, at, age });
let r = sameField(T(0), T(60000), 30000);
ok('changed before the colleague\'s save (elapsed 60 s, age 30 s): the stored value stands', r.res.status === 'Complete', J(r.res));
ok('  and it is listed: "<field> on <job> was changed by someone else meanwhile; your value <v> was not saved"',
  r.notKept.length === 1 && /^The status on Union HS was changed by someone else meanwhile; your value “Active” was not saved\.$/.test(B._jobNotKeptText(r.notKept, 'Union HS', job({ status: 'Active' }))),
  B._jobNotKeptText(r.notKept, 'Union HS', {}));
r = sameField(T(45000), T(60000), 30000);
ok('changed after it (elapsed 15 s, age 30 s): the page\'s value', r.res.status === 'Active' && !r.notKept.length, J(r));
const FIVE = 5 * 60000;
ok('the page\'s clock 5 minutes fast throughout: the same both ways',
  sameField(T(FIVE, 0), T(FIVE + 60000, 60000), 30000).res.status === 'Complete'
  && sameField(T(FIVE + 45000, 45000), T(FIVE + 60000, 60000), 30000).res.status === 'Active');
ok('  and 5 minutes slow', sameField(T(-FIVE, 0), T(-FIVE + 60000, 60000), 30000).res.status === 'Complete'
  && sameField(T(-FIVE + 45000, 45000), T(-FIVE + 60000, 60000), 30000).res.status === 'Active');
const TWO = 2 * 60000;
// The wall clock set 2 minutes forward between the change and the read.
ok('wall clock set 2 min forward between change and read: a stored change made after the person\'s stands',
  sameField(T(0, 0), T(60000 + TWO, 60000), 30000).res.status === 'Complete');
r = sameField(T(0, 0), T(60000 + TWO, 60000), 90000);
ok('  a person\'s change newer by less than 2 minutes is listed as not kept too: the safe side', r.res.status === 'Complete' && r.notKept.length === 1, J(r.res));
// Set back 2 minutes, the monotonic clock steady: as a clock left alone.
ok('wall clock set 2 min back, the monotonic steady: as a true clock',
  sameField(T(0, 0), T(60000 - TWO, 60000), 30000).res.status === 'Complete'
  && sameField(T(45000, 45000), T(60000 - TWO, 60000), 30000).res.status === 'Active');
// A wall clock 40 ppm fast over two days; the monotonic clock true.
const DAY = 86400000, drift = ms => ms * (1 + 40e-6);
ok('a wall clock drifting 40 ppm fast over two days: as a true one',
  sameField(T(0, 0), T(drift(2 * DAY), 2 * DAY), DAY).res.status === 'Complete'
  && sameField(T(drift(2 * DAY - 3600000), 2 * DAY - 3600000), T(drift(2 * DAY), 2 * DAY), DAY).res.status === 'Active');
ok('a record stamped ahead (negative age) keeps the stored value', sameField(T(59000), T(60000), -5000).res.status === 'Complete');
ok('no age (a read without versions) keeps the stored value', sameField(T(59000), T(60000), null).res.status === 'Complete');
r = reapply(job({ status: 'Bid' }), job({ status: 'Active' }), job({ status: 'Active', notes: 'x' }), { t: T(0), at: T(60000), age: 30000 });
ok('both set the same value: nothing to do, nothing listed', r.res.status === 'Active' && r.res.notes === 'x' && !r.notKept.length);

// ── Lists ────────────────────────────────────────────────────────────────
console.log('\n══════════ lists by key ══════════');
const line = (id, qty, o) => Object.assign({ id, cost_code: 'Turf', sub_code: 'Install ' + id, quantity: String(qty), unit_cost: '5', change_orders: [] }, o || {});
const base1 = job({ bidItems: [line('L1', 100), line('L2', 200)], invoices: [] });
// Tab A changes line 1's quantity; tab B (fresh) added an invoice and deleted line 2.
const pageA = job({ bidItems: [line('L1', 150), line('L2', 200)], invoices: [] });
const freshB = job({ bidItems: [line('L1', 100)], invoices: [{ id: 'I1', date: '2026-11-01', amount: '1000', number: '7', note: '' }], invoiced: '1000' });
r = reapply(base1, pageA, freshB, { at: T(60000), age: 30000 });
ok("A's quantity, B's invoice and B's delete all stand", J(r.res.bidItems.map(l => [l.id, l.quantity])) === J([['L1', '150']])
  && r.res.invoices.length === 1 && r.res.invoiced === '1000' && !r.notKept.length, J(r.res));
// Tab A changes line 2, which B deleted.
r = reapply(base1, job({ bidItems: [line('L1', 100), line('L2', 250)], invoices: [] }), freshB, { at: T(60000), age: 30000 });
ok('a change to a line deleted meanwhile: dropped, and listed', !r.res.bidItems.some(l => l.id === 'L2') && r.notKept.length === 1
  && /^Your change to the bid line Turf \/ Install L2 on Union HS was not kept: someone deleted it meanwhile\.$/.test(B._jobNotKeptText(r.notKept, 'Union HS', B._jobPrep(job({ bidItems: [line('L1', 100), line('L2', 250)] })))),
  B._jobNotKeptText(r.notKept, 'Union HS', B._jobPrep(job({ bidItems: [line('L1', 100), line('L2', 250)] }))));
// Deletes against a change.
const inv = (id, amount) => ({ id, date: '2026-11-01', amount: String(amount), number: id, note: '' });
const baseI = job({ invoices: [inv('I1', 1000), inv('I2', 500)], invoiced: '1500' });
const pageDel = job({ invoices: [inv('I2', 500)], invoiced: '500' });
const freshChanged = job({ invoices: [inv('I1', 1200), inv('I2', 500)], invoiced: '1700' });
r = reapply(baseI, pageDel, freshChanged, { t: T(50000), at: T(60000), age: 30000 });
ok('A deletes an invoice B changed before A\'s delete: deleted', r.res.invoices.map(l => l.id).join() === 'I2' && r.res.invoiced === '500' && !r.notKept.length, J(r.res));
r = reapply(baseI, pageDel, freshChanged, { t: T(0), at: T(60000), age: 30000 });
ok('A deletes it before B changed it (A\'s request held): it stays with B\'s change, and A is told',
  r.res.invoices.find(l => l.id === 'I1').amount === '1200' && r.notKept.length === 1
  && /^Your delete of the invoice I1 on Union HS was not saved: someone changed it meanwhile\.$/.test(B._jobNotKeptText(r.notKept, 'Union HS', B._jobPrep(pageDel))),
  B._jobNotKeptText(r.notKept, 'Union HS', B._jobPrep(pageDel)));
ok('  a delete of an entry no one changed: taken off', reapply(baseI, pageDel, baseI, { t: T(0), at: T(60000), age: 30000 }).res.invoices.length === 1);
// Stamps per path: a field changed at 10:59 on a job parked since 09:00, a
// colleague's change of it at 10:30.
const H = 3600000;
const since = sinceAll(job(), job({ status: 'Active', notes: 'old' }), T(9 * H));
since[B._jobOpKey({ t: 'set', p: ['status'] })] = T(10 * H + 59 * 60000);
r = B._jobReapplyCore(job(), job({ status: 'Active', notes: 'old' }), job({ status: 'Complete', notes: 'theirs' }), { since, at: T(11 * H), age: 30 * 60000 });
ok('a field changed at 10:59 on a job parked since 09:00, against a 10:30 change of it: the person\'s value (stamps per path)',
  r.res.status === 'Active' && r.res.notes === 'theirs' && r.notKept.length === 1, J(r));
// The same key added in both tabs.
const years = ys => ({ 'contract-years': { years: ys } });
r = reapply(job(years([{ year: 2026, amount: '100' }])), job(years([{ year: 2026, amount: '100' }, { year: 2027, amount: '50' }])),
  job(years([{ year: 2026, amount: '100' }, { year: 2027, amount: '', share: '20' }])), { at: T(60000), age: 30000 });
ok('the year 2027 added in both tabs: one entry, the fields merged', J(r.res['contract-years'].years) === J([{ year: 2026, amount: '100' }, { year: 2027, amount: '50', share: '20' }]), J(r.res['contract-years']));
const legacyLine = amount => ({ id: 'invoiced-to-date', date: '', amount: String(amount), number: '', note: '' });
r = reapply(job({ invoiced: '' }), job({ invoices: [legacyLine(300)], invoiced: '300' }), job({ invoices: [legacyLine(300)], invoiced: '300' }), { at: T(60000), age: 30000 });
ok('invoiced-to-date made in both tabs: one line', r.res.invoices.length === 1 && r.res.invoiced === '300', J(r.res));
// Lines that share an id, and one with none.
const odd = job({ bidItems: [line('D', 1), line('D', 2), Object.assign(line('x', 3), { id: undefined })] });
const oddPage = job({ bidItems: [line('D', 1), line('D', 2), Object.assign(line('x', 9), { id: undefined })] });
const oddFresh = job({ bidItems: [line('D', 1), line('D', 7), Object.assign(line('x', 3), { id: undefined })], status: 'X' });
r = reapply(odd, oddPage, oddFresh, { at: T(60000), age: 30000 });
ok('lines with a shared id and one with none: left as fresh has them', J(r.res.bidItems) === J(oddFresh.bidItems), J(r.res.bidItems));
ok('  the change to one listed as not kept: it has no id of its own', r.notKept.length >= 1 && r.notKept.every(x => x.kind === 'opaque')
  && /this line has no id of its own: change it again after the page reloads/.test(B._jobNotKeptText(r.notKept, 'Union HS', B._jobPrep(oddPage))),
  B._jobNotKeptText(r.notKept, 'Union HS', B._jobPrep(oddPage)));
// A new line goes after its nearest page predecessor that fresh has.
r = reapply(job({ bidItems: [line('L1', 1), line('L2', 2)] }), job({ bidItems: [line('L1', 1), line('N', 5), line('L2', 2)] }),
  job({ bidItems: [line('L0', 0), line('L1', 1), line('L2', 2)] }), { at: T(60000), age: 30000 });
ok('an added line goes after its page predecessor', r.res.bidItems.map(l => l.id).join() === 'L0,L1,N,L2', r.res.bidItems.map(l => l.id).join());

// ── Invoices and contract years ──────────────────────────────────────────
console.log('\n══════════ invoices, legacy view, contract years ══════════');
// A job keyed in before invoice lines: invoiced 5000, no list. Tab A changes
// its Invoiced to Date line to 6000 (the list made) and lands; tab B, which
// read the job before, adds an invoice.
const legacyBase = job({ invoiced: '5000' });
const freshA = job({ invoices: [legacyLine(6000)], invoiced: '6000' });
const pageB = job({ invoices: [legacyLine(5000), inv('NEW', 700)], invoiced: '5700' });
r = reapply(legacyBase, pageB, freshA, { at: T(60000), age: 30000 });
ok("legacy: A's line at 6000 plus B's invoice, invoiced their total", J(r.res.invoices.map(l => [l.id, l.amount])) === J([['invoiced-to-date', '6000'], ['NEW', '700']])
  && r.res.invoiced === '6700' && !r.notKept.length, J(r.res));
// Tab A changes an invoice amount; tab B added a year.
r = reapply(job({ invoices: [inv('I1', 1000)], invoiced: '1000', ...years([]) }), job({ invoices: [inv('I1', 1250)], invoiced: '1250', ...years([]) }),
  job({ invoices: [inv('I1', 1000)], invoiced: '1000', ...years([{ year: 2027, amount: '10' }]) }), { at: T(60000), age: 30000 });
ok("an invoice's amount and a colleague's added year both stand; invoiced the lines' total",
  r.res.invoices[0].amount === '1250' && r.res.invoiced === '1250' && r.res['contract-years'].years.length === 1, J(r.res));

// ── pctBasis at level 3 ──────────────────────────────────────────────────
console.log('\n══════════ pctBasis, the planner, renamed machines ══════════');
const lb = job({ bidItems: [line('L1', 100)] });
const lfresh = job({ bidItems: [line('L1', 100, { pctBasis: { qty: 100 } })] });
r = reapply(lb, job({ bidItems: [line('L1', 120)] }), lfresh, { at: T(60000), age: 30000, level3: true });
ok('level 3: a line whose quantity the person changed loses pctBasis', r.res.bidItems[0].quantity === '120' && !('pctBasis' in r.res.bidItems[0]), J(r.res.bidItems));
r = reapply(lb, job({ bidItems: [line('L1', 100)], status: 'Active' }), lfresh, { at: T(60000), age: 30000, level3: true });
ok('  a line the person left: keeps it', Boolean(r.res.bidItems[0].pctBasis));
r = reapply(lb, job({ bidItems: [line('L1', 120)] }), job({ bidItems: [line('L1', 100)] }), { at: T(60000), age: 30000, level3: false });
ok('  below level 3 (a redacted read): the result carries none', !('pctBasis' in r.res.bidItems[0]));
// A renamed machine, removed on a stale page.
const eqBase = job({ assigned_equipment: ['Cat 315', 'Skid'], ppSchedule: { 'Turf||Install': { '2026-12-01': { employees: ['Dale'], equipment: ['Cat 315'], crew: { Dale: 'Cat 315' } } } } });
const eqPage = job({ assigned_equipment: ['Skid'], ppSchedule: { 'Turf||Install': { '2026-12-01': { employees: ['Dale'], equipment: [], crew: {} } } } });
const NEW = 'Cat 315 Excavator - 1234';
const eqFresh = job({ assigned_equipment: [NEW, 'Skid'], ppSchedule: { 'Turf||Install': { '2026-12-01': { employees: ['Dale'], equipment: [NEW], crew: { Dale: NEW } } } } });
r = reapply(eqBase, eqPage, eqFresh, { at: T(60000), age: 30000, renames: { 'cat 315': NEW } });
ok('a machine renamed since, removed on the page: gone from assigned equipment and the planner day',
  J(r.res.assigned_equipment) === J(['Skid']) && J(r.res.ppSchedule['Turf||Install']['2026-12-01'].equipment) === J([])
  && !r.res.ppSchedule['Turf||Install']['2026-12-01'].crew.Dale, J(r.res));
r = reapply(eqBase, eqPage, eqFresh, { at: T(60000), age: 30000 });
ok('  without the renames the removal finds nothing to take (why the read carries them)', r.res.assigned_equipment.includes(NEW));
// Soft planner days.
const day = n => ({ employees: ['Dale'], equipment: [], crew: {}, halfDay: false, noWork: false, noWorkReason: '', notes: n });
const ppBase = job({ ppSchedule: {} });
const ppPage = job({ ppSchedule: { BK: { '2026-12-02': day('filled'), '2026-12-03': day('filled') } } });
const ppFresh = job({ ppSchedule: { BK: { '2026-12-02': day('colleague typed') } } });
const soft = new Set([B._jobPathKey(['ppSchedule', 'BK', '2026-12-02']), B._jobPathKey(['ppSchedule', 'BK', '2026-12-03'])]);
r = reapply(ppBase, ppPage, ppFresh, { at: T(60000), age: 30000, soft });
ok('a filled day (soft) only where fresh has none: the colleague\'s typed day stands, the empty date filled',
  r.res.ppSchedule.BK['2026-12-02'].notes === 'colleague typed' && r.res.ppSchedule.BK['2026-12-03'].notes === 'filled' && !r.notKept.length, J(r.res.ppSchedule));
r = reapply(ppBase, ppPage, ppFresh, { at: T(60000), age: 30000, t: T(59000) });
ok('  a day the person typed after the colleague\'s save: the person\'s', r.res.ppSchedule.BK['2026-12-02'].notes === 'filled');
r = reapply(ppBase, ppPage, ppFresh, { at: T(60000), age: 30000, t: T(0) });
ok('  typed before it: the colleague\'s, with the notice', r.res.ppSchedule.BK['2026-12-02'].notes === 'colleague typed' && r.notKept.length >= 1);
// A new day whose crew was taken off again (empty lists): stored whole. Made
// field by field it lost its empty lists, and the planner, which reads every
// one, failed on the day (regression).
const emptyDay = { employees: [], equipment: [], crew: {}, halfDay: false, noWork: false, noWorkReason: '', notes: '' };
r = reapply(job(), job({ ppSchedule: { BK: { '2027-01-06': emptyDay } } }), job({ ppSchedule: { BK: { '2027-01-05': day('colleague') } } }), { at: T(60000), age: 30000 });
ok('a new planner day with its crew taken off: stored whole, beside the colleague\'s day', J(r.res.ppSchedule.BK['2027-01-06']) === J(emptyDay)
  && r.res.ppSchedule.BK['2027-01-05'].notes === 'colleague', J(r.res.ppSchedule));

// ── A schedule ───────────────────────────────────────────────────────────
console.log('\n══════════ a schedule\'s rows ══════════');
const row = (id, d) => ({ id, kind: 'task', description: d || id, start: '', end: '' });
const cs = rows => ({ v: 1, header: { heading: 'H', date: '2026-12-01' }, rows, updatedAt: 'x', projectId: 'j' });
r = B._jobReapplyCore(cs([row('A'), row('B'), row('C')]), cs([row('B'), row('C'), row('A')]),
  cs([row('A'), row('N', 'new'), row('B'), row('C')]), { shape: B._CS_SHAPE, since: {}, at: T(60000), age: 30000 });
ok("the page's order for its rows; a colleague's new row after its own predecessor", r.res.rows.map(x => x.id).join() === 'B,C,A,N', r.res.rows.map(x => x.id).join());
r = B._jobReapplyCore(cs([row('A'), row('B')]), cs([row('A', 'mine'), row('B')]), cs([row('A'), row('B', 'theirs')]),
  { shape: B._CS_SHAPE, since: {}, at: T(60000), age: 30000 });
ok('two tabs changing different rows: both stand', r.res.rows[0].description === 'mine' && r.res.rows[1].description === 'theirs');
r = B._jobReapplyCore(cs([row('A'), row('B')]), cs([row('A', 'mine'), row('B')]), cs([row('B')]),
  { shape: B._CS_SHAPE, since: {}, at: T(60000), age: 30000 });
ok('a row the other tab deleted, changed here: stays deleted, listed', r.res.rows.map(x => x.id).join() === 'B' && r.notKept.length === 1
  && /^Your change to the row A on the schedule was not kept: someone deleted it meanwhile\.$/.test(B._jobNotKeptText(r.notKept, 'the schedule', cs([row('A'), row('B')]))),
  B._jobNotKeptText(r.notKept, 'the schedule', cs([row('A'), row('B')])));
r = B._jobReapplyCore({ header: { date: '2026-12-20' } }, { header: { date: '2026-12-20' } }, { header: { date: '2027-01-15' } },
  { shape: B._CS_SHAPE, since: {}, at: T(60000), age: 30000 });
ok("a header date filled on load (in the base) never goes over a colleague's typed one", r.res.header.date === '2027-01-15');

// ── Rule 0 ───────────────────────────────────────────────────────────────
console.log('\n══════════ rule 0 ══════════');
ok('deleted since: "deleted"', B._jobLeft(job(), null) === 'deleted');
ok('archived since: "archived"', B._jobLeft(job(), job({ archived: true, archivedAt: 'a' })) === 'archived');
ok('restored since: "restored"', B._jobLeft(job({ archived: true, archivedAt: 'a' }), job({ archived: false, archivedAt: 'a', restoredAt: 'r' })) === 'restored');
ok('archived again since (another archive): "archived"', B._jobLeft(job({ archived: true, archivedAt: 'a' }), job({ archived: true, archivedAt: 'b' })) === 'archived');
ok('neither: nothing', B._jobLeft(job(), job({ status: 'x' })) === null);

// ── A lost answer ────────────────────────────────────────────────────────
console.log('\n══════════ a lost answer, part by part ══════════');
// q: the queue's since stamps; lost: { copy sent, base { v, copy } }.
const settle = (base, sent, fresh, got, stampAt) => {
  const q = { since: sinceAll(base, sent, stampAt || T(0)) };
  const extra = [];
  const eff = B._jobSettleLost(q, { copy: sent, base: { v: 'v1', copy: base } }, fresh, Object.assign({ version: 'v2', at: T(60000) }, got), extra);
  return { eff, extra };
};
// Carried a status and a note; not stored; a colleague set the same status.
const lostBase = job({ status: 'Bid', notes: '' });
const lostSent = job({ status: 'Active', notes: 'call GC' });
let s = settle(lostBase, lostSent, job({ status: 'Active', notes: '' }), { age: 30000 });
let rr = B._jobReapplyCore(s.eff, lostSent, job({ status: 'Active', notes: '' }), { since: {}, at: T(60000), age: 30000 });
ok('a lost status and note, not stored, a colleague setting the same status: the note still lands', rr.res.notes === 'call GC' && rr.res.status === 'Active' && !s.extra.length, J({ eff: s.eff, res: rr.res }));
// An added invoice the read does not have.
const lb2 = job({ invoices: [] }), ls2 = job({ invoices: [inv('ADD', 90)], invoiced: '90' });
s = settle(lb2, ls2, job({ invoices: [] }), { age: 30000 });
ok('an added invoice, stored and then deleted by someone (a write since): not added again, and said in words, its date and amount (regression: before, as its raw data, id and all)',
  s.extra.length === 1 && s.extra[0].kind === 'lostAdd'
  && B._jobNotKeptText(s.extra, 'Union HS', B._jobPrep(ls2)) === 'Your new invoice ADD (dated 2026-11-01, for 90) on Union HS may have been saved and then deleted by someone else, so it was not added again.',
  B._jobNotKeptText(s.extra, 'Union HS', B._jobPrep(ls2)));
ok('  a new bid line the same way: its codes and quantity', B._jobNotKeptText([{ kind: 'lostAdd', p: ['bidItems', ['#', 'id', 'N1']],
  e: { id: 'N1', cost_code: 'Site', sub_code: 'Paint', unit: 'LF', quantity: '100', unit_cost: '3', change_orders: [] } }], 'Union HS', {})
  === 'Your new bid line Site / Paint (quantity 100 LF) on Union HS may have been saved and then deleted by someone else, so it was not added again.',
  B._jobNotKeptText([{ kind: 'lostAdd', p: ['bidItems', ['#', 'id', 'N1']], e: { id: 'N1', cost_code: 'Site', sub_code: 'Paint', unit: 'LF', quantity: '100' } }], 'Union HS', {}));
rr = B._jobReapplyCore(s.eff, ls2, job({ invoices: [] }), { since: {}, at: T(60000), age: 30000 });
ok('  and the re-apply does not add it', rr.res.invoices.length === 0, J(rr.res));
s = settle(lb2, ls2, job({ invoices: [] }), { age: 90000 });
rr = B._jobReapplyCore(s.eff, ls2, job({ invoices: [] }), { since: sinceAll(lb2, ls2, T(0)), at: T(60000), age: 90000 });
ok('the same not stored, with no write since the person added it: added once', !s.extra.length && rr.res.invoices.length === 1, J({ s, res: rr.res }));
s = settle(lb2, ls2, job({ invoices: [inv('ADD', 90)], invoiced: '90' }), { age: 1000 });
rr = B._jobReapplyCore(s.eff, ls2, job({ invoices: [inv('ADD', 90)], invoiced: '90' }), { since: {}, at: T(60000), age: 1000 });
ok('an added invoice the read has: landed, stored once', rr.res.invoices.length === 1 && !s.extra.length);
// Read still at the base's version: nothing landed.
const q0 = { since: {} };
const eff0 = B._jobSettleLost(q0, { copy: lostSent, base: { v: 'v1', copy: lostBase } }, lostBase, { version: 'v1', age: 30000, at: T(60000) }, []);
ok('the read still at the base\'s version: nothing landed (the effective base is the base)', J(eff0) === J(lostBase));

// A field a lost request carried, which the read shows at a colleague's
// value: it may have been saved, then changed. Told so, not "not saved".
{
  const q = { since: sinceAll(lostBase, lostSent, T(0)) };
  B._jobSettleLost(q, { copy: lostSent, base: { v: 'v1', copy: lostBase } }, job({ status: 'Complete', notes: 'call GC' }),
    { version: 'v2', at: T(60000), age: 30000 }, []);
  const k = B._jobOpKey({ t: 'set', p: ['status'] });
  ok('a lost field the read shows at a colleague\'s value: marked as perhaps saved, with the value sent (regression: before, not marked)',
    Boolean(q.lostUnsure) && typeof q.lostUnsure.get === 'function' && q.lostUnsure.get(k) === B._jobCanon('Active') && !q.lostUnsure.has(B._jobOpKey({ t: 'set', p: ['notes'] })),
    J(q.lostUnsure && [...q.lostUnsure]));
  const text = B._jobNotKeptText([{ kind: 'field', p: ['status'], v: 'Active', now: 'Complete', unsure: true }], 'Union HS', job());
  ok('  and said: "The status on Union HS was changed by someone else to “Complete”; your value “Active” may have been saved before that, and is not the value now."',
    text === 'The status on Union HS was changed by someone else to “Complete”; your value “Active” may have been saved before that, and is not the value now.', text);
}

// ── A box changed twice (rule 8) ─────────────────────────────────────────
console.log('\n══════════ a box changed twice: weighed by its last change ══════════');
{
  const opsOf = page => B._jobDiff(B._jobPrep(job()), B._jobPrep(page), B._JOB_SHAPE, [], []);
  const k = B._jobOpKey({ t: 'set', p: ['job-number'] });
  const since = {};
  B._jobStampOps(since, T(0), opsOf(job({ 'job-number': 'A1' })));
  B._jobStampOps(since, T(20000), opsOf(job({ 'job-number': 'A1' })));
  ok('the same value stamped again: its first stamp kept', Boolean(since[k]) && since[k].wall === 0, J(since));
  B._jobStampOps(since, T(45000), opsOf(job({ 'job-number': 'A2' })));
  ok('changed again: stamped when it was changed again (regression: before, its first stamp stayed)', Boolean(since[k]) && since[k].wall === 45000, J(since));
  // The read at 60 s; the colleague's write 30 s before it, between the two.
  const r2 = B._jobReapplyCore(job(), job({ 'job-number': 'A2' }), job({ 'job-number': 'B1' }), { since, at: T(60000), age: 30000 });
  ok('  so the value typed after the colleague\'s save stands, nothing listed', r2.res['job-number'] === 'A2' && !r2.notKept.length, J(r2));
  B._jobStampOps(since, T(50000), opsOf(job({ 'job-number': 'A1' })));
  ok('  typed back to the first value: stamped anew', since[k].wall === 50000, J(since));
  const other = {};
  B._jobStampOps(other, T(0), opsOf(job({ 'job-number': 'A1', notes: 'n' })));
  B._jobStampOps(other, T(45000), opsOf(job({ 'job-number': 'A1', notes: 'n2' })));
  ok('  one box changed again does not restamp another', other[k].wall === 0 && other[B._jobOpKey({ t: 'set', p: ['notes'] })].wall === 45000, J(other));
}

// ── A copy read as the sales level ───────────────────────────────────────
console.log('\n══════════ a copy read as the sales level (a login moved down since the page loaded) ══════════');
{
  const base = job({ 'contract-amount': '300000', invoices: [inv('I1', 100)], invoiced: '100', client: 'PCSD' });
  const page = job({ 'contract-amount': '650000', invoices: [inv('I1', 100)], invoiced: '100', client: 'PCSD', notes: 'mine' });
  const fresh = job({ client: 'PCSD Facilities', contractHidden: true });
  let r3 = reapply(base, page, fresh, { t: T(0), at: T(60000), age: 30000 });
  ok('the contract it changed goes on as made (the server keeps it, with the grey line), not told as changed by someone else (regression: before, it was)',
    r3.res['contract-amount'] === '650000' && !r3.notKept.length, J(r3));
  ok('  its other change and the colleague\'s both stand, the mark kept', r3.res.notes === 'mine' && r3.res.client === 'PCSD Facilities' && r3.res.contractHidden === true, J(r3.res));
  ok('  the invoices it did not change: not put on', !('invoices' in r3.res) && !('invoiced' in r3.res), J(r3.res));
  const page2 = job({ 'contract-amount': '300000', invoices: [inv('I1', 100), inv('I2', 50)], invoiced: '150', client: 'PCSD' });
  r3 = reapply(base, page2, fresh, { t: T(0), at: T(60000), age: 30000 });
  ok('  an invoice it added: the page\'s lines go on whole, nothing listed', Array.isArray(r3.res.invoices) && r3.res.invoices.map(l => l.id).join() === 'I1,I2' && !r3.notKept.length, J(r3));
  r3 = reapply(base, page, job({ 'contract-amount': '400000', invoices: [inv('I1', 100)], invoiced: '100', client: 'PCSD' }), { t: T(0), at: T(60000), age: 30000 });
  ok('(guard) a copy read with the contract: a colleague\'s newer contract stands, and is listed', r3.res['contract-amount'] === '400000' && r3.notKept.length === 1, J(r3));
}

// ── The same block on every job page ────────────────────────────────────
// Paving, Kiewit and Mansio (built from Kiewit's page) run Turf's block word
// for word: only the key line before it, and the two hooks after it that
// file and redraw a job (_jobFileAs, _jobRedraw), are their own.
console.log('\n══════════ the block on every job page ══════════');
for (const [file, key] of [['paving.html', 'fct_paving_project_'], ['kiewit-pinetree.html', 'fct_kiewit_project_'], ['kiewit-mansio.html', 'fct_mansio_project_']]) {
  const page = fs.readFileSync(path.join(ROOT, file), 'utf8');
  let theirs = null;
  try { theirs = sliceSource(page, '/* ══ JOB SAVES: begin', '/* ══ JOB SAVES: end', `${file}'s job saves block`); } catch (e) { theirs = null; }
  ok(`${file}: the block word for word as tracker.html's`, theirs === block, theirs === null ? 'no block' : 'differs');
  const before = page.slice(0, page.indexOf('/* ══ JOB SAVES: begin')).trimEnd().split('\n').pop();
  ok(`  its key line before it: const _JOB_KEY = '${key}';`, before === `const _JOB_KEY = '${key}';`, before);
  const after = page.slice(page.indexOf('/* ══ JOB SAVES: end'));
  ok('  its own _jobFileAs and _jobRedraw after it', /\nfunction _jobFileAs\(/.test(after) && /\nfunction _jobRedraw\(/.test(after));
  ok('  and it says build 11 (its lists, from build 7 the CRM\'s records, and from build 8 the templates, Scale of Economy entries and unit settings, are changed one entry at a time; from build 9 it reads other people\'s daily entries and deletes one in one call; from build 10 it saves a trucking ticket at a time; from build 11 it saves an inventory entry at a time)', /const FCT_PAGE_REV = '11';/.test(page));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
