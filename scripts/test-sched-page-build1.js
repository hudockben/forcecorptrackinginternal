#!/usr/bin/env node
'use strict';
/**
 * The Scheduler page, build 1 (PR 7E G2): it learns of other writers and
 * stops replaying what was deleted.
 *
 * Run: node scripts/test-sched-page-build1.js
 *
 * The server merges the page's whole saves by id since 7E G1, writes stamps
 * on every booking and crew (_c _t _l _r _a _ab), sets aside what someone
 * deleted (the answer's `deleted`), and the board lists what was deleted
 * (goneBookings, goneCrews, goneTimes). Build 1 is the page's half:
 *
 *   T1  the cache replay (loadAll: _recoverAdds, _recoverTimes, the crews
 *       restore) skips what the board says was deleted, and with no lists
 *       replays as before;
 *   T2  a Mathis card's 'sched-booking', 'crew' or 'dispatch' message reads
 *       the board again, never under a drag, an open crews window or a save
 *       on its way; a crew's message reads the saved crews too;
 *   T3  every request names build 1 (X-FCT-Page-Rev), the keepalive PUT and
 *       the keepalive haul call included; the board, the crews window and the
 *       dispatch sheet (the PDF) draw the same with stamps present, the
 *       stamps go back with the save, and the server's stamps alone are not
 *       told as another scheduler's change;
 *   T4  an answer's `deleted` drops those bookings, crews or hauls from the
 *       board, the baseline and the cache, so they are not sent again.
 *
 * Two layers: the page's own functions lifted into a vm (the replay and the
 * records listener), and the whole page booted in jsdom over a stand-in server
 * that keeps what is saved. Every person, machine, job and crew is invented.
 *
 * No DB, server or browser required.
 */

const fs   = require('fs');
const path = require('path');
const vm   = require('vm');
const { JSDOM, VirtualConsole } = require('jsdom');
const { fnSource, sliceSource } = require(path.resolve(__dirname, 'lib/fn-source.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined && detail !== '' ? '  — ' + String(detail).slice(0, 400) : ''}`); }
}
/** A check whose own evaluation may throw (a function missing from the build): a throw is a failure. */
function check(label, fn, detail) {
  let ok = false, why = detail;
  try { ok = Boolean(fn()); } catch (err) { why = 'threw: ' + err.message; }
  assert(label, ok, typeof why === 'function' ? safe(why) : why);
}
const safe = f => { try { return f(); } catch (err) { return 'threw: ' + err.message; } };
const J = v => JSON.stringify(v);

const SCHED = fs.readFileSync(path.resolve(__dirname, '..', 'scheduler.html'), 'utf8');
const ASSIGN = 'fct_scheduler_assignments', CREWS = 'fct_scheduler_crews';

const pad = n => String(n).padStart(2, '0');
const ds  = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
// The board draws from today on, so the fixture moves with it.
const TODAY = new Date();
const D1 = ds(TODAY);
const D2 = (() => { const x = new Date(TODAY); x.setDate(x.getDate() + 1); return ds(x); })();

// Stamps as the server writes them: whole-millisecond versions.
const V1 = '2026-12-01T08:00:00.000Z', V2 = '2026-12-02T09:30:00.000Z', V3 = '2026-12-03T10:15:00.000Z';
const STAMPED = { _c: V1, _t: V2, _l: V3 };
const PAGE_ADD = { _a: V2, _ab: 'schedulerB', _t: V2, _l: V3 };

const booking = (id, resource, over) => Object.assign({ id, resource, kind: 'emp', division: 'turf', jobId: 'j100',
  jobName: 'Test Job 100', costCode: '3100', half: false }, over || {});

// ═══════════════════════════════════════════════════════════════════════════
// The lifted replay (T1)
// ═══════════════════════════════════════════════════════════════════════════
const REPLAY_FNS = ['_flat', '_unflat', '_flatTimes', '_unflatTimes', '_recoverAdds', '_recoverTimes'];
function replayPage() {
  const sb = { console, JSON, Set, Array, String, Object };
  vm.createContext(sb);
  REPLAY_FNS.forEach(n => vm.runInContext(fnSource(SCHED, n), sb, { filename: 'scheduler.html' }));
  for (const n of ['_recoverCrews', '_goneSets']) {
    const src = fnSource(SCHED, n);
    if (src) vm.runInContext(src, sb, { filename: 'scheduler.html' });
  }
  return sb;
}

console.log('\nThe Scheduler page, build 1\n');
console.log('[T1: the cache replay skips what the board says was deleted (lifted)]');
{
  const p = replayPage();
  const server = { [D1]: [booking('b1', 'Pat Example', STAMPED)] };
  const local  = { [D1]: [booking('b1', 'Pat Example', STAMPED), booking('b2', 'Lee Sample', PAGE_ADD)],
                   [D2]: [booking('b3', 'Kim Placeholder')] };
  const goneB = new Set(['b2']);
  const out = p._recoverAdds(server, local, goneB);
  const ids = Object.values(out).flat().map(a => a.id).sort();
  check('a cached booking the board lists in goneBookings is not put back', () => !ids.includes('b2'), J(ids));
  check('(guard)   another cached booking the server never saw still is', () => ids.includes('b3'), J(ids));
  check('(guard)   and the server\'s own booking is kept, stamps and all',
    () => J((out[D1] || []).find(a => a.id === 'b1')) === J(server[D1][0]), J(out[D1]));
  const before = p._recoverAdds(server, local);
  check('(guard) with no list (an older server, or a failed read): everything is replayed, as before',
    () => J(Object.values(before).flat().map(a => a.id).sort()) === J(['b1', 'b2', 'b3']), J(before));
  check('(guard)   and a replayed booking keeps the stamps it was cached with',
    () => J(Object.values(before).flat().find(a => a.id === 'b2')) === J(local[D1][1]));

  const sTimes = { [D1]: { 'turf::j100': '06:30' } };
  const lTimes = { [D1]: { 'turf::j100': '06:30', 'shop\u00a6turf::j100': '05:45', 'note\u00a6turf::j100': 'Gate code at the trailer' },
                   [D2]: { 'turf::j100': '07:00' } };
  const goneT = new Set([D1 + ' note\u00a6turf::j100']);
  const t = p._recoverTimes(sTimes, lTimes, goneT);
  check('a cached note the board lists in goneTimes is not set again', () => !('note\u00a6turf::j100' in (t[D1] || {})), J(t));
  check('(guard)   a cached shop time not on it still is', () => (t[D1] || {})['shop\u00a6turf::j100'] === '05:45', J(t));
  check('(guard)   and another day\'s site time', () => (t[D2] || {})['turf::j100'] === '07:00', J(t));
  check('(guard) with no list, every cached time is set again, as before',
    () => (p._recoverTimes(sTimes, lTimes)[D1] || {})['note\u00a6turf::j100'] === 'Gate code at the trailer');

  const crews = [{ id: 'c1', name: 'Test Crew North', members: [{ name: 'Pat Example', kind: 'emp' }], _c: V1, _l: V3 },
                 { id: 'c2', name: 'Test Crew South', members: [{ name: 'Lee Sample', kind: 'emp' }] }];
  check('the crews restore is a function of the page (_recoverCrews)', () => typeof p._recoverCrews === 'function');
  check('  a cached crew in goneCrews is not restored', () => J(p._recoverCrews(crews, new Set(['c2'])).map(c => c.id)) === J(['c1']));
  check('  the one kept keeps its stamps', () => J(p._recoverCrews(crews, new Set(['c2']))[0]) === J(crews[0]));
  check('  none left: nothing is restored', () => p._recoverCrews(crews, new Set(['c1', 'c2'])).length === 0);
  check('  with no list: the cached crews, whole', () => J(p._recoverCrews(crews, null)) === J(crews));
  check('  a crew with no id (made before crews had ids) is never taken for a deleted one',
    () => p._recoverCrews([{ name: 'Old crew', members: [] }], new Set(['undefined', ''])).length === 1);

  check('the board\'s lists read as sets (_goneSets)', () => {
    const g = p._goneSets({ goneBookings: ['b2'], goneCrews: ['c2'], goneTimes: [{ date: D1, key: 'note\u00a6turf::j100' }, null, { date: D1 }] });
    return g.bookings.has('b2') && g.crews.has('c2') && g.times.has(D1 + ' note\u00a6turf::j100') && g.times.size === 1;
  });
  check('  an answer without them skips nothing (null, not an empty set)', () => {
    const g = p._goneSets({ jobs: [] });
    return g.bookings === null && g.crews === null && g.times === null;
  });
}

console.log('\n[T3 (guard): the page\'s own rebuilds keep the stamps (lifted)]');
{
  const sb = { console, JSON, Set, Array, String, Object };
  vm.createContext(sb);
  ['_flat', '_unflat', '_flatTimes', '_unflatTimes', 'mergeAssignments', 'mergeSiteTimes', 'isForeign', 'stripSubCodes', 'dedupeAssignmentMap']
    .forEach(n => vm.runInContext(fnSource(SCHED, n), sb, { filename: 'scheduler.html' }));
  const b1 = booking('b1', 'Pat Example', STAMPED), b2 = booking('b2', 'Lee Sample', PAGE_ADD);
  const base = J({ [D1]: [b1, b2] });
  const ours = { [D1]: [Object.assign({}, b1, { half: true }), b2] };
  const theirs = { [D1]: [Object.assign({}, b1, { _l: V3 }), Object.assign({}, b2, { _l: '2026-12-04T11:00:00.000Z' })],
                   [D2]: [booking('b9', 'Kim Placeholder', PAGE_ADD)] };
  const m = sb.mergeAssignments(base, ours, theirs);
  const byId = Object.fromEntries(Object.values(m).flat().map(a => [a.id, a]));
  assert('(guard) the merge keeps an edited booking\'s stamps as this tab read them', J(byId.b1) === J(ours[D1][0]), J(byId.b1));
  assert('(guard)   takes the server\'s stamps on one it did not touch', byId.b2._l === '2026-12-04T11:00:00.000Z' && byId.b2._ab === 'schedulerB', J(byId.b2));
  assert('(guard)   and another scheduler\'s booking whole', J(byId.b9) === J(theirs[D2][0]), J(byId.b9));
  const dup = { [D1]: [Object.assign({}, b1), booking('bx', 'Pat Example')] };
  sb.dedupeAssignmentMap(dup);
  assert('(guard) the clean-up of doubled bookings keeps the first, stamps and all', dup[D1].length === 1 && J(dup[D1][0]) === J(b1), J(dup));
  const t = sb.mergeSiteTimes(J({ [D1]: { 'turf::j100': '06:30' } }), { [D1]: { 'turf::j100': '07:00' } }, { [D1]: { 'turf::j100': '06:30', 'shop\u00a6turf::j100': '05:00' } });
  assert('(guard) the times merge as before (no stamps on a time)', J(t) === J({ [D1]: { 'turf::j100': '07:00', 'shop\u00a6turf::j100': '05:00' } }), J(t));
}

// ═══════════════════════════════════════════════════════════════════════════
// The lifted records listener (T2)
// ═══════════════════════════════════════════════════════════════════════════
const LISTENER = sliceSource(SCHED, 'window.FCT_RECORDS_LISTENS = (window.FCT_RECORDS_LISTENS',
  "document.addEventListener('keydown'", 'the records listener', 'async function _boardRecordsGo(');

/** The listener in a vm, over stand-ins for everything it calls. */
function listenerPage() {
  const timers = [], refreshes = [], flushes = [], apiCalls = [], overlays = new Set();
  let pendingFlush = null;
  const body = { tagName: 'BODY' };
  class FakeChannel {
    constructor(name) { this.name = name; FakeChannel.last = this; }
    addEventListener(type, fn) { if (type === 'message') this.fn = fn; }
  }
  const sb = {
    console, JSON, Promise, Boolean, Array, Object, String,
    window: {},
    BroadcastChannel: FakeChannel,
    document: {
      visibilityState: 'visible', body, activeElement: body,
      getElementById: id => (overlays.has(id) ? { id } : null),
      addEventListener() {},
    },
    setTimeout: fn => { timers.push(fn); return timers.length; },
    state: { assignCtx: null, crewEdit: null, crews: [{ id: 'c1', name: 'Test Crew North', members: [] }] },
    CREWS_KEY: CREWS,
    serverCrews: [{ id: 'c1', name: 'Test Crew North', members: [] }, { id: 'c9', name: 'Test Crew South', members: [] }],
    crewsFail: false,
    truckDirty: () => false,
    render() {}, _writeLocal() {},
    refreshData: () => { refreshes.push(1); },
    api: async p => { apiCalls.push(p); if (sb.crewsFail) throw new Error('offline'); return { value: { version: 1, crews: sb.serverCrews } }; },
    // A save on its way: answered when the test says so.
    flushSaves: keepalive => {
      flushes.push(keepalive);
      return new Promise(resolve => { pendingFlush = { resolve, keepDirty: false }; });
    },
  };
  vm.createContext(sb);
  vm.runInContext('let _rowPick = null, _drag = null, _flushing = false, _dirtyAssign = false, _dirtyCrews = false, _rowsSaving = Promise.resolve(); var _readAt = {};', sb);
  vm.runInContext(LISTENER, sb, { filename: 'scheduler.html' });
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };
  return {
    sb, refreshes, flushes, apiCalls, overlays,
    set: code => vm.runInContext(code, sb),
    get: code => vm.runInContext(code, sb),
    post: async d => { if (FakeChannel.last && FakeChannel.last.fn) FakeChannel.last.fn({ data: d }); await settle(); },
    tick: async () => { const t = timers.splice(0); t.forEach(f => f()); await settle(); },
    answerFlush: async (stillDirty) => {
      const f = pendingFlush; pendingFlush = null;
      if (!f) return false;
      if (!stillDirty) vm.runInContext('_dirtyAssign = false; _dirtyCrews = false;', sb);
      f.resolve(); await settle(); return true;
    },
    reset() { refreshes.length = 0; flushes.length = 0; apiCalls.length = 0; },
  };
}

(async () => {
  console.log('\n[T2: a Mathis card\'s booking, crew or haul reads the board again, never under the user\'s hand (lifted)]');
  {
    const p = listenerPage();
    check('FCT_RECORDS_LISTENS lists the three new kinds after the two it had',
      () => J(p.sb.window.FCT_RECORDS_LISTENS) === J(['sched-rows', 'people', 'sched-booking', 'crew', 'dispatch']), () => J(p.sb.window.FCT_RECORDS_LISTENS));
    for (const [kind, division] of [['sched-booking', 'scheduler'], ['crew', 'scheduler'], ['dispatch', 'trucking'], ['dispatch', 'scheduler']]) {
      p.reset();
      await p.post({ kind, division, ids: ['x1'] });
      assert(`a ${kind} message from ${division}: the board is read again`, p.refreshes.length === 1, J(p.refreshes));
      assert(kind === 'crew' ? '  and the saved crews with it' : '(guard)   and not the saved crews',
        p.apiCalls.filter(x => x === '/api/data/' + CREWS).length === (kind === 'crew' ? 1 : 0), J(p.apiCalls));
    }
    check('  a crew message takes the crews the server has', () => J(p.sb.state.crews.map(c => c.id)) === J(['c1', 'c9']), () => J(p.sb.state.crews));
    p.reset();
    await p.post({ kind: 'sched-booking', division: 'paving', ids: ['x1'] });
    await p.post({ kind: 'crew', division: 'company', ids: ['x1'] });
    await p.post({ kind: 'dispatch', division: 'quarry', ids: ['x1'] });
    await p.post({ kind: 'sched-bookings', division: 'scheduler', ids: ['x1'] });
    assert('(guard) the new kinds from another division, or a kind it does not know: nothing', p.refreshes.length === 0 && p.apiCalls.length === 0,
      J([p.refreshes, p.apiCalls]));
  }
  {
    const p = listenerPage();
    // A drag: picked up, not yet dropped.
    p.set("_drag = { type: 'asn', id: 'b1', date: '" + D1 + "' }");
    await p.post({ kind: 'sched-booking', division: 'scheduler', ids: ['b7'] });
    await p.post({ kind: 'sched-rows', division: 'scheduler', ids: ['turf::j100'] });
    assert('a booking (or a rows) message during a drag: the board is not read under it', p.refreshes.length === 0, J(p.refreshes));
    await p.tick();
    assert('  nor a second later, still dragging', p.refreshes.length === 0 && p.flushes.length === 0, J([p.refreshes, p.flushes]));
    // Dropped: the drop's change is unsaved, and goes out first.
    p.set('_drag = null; _dirtyAssign = true;');
    await p.tick();
    assert('  dropped: the drop\'s change is saved first', p.flushes.length === 1 && p.flushes[0] === false, J(p.flushes));
    assert('  and the board is not read before that save is answered', p.refreshes.length === 0, J(p.refreshes));
    const early = p.refreshes.length;
    await p.answerFlush();
    assert('  answered: the board is read, once, and only now', early === 0 && p.refreshes.length === 1, J([early, p.refreshes]));
  }
  {
    const p = listenerPage();
    p.set('_flushing = true;');
    await p.post({ kind: 'sched-booking', division: 'scheduler', ids: ['b7'] });
    await p.post({ kind: 'people', division: 'company', ids: ['Pat Example'] });
    assert('a save already on its way: neither read nor saved over it', p.refreshes.length === 0 && p.flushes.length === 0, J([p.refreshes, p.flushes]));
    const early = p.refreshes.length;
    p.set('_flushing = false;');
    await p.tick();
    assert('  its answer in: the board is read, only now', early === 0 && p.refreshes.length === 1, J([early, p.refreshes]));
  }
  {
    const p = listenerPage();
    p.sb.state.crewEdit = { id: 'c1', name: 'Test Crew North', members: [] };
    p.overlays.add('crewsOverlay');
    await p.post({ kind: 'crew', division: 'scheduler', ids: ['c1'] });
    await p.post({ kind: 'people', division: 'company', ids: ['Pat Example'] });
    await p.tick();
    assert('a crew (or a people) message with a crew open in the editor: nothing is read under it', p.refreshes.length === 0 && p.apiCalls.length === 0,
      J([p.refreshes, p.apiCalls]));
    check('(guard)   and the crews shown are left alone', () => J(p.sb.state.crews.map(c => c.id)) === J(['c1']));
    p.sb.state.crewEdit = null;
    await p.tick();
    assert('  the editor closed but the crews window still open: still nothing', p.refreshes.length === 0 && p.apiCalls.length === 0,
      J([p.refreshes, p.apiCalls]));
    p.overlays.delete('crewsOverlay');
    await p.tick();
    assert('  the window closed: the crews are read, and the board', p.apiCalls.includes('/api/data/' + CREWS) && p.refreshes.length === 1,
      J([p.refreshes, p.apiCalls]));
    check('  and the crews are the server\'s', () => J(p.sb.state.crews.map(c => c.id)) === J(['c1', 'c9']));
  }
  {
    const p = listenerPage();
    p.set('_dirtyCrews = true;');
    await p.post({ kind: 'crew', division: 'scheduler', ids: ['c1'] });
    assert('a crew message with an unsaved crew change: it is saved first', p.flushes.length === 1 && p.apiCalls.length === 0, J([p.flushes, p.apiCalls]));
    await p.answerFlush(true);   // the save failed: still unsaved
    assert('(guard)   a save that failed: the crews are not read over the change it kept', !p.apiCalls.includes('/api/data/' + CREWS), J(p.apiCalls));
    assert('  the board is read (its own merge keeps what is unsaved)', p.refreshes.length === 1, J(p.refreshes));
  }
  {
    // A drag begun while the saves went out: the board is read once it is dropped, not under it.
    const p = listenerPage();
    p.set('_dirtyAssign = true;');
    await p.post({ kind: 'sched-booking', division: 'scheduler', ids: ['b7'] });
    assert('(setup) a booking message with an unsaved change: the save goes out first', p.flushes.length === 1 && p.refreshes.length === 0, J([p.flushes, p.refreshes]));
    p.set("_drag = { type: 'asn', id: 'b1', date: '" + D1 + "' }");
    await p.answerFlush();
    assert('a drag picked up while that save was on its way: the board is not read under it when the save is answered', p.refreshes.length === 0, J(p.refreshes));
    await p.tick();
    assert('  nor a second later, still dragging', p.refreshes.length === 0, J(p.refreshes));
    p.set('_drag = null;');
    await p.tick();
    assert('  dropped: read, once', p.refreshes.length === 1, J(p.refreshes));
  }
  {
    // The crews window opened while the crews were being read: the read is not drawn over it.
    const p = listenerPage();
    const was = p.sb.api;
    p.sb.api = async path => { p.overlays.add('crewsOverlay'); return was(path); };
    await p.post({ kind: 'crew', division: 'scheduler', ids: ['c9'] });
    check('a crews read answered after the crews window was opened: the crews shown are left alone',
      () => J(p.sb.state.crews.map(c => c.id)) === J(['c1']) && p.apiCalls.includes('/api/data/' + CREWS), () => J([p.sb.state.crews, p.apiCalls]));
  }
  {
    const p = listenerPage();
    p.sb.crewsFail = true;
    await p.post({ kind: 'crew', division: 'scheduler', ids: ['c1'] });
    check('(guard) a crews read that fails keeps the crews shown', () => J(p.sb.state.crews.map(c => c.id)) === J(['c1']));
    assert('  and the board is still read', p.refreshes.length === 1, J(p.refreshes));
  }
  {
    const p = listenerPage();
    p.set("_rowPick = { division: 'paving' }");
    await p.post({ kind: 'sched-rows', division: 'scheduler', ids: ['paving::hv'] });
    await p.tick();
    assert('(guard) a section\'s checklist open: the rows message still waits, as before', p.refreshes.length === 0, J(p.refreshes));
    p.set('_rowPick = null');
    await p.tick();
    assert('(guard)   and reads once it closes', p.refreshes.length === 1, J(p.refreshes));
  }

  await pageChecks();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });

// ═══════════════════════════════════════════════════════════════════════════
// The whole page in jsdom, over a stand-in server that keeps what is saved
// ═══════════════════════════════════════════════════════════════════════════
const HAUL_KEY = 'fct_trucking_schedule';
const HAUL_JOB = HAUL_KEY + '\u00a6test haul';
const HAUL_AID = 'tk\u00a6' + HAUL_KEY + '\u00a6h1';

function boardOf(over) {
  return Object.assign({
    generatedAt: new Date().toISOString(),
    employees: [{ name: 'Pat Example' }, { name: 'Lee Sample' }, { name: 'Kim Placeholder' }, { name: 'Driver One' }],
    equipment: ['Test Loader 1'],
    jobs: [
      { division: 'turf', id: 'j100', name: 'Test Job 100', jobNumber: '100', status: 'Active', bidValue: 1,
        subCodes: [{ costCode: '3100', subCode: '3100.1', name: 'Fine grade', status: 'on-track' }] },
      { division: 'trucking', id: HAUL_JOB, name: 'Test Haul', status: 'Active', subCodes: [], bidValue: 0,
        src: { key: HAUL_KEY, label: 'Trucking', project: 'Test Haul', projectId: 'p1', customer: 'Test Customer' } },
    ],
    plannedAssignments: {}, timeOff: {}, excludedJobs: [],
    truckingAssignments: { [D1]: [{
      id: HAUL_AID, resource: 'Driver One', kind: 'emp', division: 'trucking', jobId: HAUL_JOB, jobName: 'Test Haul',
      costCode: '', half: false, unit: 'T-1', start: '06:00', end: '14:00',
      src: { key: HAUL_KEY, id: 'h1', jobId: HAUL_JOB,
             row: { id: 'h1', driver: 'Driver One', project: 'Test Haul', project_id: 'p1', customer: 'Test Customer',
                    unit: 'T-1', start: '06:00', end: '14:00', material: 'Stone', notes: 'test' } } }] },
    sourceDivisions: ['turf', 'trucking'],
    unreadable: [],
  }, over || {});
}

const USER = { userId: 1, username: 'schedulerA', companyCode: 'TESTCO', isPlatformAdmin: false,
  divisionRoles: { scheduler: 'admin' }, allowedDivisions: ['scheduler'] };
const LOCAL_KEY = 'fct_sched_cache:TESTCO:schedulerA';

const lower = h => {
  const out = {};
  if (h && typeof h.forEach === 'function') h.forEach((v, k) => { out[String(k).toLowerCase()] = String(v); });
  else if (h) for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = String(v);
  return out;
};

/**
 * The page, booted. `server` holds the stored values: a PUT keeps what it was
 * sent (less what `setAside` names, which it answers as `deleted`), as the
 * 7E G1 server does; the haul call answers `truckDeleted` as its `deleted`.
 */
function boot(opts) {
  const o = opts || {};
  const server = { assign: o.assign === undefined ? null : JSON.parse(J(o.assign)), crews: o.crews === undefined ? null : JSON.parse(J(o.crews)),
    // The version of each stored value, as a GET answers it (updated_at); a PUT moves it on a second.
    ver: { assign: '2026-12-10T08:00:00.000Z', crews: '2026-12-10T08:00:00.000Z' } };
  const setAside = new Set(o.setAside || []);
  const reqs = [], errors = [];
  // While `held.on`, the answer to a (non-keepalive) PUT waits until released.
  const held = { on: false, waiting: [] };
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (!/Not implemented: navigation/i.test(e.message || '')) errors.push(e.message); });
  const dom = new JSDOM(SCHED, {
    runScripts: 'dangerously', url: 'https://datawatch.example/scheduler.html', virtualConsole: vc,
    beforeParse(w) {
      w.localStorage.setItem('fct_token', 'test-token');
      w.localStorage.setItem('fct_user', J(USER));
      if (o.cache) w.localStorage.setItem(LOCAL_KEY, J(o.cache));
      w.fetch = (url, init) => {
        const u = String(url), i = init || {}, method = i.method || 'GET';
        const r = { url: u, method, headers: lower(i.headers), keepalive: !!i.keepalive, body: typeof i.body === 'string' ? JSON.parse(i.body) : null };
        reqs.push(r);
        let data = { ok: true };
        if (u.includes('/api/scheduler/board')) data = o.board || boardOf();
        else if (u.includes('/api/scheduler/trucking')) data = Object.assign({ ok: true, assignments: {} }, o.truckDeleted ? { deleted: o.truckDeleted } : {});
        else if (u.includes('/api/data/')) {
          const key = decodeURIComponent(u.split('/api/data/')[1].split('?')[0]);
          const slot = key === ASSIGN ? 'assign' : key === CREWS ? 'crews' : null;
          if (method === 'GET' && slot === 'assign' && o.failAssignRead) {
            return Promise.resolve({ ok: false, status: 503, json: async () => ({ error: 'Unavailable' }), text: async () => '{}' });
          }
          if (method === 'GET') data = { value: slot ? server[slot] : null, updated_at: slot ? server.ver[slot] : null };
          else if (method === 'PUT' && slot) {
            const v = JSON.parse(J(r.body.value));
            const named = [];
            if (slot === 'assign') {
              for (const d of Object.keys(v.assignments || {})) {
                v.assignments[d] = v.assignments[d].filter(a => (setAside.has(a.id) ? (named.push(a.id), false) : true));
                if (!v.assignments[d].length) delete v.assignments[d];
              }
            } else v.crews = (v.crews || []).filter(c => (setAside.has(c.id) ? (named.push(c.id), false) : true));
            server[slot] = v;
            server.ver[slot] = new Date(Date.parse(server.ver[slot]) + 1000).toISOString();
            data = Object.assign({ ok: true }, named.length ? { deleted: named } : {});
          }
        }
        const answer = { ok: true, status: 200, json: async () => JSON.parse(J(data)), text: async () => J(data) };
        if (held.on && method === 'PUT' && !i.keepalive) return new Promise(res => held.waiting.push(() => res(answer)));
        return Promise.resolve(answer);
      };
      w.matchMedia = w.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
      w.scrollTo = () => {}; w.alert = () => {}; w.confirm = () => true; w.prompt = () => null;
      w.HTMLCanvasElement.prototype.getContext = () => null;
    },
  });
  const w = dom.window;
  const toasts = [];
  return {
    dom, w, server, reqs, errors, toasts, held,
    release() { const r = held.waiting.splice(0); held.on = false; r.forEach(f => f()); },
    ev: code => w.eval(code),
    puts: key => reqs.filter(r => r.method === 'PUT' && r.url.includes('/api/data/' + key)),
    cache: () => { try { return JSON.parse(w.localStorage.getItem(LOCAL_KEY) || 'null'); } catch { return null; } },
    watchToasts() { const was = w.toast; w.toast = m => { toasts.push(m); return was(m); }; },
  };
}
// Long enough for loadAll() and the debounced save behind it.
const settle = () => new Promise(r => setTimeout(r, 900));
const idsOf = m => Object.values(m || {}).flat().map(a => a.id).sort();

async function pageChecks() {
  // ═════════════════════════════════════════════════════════════════════════
  console.log('\n[T3: every request names build 1, the keepalive ones included (page)]');
  {
    const p = boot({ assign: { version: 1, assignments: { [D1]: [booking('b1', 'Pat Example', STAMPED)] }, siteTimes: {} },
                     crews: { version: 1, crews: [{ id: 'c1', name: 'Test Crew North', members: [{ name: 'Pat Example', kind: 'emp' }] }] } });
    await settle();
    assert('(setup) the page boots without an error', p.errors.length === 0, p.errors[0]);
    check('the page says it is build 1', () => /\nconst FCT_PAGE_REV = '1';\n/.test(SCHED) && p.ev('FCT_PAGE_REV') === '1');
    // A booking, a crew and a haul changed: the reads and saves of a flush.
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b1').half = true; saveAssignments();");
    p.ev("state.crews[0].name = 'Test Crew North A'; saveCrews();");
    p.w.dropOnResCell(D1, HAUL_AID, { date: D1, resource: 'Lee Sample', rkind: 'emp' }, false);
    await settle();
    // And the way out: the keepalive PUTs and the keepalive haul call.
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b1').half = false; _dirtyAssign = true; _dirtyCrews = true;");
    p.w.dropOnResCell(D1, HAUL_AID, { date: D1, resource: 'Kim Placeholder', rkind: 'emp' }, false);
    p.ev('flushSaves(true)');
    await new Promise(r => setTimeout(r, 50));
    const api = p.reqs.filter(r => r.url.startsWith('/api/'));
    const kinds = new Set(api.map(r => r.method + ' ' + r.url.replace(/\?.*$/, '') + (r.keepalive ? ' keepalive' : '')));
    assert('(setup) the reads, the saves, the haul call and the three keepalive requests all went out',
      ['GET /api/scheduler/board', 'GET /api/data/' + ASSIGN, 'GET /api/data/' + CREWS, 'PUT /api/data/' + ASSIGN, 'PUT /api/data/' + CREWS,
       'POST /api/scheduler/trucking', 'PUT /api/data/' + ASSIGN + ' keepalive', 'PUT /api/data/' + CREWS + ' keepalive',
       'POST /api/scheduler/trucking keepalive'].every(k => kinds.has(k)), J([...kinds]));
    const without = api.filter(r => r.headers['x-fct-page-rev'] !== '1');
    assert(`every one of the ${api.length} requests carries X-FCT-Page-Rev: 1`, api.length > 8 && without.length === 0,
      J(without.map(r => r.method + ' ' + r.url + (r.keepalive ? ' keepalive' : '') + ' ' + J(r.headers))));
    // Every fetch in the page's own script is the api() helper or names the build.
    const raw = (SCHED.match(/\bfetch\((?:'|path)[\s\S]{0,400}?\)/g) || []);
    assert('  and every fetch the page makes outside api() names it', raw.length === 3
      && raw.filter(f => !/^fetch\(path/.test(f)).every(f => /'X-FCT-Page-Rev':\s*FCT_PAGE_REV/.test(f)), J(raw.map(f => f.slice(0, 90))));
    p.w.close();
  }

  // ═════════════════════════════════════════════════════════════════════════
  console.log('\n[T1: the replay on load skips what was deleted (page)]');
  const cacheOf = () => ({ v: 1, synced: false,
    assignments: { [D1]: [booking('b1', 'Pat Example', STAMPED), booking('b2', 'Lee Sample', PAGE_ADD), booking('b3', 'Kim Placeholder')] },
    siteTimes: { [D1]: { 'turf::j100': '06:30', 'note\u00a6turf::j100': 'Gate code at the trailer' } },
    crews: [{ id: 'c1', name: 'Test Crew North', members: [{ name: 'Pat Example', kind: 'emp' }] },
            { id: 'c2', name: 'Test Crew South', members: [{ name: 'Lee Sample', kind: 'emp' }] }] });
  const stored = { version: 1, assignments: { [D1]: [booking('b1', 'Pat Example', STAMPED)] }, siteTimes: {} };
  {
    const p = boot({ assign: stored, crews: { version: 1, crews: [] }, cache: cacheOf(),
      board: boardOf({ goneBookings: ['b2'], goneCrews: ['c2'], goneTimes: [{ date: D1, key: 'note\u00a6turf::j100' }] }) });
    await settle();
    const put = p.puts(ASSIGN).slice(-1)[0];
    const sent = put && put.body.value;
    check('a cached booking deleted since (goneBookings) is not put back', () => sent && !idsOf(sent.assignments).includes('b2'), () => J(sent));
    check('  nor shown', () => !idsOf(p.ev('ownRows(state.assignments)')).includes('b2'));
    check('(guard)   the cached booking the server never had is', () => sent && idsOf(sent.assignments).includes('b3'), () => J(sent));
    check('a cached note cleared since (goneTimes) is not set again', () => sent && !('note\u00a6turf::j100' in ((sent.siteTimes || {})[D1] || {})), () => J(sent.siteTimes));
    check('(guard)   the cached site time is', () => sent && ((sent.siteTimes || {})[D1] || {})['turf::j100'] === '06:30', () => J(sent && sent.siteTimes));
    const cp = p.puts(CREWS).slice(-1)[0];
    check('the crews restored into an empty list leave out the one deleted since (goneCrews)',
      () => cp && J(cp.body.value.crews.map(c => c.id)) === J(['c1']), () => J(cp && cp.body.value));
    check('  and the cache no longer holds what was skipped', () => {
      const c = p.cache();
      return c && !idsOf(c.assignments).includes('b2') && J((c.crews || []).map(x => x.id)) === J(['c1']);
    }, () => J(p.cache()));
    p.w.close();
  }
  {
    const p = boot({ assign: stored, crews: { version: 1, crews: [] }, cache: Object.assign(cacheOf(), {
      crews: [{ id: 'c2', name: 'Test Crew South', members: [{ name: 'Lee Sample', kind: 'emp' }] }] }),
      board: boardOf({ goneBookings: [], goneCrews: ['c2'], goneTimes: [] }) });
    await settle();
    check('every cached crew deleted since: nothing is restored, and no crews save goes out',
      () => p.puts(CREWS).length === 0 && p.ev('state.crews.length') === 0, () => J(p.puts(CREWS).map(r => r.body)));
    p.w.close();
  }
  {
    // An older server (or a failed read of the lists): replayed as before.
    const p = boot({ assign: stored, crews: { version: 1, crews: [] }, cache: cacheOf(), board: boardOf() });
    await settle();
    const sent = (p.puts(ASSIGN).slice(-1)[0] || {}).body;
    assert('(guard) a board answer without the lists: everything cached is replayed, as before',
      sent && J(idsOf(sent.value.assignments)) === J(['b1', 'b2', 'b3'])
      && ((sent.value.siteTimes || {})[D1] || {})['note\u00a6turf::j100'] === 'Gate code at the trailer'
      && J(p.puts(CREWS).slice(-1)[0].body.value.crews.map(c => c.id)) === J(['c1', 'c2']), J(sent));
    p.w.close();
  }

  // ═════════════════════════════════════════════════════════════════════════
  console.log('\n[T4: what a save\'s answer says was deleted is dropped, and not sent again (page)]');
  {
    // b2 was deleted by another scheduler after this tab read it; this tab
    // then changes it, so its save carries it and the server sets it aside.
    const p = boot({ assign: { version: 1, assignments: { [D1]: [booking('b1', 'Pat Example', STAMPED), booking('b2', 'Lee Sample', STAMPED)] }, siteTimes: {} },
                     crews: { version: 1, crews: [{ id: 'c1', name: 'Test Crew North', members: [] }, { id: 'c2', name: 'Test Crew South', members: [] }] },
                     setAside: ['b2', 'c2'] });
    await settle();
    p.server.assign = { version: 1, assignments: { [D1]: [booking('b1', 'Pat Example', STAMPED)] }, siteTimes: {} };
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b2').half = true; saveAssignments();");
    p.ev("state.crews[0].name = 'Test Crew North A'; saveCrews();");
    await settle();
    const first = p.puts(ASSIGN)[0];
    assert('(setup) the save carried the booking someone deleted, and was answered with it', first && idsOf(first.body.value.assignments).includes('b2'),
      J(first && first.body.value));
    check('the booking is dropped from the board', () => !idsOf(p.ev('ownRows(state.assignments)')).includes('b2'), () => J(p.ev('ownRows(state.assignments)')));
    check('  from the baseline the next save is weighed against', () => !idsOf(JSON.parse(p.ev('_baseline'))).includes('b2'), () => p.ev('_baseline'));
    check('  and from the cache', () => !idsOf((p.cache() || {}).assignments).includes('b2'), () => J(p.cache()));
    check('(guard)   the other booking stays', () => idsOf(p.ev('ownRows(state.assignments)')).includes('b1'));
    check('the crew the crews save was answered with is dropped from the crews and the cache',
      () => J(p.ev('state.crews.map(c => c.id)')) === J(['c1']) && J(((p.cache() || {}).crews || []).map(c => c.id)) === J(['c1']),
      () => J([p.ev('state.crews.map(c => c.id)'), p.cache()]));
    // The next saves, the keepalive among them, send neither again.
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b1').half = true; _dirtyAssign = true; _dirtyCrews = true; flushSaves(true);");
    await new Promise(r => setTimeout(r, 50));
    const ka = p.puts(ASSIGN).filter(r => r.keepalive).slice(-1)[0];
    const kc = p.puts(CREWS).filter(r => r.keepalive).slice(-1)[0];
    check('the next save (the keepalive on the way out) does not send the booking again', () => ka && !idsOf(ka.body.value.assignments).includes('b2'),
      () => J(ka && ka.body.value));
    check('  nor the crew', () => kc && !kc.body.value.crews.some(c => c.id === 'c2'), () => J(kc && kc.body.value));
    assert('(guard) no page errors', p.errors.length === 0, p.errors[0]);
    p.w.close();
  }
  {
    // The haul call answered `deleted` (7D G3): the haul goes from the board
    // and from the base, so the next flush does not send it again.
    const p = boot({ assign: { version: 1, assignments: {}, siteTimes: {} }, truckDeleted: ['h1'] });
    await settle();
    p.w.dropOnResCell(D1, HAUL_AID, { date: D1, resource: 'Lee Sample', rkind: 'emp' }, false);
    await settle();
    const calls = p.reqs.filter(r => r.method === 'POST' && r.url.includes('/api/scheduler/trucking'));
    assert('(setup) the haul call went out', calls.length === 1, J(calls.map(c => c.body)));
    check('a haul the haul call answered as deleted is dropped from the board',
      () => !Object.values(p.ev('state.assignments')).flat().some(a => a.src && a.src.id === 'h1'), () => J(p.ev('foreignRows(state.assignments)')));
    check('  and from the base, so nothing about it is left to send', () => !p.ev('truckDirty()') && !p.ev('_foreignBase').includes('"h1"'), () => p.ev('_foreignBase'));
    p.ev('flushSaves(false)');
    await settle();
    check('(guard)   the next flush sends nothing for it', () => p.reqs.filter(r => r.method === 'POST' && r.url.includes('/api/scheduler/trucking')).length === 1);
    p.w.close();
  }

  // ═════════════════════════════════════════════════════════════════════════
  console.log('\n[T3: the board, the crews window and the PDF draw the same with stamps present; the stamps go back (page)]');
  {
    const plain = { version: 1, assignments: { [D1]: [booking('b1', 'Pat Example'), booking('b2', 'Lee Sample', { costCode: '' }),
                    { id: 'e1', resource: 'Test Loader 1', kind: 'equip', op: 'Pat Example', division: 'turf', jobId: 'j100', jobName: 'Test Job 100', costCode: '3100', half: false }],
                    [D2]: [booking('b3', 'Kim Placeholder', { half: true })] },
                    siteTimes: { [D1]: { 'turf::j100': '06:30', 'note\u00a6turf::j100': 'Gate code at the trailer' } } };
    const plainCrews = { version: 1, crews: [{ id: 'c1', name: 'Test Crew North', members: [{ name: 'Pat Example', kind: 'emp' }, { name: 'Test Loader 1', kind: 'equip' }] }] };
    const stamp = (e, i) => Object.assign({}, e, i % 2 ? STAMPED : Object.assign({ _r: V3 }, PAGE_ADD));
    const stampedAssign = JSON.parse(J(plain));
    for (const d of Object.keys(stampedAssign.assignments)) stampedAssign.assignments[d] = stampedAssign.assignments[d].map(stamp);
    const stampedCrews = { version: 1, crews: plainCrews.crews.map(stamp) };
    const A = boot({ assign: plain, crews: plainCrews });
    const B = boot({ assign: stampedAssign, crews: stampedCrews });
    await settle();
    const mainOf = p => p.w.document.getElementById('main').innerHTML;
    assert('(setup) the board draws the bookings', mainOf(A).includes('Pat Example') && mainOf(A).includes('Lee Sample'));
    assert('(guard) the board draws the same with stamps on every booking', mainOf(A) === mainOf(B), 'the two boards differ');
    for (const layout of ['job', 'person']) {
      const a = A.w.buildDispatchBody(layout, [D1, D2]), b = B.w.buildDispatchBody(layout, [D1, D2]);
      assert(`(guard)   the dispatch sheet (the PDF), by ${layout}, too`, a === b && a.includes('Pat Example'), 'the two sheets differ');
    }
    A.w.openCrewsModal(); B.w.openCrewsModal();
    const ov = p => p.w.document.getElementById('crewsOverlay').innerHTML;
    assert('(guard)   the saved crews list', ov(A) === ov(B) && ov(A).includes('Test Crew North'));
    A.w.editCrew('c1'); B.w.editCrew('c1');
    assert('(guard)   and the crew editor', ov(A) === ov(B) && ov(A).includes('Test Loader 1'));
    // Saved from the editor: edited in place, so the stamps go back with it.
    B.ev("document.getElementById('crewName').value = 'Test Crew North A'");
    B.w.saveCrewEdit();
    B.ev("state.assignments['" + D2 + "'].find(a => a.id === 'b3').half = false; saveAssignments();");
    await settle();
    const put = B.puts(ASSIGN).slice(-1)[0], cput = B.puts(CREWS).slice(-1)[0];
    check('(guard) the save sends the bookings back with their stamps',
      () => J(put.body.value.assignments[D1].find(a => a.id === 'b2')) === J(stampedAssign.assignments[D1][1])
        && put.body.value.assignments[D2][0]._l === stampedAssign.assignments[D2][0]._l, () => J(put && put.body.value));
    check('(guard)   in the same shape as before ({version, assignments, siteTimes})', () => J(Object.keys(put.body.value)) === J(['version', 'assignments', 'siteTimes']));
    check('(guard)   and the edited crew keeps its stamps', () => {
      const c = cput.body.value.crews[0];
      return c.name === 'Test Crew North A' && c._l === stampedCrews.crews[0]._l && c._ab === stampedCrews.crews[0]._ab
        && J(Object.keys(cput.body.value)) === J(['version', 'crews']);
    }, () => J(cput && cput.body.value));
    A.w.close(); B.w.close();
  }
  {
    // After a save the server has stamped every booking afresh (_l moves on
    // every entry): the next save's merge takes the stamps but says nothing.
    const p = boot({ assign: { version: 1, assignments: { [D1]: [booking('b1', 'Pat Example', STAMPED), booking('b2', 'Lee Sample', STAMPED)] }, siteTimes: {} } });
    await settle();
    p.watchToasts();
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b1').half = true; saveAssignments();");
    await settle();
    // The server's stamps of that save.
    for (const a of p.server.assign.assignments[D1]) a._l = '2026-12-04T11:00:00.000Z';
    p.toasts.length = 0;
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b2').half = true; saveAssignments();");
    await settle();
    check('the server\'s own stamps are not told as another scheduler\'s change', () => !p.toasts.some(t => /Merged another/.test(t)), () => J(p.toasts));
    const put = p.puts(ASSIGN).slice(-1)[0];
    check('(guard)   but are taken: the save sends back the stamps the server wrote', () => put.body.value.assignments[D1].find(a => a.id === 'b1')._l === '2026-12-04T11:00:00.000Z',
      () => J(put.body.value));
    // Someone else's change is still told.
    p.server.assign.assignments[D1].push(booking('b9', 'Kim Placeholder', PAGE_ADD));
    p.toasts.length = 0;
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b1').half = false; saveAssignments();");
    await settle();
    assert('(guard) another scheduler\'s booking still reads as their change', p.toasts.some(t => /Merged another/.test(t)), J(p.toasts));
    p.w.close();
  }
  // ═════════════════════════════════════════════════════════════════════════
  console.log('\n[T5: each save says which version it was made from (page)]');
  {
    const p = boot({ assign: { version: 1, assignments: { [D1]: [booking('b1', 'Pat Example', STAMPED)] }, siteTimes: {} },
                     crews: { version: 1, crews: [{ id: 'c1', name: 'Test Crew North', members: [{ name: 'Pat Example', kind: 'emp' }] }] } });
    await settle();
    // Someone else saves in between: the flush reads again before it writes.
    p.server.ver.assign = '2026-12-10T09:00:00.000Z';
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b1').half = true; saveAssignments();");
    p.ev("state.crews[0].name = 'Test Crew North A'; saveCrews();");
    await settle();
    const a = p.puts(ASSIGN).slice(-1)[0], c = p.puts(CREWS).slice(-1)[0];
    check('the bookings\' save sends the version its last read answered with (read), beside the value',
      () => a && a.body.read === '2026-12-10T09:00:00.000Z' && J(Object.keys(a.body)) === J(['value', 'read']), () => J(a && a.body));
    check('  the crews\' save, the version the page loaded them at', () => c && c.body.read === '2026-12-10T08:00:00.000Z', () => J(c && c.body));
    // The way out: the keepalive saves name the same versions.
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b1').half = false; _dirtyAssign = true; _dirtyCrews = true; flushSaves(true);");
    await new Promise(r => setTimeout(r, 50));
    const ka = p.puts(ASSIGN).filter(r => r.keepalive).slice(-1)[0], kc = p.puts(CREWS).filter(r => r.keepalive).slice(-1)[0];
    check('  and the keepalive saves on the way out', () => ka && ka.body.read === '2026-12-10T09:00:00.000Z' && kc && kc.body.read === '2026-12-10T08:00:00.000Z',
      () => J([ka && ka.body.read, kc && kc.body.read]));
    p.w.close();
  }
  {
    // A board whose bookings could not be read: its saves name no version.
    const p = boot({ assign: { version: 1, assignments: {}, siteTimes: {} }, failAssignRead: true });
    await settle();
    p.ev("_dirtyAssign = true; flushSaves(true);");
    await new Promise(r => setTimeout(r, 50));
    const ka = p.puts(ASSIGN).filter(r => r.keepalive).slice(-1)[0];
    check('(guard) bookings that could not be read: the save names no version', () => ka && !('read' in ka.body), () => J(ka && ka.body));
    p.w.close();
  }

  console.log('\n[T6: what someone else deleted is said, and a change made during a save is kept (page)]');
  {
    const p = boot({ assign: { version: 1, assignments: { [D1]: [booking('b1', 'Pat Example', STAMPED), booking('b2', 'Lee Sample', STAMPED)] }, siteTimes: {} },
                     crews: { version: 1, crews: [{ id: 'c1', name: 'Test Crew North', members: [] }, { id: 'c2', name: 'Test Crew South', members: [] }] },
                     setAside: ['b2', 'c2'] });
    await settle();
    p.watchToasts();
    p.server.assign = { version: 1, assignments: { [D1]: [booking('b1', 'Pat Example', STAMPED), booking('b2', 'Lee Sample', STAMPED)] }, siteTimes: {} };
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b2').half = true; saveAssignments();");
    await settle();
    const day = new Date(D1 + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    check('a booking the save\'s answer says was deleted: a toast names it (before: dropped without a word)',
      () => p.toasts.includes(`Lee Sample on Test Job 100, ${day} was deleted by someone else, so your change to it was not saved`), () => J(p.toasts));
    p.toasts.length = 0;
    p.w.openCrewsModal();
    const before = p.w.document.getElementById('crewsOverlay').innerHTML;
    p.ev("_dirtyCrews = true; flushSaves(false);");
    await settle();
    const after = p.w.document.getElementById('crewsOverlay');
    check('a crew: named too', () => p.toasts.includes('Crew “Test Crew South” was deleted by someone else, so your change to it was not saved'), () => J(p.toasts));
    check('  and the crews window open over it is drawn without it', () => before.includes('Test Crew South') && after && !after.innerHTML.includes('Test Crew South'),
      () => (after && after.innerHTML || '').slice(0, 300));
    p.w.closeCrews();
    // A keepalive save answered: dropped from the baseline and the cache too.
    p.server.assign.assignments[D1].push(booking('b3', 'Kim Placeholder', STAMPED));
    p.ev("state.assignments['" + D1 + "'].push(" + J(booking('b3', 'Kim Placeholder', STAMPED)) + "); _baseline = _snap(); _writeLocal(false);");
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b1').half = true; _dirtyAssign = true;");
    p.ev("_dropDeleted(ASSIGN_KEY, ['b3'])");
    check('an answer\'s deleted (a keepalive save\'s too): out of the baseline and out of the cache at once',
      () => !idsOf(JSON.parse(p.ev('_baseline'))).includes('b3') && !idsOf((p.cache() || {}).assignments).includes('b3'), () => J([p.ev('_baseline'), p.cache()]));
    p.w.close();
  }
  {
    const p = boot({ assign: { version: 1, assignments: { [D1]: [booking('b1', 'Pat Example', STAMPED), booking('b2', 'Lee Sample', STAMPED)] }, siteTimes: {} },
                     crews: { version: 1, crews: [{ id: 'c1', name: 'Test Crew North', members: [] }] } });
    await settle();
    // The save goes out; while it is on its way, Lee gets a half day and the crew a new name.
    p.held.on = true;
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b1').half = true; saveAssignments();");
    await settle();
    assert('(setup) the save is on its way', p.held.waiting.length === 1, J(p.held.waiting.length));
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b2').half = true; saveAssignments();");
    p.release();
    await settle(); await settle();
    const lee = (p.server.assign.assignments[D1] || []).find(a => a.id === 'b2');
    check('a change made while a save was on its way is saved next (before: taken for saved, never sent)', () => lee && lee.half === true && !p.ev('_dirtyAssign'),
      () => J([p.server.assign, p.ev('_dirtyAssign'), p.puts(ASSIGN).length]));
    p.held.on = true;
    p.ev("state.crews[0].name = 'Test Crew North A'; saveCrews();");
    await settle();
    p.ev("state.crews[0].name = 'Test Crew North B'; saveCrews();");
    p.release();
    await settle(); await settle();
    check('  a crew\'s too', () => p.server.crews.crews[0].name === 'Test Crew North B' && !p.ev('_dirtyCrews'), () => J([p.server.crews, p.ev('_dirtyCrews')]));
    p.w.close();
  }
  {
    // The server's copy with its keys in its own order (as Postgres keeps them): no one else's change.
    const p = boot({ assign: { version: 1, assignments: { [D1]: [booking('b1', 'Pat Example', STAMPED), booking('b2', 'Lee Sample', STAMPED)] },
      siteTimes: { [D1]: { 'turf::j100': '06:30', 'note\u00a6turf::j100': 'Gate code at the trailer' } } } });
    await settle();
    p.watchToasts();
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b1').half = true; saveAssignments();");
    await settle();
    const rev = o => Object.keys(o).sort().reverse().reduce((x, k) => { x[k] = o[k]; return x; }, {});
    p.server.assign.assignments[D1] = p.server.assign.assignments[D1].map(rev);
    p.server.assign.siteTimes[D1] = rev(p.server.assign.siteTimes[D1]);
    p.toasts.length = 0;
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b2').half = true; saveAssignments();");
    await settle();
    check('the same bookings and times with their keys in another order are not told as another scheduler\'s change (before: told)',
      () => p.puts(ASSIGN).length === 2 && !p.toasts.some(t => /Merged another/.test(t)), () => J([p.toasts, p.puts(ASSIGN).length]));
    p.server.assign.siteTimes[D1]['shop\u00a6turf::j100'] = '05:30';
    p.toasts.length = 0;
    p.ev("state.assignments['" + D1 + "'].find(a => a.id === 'b2').half = false; saveAssignments();");
    await settle();
    assert('(guard) a time someone else set is still told', p.toasts.some(t => /Merged another/.test(t)), J(p.toasts));
    p.w.close();
  }
  {
    // The cache replay restores crews only into an empty list: never over the crews the server has.
    const p = boot({ assign: { version: 1, assignments: {}, siteTimes: {} },
      crews: { version: 1, crews: [{ id: 'c1', name: 'Test Crew North', members: [] }, { id: 'c3', name: 'Test Crew East', members: [] }] },
      cache: { v: 1, synced: false, assignments: {}, siteTimes: {}, crews: [{ id: 'c1', name: 'Test Crew North', members: [] }, { id: 'c2', name: 'Test Crew South', members: [] }] },
      board: boardOf({ goneBookings: [], goneCrews: [], goneTimes: [] }) });
    await settle();
    check('(guard) cached crews are not put over the crews the server has', () => J(p.ev('state.crews.map(c => c.id)')) === J(['c1', 'c3']) && p.puts(CREWS).length === 0,
      () => J([p.ev('state.crews.map(c => c.id)'), p.puts(CREWS).map(r => r.body)]));
    p.w.close();
  }
}
