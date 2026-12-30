#!/usr/bin/env node
'use strict';
/**
 * The two dispatch boards (fct_trucking_schedule, fct_trucking_labor_schedule)
 * written by haul id on the version read (api/lib/dispatch-entries.js), by
 * every way in: trucking.html's whole saves and keepalives (api/data/[key].js
 * PUT), the crew Scheduler's { key, base, rows } call and the new one-haul
 * ops (api/scheduler/trucking.js). Against a real Postgres, with a colleague's
 * save run between a request's read and its write. The pages' own functions
 * are lifted to make each copy (trucking.html's merge, archive and Delete;
 * scheduler.html's haul rows, stampHaul and Ctrl+Z snapshot). An invented
 * company (TESTCO), logins, drivers and jobs, round numbers.
 *
 *   T1  two dispatchers: a hidden tab's keepalive, read before the other's add
 *       and delete, neither drops the add nor brings the delete back
 *   T1a the archive stays an object keyed by id the page reads whole, through
 *       an op remove, an op restore, a whole save and the Scheduler's call;
 *       a stale tab still carrying the entry after a restore deletes nothing
 *   T1b a Delete from a tab whose board holds only that haul sticks
 *   T2  the Scheduler's call with a dispatcher's save landing between its
 *       read and its write: both changes stand, on the same haul
 *   T2c a haul the Scheduler copies carries the server's stamps, not the
 *       source haul's, and a tab that read earlier does not drop it
 *   T2a the Scheduler's own Ctrl+Z of its delete; another login's call does
 *       not bring it back; a dispatcher's archive entry is never rewritten
 *   T2b who may change a haul one at a time, by division, level and the
 *       office's day (the clock pinned); a haul dated before the office's day
 *       answered to a Scheduler-only login as an id the board never held
 *   T1c one login in two places: its older tab is not an Undo of its delete,
 *       and does not drop its add
 *   T1e a tab's own add is no sign it read the board: two saves on its way
 *       out with no read between keep a haul a colleague added after its read,
 *       and weigh a haul it edited against the notes since its read
 *   T1d a Delete made after the Scheduler deleted and put back the haul
 *       sticks, and is archived as that delete
 *   T2d a hidden tab's keepalive keeps other people's page changes, moves
 *       and fields on hauls it did not change; whole saves leave notes; a
 *       read older than the notes kept; renames in place
 *   T2e the Scheduler's change and move kept from a hidden tab; the known
 *       limit of an editor change saved the ordinary way (pinned); a re-delete
 *       archived as itself; the call's answer from the office's day on
 *   T6  the 24-hour Undo windows; never Busy; who before shape; an add's
 *       fields; `_ab` never stored; the sweep
 *   T3  an old tab's edit of a haul someone deleted is set aside and logged
 *   T3a an op's delete is not lifted by the same login's save or call
 *   T3b an archive entry from before the deploy blocks a re-add by anyone
 *   T4  a date move keeps the id and leaves the driver's report alone
 *   T5  (guard) the driver's phone, the Scheduler board and Mathis's own-
 *       hauls digest read the same hauls with stamps and archive entries held
 *   and: a rid replayed; a whole save racing an op; an op meeting the lease;
 *   shapes refused; PATCH refused; the CORS header; a page's Mathis rid.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a test db> node scripts/test-dispatch-entries-sql.js
 *      Set the database up first: auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const { requireFn } = require('./lib/fn-source');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'dispatch-entries-test-secret';
process.env.DATABASE_URL = URL;

const CO = 'TESTCO';
const S = key => `${CO}:${key}`;
const K = 'fct_trucking_schedule';
const KL = 'fct_trucking_labor_schedule';
const pool = new Pool({ connectionString: URL, max: 10, options: '-c TimeZone=America/New_York' });

// The driver every handler gets. `before` (when set) sees each statement
// first: a colleague's save is run there, between a request's read and its
// write.
let before = null;
const statements = [];
const sqlTag = async (strings, ...values) => {
  let text;
  if (typeof strings === 'string') { text = strings; values = values[0] || []; }
  else text = strings.reduce((q, s, i) => q + s + (i < values.length ? '$' + (i + 1) : ''), '');
  statements.push({ text, values });
  if (before) await before(text, values);
  return (await pool.query(text, values)).rows;
};
const ROOT = path.resolve(__dirname, '..');
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => sqlTag };
  return origLoad.apply(this, arguments);
};
// The module the change adds: missing on the code before it, so each check
// that needs it fails there rather than the whole run.
const opt = p => {
  try { return require(path.join(ROOT, p)); } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(path.basename(p))) return null;
    throw err;
  }
};
const DE = opt('api/lib/dispatch-entries.js');
const BE = require(path.join(ROOT, 'api/lib/blob-entries.js'));
const TRUCK = require(path.join(ROOT, 'api/scheduler/trucking.js'));
const H = require(path.join(ROOT, 'api/data/[key].js'));
const driverSched = require(path.join(ROOT, 'api/driver/schedule.js'));
const schedBoard = require(path.join(ROOT, 'api/scheduler/board.js'));
const digests = require(path.join(ROOT, 'api/lib/mathis-digests.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 900) : ''}`); }
}
const show = r => (r ? `${r.statusCode} ${JSON.stringify(r.body)}` : String(r));
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const CONSOLE = { warn: console.warn, error: console.error, log: console.log };
let quietDepth = 0;
const quiet = async fn => {
  if (quietDepth++ === 0) { console.warn = () => {}; console.error = () => {}; console.log = () => {}; }
  try { return await fn(); } finally { if (--quietDepth === 0) Object.assign(console, CONSOLE); }
};
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const STAMPS = ['_c', '_t', '_l', '_r', '_a', '_ab'];
const bare = e => { const o = Object.assign({}, e); for (const k of STAMPS) delete o[k]; return o; };

// ── The page functions ───────────────────────────────────────────────────
const TRUCKING_HTML = fs.readFileSync(path.join(ROOT, 'trucking.html'), 'utf8');
const SCHEDULER_HTML = fs.readFileSync(path.join(ROOT, 'scheduler.html'), 'utf8');
const pageCtx = vm.createContext({ __st: null, user: null, state: { assignments: {} }, uidN: 0, console });
vm.runInContext([
  'function schedS() { return __st; }',
  'function uid() { return "u" + (++uidN) + "00"; }',
  'function jobById() { return null; }',
  requireFn(TRUCKING_HTML, '_schedFlat', 'trucking.html'),
  requireFn(TRUCKING_HTML, '_schedUnflat', 'trucking.html'),
  requireFn(TRUCKING_HTML, 'schedMergeDeleted', 'trucking.html'),
  requireFn(TRUCKING_HTML, 'schedMerge', 'trucking.html'),
  requireFn(TRUCKING_HTML, 'schedArchiveRemoval', 'trucking.html'),
  requireFn(TRUCKING_HTML, 'schedRemoveById', 'trucking.html'),
  requireFn(SCHEDULER_HTML, 'stampHaul', 'scheduler.html'),
  requireFn(SCHEDULER_HTML, 'haulRowOf', 'scheduler.html'),
  requireFn(SCHEDULER_HTML, 'haulMapFor', 'scheduler.html'),
  requireFn(SCHEDULER_HTML, '_undoSnap', 'scheduler.html'),
].join('\n'), pageCtx);
const page = name => pageCtx[name];
// trucking.html's loader (_schedLoad): what it keeps of a stored value.
const loaderDeleted = value => {
  const del = value && typeof value === 'object' ? value.deleted : null;
  return (del && typeof del === 'object' && !Array.isArray(del)) ? del : {};
};

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  dispA:  { roles: { trucking: 'level2' } },
  dispB:  { roles: { trucking: 'level3' } },
  disp1:  { roles: { trucking: 'level1' } },
  schedA: { roles: { scheduler: 'level2' } },
  schedB: { roles: { scheduler: 'level3' } },
  sched1: { roles: { scheduler: 'level1' } },
  mixed:  { roles: { trucking: 'level1', scheduler: 'level2' } },
  both:   { roles: { trucking: 'level2', scheduler: 'level2' } },
  sales:  { roles: { turf: 'sales', scheduler: 'sales', trucking: 'sales' } },
  legacy: { roles: null, divisions: ['scheduler', 'trucking'], role: 'level3' },
  plat:   { roles: {}, platform: true },
  // The owner's answer of 2026-12-25 (T7-T10).
  legacy1:  { roles: null, divisions: ['trucking'], role: 'level1' },
  legacyAd: { roles: null, divisions: ['trucking'], role: 'admin' },
  t3s1:     { roles: { trucking: 'level3', scheduler: 'level1' } },
  t1s3:     { roles: { trucking: 'level1', scheduler: 'level3' } },
  schedAd:  { roles: { scheduler: 'admin' } },
};
const U = {};
async function teardown() {
  for (const t of ['record_tombstones', 'record_tombstone_rejects', 'trucking_driver_reports']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* not in this schema */ }
  }
  try { await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [CO + ':%']); } catch { /* not in this schema */ }
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Dispatch Entries Test', $2)`,
    [CO, ['turf', 'trucking', 'scheduler']]);
  for (const [name, p] of Object.entries(PEOPLE)) {
    const username = 'dq_' + name.toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, divisions, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5, $6::jsonb) RETURNING id`,
      [username, CO, p.role || 'level1', p.divisions || null, Boolean(p.platform), p.roles === null ? null : JSON.stringify(p.roles)]);
    const token = jwt.sign({ userId: row.id, username, companyCode: CO, role: 'level1' }, process.env.JWT_SECRET, { expiresIn: '2h' });
    U[name] = { id: row.id, token, username };
  }
}

// ── Requests ─────────────────────────────────────────────────────────────
function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
const MATHIS_CALL = Symbol.for('fct.mathis-call');
async function run(handler, req) {
  const res = fakeRes();
  try { await quiet(() => handler(req, res)); } catch (err) { res.statusCode = 'threw'; res.body = { error: err.message }; }
  return res;
}
const headersOf = user => (user ? { authorization: 'Bearer ' + user.token } : {});
const get = (user, key) => run(H, { method: 'GET', query: { key }, body: {}, headers: headersOf(user) });
const put = (user, key, body) => run(H, { method: 'PUT', query: { key }, body, headers: headersOf(user) });
const patch = (user, key, body) => run(H, { method: 'PATCH', query: { key }, body, headers: headersOf(user) });
const truck = (user, body, { mathis } = {}) => {
  const req = { method: 'POST', query: {}, body, headers: headersOf(user) };
  if (mathis) req[MATHIS_CALL] = true;
  return run(TRUCK, req);
};
let ridN = 0;
const rid = () => `dq${process.pid}.${++ridN}`;
const op = (user, body, opts) => truck(user, Object.assign({ rid: rid() }, body), opts);

// ── Records ──────────────────────────────────────────────────────────────
const seed = (key, value, ago = '1 hour') => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - $3::interval)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value), ago]);
const blob = async key => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].value : undefined; };
const verOf = async key => {
  const r = await q(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM app_data WHERE key = $1`, [S(key)]);
  return r.length ? r[0].v : null;
};
const tombsOf = (key, id) => q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'dispatch_haul' AND scope = $2
  AND ($3::text IS NULL OR record_id = $3) ORDER BY deleted_at`, [CO, key, id === undefined ? null : id]);
const rejectsOf = (key, id) => q(`SELECT * FROM record_tombstone_rejects WHERE company_code = $1 AND kind = 'dispatch_haul' AND scope = $2
  AND record_id = $3 ORDER BY id`, [CO, key, id]).catch(() => []);
// Every haul of a stored board by id: { date, row }.
const hauls = v => {
  const out = {};
  const a = isObj(v) && isObj(v.assignments) ? v.assignments : {};
  for (const d of Object.keys(a)) for (const r of (Array.isArray(a[d]) ? a[d] : [])) if (r && r.id) out[r.id] = { date: d, row: r };
  return out;
};
const haulIds = v => Object.keys(hauls(v)).sort().join(',');
// A haul as the dispatch editor writes it (trucking.html schedSaveEditor).
const haul = (id, extra) => Object.assign({
  id, driver: 'Driver One', division: 'trucking', project_id: '', project: 'Test Job 100', material: 'Stone',
  customer: 'Test Job 100', unit: 'T-10', location: '', address: '', start: '07:00', end: '15:00', notes: '',
}, extra || {});
const board = (assignments, extra) => Object.assign({ version: 1, assignments, hidden: [], deleted: {} }, extra || {});

// A colleague's save, run once between the next request's read and its
// write (the first statement that writes app_data).
async function racing(fn, between) {
  let armed = true;
  before = async text => {
    if (!armed || !/INSERT INTO app_data|UPDATE app_data/.test(text)) return;
    armed = false;
    before = null;
    await between();
  };
  try { return await fn(); } finally { before = null; }
}

// ── A trucking.html tab ──────────────────────────────────────────────────
// Its board, its merge base, and the page's own load, flush (read, merge,
// PUT), keepalive (PUT as it stands), Delete and editor save.
class Tab {
  constructor(user, key) { this.user = user; this.key = key; this.st = null; }
  async load() {
    const r = await get(this.user, this.key);
    const value = r.body && r.body.value;
    const a = isObj(value) ? value.assignments : null;
    const h = isObj(value) ? value.hidden : null;
    this.st = {
      assignments: isObj(a) ? a : {},
      hidden: new Set(Array.isArray(h) ? h.filter(x => typeof x === 'string') : []),
      deleted: loaderDeleted(value),
    };
    this.st.baseline = JSON.stringify(this.st.assignments);
    this.st.hiddenBaseline = JSON.stringify([...this.st.hidden].sort());
    return this;
  }
  value() { return { version: 1, assignments: this.st.assignments, hidden: [...this.st.hidden].sort(), deleted: this.st.deleted }; }
  async flush() {
    const st = this.st;
    const r0 = await get(this.user, this.key);
    const value = r0.body && r0.body.value;
    const a = isObj(value) ? value.assignments : null;
    const theirs = isObj(a) ? a : {};
    if (JSON.stringify(theirs) !== st.baseline) st.assignments = JSON.parse(JSON.stringify(page('schedMerge')(st.baseline, st.assignments, theirs)));
    const del = isObj(value) ? value.deleted : null;
    if (isObj(del)) st.deleted = page('schedMergeDeleted')(st.deleted, del);
    const h = isObj(value) ? value.hidden : null;
    if (Array.isArray(h) && JSON.stringify([...st.hidden].sort()) === st.hiddenBaseline) st.hidden = new Set(h.filter(x => typeof x === 'string'));
    st.baseline = JSON.stringify(theirs);
    return this.keepalive();
  }
  async keepalive() {
    const sent = JSON.stringify(this.st.assignments);
    const r = await put(this.user, this.key, { value: this.value() });
    if (r.statusCode === 200) this.st.baseline = sent;
    return r;
  }
  add(date, row) { (this.st.assignments[date] = this.st.assignments[date] || []).push(row); }
  // The Delete button: the archive entry, then the haul off its day.
  del(date, id) {
    pageCtx.__st = this.st; pageCtx.user = { username: this.user.username };
    page('schedArchiveRemoval')('b', date, id);
    page('schedRemoveById')(date, id, 'b');
    this.st.deleted = JSON.parse(JSON.stringify(this.st.deleted));
  }
  // The editor's save: the haul rebuilt from the form (no stamps), off its
  // day and onto the one picked.
  edit(date, id, changes, toDate) {
    const was = (this.st.assignments[date] || []).find(x => x.id === id);
    const rec = haul(id, Object.assign(bare(was), changes));
    pageCtx.__st = this.st;
    page('schedRemoveById')(date, id, 'b');
    this.add(toDate || date, rec);
  }
}

// ── The crew Scheduler ───────────────────────────────────────────────────
// Its view of both boards (board.js readTruckingBoards: forward days only),
// the base it last sent, and its call (scheduler.html flushTrucking).
class Sched {
  constructor(user, today) { this.user = user; this.today = today; }
  async load() {
    const got = await quiet(() => schedBoard.readTruckingBoards(sqlTag, CO, this.today, []));
    this.view = JSON.parse(JSON.stringify(got.assignments));
    this.jobs = got.jobs;
    this.base = JSON.stringify(this.view);
    return this;
  }
  booking(id) {
    for (const d of Object.keys(this.view)) {
      const b = this.view[d].find(x => x.src && x.src.id === id);
      if (b) return { date: d, b };
    }
    return null;
  }
  payload(key) {
    return { key, base: page('haulMapFor')(JSON.parse(this.base), key), rows: page('haulMapFor')(this.view, key) };
  }
  async flush(key) {
    const sent = JSON.stringify(this.view);
    const r = await truck(this.user, this.payload(key));
    if (r.statusCode === 200) this.base = sent;
    return r;
  }
}

const FAR = '2031-03-01';                       // the Scheduler's "today" for its view
const D1 = '2031-03-03', D2 = '2031-03-04', D3 = '2031-03-05';

// ─────────────────────────────────────────────────────────────────────────
async function t1() {
  console.log('\nT1  two dispatchers; a hidden tab read before the other\'s add and delete');
  await seed(K, board({ [D1]: [haul('h1'), haul('h2', { driver: 'Driver Two' })] }), '3 hours');
  const a = await new Tab(U.dispA, K).load();      // 7:00, the board has no stamps
  const b = await new Tab(U.dispB, K).load();
  a.edit(D1, 'h1', { notes: 'Gate 2' });           // A's unsaved edit, left in a hidden tab
  b.add(D1, haul('h3', { driver: 'Driver Three' }));
  let r = await b.flush();
  assert('B\'s add saves', r.statusCode === 200 && r.body && r.body.ok === true, show(r));
  b.del(D1, 'h2');
  r = await b.flush();
  assert('B\'s Delete saves, answered { ok: true }', r.statusCode === 200 && r.body && r.body.ok === true, show(r));
  r = await a.keepalive();
  assert('A\'s keepalive is answered ok', r.statusCode === 200 && r.body && r.body.ok === true, show(r));
  const v = await blob(K);
  const h = hauls(v);
  assert('B\'s haul is kept', Boolean(h.h3), haulIds(v));
  assert('the haul B deleted is not brought back', !h.h2, haulIds(v));
  assert('A\'s edit of another haul stands', h.h1 && h.h1.row.notes === 'Gate 2', JSON.stringify(h.h1));
  assert('A is told the haul it carried was deleted', r.body && Array.isArray(r.body.deleted) && r.body.deleted.includes('h2'), show(r));
  assert('the archive keeps B\'s entry for it', isObj(v.deleted) && v.deleted.h2 && v.deleted.h2.removedBy === U.dispB.username,
    JSON.stringify(v.deleted));
  const t = await tombsOf(K, 'h2');
  assert('the delete left a dispatch_haul tombstone, whole-save, by B', t.length === 1 && t[0].via === 'whole-save' && t[0].deleted_by === U.dispB.username,
    JSON.stringify(t.map(x => [x.via, x.deleted_by])));
}

async function t1b() {
  console.log('\nT1b a Delete from a tab whose board holds only that haul');
  await seed(K, board({}), '2 hours');
  const b = await new Tab(U.dispB, K).load();
  b.add(D1, haul('h10', { driver: 'Driver Three' }));
  await b.flush();
  const a = await new Tab(U.dispA, K).load();      // A's board holds only h10
  a.del(D1, 'h10');
  assert('A\'s copy holds no haul and an archive entry for it',
    Object.keys(a.st.assignments).length === 0 && isObj(a.st.deleted.h10), JSON.stringify(a.value()));
  const r = await a.flush();
  assert('A\'s save is answered ok', r.statusCode === 200, show(r));
  let v = await blob(K);
  assert('the haul is removed', !hauls(v).h10, haulIds(v));
  await a.load();
  assert('and stays removed on A\'s next read', !hauls({ assignments: a.st.assignments }).h10, JSON.stringify(a.st.assignments));
  await b.flush();                                 // B's tab saves again
  v = await blob(K);
  assert('B\'s next save does not bring it back', !hauls(v).h10, haulIds(v));
}

async function t1a() {
  console.log('\nT1a the archive through an op remove, an op restore, a whole save and the call');
  await seed(K, board({ [D1]: [haul('h20'), haul('h21', { driver: 'Driver Two' })] }), '2 hours');
  const stale = await new Tab(U.dispB, K).load();
  let r = await op(U.dispA, { key: K, op: 'remove', id: 'h20' });
  assert('an op remove lands', r.statusCode === 200 && r.body && r.body.ok === true, show(r));
  let v = await blob(K);
  const entry = isObj(v.deleted) ? v.deleted.h20 : null;
  assert('it archives the haul: its fields, its day, the server\'s time and the login',
    entry && entry._d === D1 && entry.driver === 'Driver One' && entry.removedBy === U.dispA.username
      && Math.abs(Date.parse(entry.removedAt) - Date.now()) < 60000, JSON.stringify(entry));
  const late = await new Tab(U.dispB, K).load();   // a tab that read after the delete
  r = await op(U.dispA, { key: K, op: 'restore', id: 'h20' });
  assert('the same login\'s restore lands', r.statusCode === 200 && r.body && r.body.date === D1, show(r));
  v = await blob(K);
  assert('the haul is back on its day', hauls(v).h20 && hauls(v).h20.date === D1, haulIds(v));
  assert('the archive entry stays', isObj(v.deleted) && isObj(v.deleted.h20), JSON.stringify(v.deleted));
  r = await late.keepalive();
  v = await blob(K);
  assert('a tab still carrying the entry after the restore does not delete the haul again', hauls(v).h20, `${show(r)} ${haulIds(v)}`);
  // Deleted and put back once more: the stored entry is now the second
  // delete's, and the tab's (the first's) differs from it. Still not a delete.
  r = await op(U.dispA, { key: K, op: 'remove', id: 'h20' });
  const second = (await blob(K)).deleted.h20;
  r = await op(U.dispA, { key: K, op: 'restore', id: 'h20' });
  const older = await new Tab(U.dispB, K).load();
  older.st.deleted = JSON.parse(JSON.stringify(late.st.deleted));
  older.st.assignments = JSON.parse(JSON.stringify(late.st.assignments));
  assert('(a second delete replaced the entry)', second && late.st.deleted.h20 && second.removedAt !== late.st.deleted.h20.removedAt,
    JSON.stringify([second, late.st.deleted.h20]));
  r = await older.keepalive();
  v = await blob(K);
  assert('a tab carrying the older entry does not delete it either', hauls(v).h20 && v.deleted.h20.removedAt === second.removedAt, `${show(r)} ${haulIds(v)}`);
  r = await stale.flush();
  assert('a whole save lands', r.statusCode === 200, show(r));
  const sched = await new Sched(U.schedA, FAR).load();
  const bk = sched.booking('h21');
  sched.view[bk.date] = sched.view[bk.date].filter(x => x !== bk.b);
  r = await sched.flush(K);
  assert('the Scheduler\'s call lands, answered { ok, assignments }', r.statusCode === 200 && r.body && r.body.ok === true && isObj(r.body.assignments),
    show(r));
  v = await blob(K);
  const del = loaderDeleted(v);
  assert('`deleted` is a plain object keyed by id', isObj(v.deleted) && Object.keys(v.deleted).every(id => isObj(v.deleted[id])), JSON.stringify(v.deleted));
  assert('which the page\'s loader keeps whole', del === v.deleted && Object.keys(del).sort().join(',') === 'h20,h21', JSON.stringify(del));
  const merged = page('schedMergeDeleted')({}, v.deleted);
  assert('and its merge reads in full', Object.keys(merged).sort().join(',') === 'h20,h21' && merged.h21.removedBy === U.schedA.username,
    JSON.stringify(merged));
}

async function t2() {
  console.log('\nT2  the Scheduler\'s call with a dispatcher\'s save landing between its read and its write');
  await seed(K, board({ [D1]: [haul('h30'), haul('h31', { driver: 'Driver Two' })] }), '2 hours');
  const sched = await new Sched(U.schedA, FAR).load();
  const disp = await new Tab(U.dispB, K).load();
  sched.booking('h30').b.resource = 'Driver Five';  // the Scheduler changes the driver
  disp.edit(D1, 'h30', { unit: 'T-20' });           // the dispatcher, the unit of the same haul
  disp.add(D2, haul('h32', { driver: 'Driver Three' }));
  const r = await racing(() => sched.flush(K), async () => {
    const p = await disp.flush();
    assert('the dispatcher\'s save lands in between', p.statusCode === 200, show(p));
  });
  assert('the Scheduler\'s call is answered ok', r.statusCode === 200 && r.body && r.body.ok === true, show(r));
  const v = await blob(K);
  const h = hauls(v);
  assert('the Scheduler\'s driver change stands', h.h30 && h.h30.row.driver === 'Driver Five', JSON.stringify(h.h30));
  assert('and the dispatcher\'s unit change on the same haul', h.h30 && h.h30.row.unit === 'T-20', JSON.stringify(h.h30));
  assert('and the dispatcher\'s add', Boolean(h.h32), haulIds(v));
  assert('the answer is the board as written', r.body && isObj(r.body.assignments) && haulIds({ assignments: r.body.assignments }) === haulIds(v),
    show(r));
}

async function t2c() {
  console.log('\nT2c a haul the Scheduler copies carries the server\'s stamps');
  const OLD = '2026-01-05T12:00:00.000000Z';
  // A haul a dispatcher added, deleted and put back before: every stamp.
  await seed(K, board({ [D1]: [Object.assign(haul('h40'), { _c: OLD, _t: OLD, _l: OLD, _r: OLD, _a: OLD, _ab: U.dispB.username })] }), '2 hours');
  const tab = await new Tab(U.dispB, K).load();     // read before the Scheduler's copy
  const sched = await new Sched(U.schedA, FAR).load();
  const from = sched.booking('h40');
  const job = sched.jobs.find(j => j.id === from.b.jobId);
  const o = { resource: 'Driver Six', kind: 'emp', jobId: job.id, jobName: job.name };
  const made = page('stampHaul')(o, job, from.b);
  assert('the page\'s stampHaul copies the source haul with its stamps', made && o.src.row._c === OLD, JSON.stringify(o.src));
  const newId = o.src.id;
  (sched.view[D2] = sched.view[D2] || []).push(o);
  let r = await sched.flush(K);
  assert('the call lands', r.statusCode === 200, show(r));
  const ver = await verOf(K);
  r = await tab.keepalive();
  assert('a tab that read before it saves', r.statusCode === 200, show(r));
  const v = await blob(K);
  const h = hauls(v)[newId];
  assert('the copied haul is kept', Boolean(h), haulIds(v));
  assert('stored with the server\'s _c', h && h.row._c === ver, JSON.stringify(h && h.row));
  assert('and none of the source haul\'s stamps', h && STAMPS.every(k => h.row[k] !== OLD && h.row[k] !== U.dispB.username), JSON.stringify(h && h.row));
}

async function t2a() {
  console.log('\nT2a the Scheduler\'s own Ctrl+Z; another login\'s call; a dispatcher\'s archive entry');
  await seed(K, board({ [D1]: [haul('h50'), haul('h51', { driver: 'Driver Two' }), haul('h52', { driver: 'Driver Three' })] }), '2 hours');
  const a = await new Sched(U.schedA, FAR).load();
  pageCtx.state = { assignments: a.view };
  const snap = page('_undoSnap')();                // pushUndo before the delete
  const bk = a.booking('h50');
  a.view[bk.date] = a.view[bk.date].filter(x => x !== bk.b);
  let r = await a.flush(K);
  let v = await blob(K);
  assert('schedulerA\'s call removes the haul', r.statusCode === 200 && !hauls(v).h50, `${show(r)} ${haulIds(v)}`);
  const t = await tombsOf(K, 'h50');
  assert('with a whole-save tombstone by schedulerA', t.length === 1 && t[0].via === 'whole-save' && t[0].deleted_by === U.schedA.username,
    JSON.stringify(t.map(x => [x.via, x.deleted_by])));
  a.view = JSON.parse(snap);                       // Ctrl+Z
  r = await a.flush(K);
  v = await blob(K);
  assert('its Ctrl+Z puts it back', r.statusCode === 200 && hauls(v).h50 && hauls(v).h50.date === D1, `${show(r)} ${haulIds(v)}`);
  assert('stamped restored', hauls(v).h50 && Boolean(hauls(v).h50.row._r), JSON.stringify(hauls(v).h50));

  // Another login's call carrying a haul schedulerA removed.
  const b = await new Sched(U.schedB, FAR).load();
  const bk1 = a.booking('h51');
  a.view[bk1.date] = a.view[bk1.date].filter(x => x !== bk1.b);
  await a.flush(K);
  b.base = JSON.stringify({});                     // b's view as its own: the haul is its add
  r = await b.flush(K);
  v = await blob(K);
  assert('another login\'s call does not bring it back', !hauls(v).h51, haulIds(v));
  assert('it gets the id in `deleted`', r.body && Array.isArray(r.body.deleted) && r.body.deleted.includes('h51'), show(r));

  // A dispatcher deletes h52; the Scheduler, still holding it, removes it too.
  const d = await new Tab(U.dispB, K).load();
  d.del(D1, 'h52');
  await d.flush();
  const before52 = (await blob(K)).deleted.h52;
  const c = await new Sched(U.schedA, FAR).load();
  c.view = JSON.parse(a.base);                     // what schedulerA last read: h52 is on it
  c.base = a.base;
  const bk2 = c.booking('h52');
  if (bk2) c.view[bk2.date] = c.view[bk2.date].filter(x => x !== bk2.b);
  r = await c.flush(K);
  v = await blob(K);
  assert('schedulerA\'s removal leaves the archive entry the dispatcher\'s', v.deleted.h52 && v.deleted.h52.removedBy === U.dispB.username
    && v.deleted.h52.removedAt === before52.removedAt, JSON.stringify(v.deleted.h52));
  c.view = JSON.parse(a.base);                     // its next call carries it again
  r = await c.flush(K);
  v = await blob(K);
  assert('and its next call carrying it is set aside', !hauls(v).h52 && r.body && Array.isArray(r.body.deleted) && r.body.deleted.includes('h52'),
    `${show(r)} ${haulIds(v)}`);
}

async function t2b() {
  console.log('\nT2b who may change a haul one at a time (the office\'s day pinned)');
  // 02:30 UTC on the 16th is 22:30 on the 15th in the office.
  const PIN = Date.parse('2026-06-16T02:30:00Z');
  const TODAY = '2026-06-15', PAST = '2026-06-14', NEXT = '2026-06-16';
  const realNow = Date.now;
  const at = fn => { Date.now = () => PIN; return fn().finally(() => { Date.now = realNow; }); };
  await seed(K, board({ [TODAY]: [haul('p1')], [PAST]: [haul('p2')], [NEXT]: [haul('p3')] }), '2 hours');
  const set = (user, id, fields) => at(() => op(user, { key: K, op: 'set', id, fields }));
  const add = (user, id, date) => at(() => op(user, { key: K, op: 'add', id, date, row: { driver: 'Driver Seven', unit: 'T-30' } }));
  let r;
  r = await set(U.sched1, 'p1', { notes: 'L1' });
  assert('Scheduler level 1: 403', r.statusCode === 403, show(r));
  r = await set(U.schedA, 'p1', { notes: 'S2 today' });
  assert('Scheduler level 2 on a haul dated the office\'s today (UTC is already the next day): lands', r.statusCode === 200, show(r));
  r = await set(U.schedA, 'p3', { notes: 'S2 forward' });
  assert('Scheduler level 2 on a forward-dated haul: lands', r.statusCode === 200, show(r));
  // A haul dated before the office's day is not the Scheduler's to see: it
  // is answered as an id the board never held, with no date in the answer.
  const unknown = await set(U.schedA, 'p-none', { notes: 'S2 nothing' });
  const asUnknown = x => x.statusCode === 409 && x.body && x.body.error === 'Gone' && unknown.statusCode === 409
    && JSON.stringify(x.body) === JSON.stringify(unknown.body) && !JSON.stringify(x.body).includes(PAST);
  r = await set(U.schedA, 'p2', { notes: 'S2 past' });
  assert('Scheduler level 2 on a past-dated haul: refused, answered as an id the board never held (no date)', asUnknown(r), show(r) + ' vs ' + show(unknown));
  r = await set(U.schedA, 'p1', { date: PAST });
  assert('Scheduler level 2 moving a haul back to a past day: 403', r.statusCode === 403, show(r));
  r = await set(U.schedB, 'p2', { date: NEXT });
  assert('Scheduler level 3 moving a past haul forward: refused, as an id never held', asUnknown(r), show(r));
  r = await at(() => op(U.schedA, { key: K, op: 'remove', id: 'p2' }));
  assert('Scheduler level 2 removing a past-dated haul: refused, as an id never held, and it stays', asUnknown(r) && hauls(await blob(K)).p2, show(r));
  r = await at(() => op(U.schedA, { key: K, op: 'set', id: 'p2', fields: { notes: 'x' }, expect: { id: 'p2', driver: 'Someone Else' } }));
  assert('…with a wrong expect: the same (no Conflict, no haul in the answer)', asUnknown(r) && !(r.body && r.body.entry), show(r));
  r = await at(() => op(U.schedA, { key: K, op: 'add', id: 'p2', date: NEXT, row: { driver: 'Driver Seven' } }));
  assert('Scheduler level 2 adding on a forward day with a past haul\'s id: refused without saying it is on the board',
    r.statusCode === 409 && r.body && r.body.error === 'Refused' && !/already in the list|removed/i.test(JSON.stringify(r.body)) && !JSON.stringify(r.body).includes(PAST), show(r));
  r = await at(() => op(U.dispA, { key: K, op: 'add', id: 'p2', date: NEXT, row: { driver: 'Driver Seven' } }));
  assert('…while Truck Tracking level 2 is told it is already in the list', r.statusCode === 409 && JSON.stringify(r.body) === JSON.stringify(BE.ALREADY_THERE), show(r));
  r = await add(U.schedA, 'p4', PAST);
  assert('Scheduler level 2 adding on a past day: 403', r.statusCode === 403, show(r));
  r = await add(U.schedA, 'p5', NEXT);
  assert('Scheduler level 2 adding on a forward day: lands', r.statusCode === 200, show(r));
  r = await set(U.dispA, 'p2', { notes: 'T2 past' });
  assert('Truck Tracking level 2 on a past-dated haul: 403, its date named (the page shows it), and it stays',
    r.statusCode === 403 && /today \(2026-06-15\) or later; this change reaches 2026-06-14/.test(JSON.stringify(r.body)), show(r));
  r = await at(() => op(U.dispA, { key: K, op: 'remove', id: 'p2' }));
  assert('…and removing it: 403, and it stays', r.statusCode === 403 && hauls(await blob(K)).p2, show(r));
  r = await set(U.dispA, 'p1', { notes: 'T2 today' });
  assert('Truck Tracking level 2 on a haul dated the office\'s today: lands', r.statusCode === 200, show(r));
  r = await set(U.dispA, 'p1', { date: PAST });
  assert('…moving it back to a past day: 403', r.statusCode === 403, show(r));
  r = await set(U.dispB, 'p2', { notes: 'T3 past' });
  assert('Truck Tracking level 3 on a past-dated haul: lands (any date, as before)', r.statusCode === 200, show(r));
  r = await set(U.schedA, 'p1', { notes: 'S2 today' });
  r = await set(U.disp1, 'p3', { notes: 'T1' });
  assert('Truck Tracking level 1: 403', r.statusCode === 403, show(r));
  r = await set(U.mixed, 'p3', { notes: 'mixed forward' });
  assert('Truck Tracking level 1 with Scheduler level 2, a forward haul: lands', r.statusCode === 200, show(r));
  r = await set(U.mixed, 'p2', { notes: 'mixed past' });
  assert('and a past haul: refused, as an id never held', asUnknown(r), show(r));
  r = await set(U.sales, 'p3', { notes: 'sales' });
  assert('sales: 403', r.statusCode === 403, show(r));
  r = await set(U.legacy, 'p3', { notes: 'legacy' });
  assert('a legacy login (Scheduler by its division list, no role map): 403 on an op', r.statusCode === 403, show(r));
  r = await set(U.plat, 'p2', { notes: 'platform' });
  assert('a platform admin: lands', r.statusCode === 200, show(r));
  const v = await blob(K);
  const h = hauls(v);
  assert('what landed is stored, and nothing refused is',
    h.p1.row.notes === 'S2 today' && h.p3.row.notes === 'mixed forward' && h.p2.row.notes === 'platform' && h.p2.date === PAST
      && h.p1.date === TODAY && Boolean(h.p5) && !h.p4, JSON.stringify(h));
  // Decision 6 on remove and restore: a Scheduler level 2 removes today's
  // haul; two days on, the haul's day is past, and its restore is refused.
  r = await at(() => op(U.schedA, { key: K, op: 'remove', id: 'p1' }));
  assert('Scheduler level 2 removing a haul dated the office\'s today: lands', r.statusCode === 200 && !hauls(await blob(K)).p1, show(r));
  Date.now = () => Date.parse('2026-06-18T16:00:00Z');
  try { r = await op(U.schedA, { key: K, op: 'restore', id: 'p1' }); } finally { Date.now = realNow; }
  assert('…its restore once the haul\'s day is past: refused, as an id never held, and not put back', asUnknown(r) && !hauls(await blob(K)).p1, show(r));
  r = await at(() => op(U.schedA, { key: K, op: 'restore', id: 'p1' }));
  assert('…the same restore while the day is still the office\'s today: lands', r.statusCode === 200 && hauls(await blob(K)).p1, show(r));
  // The call, by the Scheduler level (the owner's answer of 2026-12-25).
  const legacyCall = await truck(U.legacy, { key: K, base: { [PAST]: [bare(h.p2.row)] }, rows: { [PAST]: [Object.assign(bare(h.p2.row), { notes: 'legacy call' })] } });
  // Refused outright, as the Scheduler page turns it away (auth.js
  // mapOnlyHeld, NEW-5): before, let through to store nothing.
  assert('a login with no role map: its call refused (403), nothing stored, no date in the answer',
    legacyCall.statusCode === 403 && legacyCall.body && legacyCall.body.error === 'Scheduler access required'
      && hauls(await blob(K)).p2.row.notes === 'platform' && !JSON.stringify(legacyCall.body).includes(PAST), show(legacyCall));
  const l1Call = await truck(U.sched1, { key: K, base: {}, rows: { [PAST]: [{ id: 'p6', driver: 'Driver Seven' }] } });
  assert('a Scheduler level 1 call stores nothing: 200, its add\'s id in deleted and notSaved',
    l1Call.statusCode === 200 && !hauls(await blob(K)).p6 && l1Call.body.deleted.includes('p6') && l1Call.body.notSaved.includes('p6'), show(l1Call));
  const noSched = await truck(U.dispA, { key: K, base: {}, rows: {} });
  assert('the call still takes Scheduler access', noSched.statusCode === 403, show(noSched));
}

async function t3() {
  console.log('\nT3  an old tab\'s edit of a haul someone deleted');
  await seed(K, board({ [D1]: [haul('h60'), haul('h61', { driver: 'Driver Two' })] }), '2 hours');
  const a = await new Tab(U.dispA, K).load();
  const b = await new Tab(U.dispB, K).load();
  b.del(D1, 'h60');
  await b.flush();
  a.edit(D1, 'h60', { notes: 'Late edit' });
  const r = await a.flush();
  const v = await blob(K);
  assert('it does not bring the haul back', !hauls(v).h60, haulIds(v));
  assert('the save is answered ok, with the id in `deleted`', r.statusCode === 200 && r.body && Array.isArray(r.body.deleted) && r.body.deleted.includes('h60'),
    show(r));
  const rej = await rejectsOf(K, 'h60');
  assert('the edit is in the reject log, answer deleted', rej.length === 1 && rej[0].answer === 'deleted' && rej[0].username === U.dispA.username
    && rej[0].payload && rej[0].payload.notes === 'Late edit', JSON.stringify(rej));
  const r2 = await a.keepalive();
  assert('the same save again logs nothing new', (await rejectsOf(K, 'h60')).length === 1 && !hauls(await blob(K)).h60, show(r2));
}

async function t3a() {
  console.log('\nT3a an op\'s delete is not lifted by the same login\'s save or call');
  await seed(K, board({ [D1]: [haul('h70'), haul('h71', { driver: 'Driver Two' })] }), '2 hours');
  const tab = await new Tab(U.dispA, K).load();
  let r = await op(U.dispA, { key: K, op: 'remove', id: 'h70' });
  assert('dispatcherA removes a haul by op', r.statusCode === 200, show(r));
  r = await tab.keepalive();
  let v = await blob(K);
  assert('dispatcherA\'s own whole save within 24 hours does not lift it', !hauls(v).h70 && r.body && (r.body.deleted || []).includes('h70'),
    `${show(r)} ${haulIds(v)}`);
  const sched = await new Sched(U.both, FAR).load();
  r = await op(U.both, { key: K, op: 'remove', id: 'h71' });
  assert('a login with both divisions removes a haul by op', r.statusCode === 200, show(r));
  r = await sched.flush(K);                        // its view still holds h71: no change to send
  sched.base = '{}';                               // its Ctrl+Z of a view that held it
  r = await sched.flush(K);
  v = await blob(K);
  assert('its own call carrying it does not lift it either', !hauls(v).h71 && r.body && (r.body.deleted || []).includes('h71'), `${show(r)} ${haulIds(v)}`);
  r = await op(U.dispB, { key: K, op: 'restore', id: 'h70' });
  assert('another login\'s restore: 409', r.statusCode === 409, show(r));
  r = await op(U.dispA, { key: K, op: 'add', id: 'h70', date: D1, row: { driver: 'Driver One' } });
  assert('an add of the id: 409, it was removed', r.statusCode === 409, show(r));
}

async function t3b() {
  console.log('\nT3b an archive entry from before the deploy');
  const hourAgo = new Date(Date.now() - 3600000).toISOString();
  const dayAhead = new Date(Date.now() + 86400000).toISOString();
  await seed(K, board({ [D1]: [haul('h80')] }, {
    deleted: {
      h81: Object.assign(bare(haul('h81')), { _d: D1, removedAt: hourAgo, removedBy: U.dispA.username }),
      h82: Object.assign(bare(haul('h82')), { _d: D1, removedAt: dayAhead, removedBy: U.dispA.username }),
    },
  }), '2 hours');
  const tab = await new Tab(U.dispA, K).load();
  tab.add(D1, haul('h81'));
  tab.add(D2, haul('h82'));
  let r = await tab.keepalive();
  let v = await blob(K);
  assert('a re-add by its own removedBy within 24 hours is set aside', !hauls(v).h81 && (r.body.deleted || []).includes('h81'), `${show(r)} ${haulIds(v)}`);
  assert('an entry dated a day ahead changes nothing: set aside too', !hauls(v).h82 && (r.body.deleted || []).includes('h82'), `${show(r)} ${haulIds(v)}`);
  r = await op(U.dispA, { key: K, op: 'restore', id: 'h81' });
  assert('an op restore of it: refused, with words', r.statusCode === 409 && /before deletes were kept/.test(String(r.body && r.body.detail)), show(r));
  r = await op(U.dispA, { key: K, op: 'add', id: 'h81', date: D1, row: { driver: 'Driver One' } });
  assert('an op add of it: 409', r.statusCode === 409, show(r));
  r = await truck(U.schedA, { key: K, base: {}, rows: { [D1]: [haul('h81')] } });
  v = await blob(K);
  assert('the Scheduler\'s call carrying it: set aside', !hauls(v).h81 && (r.body.deleted || []).includes('h81'), `${show(r)} ${haulIds(v)}`);
  assert('the entries are kept as they were', v.deleted.h81.removedAt === hourAgo && v.deleted.h82.removedAt === dayAhead, JSON.stringify(v.deleted));
}

async function t4() {
  console.log('\nT4  a date move keeps the id and the driver\'s report');
  await seed(K, board({ [D1]: [haul('h90')], [D3]: [haul('h91', { driver: 'Driver Two' })] }), '2 hours');
  await q(`INSERT INTO trucking_driver_reports (assignment_id, company_code, work_date, driver_name, username, tons, loads, notes, submitted_at)
           VALUES ('h90', $1, $2, 'Driver One', 'dq_driver', 100, 5, 'Five loads', clock_timestamp())`, [CO, D1]);
  const reportBefore = await q(`SELECT * FROM trucking_driver_reports WHERE company_code = $1 AND assignment_id = 'h90'`, [CO]);
  const tab = await new Tab(U.dispB, K).load();     // a tab that read before the move
  let r = await op(U.schedA, { key: K, op: 'set', id: 'h90', fields: { date: D2, notes: 'Moved' } });
  assert('a set with a date lands', r.statusCode === 200 && r.body && r.body.date === D2, show(r));
  let v = await blob(K);
  assert('the haul is on the new day, with its id', hauls(v).h90 && hauls(v).h90.date === D2 && hauls(v).h90.row.notes === 'Moved', haulIds(v));
  assert('and not on the old one', !(v.assignments[D1] || []).some(x => x.id === 'h90'), JSON.stringify(v.assignments));
  const reportAfter = await q(`SELECT * FROM trucking_driver_reports WHERE company_code = $1 AND assignment_id = 'h90'`, [CO]);
  assert('the driver\'s report on it is untouched', JSON.stringify(reportAfter) === JSON.stringify(reportBefore), JSON.stringify(reportAfter));
  r = await tab.keepalive();
  v = await blob(K);
  assert('a tab that read before the move does not move it back', hauls(v).h90 && hauls(v).h90.date === D2 && hauls(v).h90.row.notes === 'Moved',
    `${show(r)} ${JSON.stringify(hauls(v).h90)}`);
  // A day that already holds the id (a duplicate left from before).
  await seed(K, board({ [D1]: [haul('h92')], [D2]: [haul('h92', { driver: 'Driver Two' })] }), '1 hour');
  r = await op(U.dispA, { key: K, op: 'set', id: 'h92', fields: { date: D2 } });
  assert('moving onto a day that holds the id: Conflict', r.statusCode === 409, show(r));
}

async function t5() {
  console.log('\nT5  (guard) the readers read the same hauls, stamps present, archive held');
  const day = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const A = day(2), B = day(3), V = '2026-01-05T12:00:00.000000Z';
  const stamped = (id, extra) => Object.assign(haul(id, Object.assign({ driver: 'Driver Nine' }, extra)), { _c: V, _t: V, _l: V });
  await seed(K, board({ [A]: [stamped('r1'), stamped('r2', { driver: 'Driver Two' })], [B]: [stamped('r3', { unit: 'T-40' })] }, {
    deleted: { r9: Object.assign(bare(stamped('r9')), { _d: A, removedAt: new Date().toISOString(), removedBy: U.dispA.username }) },
  }), '1 hour');
  await seed(KL, board({ [B]: [stamped('r4', { unit: 'L-1' })] }), '1 hour');
  await seed('fct_trucking_driver_logins', { map: { dq_driver9: 'Driver Nine' } }, '1 hour');
  const mine = await driverSched.assignmentsFor(sqlTag, CO, 'Driver Nine', A, B);
  const ids = m => Object.keys(m).sort().flatMap(d => m[d].map(x => `${d}:${x.id}:${x.board}`)).join(',');
  assert('the driver\'s phone: both boards, no archive entry', ids(mine) === `${A}:r1:trucking,${B}:r3:trucking,${B}:r4:labor`, ids(mine));
  const sb = await quiet(() => schedBoard.readTruckingBoards(sqlTag, CO, A, []));
  const seen = Object.keys(sb.assignments).sort().flatMap(d => sb.assignments[d].map(x => `${d}:${x.src.id}`)).join(',');
  assert('the Scheduler board: the same hauls, forward', seen === `${A}:r1,${A}:r2,${B}:r3,${B}:r4`, seen);
  const dg = await quiet(() => digests.driverOwnDigest({ sql: sqlTag, companyCode: CO, authz: { username: 'dq_driver9' } }));
  const got = (dg && dg.assignments && (dg.assignments.rows || dg.assignments)) || [];
  const list = (Array.isArray(got) ? got : []).map(x => `${x.date}:${x.unit}`).sort().join(',');
  assert('Mathis\'s own-hauls digest: the same', list === `${A}:T-10,${B}:L-1,${B}:T-40`, JSON.stringify(dg && dg.assignments));
}

// One ordinary page save first, so every haul carries the server's stamps
// (as on a live board once anyone has saved it after the deploy).
async function stampBoard(key) {
  const w = await new Tab(U.dispB, key).load();
  w.edit(D3, 'hz', { notes: 'warm-up' });
  return w.flush();
}
const ageTomb = (key, id, hours) => q(`UPDATE record_tombstones SET deleted_at = deleted_at - ($4 || ' hours')::interval
  WHERE company_code = $1 AND kind = 'dispatch_haul' AND scope = $2 AND record_id = $3`, [CO, key, id, String(hours)]);
const noAb = v => !Object.values(hauls(v)).some(x => Object.prototype.hasOwnProperty.call(x.row, '_ab'));

async function t1c() {
  console.log('\nT1c one login in two places (a second tab, or a phone): its older tab is not an Undo');
  await seed(K, board({ [D1]: [haul('h1'), haul('h2', { driver: 'Driver Two' })], [D3]: [haul('hz', { driver: 'Driver Nine' })] }), '2 hours');
  await stampBoard(K);
  const pc = await new Tab(U.dispA, K).load();           // dispatcher A's office tab, left open
  const phone = await new Tab(U.dispA, K).load();        // the same login on a phone
  phone.del(D1, 'h1');                                   // deletes h1 (archive entry and off the board)
  phone.add(D2, haul('h9', { driver: 'Driver Three' })); // and adds h9
  let r = await phone.flush();
  assert('(the phone\'s delete and add land)', r.statusCode === 200 && !hauls(await blob(K)).h1 && hauls(await blob(K)).h9, show(r));
  pc.edit(D1, 'h2', { notes: 'Gate 2' });
  r = await pc.keepalive();                              // the office tab is hidden: keepalive, no read
  const v = await blob(K);
  assert('T1c the office tab\'s keepalive does not bring back the haul the same login deleted on its phone',
    r.statusCode === 200 && !hauls(v).h1 && (r.body.deleted || []).includes('h1'), `${show(r)} ${haulIds(v)}`);
  assert('T1c …nor drop the haul the same login added on its phone', Boolean(hauls(v).h9), haulIds(v));
  assert('T1c …and its own edit of h2 lands', hauls(v).h2 && hauls(v).h2.row.notes === 'Gate 2', JSON.stringify(hauls(v).h2));
  const t = await tombsOf(K, 'h1');
  assert('T1c the delete\'s tombstone stands, and the archive entry with it', t.length === 1 && isObj(v.deleted.h1), JSON.stringify(t));
  assert('T1c no haul carries who added it (`_ab`), in the board or its GET', noAb(v) && noAb((await get(U.disp1, K)).body.value), JSON.stringify(hauls(v).h9));
  // Its own add then Delete from one tab still sticks (the explicit delete).
  phone.add(D2, haul('h10', { driver: 'Driver Four' }));
  await phone.flush();
  phone.del(D2, 'h10');
  r = await phone.keepalive();
  assert('T1c a tab\'s own add, then its own Delete of it, sticks', r.statusCode === 200 && !hauls(await blob(K)).h10, show(r));
}

async function t1e() {
  console.log('\nT1e a tab\'s own add is no sign it read the board: two saves on its way out, no read between');
  for (const same of [false, true]) {
    const tag = same ? ' (the colleague is the same login, on a phone)' : '';
    const k = same ? 'h15' : 'h5', mine = same ? 'h16' : 'h6';  // ids of their own: a tombstone outlives the seed
    await seed(K, board({ [D1]: [haul('h1'), haul('h2', { driver: 'Driver Two' })], [D3]: [haul('hz', { driver: 'Driver Nine' })] }), '2 hours');
    await stampBoard(K);
    const a = await new Tab(U.dispA, K).load();            // A reads the board
    const b = await new Tab(same ? U.dispA : U.dispB, K).load();
    b.add(D2, haul(k, { driver: 'Driver Five' }));
    let r = await b.flush();                               // a colleague adds a haul after A's read
    assert(`(the colleague's add lands)${tag}`, r.statusCode === 200 && Boolean(hauls(await blob(K))[k]), show(r));
    a.add(D2, haul(mine, { driver: 'Driver Six' }));
    r = await a.keepalive();                               // A hides its tab: its add goes, with no read
    let v = await blob(K);
    assert(`(A's add lands and the colleague's is kept)${tag}`, r.statusCode === 200 && Boolean(hauls(v)[mine]) && Boolean(hauls(v)[k]), `${show(r)} ${haulIds(v)}`);
    a.edit(D1, 'h2', { notes: 'Gate 4' });
    r = await a.keepalive();                               // and hides it again, still with no read
    v = await blob(K);
    assert(`T1e A's second save on its way out keeps the haul added after A's read${tag}`,
      r.statusCode === 200 && Boolean(hauls(v)[k]), `${show(r)} ${haulIds(v)}`);
    assert(`T1e …leaves no tombstone for it, and does not answer it as deleted${tag}`,
      (await tombsOf(K, k)).length === 0 && !((r.body && r.body.deleted) || []).includes(k),
      `${show(r)} ${JSON.stringify((await tombsOf(K, k)).map(x => [x.via, x.deleted_by]))}`);
    assert(`T1e …and A's own add and its edit stand${tag}`,
      Boolean(hauls(v)[mine]) && hauls(v).h2 && hauls(v).h2.row.notes === 'Gate 4', JSON.stringify(hauls(v).h2));
    // A change made to it afterwards still lands (nothing set it aside).
    r = await op(U.dispB, { key: K, op: 'set', id: k, fields: { notes: 'Gate 5' } });
    assert(`T1e …so it can still be changed${tag}`, r.statusCode === 200 && hauls(await blob(K))[k] && hauls(await blob(K))[k].row.notes === 'Gate 5', show(r));
  }
  // A haul that tab edits after its own add went is weighed against the notes
  // since the tab's read, not since its add: a driver a colleague set in
  // between still stands, and the tab's own change is taken.
  await seed(K, board({ [D1]: [haul('h1'), haul('h2', { driver: 'Driver Two' })], [D3]: [haul('hz', { driver: 'Driver Nine' })] }), '2 hours');
  await stampBoard(K);
  const e = await new Tab(U.dispA, K).load();
  let r = await op(U.dispB, { key: K, op: 'set', id: 'h2', fields: { driver: 'Driver Eight' } });
  assert('(a colleague sets h2\'s driver after the tab\'s read)', r.statusCode === 200, show(r));
  e.add(D2, haul('h8', { driver: 'Driver Six' }));
  r = await e.keepalive();                                 // its own add goes, with no read
  e.edit(D1, 'h2', { notes: 'Gate 6' });                   // the editor, with the driver the tab read
  r = await e.keepalive();                                 // and again, still with no read
  let v = await blob(K);
  assert('T1e an edit saved after the tab\'s own add went keeps the driver a colleague set since the tab\'s read',
    r.statusCode === 200 && hauls(v).h2 && hauls(v).h2.row.driver === 'Driver Eight', `${show(r)} ${JSON.stringify(hauls(v).h2)}`);
  assert('T1e …and takes the tab\'s own change to it', hauls(v).h2 && hauls(v).h2.row.notes === 'Gate 6' && Boolean(hauls(v).h8),
    JSON.stringify(hauls(v).h2));
  // (guard) A Delete from such a tab still sticks: the explicit delete.
  await seed(K, board({ [D1]: [haul('h1'), haul('h2', { driver: 'Driver Two' })], [D3]: [haul('hz', { driver: 'Driver Nine' })] }), '2 hours');
  await stampBoard(K);
  const a = await new Tab(U.dispA, K).load();
  a.add(D2, haul('h7', { driver: 'Driver Seven' }));
  r = await a.keepalive();
  a.del(D1, 'h1');
  r = await a.keepalive();
  v = await blob(K);
  assert('T1e (guard) a Delete in that tab\'s second save sticks', r.statusCode === 200 && !hauls(v).h1 && Boolean(hauls(v).h7)
    && (await tombsOf(K, 'h1')).length === 1, `${show(r)} ${haulIds(v)}`);
}

async function t1d() {
  console.log('\nT1d a Delete made after the Scheduler deleted the same haul and put it back (Ctrl+Z)');
  for (const way of ['keepalive', 'flush']) {
    await seed(K, board({ [D1]: [haul('h1'), haul('h2', { driver: 'Driver Two' })], [D3]: [haul('hz', { driver: 'Driver Nine' })] }), '2 hours');
    await stampBoard(K);
    const a = await new Tab(U.dispA, K).load();            // read before
    const s = await new Sched(U.schedA, FAR).load();
    pageCtx.state = { assignments: s.view };
    const snap = page('_undoSnap')();
    const bk = s.booking('h1');
    s.view[bk.date] = s.view[bk.date].filter(x => x !== bk.b);
    await s.flush(K);                                      // the Scheduler deletes h1
    s.view = JSON.parse(snap);
    let r = await s.flush(K);                              // and puts it back (Ctrl+Z)
    assert(`(${way}) h1 is back after the Scheduler's Ctrl+Z`, Boolean(hauls(await blob(K)).h1), show(r));
    await new Promise(res => setTimeout(res, 5));
    a.del(D1, 'h1');                                       // A deletes h1
    r = way === 'keepalive' ? await a.keepalive() : await a.flush();
    const v = await blob(K);
    assert(`T1d (${way}) A's Delete sticks`, r.statusCode === 200 && !hauls(v).h1, `${show(r)} ${haulIds(v)}`);
    assert(`T1d (${way}) the archive entry is A's (who, the haul it had)`, isObj(v.deleted.h1) && v.deleted.h1.removedBy === U.dispA.username,
      JSON.stringify(v.deleted.h1));
  }
  // A dispatcher's Delete of a haul it edited after the Scheduler's delete and Ctrl+Z.
  await seed(K, board({ [D1]: [haul('h1'), haul('h2', { driver: 'Driver Two' })] }), '2 hours');
  const s = await new Sched(U.schedA, FAR).load();
  pageCtx.state = { assignments: s.view };
  const snap = page('_undoSnap')();
  const bk = s.booking('h1');
  s.view[bk.date] = s.view[bk.date].filter(x => x !== bk.b);
  await s.flush(K);
  s.view = JSON.parse(snap);
  await s.flush(K);
  const b = await new Tab(U.dispB, K).load();
  b.edit(D1, 'h1', { driver: 'Driver Three' });
  await b.flush();
  b.del(D1, 'h1');
  const r = await b.flush();
  const v = await blob(K);
  assert('T1d B\'s Delete of the haul it edited archives B\'s delete (who, driver), not the Scheduler\'s first one',
    r.statusCode === 200 && !hauls(v).h1 && v.deleted.h1 && v.deleted.h1.removedBy === U.dispB.username && v.deleted.h1.driver === 'Driver Three',
    JSON.stringify(v.deleted.h1));
}

async function t2d() {
  console.log('\nT2d a hidden tab\'s keepalive and other people\'s changes to hauls it did not touch');
  await seed(K, board({ [D1]: [haul('h1'), haul('h2', { driver: 'Driver Two' }), haul('h3', { driver: 'Driver Three' })], [D3]: [haul('hz', { driver: 'Driver Nine' })] }), '2 hours');
  await stampBoard(K);
  const a = await new Tab(U.dispA, K).load();            // 7:00, then hidden with an edit of h3
  const b = await new Tab(U.dispB, K).load();
  b.edit(D1, 'h1', { driver: 'Driver Six', unit: 'T-55' }); // 7:15 B changes h1's driver and unit
  b.edit(D1, 'h2', {}, D2);                              // and moves h2 to the next day
  let r = await b.flush();
  assert('(B\'s changes save)', r.statusCode === 200 && hauls(await blob(K)).h1.row.driver === 'Driver Six' && hauls(await blob(K)).h2.date === D2, show(r));
  const notes = await q(`SELECT record_id, via, snapshot FROM record_tombstones WHERE company_code = $1 AND kind = 'dispatch_haul_was' AND scope LIKE $2`, [CO, K + '@%']);
  assert('T2d a page\'s whole save leaves a history note of what it changed (fields, and the day)',
    notes.some(n => n.record_id === 'h1' && n.via === 'whole-save' && n.snapshot.before.driver === 'Driver One' && n.snapshot.after.driver === 'Driver Six')
    && notes.some(n => n.record_id === 'h2' && n.snapshot.before._date === D1 && n.snapshot.after._date === D2), JSON.stringify(notes.map(n => [n.record_id, n.snapshot.after])));
  a.edit(D1, 'h3', { notes: 'Gate 3' });
  r = await a.keepalive();                               // 7:20 A's hidden tab saves on its way out
  let v = await blob(K);
  assert('T2d B\'s driver and unit change on h1 stand after A\'s keepalive', hauls(v).h1.row.driver === 'Driver Six' && hauls(v).h1.row.unit === 'T-55',
    JSON.stringify(hauls(v).h1));
  assert('T2d B\'s move of h2 stands', hauls(v).h2.date === D2, JSON.stringify(hauls(v).h2));
  assert('T2d A\'s own edit of h3 lands', hauls(v).h3.row.notes === 'Gate 3', JSON.stringify(hauls(v).h3));
  const rej = await rejectsOf(K, 'h1');
  assert('T2d A\'s stale copy of h1 is in the reject log as stale', rej.some(x => x.answer === 'stale' && x.payload.stale.driver === 'Driver One'), JSON.stringify(rej));
  // A changes h3 again after B changed it: A's earlier save of h3 (no stamps
  // on A's copy) is not A's change this time.
  const b2 = await new Tab(U.dispB, K).load();           // B, reading after A's save
  b2.edit(D1, 'h3', { unit: 'T-77' });
  await b2.flush();
  a.edit(D3, 'hz', { notes: 'other haul' });
  await a.keepalive();
  v = await blob(K);
  assert('T2d a haul A saved earlier and B changed since: B\'s change stands after A\'s next keepalive', hauls(v).h3.row.unit === 'T-77' && hauls(v).h3.row.notes === 'Gate 3',
    JSON.stringify(hauls(v).h3));
  assert('T2d …and A\'s edit of hz lands', hauls(v).hz.row.notes === 'other haul', JSON.stringify(hauls(v).hz));
  // A field A really changes on a haul B changed: taken (A's value is new).
  const b3 = await new Tab(U.dispB, K).load();
  b3.edit(D1, 'h1', { notes: 'B note' });
  await b3.flush();
  a.edit(D1, 'h1', { material: 'Sand' });
  await a.keepalive();
  v = await blob(K);
  assert('T2d A\'s new value on a haul B changed is taken; B\'s other changes stand', hauls(v).h1.row.material === 'Sand'
    && hauls(v).h1.row.notes === 'B note' && hauls(v).h1.row.driver === 'Driver Six', JSON.stringify(hauls(v).h1));

  // A tab whose read is older than the notes kept (48 hours).
  const OLD = new Date(Date.now() - 72 * 3600 * 1000).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
  const st = row => Object.assign(row, { _t: OLD, _l: OLD });
  await seed(K, board({ [D1]: [st(haul('x1')), st(haul('x2', { driver: 'Driver Two' })), st(haul('x3', { driver: 'Driver Three' }))] }), '72 hours');
  const old = await new Tab(U.dispA, K).load();          // read three days ago
  const c = await new Tab(U.dispB, K).load();
  c.edit(D1, 'x1', { unit: 'T-55' });
  await c.flush();                                       // a colleague's change since
  old.edit(D1, 'x1', { notes: 'Monday: gate 3' });       // the old tab edits the same haul
  r = await old.keepalive();
  v = await blob(K);
  assert('T2d a tab read three days ago: its new edit of a haul lands, and the colleague\'s change to that haul stands',
    r.statusCode === 200 && hauls(v).x1.row.notes === 'Monday: gate 3' && hauls(v).x1.row.unit === 'T-55', JSON.stringify(hauls(v).x1));
  c.edit(D1, 'x2', { unit: 'T-66' });
  await c.flush();
  old.edit(D1, 'x1', { notes: 'Tuesday' });
  await old.keepalive();
  v = await blob(K);
  assert('T2d …and a haul it never touched keeps the colleague\'s change', hauls(v).x2.row.unit === 'T-66', JSON.stringify(hauls(v).x2));
  // A rename in place (Manage Lists) keeps the haul's stamps: on a haul
  // nobody changed since the tab's read, the new name is taken.
  const inPlace = (tab, id, f, val) => { for (const d of Object.keys(tab.st.assignments)) for (const x of tab.st.assignments[d]) if (x.id === id) x[f] = val; };
  inPlace(old, 'x3', 'driver', 'Driver Thirty');
  await old.keepalive();
  assert('T2d a rename in place on a haul nobody changed since a three-day-old read is taken', hauls(await blob(K)).x3.row.driver === 'Driver Thirty',
    JSON.stringify(hauls(await blob(K)).x3));
  await seed(K, board({ [D1]: [haul('y1'), haul('y2', { driver: 'Driver Two' })] }), '2 hours');
  await stampBoard(K);
  const fresh = await new Tab(U.dispA, K).load();
  const other = await new Tab(U.dispB, K).load();
  other.edit(D1, 'y1', { notes: 'B note', unit: 'T-90' });
  await other.flush();
  inPlace(fresh, 'y2', 'driver', 'Driver Twenty');
  inPlace(fresh, 'y1', 'driver', 'Driver Ten');
  inPlace(fresh, 'y1', 'unit', 'T-99');
  await fresh.keepalive();
  v = await blob(K);
  assert('T2d a rename in place on a recent read: taken, on a haul changed since too (another field)', hauls(v).y2.row.driver === 'Driver Twenty'
    && hauls(v).y1.row.driver === 'Driver Ten' && hauls(v).y1.row.notes === 'B note', JSON.stringify([hauls(v).y1, hauls(v).y2]));
  assert('T2d …and on the field changed since, the rename\'s new value is taken (a value the field never had: the tab\'s change)', hauls(v).y1.row.unit === 'T-99',
    JSON.stringify(hauls(v).y1));
  // A field a colleague gave a haul that the tab's copy does not carry at all.
  const nf = await new Tab(U.dispB, K).load();
  for (const d of Object.keys(nf.st.assignments)) for (const x of nf.st.assignments[d]) if (x.id === 'y2') x.helper = 'Helper One';
  await nf.flush();
  fresh.edit(D1, 'y1', { notes: 'A again' });
  await fresh.keepalive();
  v = await blob(K);
  assert('T2d (guard) a field a colleague added to a haul since the tab\'s read stands (the copy has no such field)', hauls(v).y2.row.helper === 'Helper One'
    && hauls(v).y1.row.notes === 'A again', JSON.stringify(hauls(v).y2));
}

async function t2e() {
  console.log('\nT2e the Scheduler\'s save: its changes noted, its re-delete archived, its answer from the office\'s day on');
  await seed(K, board({ [D1]: [haul('h1'), haul('h2', { driver: 'Driver Two' })], [D3]: [haul('hz', { driver: 'Driver Nine' })] }), '2 hours');
  await stampBoard(K);
  let disp = await new Tab(U.dispA, K).load();
  let sched = await new Sched(U.schedA, FAR).load();
  sched.booking('h1').b.resource = 'Driver Five';        // the Scheduler changes h1's driver
  let r = await sched.flush(K);
  disp.edit(D1, 'h1', { unit: 'T-20' });                 // a hidden tab read before edits h1's unit
  await disp.keepalive();
  let h = hauls(await blob(K));
  assert('T2e the Scheduler\'s driver change and a hidden tab\'s unit change on the same haul both stand',
    r.statusCode === 200 && h.h1.row.driver === 'Driver Five' && h.h1.row.unit === 'T-20', JSON.stringify(h.h1));
  disp = await new Tab(U.dispA, K).load();
  sched = await new Sched(U.schedA, FAR).load();
  const bk = sched.booking('h2');
  sched.view[bk.date] = sched.view[bk.date].filter(x => x !== bk.b);
  (sched.view[D2] = sched.view[D2] || []).push(bk.b);    // dragged to the next day
  await sched.flush(K);
  disp.edit(D3, 'hz', { notes: 'other haul' });
  await disp.keepalive();
  h = hauls(await blob(K));
  assert('T2e the Scheduler\'s move stands after a hidden tab (read before) saves', h.h2.date === D2, JSON.stringify(h.h2));
  // (Known limit, pinned) the dispatcher's ordinary save of its editor's
  // change to a haul the Scheduler changed since the tab last read it: the
  // old page sends the whole haul as edited, so the Scheduler's driver
  // change is put back. The page step (7D G4) sends what it read.
  disp = await new Tab(U.dispA, K).load();
  sched = await new Sched(U.schedA, FAR).load();
  sched.booking('h1').b.resource = 'Driver Eight';
  await sched.flush(K);
  disp.edit(D1, 'h1', { notes: 'ordinary save' });
  await disp.flush();
  h = hauls(await blob(K));
  assert('(known limit, pinned) an editor change saved the ordinary way puts back the Scheduler\'s change made since the tab\'s read',
    h.h1.row.driver === 'Driver Five' && h.h1.row.notes === 'ordinary save', JSON.stringify(h.h1));

  // A haul the Scheduler deleted and put back, then deleted again by another scheduler.
  await seed(K, board({ [D1]: [haul('h1'), haul('h2', { driver: 'Driver Two' })] }), '2 hours');
  const s = await new Sched(U.schedA, FAR).load();
  pageCtx.state = { assignments: s.view };
  const snap = page('_undoSnap')();
  let b1 = s.booking('h1');
  s.view[b1.date] = s.view[b1.date].filter(x => x !== b1.b);
  await s.flush(K);
  const first = (await blob(K)).deleted.h1;
  s.view = JSON.parse(snap);
  await s.flush(K);
  await new Promise(res => setTimeout(res, 5));
  const s2 = await new Sched(U.schedB, FAR).load();
  s2.booking('h1').b.resource = 'Driver Seven';
  await s2.flush(K);
  b1 = s2.booking('h1');
  s2.view[b1.date] = s2.view[b1.date].filter(x => x !== b1.b);
  await s2.flush(K);
  const e = (await blob(K)).deleted.h1;
  assert('T2e a second delete through the Scheduler archives that delete (who, when, the driver it had), not the first',
    e && e.removedBy === U.schedB.username && e.driver === 'Driver Seven' && first && e.removedAt !== first.removedAt, JSON.stringify(e));

  // The answer: the board's days from the office's day on.
  const today = DE.officeDay();
  const past = '2020-01-06';
  await seed(K, board({ [past]: [haul('hp', { driver: 'Driver Two' })], [D1]: [haul('h1')] }), '2 hours');
  r = await truck(U.schedA, { key: K, base: {}, rows: { [D2]: [{ id: 'hn', driver: 'Driver Seven' }] } });
  assert('T2e the call\'s answer holds the days from the office\'s day on, and no day before',
    r.statusCode === 200 && isObj(r.body.assignments) && !(past in r.body.assignments) && Boolean(hauls({ assignments: r.body.assignments }).hn)
    && Object.keys(r.body.assignments).every(d => d >= today) && hauls(await blob(K)).hp, show(r));
}

async function t6() {
  console.log('\nT6  the 24-hour Undo windows; never Busy; who before shape; an add\'s fields; the sweep');
  await seed(K, board({ [D1]: [haul('w1'), haul('w2', { driver: 'Driver Two' })] }), '2 hours');
  let r = await op(U.dispA, { key: K, op: 'remove', id: 'w1' });
  await ageTomb(K, 'w1', 25);
  r = await op(U.dispA, { key: K, op: 'restore', id: 'w1' });
  assert('T6 an op restore of its own remove 25 hours on: 409, not put back', r.statusCode === 409 && !hauls(await blob(K)).w1, show(r));
  const base = { [D1]: [haul('w2', { driver: 'Driver Two' })] };
  r = await truck(U.schedA, { key: K, base, rows: {} });
  assert('(the Scheduler\'s call removes w2)', r.statusCode === 200 && !hauls(await blob(K)).w2, show(r));
  await ageTomb(K, 'w2', 25);
  r = await truck(U.schedA, { key: K, base: {}, rows: base });
  assert('T6 the call\'s Ctrl+Z 25 hours on: set aside, not put back', !hauls(await blob(K)).w2 && (r.body.deleted || []).includes('w2'), show(r));

  // Six misses: a whole save and the Scheduler's call take the lease and land.
  await seed(K, board({ [D1]: [haul('b1')] }), '2 hours');
  const bump = () => q(`UPDATE app_data SET updated_at = updated_at + interval '1 millisecond' WHERE key = $1`, [S(K)]);
  BE.hooks._retryWait = () => Promise.resolve();
  let misses = 0;
  BE.hooks._beforeWrite = async () => { if (misses < 6) { misses++; await bump(); } };
  try { r = await put(U.dispA, K, { value: board({ [D1]: [haul('b1'), haul('b2')] }) }); } finally { BE.hooks._beforeWrite = null; }
  assert('T6 a whole save that misses six times lands under the lease, never Busy', misses === 6 && r.statusCode === 200 && hauls(await blob(K)).b2, show(r));
  misses = 0;
  BE.hooks._beforeWrite = async () => { if (misses < 6) { misses++; await bump(); } };
  try { r = await truck(U.schedA, { key: K, base: {}, rows: { [D2]: [haul('b3')] } }); } finally { BE.hooks._beforeWrite = null; BE.hooks._retryWait = null; }
  assert('T6 the Scheduler\'s call that misses six times lands, never Busy', misses === 6 && r.statusCode === 200 && hauls(await blob(K)).b3, show(r));
  assert('T6 …and no lease is left', (await q(`SELECT * FROM blob_write_leases WHERE key = $1`, [S(K)])).length === 0);

  // Who before shape; an add's fields.
  r = await truck(U.sched1, { key: K, op: 'set', id: 'b1', fields: { bogus: 1 } });
  assert('T6 a Scheduler level 1 op with a malformed body: 403 (who first), no field named back', r.statusCode === 403 && !/bogus/.test(JSON.stringify(r.body)), show(r));
  r = await op(U.dispA, { key: K, op: 'add', id: 'p9', date: D1, row: { driver: 'Driver One', _c: '2020-01-01T00:00:00.000Z' } });
  assert('T6 an add carrying a stamp: 400', r.statusCode === 400, show(r));
  r = await op(U.dispA, { key: K, op: 'add', id: 'p8', date: D1, row: { driver: 'Driver One', rate: '100' } });
  assert('T6 an add carrying a field the dispatch editor does not write: 400', r.statusCode === 400 && !hauls(await blob(K)).p8, show(r));
  r = await op(U.dispA, { key: K, op: 'add', id: 'p7', date: D1, row: { driver: 'Driver One', unit: 'T-70' } });
  assert('T6 an op add stores no `_ab`', r.statusCode === 200 && noAb(await blob(K)), JSON.stringify(hauls(await blob(K)).p7));
  // A board stored with `_ab` (an earlier build of this change): the next write drops it.
  for (const via of ['op', 'call']) {
    await seed(K, board({ [D1]: [Object.assign(haul('ab1'), { _ab: 'dispatcher.x' }), haul('ab2')] }), '2 hours');
    r = via === 'op' ? await op(U.dispA, { key: K, op: 'set', id: 'ab2', fields: { notes: 'x' } })
      : await truck(U.schedA, { key: K, base: { [D1]: [bare(haul('ab2'))] }, rows: { [D1]: [Object.assign(bare(haul('ab2')), { notes: 'x', _ab: 'dispatcher.y' })] } });
    assert(`T6 a ${via === 'op' ? 'one-at-a-time change' : 'Scheduler save (its row carrying `_ab`)'} drops \`_ab\` from the board`, r.statusCode === 200 && noAb(await blob(K)),
      JSON.stringify(hauls(await blob(K))));
  }

  // The sweep.
  assert('T6 STORES names the dispatch store', BE.STORES.dispatch_haul === 'fct_trucking_schedule, fct_trucking_labor_schedule', JSON.stringify(BE.STORES));
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via) VALUES
    ($1, 'dispatch_haul_was', $2, 'old-note', 'trucking', 'changed', '{}'::jsonb, clock_timestamp() - interval '50 hours', 'x', 'op'),
    ($1, 'dispatch_haul_req', $3, 'old-receipt', 'trucking', 'applied', '{}'::jsonb, clock_timestamp() - interval '3 days', 'x', 'op'),
    ($1, 'dispatch_haul', $3, 'old-tomb', 'trucking', 'deleted', '{}'::jsonb, clock_timestamp() - interval '40 days', 'x', 'op')`,
  [CO, K + '@2026-01-01T00:00:00.000000Z', K]);
  await quiet(() => BE.sweepBlobEntries(sqlTag));
  const left = await q(`SELECT kind FROM record_tombstones WHERE company_code = $1 AND record_id IN ('old-note','old-receipt','old-tomb') ORDER BY kind`, [CO]);
  assert('T6 the sweep clears the store\'s old note and receipt and keeps its tombstone', left.map(x => x.kind).join(',') === 'dispatch_haul', JSON.stringify(left));
}

async function others() {
  console.log('\n…  a rid replayed; a save racing an op; the lease; shapes; PATCH; CORS; a page\'s Mathis rid');
  await seed(K, board({ [D1]: [haul('h100')] }), '2 hours');
  const R = rid();
  const body = { rid: R, key: K, op: 'add', id: 'h101', date: D2, row: { driver: 'Driver Two', unit: 'T-50' } };
  let r = await truck(U.dispA, body);
  const ver = await verOf(K);
  assert('an op add lands, answered with the haul and the version', r.statusCode === 200 && r.body.entry && r.body.entry.unit === 'T-50' && r.body.version === ver,
    show(r));
  r = await truck(U.dispA, body);
  assert('the same rid again: replayed, nothing written', r.statusCode === 200 && r.body.replayed === true && (await verOf(K)) === ver, show(r));
  r = await truck(U.dispA, Object.assign({}, body, { row: { driver: 'Driver Three' } }));
  assert('the rid for another change: 409', r.statusCode === 409, show(r));
  r = await truck(U.dispB, body);
  assert('another login\'s use of the rid: 409', r.statusCode === 409, show(r));

  // A whole save landing between an op's read and its write.
  const tab = await new Tab(U.dispB, K).load();
  tab.edit(D1, 'h100', { unit: 'T-60' });
  r = await racing(() => op(U.dispA, { key: K, op: 'set', id: 'h100', fields: { notes: 'By op' } }), async () => {
    const p = await tab.flush();
    assert('the whole save lands in between', p.statusCode === 200, show(p));
  });
  let v = await blob(K);
  assert('both land', r.statusCode === 200 && hauls(v).h100.row.unit === 'T-60' && hauls(v).h100.row.notes === 'By op', `${show(r)} ${JSON.stringify(hauls(v).h100)}`);

  // An op meeting another holder's lease waits for it, then lands.
  let waited = 0;
  try {
    await q(`INSERT INTO blob_write_leases (key, holder, until) VALUES ($1, 'other#1', clock_timestamp() + interval '5 seconds')
             ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until`, [S(K)]);
    BE.hooks._retryWait = async () => { waited++; await q(`DELETE FROM blob_write_leases WHERE key = $1 AND holder = 'other#1'`, [S(K)]); };
    r = await op(U.dispA, { key: K, op: 'set', id: 'h100', fields: { notes: 'After the lease' } });
  } finally { BE.hooks._retryWait = undefined; }
  v = await blob(K);
  assert('an op meeting the lease waits, then lands', r.statusCode === 200 && waited >= 1 && hauls(v).h100.row.notes === 'After the lease',
    `${show(r)} waited ${waited}`);

  // Shapes no page sends.
  const was = JSON.stringify(await blob(K));
  for (const [label, value] of [['null', null], ['an array', []], ['{ assignments: [] }', { assignments: [] }], ['{ assignments: null }', { assignments: null }]]) {
    r = await put(U.dispA, K, { value });
    assert(`a PUT of ${label}: 400, nothing stored`, r.statusCode === 400 && JSON.stringify(await blob(K)) === was, show(r));
  }
  r = await patch(U.dispA, K, { value: { assignments: {} } });
  assert('a PATCH: refused, nothing stored', r.statusCode === 403 && JSON.stringify(await blob(K)) === was, show(r));
  r = await patch(U.dispA, KL, { value: { assignments: {} } });
  assert('of the labor board too', r.statusCode === 403, show(r));

  const opts = fakeRes();
  await TRUCK({ method: 'OPTIONS', headers: {}, body: {} }, opts);
  assert('the endpoint allows the X-FCT-Page-Rev header', /X-FCT-Page-Rev/i.test(String(opts.headers['access-control-allow-headers'])),
    opts.headers['access-control-allow-headers']);

  // A Mathis card's rid from a page, and from the action layer.
  r = await truck(U.dispA, { rid: 'mathis.' + 'a'.repeat(32), key: K, op: 'remove', id: 'h101' });
  assert('a page\'s Mathis rid: 400', r.statusCode === 400 && hauls(await blob(K)).h101, show(r));
  r = await truck(U.dispA, { rid: 'mathis.' + 'b'.repeat(32), key: K, op: 'remove', id: 'h101' }, { mathis: true });
  const t = await tombsOf(K, 'h101');
  assert('a marked Mathis remove lands with a mathis tombstone', r.statusCode === 200 && t.length === 1 && t[0].via === 'mathis', `${show(r)} ${JSON.stringify(t.map(x => x.via))}`);

  // What an op may write.
  r = await op(U.dispA, { key: K, op: 'set', id: 'h100', fields: { rate: '100' } });
  assert('a field the editor does not write: 400', r.statusCode === 400, show(r));
  r = await op(U.dispA, { key: K, op: 'set', id: 'h100', fields: { _c: 'x' } });
  assert('a stamp: 400', r.statusCode === 400, show(r));
  r = await op(U.dispA, { key: K, op: 'add', id: 'h102', date: D1, row: { unit: 'T-70' } });
  assert('an add with no driver: 400', r.statusCode === 400, show(r));
  r = await op(U.dispA, { key: K, op: 'add', id: 'h102', date: '3/3/2031', row: { driver: 'Driver Two' } });
  assert('an add on a date that is not one: 400', r.statusCode === 400, show(r));
  r = await op(U.dispA, { key: 'fct_trucking', op: 'add', id: 'h102', date: D1, row: { driver: 'Driver Two' } });
  assert('another key: 400', r.statusCode === 400, show(r));
  const cur = hauls(await blob(K)).h100.row;
  r = await op(U.dispA, { key: K, op: 'set', id: 'h100', fields: { notes: 'Stale' }, expect: Object.assign({}, cur, { notes: 'Older' }) });
  assert('a set whose expect is not the haul as stored: Conflict', r.statusCode === 409 && r.body && r.body.entry && r.body.entry.notes === cur.notes,
    show(r));

  // The hidden drivers: the copy's, or the stored ones where it has none.
  await seed(KL, board({ [D1]: [haul('l1')] }, { hidden: ['Driver Two'] }), '1 hour');
  const lt = await new Tab(U.dispA, KL).load();
  lt.st.hidden.add('Driver Three');
  r = await lt.flush();
  assert('a save\'s hidden drivers are stored as it sends them', r.statusCode === 200
    && JSON.stringify((await blob(KL)).hidden) === JSON.stringify(['Driver Three', 'Driver Two']), JSON.stringify((await blob(KL)).hidden));
  r = await put(U.dispA, KL, { value: { version: 1, assignments: { [D1]: [haul('l1')] }, deleted: {} } });
  assert('one that sends none keeps the stored ones', r.statusCode === 200
    && JSON.stringify((await blob(KL)).hidden) === JSON.stringify(['Driver Three', 'Driver Two']), JSON.stringify((await blob(KL)).hidden));
}

// ── Truck hauls by level (the owner's answer of 2026-12-25) ─────────────
// Level 1 changes no haul; level 2 only hauls dated from the office's day
// on; level 3, admin and a platform admin any date. On trucking.html's whole
// saves by the Truck Tracking level, on the crew Scheduler's call by the
// Scheduler level. A whole save or a call is never refused: what is out of
// reach stays as stored and is named in `notSaved`.
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const boardShape = v => JSON.stringify(Object.entries(hauls(v)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, x]) => [id, x.date, bare(x.row)]));
const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const idsIn = (r, f) => (r && r.body && Array.isArray(r.body[f]) ? r.body[f].slice().sort().join(',') : '');
const sideRows = async (key, ids) => {
  const t = await q(`SELECT record_id, kind FROM record_tombstones WHERE company_code = $1 AND kind IN ('dispatch_haul', 'dispatch_haul_was')
    AND (scope = $2 OR scope LIKE $3) AND record_id = ANY($4::text[])`, [CO, key, key + '@%', ids]);
  return t.map(x => `${x.kind}:${x.record_id}`).sort().join(',');
};
// Each part starts from a board seeded fresh, with no tombstones or history
// notes left from the part before (a note of an earlier part would read the
// same change as stale).
const clearSide = () => q(`DELETE FROM record_tombstones WHERE company_code = $1 AND kind IN ('dispatch_haul', 'dispatch_haul_was')`, [CO]);
const lists = (drivers, customers, units, extra = {}) => seed('fct_truck_division_lists', Object.assign({ drivers, customers, units: units.map(name => ({ name, number: '', type: '' })) }, extra), '1 hour');

async function t7() {
  console.log('\nT7  trucking.html\'s whole saves by the Truck Tracking level');
  const T = DE.officeDay(), P = addDays(T, -2), F = addDays(T, 3), F2 = addDays(T, 4);
  const seedBoard = () => clearSide().then(() => seed(K, board({
    [P]: [haul('k1'), haul('k2', { driver: 'Driver Two' })],
    [T]: [haul('k3', { driver: 'Driver Three' })],
    [F]: [haul('k4', { driver: 'Driver Four' }), haul('k5', { driver: 'Driver Five' })],
  }, { hidden: ['Driver Nine'] }), '2 hours'));
  await lists(['Driver One', 'Driver Two', 'Driver Three', 'Driver Four', 'Driver Five', 'Driver Six'], ['Test Job 100'], ['T-10']);

  // Level 1: every change to a haul is left as stored.
  await seedBoard();
  let before = await blob(K);
  let a = await new Tab(U.disp1, K).load();
  a.edit(P, 'k1', { notes: 'L1 past edit' });
  a.edit(F, 'k4', { notes: 'L1 forward edit' });
  a.edit(T, 'k3', {}, F2);                                   // a move
  a.add(F, haul('k6', { driver: 'Driver Six' }));            // an add
  a.del(F, 'k5');                                            // a delete (archive entry and all)
  a.st.deleted.k2 = Object.assign(bare(haul('k2', { driver: 'Driver Two' })), { _d: P, removedAt: new Date().toISOString(), removedBy: U.disp1.username });
  a.st.hidden.add('Driver Eight');
  let r = await a.flush();
  let v = await blob(K);
  assert('T7 level 1: the save is answered 200', r.statusCode === 200 && r.body && r.body.ok === true, show(r));
  assert('T7 level 1: no haul changes (edits, a move, an add and a delete all left as stored)', boardShape(v) === boardShape(before), boardShape(v));
  assert('T7 level 1: every refused change named in notSaved (ids only), the add also in deleted',
    idsIn(r, 'notSaved') === 'k1,k3,k4,k5,k6' && idsIn(r, 'deleted') === 'k6' && !JSON.stringify(r.body).includes(P), show(r));
  assert('T7 level 1: no tombstone, history note or archive entry for any of them',
    await sideRows(K, ['k1', 'k2', 'k3', 'k4', 'k5', 'k6']) === '' && JSON.stringify(v.deleted || {}) === '{}', `${await sideRows(K, ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'])} ${JSON.stringify(v.deleted)}`);
  assert('T7 level 1: the hidden drivers stay as stored', JSON.stringify(v.hidden) === JSON.stringify(['Driver Nine']), JSON.stringify(v.hidden));

  // Level 2: from the office's day on.
  await seedBoard();
  await q(`DELETE FROM trucking_driver_reports WHERE company_code = $1`, [CO]);
  await q(`INSERT INTO trucking_driver_reports (assignment_id, company_code, work_date, driver_name, username, tons, loads, notes, submitted_at)
           VALUES ('k2', $1, $2, 'Driver Two', 'dq_driver', 100, 5, 'Five loads', clock_timestamp())`, [CO, P]);
  a = await new Tab(U.dispA, K).load();
  a.edit(P, 'k1', { notes: 'L2 past edit' });
  a.edit(T, 'k3', { notes: 'L2 today edit' });
  a.edit(F, 'k4', {}, P);                                    // forward -> past
  a.edit(P, 'k1', {}, F2);                                   // past -> forward (the same haul again)
  a.add(F, haul('k6', { driver: 'Driver Six' }));
  a.add(P, haul('k7', { driver: 'Driver Six' }));
  a.del(P, 'k2');
  a.del(F, 'k5');
  a.st.hidden.add('Driver Eight');
  r = await a.flush();
  v = await blob(K);
  const h = hauls(v);
  assert('T7 level 2: answered 200', r.statusCode === 200 && r.body.ok === true, show(r));
  assert('T7 level 2: a past haul\'s edit and its move forward are not stored', h.k1 && h.k1.date === P && h.k1.row.notes === '', JSON.stringify(h.k1));
  assert('T7 level 2: a haul dated the office\'s today is changed', h.k3 && h.k3.row.notes === 'L2 today edit', JSON.stringify(h.k3));
  assert('T7 level 2: a forward haul moved back to a past day stays where it was', h.k4 && h.k4.date === F, JSON.stringify(h.k4));
  assert('T7 level 2: a forward add lands; a past add does not', Boolean(h.k6) && h.k6.date === F && !h.k7, haulIds(v));
  assert('T7 level 2: a forward delete lands, archived and tombstoned', !h.k5 && isObj(v.deleted.k5) && (await tombsOf(K, 'k5')).length === 1,
    `${haulIds(v)} ${JSON.stringify(v.deleted)}`);
  assert('T7 level 2: a past delete leaves the haul, with no archive entry or tombstone', h.k2 && h.k2.date === P && !has(v.deleted, 'k2')
    && (await tombsOf(K, 'k2')).length === 0, `${haulIds(v)} ${JSON.stringify(v.deleted)}`);
  const rep = await q(`SELECT assignment_id FROM trucking_driver_reports WHERE company_code = $1`, [CO]);
  const day = await driverSched.assignmentsFor(sqlTag, CO, 'Driver Two', P, P);
  assert('T7 level 2: the driver\'s report keeps its haul (the phone still lists it)', rep.length === 1 && (day[P] || []).some(x => x.id === 'k2'),
    JSON.stringify([rep, day]));
  assert('T7 level 2: the refused ones named (k1, k2, k4, k7), the past add also in deleted', idsIn(r, 'notSaved') === 'k1,k2,k4,k7'
    && idsIn(r, 'deleted') === 'k7' && !JSON.stringify(r.body).includes(P), show(r));
  assert('T7 level 2: no history note for a refused change', !/dispatch_haul_was:k[1247]\b/.test(await sideRows(K, ['k1', 'k2', 'k4', 'k7'])),
    await sideRows(K, ['k1', 'k2', 'k4', 'k7']));
  assert('T7 level 2: the hidden drivers are taken (level 2 and up, as before)', JSON.stringify(v.hidden) === JSON.stringify(['Driver Eight', 'Driver Nine']), JSON.stringify(v.hidden));

  // A tab's add-then-delete: archived only from the office's day on.
  await seedBoard();
  a = await new Tab(U.dispA, K).load();
  a.add(F, haul('k8', { driver: 'Driver Six' })); a.del(F, 'k8');
  a.add(P, haul('k9', { driver: 'Driver Six' })); a.del(P, 'k9');
  a.st.deleted.k3 = Object.assign(bare(haul('k3')), { _d: T, removedAt: new Date().toISOString(), removedBy: U.dispA.username });
  a.st.assignments = JSON.parse(JSON.stringify(a.st.assignments));
  r = await a.keepalive();
  v = await blob(K);
  assert('T7 level 2: a tab\'s add-then-delete is archived from the office\'s day on, not before it; no entry for a haul still live',
    r.statusCode === 200 && isObj(v.deleted.k8) && !has(v.deleted, 'k9') && !has(v.deleted, 'k3') && hauls(v).k3, `${show(r)} ${JSON.stringify(v.deleted)}`);

  // Level 3 and a platform admin: as before.
  await seedBoard();
  a = await new Tab(U.dispB, K).load();
  a.edit(P, 'k1', { notes: 'L3 past edit' });
  a.del(P, 'k2');
  r = await a.flush();
  v = await blob(K);
  assert('(guard) T7 level 3: a past edit and a past delete land, nothing in notSaved', r.statusCode === 200 && !r.body.notSaved
    && hauls(v).k1.row.notes === 'L3 past edit' && !hauls(v).k2 && isObj(v.deleted.k2), `${show(r)} ${haulIds(v)}`);
  await seedBoard();
  a = await new Tab(U.plat, K).load();
  a.add(P, haul('k7', { driver: 'Driver Six' }));
  r = await a.flush();
  assert('(guard) T7 a platform admin adds on a past day', r.statusCode === 200 && Boolean(hauls(await blob(K)).k7), show(r));
}

async function t8() {
  console.log('\nT8  old pages, no role map, and logins with two levels');
  const T = DE.officeDay(), P = addDays(T, -2), F = addDays(T, 3);
  const seedBoard = () => clearSide().then(() => seed(K, board({ [P]: [haul('m1'), haul('m2', { driver: 'Driver Two' })], [F]: [haul('m3', { driver: 'Driver Three' })] }), '2 hours'));

  // An old trucking.html (956b1778: reads only r.ok, merges on its next save):
  // a refused level 1 delete, then the same page's next save carrying the
  // haul live again with its archive entry.
  await seedBoard();
  const old = await new Tab(U.disp1, K).load();
  old.del(P, 'm2');
  let r = await old.flush();
  assert('T8 an old page\'s level 1 delete: 200, the haul stays', r.statusCode === 200 && hauls(await blob(K)).m2, show(r));
  old.edit(F, 'm3', { notes: 'later edit' });
  r = await old.flush();
  let v = await blob(K);
  assert('T8 (its next save carries the haul back with its archive entry)', hauls({ assignments: old.st.assignments }).m2 && isObj(old.st.deleted.m2),
    JSON.stringify(old.st.deleted));
  assert('T8 …which is not taken: no archive entry, tombstone or note for it, and the haul stays', r.statusCode === 200 && hauls(v).m2
    && !has(v.deleted || {}, 'm2') && await sideRows(K, ['m2']) === '', `${show(r)} ${JSON.stringify(v.deleted)} ${await sideRows(K, ['m2'])}`);
  assert('T8 …and its edit is not stored either (level 1)', hauls(v).m3.row.notes === '', JSON.stringify(hauls(v).m3));

  // An old page at level 2: a past edit not stored, a forward one stored,
  // and its next read (the merge of its next save) shows the stored haul.
  await seedBoard();
  const old2 = await new Tab(U.dispA, K).load();
  old2.edit(P, 'm1', { notes: 'past' });
  old2.edit(F, 'm3', { notes: 'forward' });
  r = await old2.flush();
  v = await blob(K);
  assert('T8 an old page at level 2: 200, the forward edit stored, the past one not', r.statusCode === 200 && hauls(v).m3.row.notes === 'forward'
    && hauls(v).m1.row.notes === '', `${show(r)} ${JSON.stringify(hauls(v))}`);
  r = await old2.flush();
  assert('T8 …its next save is answered 200, and its merge takes the stored haul back', r.statusCode === 200 && hauls(await blob(K)).m1.row.notes === ''
    && hauls({ assignments: old2.st.assignments }).m1.row.notes === '' && hauls({ assignments: old2.st.assignments }).m3.row.notes === 'forward', show(r));

  // A login with no role map, trucking by its division list: by its account role.
  await seedBoard();
  let a = await new Tab(U.legacy1, K).load();
  a.edit(F, 'm3', { notes: 'legacy level 1' });
  a.add(F, haul('m4', { driver: 'Driver Four' }));
  r = await a.flush();
  v = await blob(K);
  assert('T8 no role map, account role level 1: changes no haul (200, notSaved)', r.statusCode === 200 && hauls(v).m3.row.notes === '' && !hauls(v).m4
    && idsIn(r, 'notSaved') === 'm3,m4', `${show(r)} ${haulIds(v)}`);
  a = await new Tab(U.legacyAd, K).load();
  a.edit(P, 'm1', { notes: 'legacy admin' });
  r = await a.flush();
  assert('(guard) T8 no role map, account role admin: any date', r.statusCode === 200 && hauls(await blob(K)).m1.row.notes === 'legacy admin', show(r));

  // Two levels: each page's save by that page's level.
  await seedBoard();
  a = await new Tab(U.mixed, K).load();                      // Truck Tracking 1, Scheduler 2
  a.edit(F, 'm3', { notes: 'mixed whole' });
  r = await a.flush();
  assert('T8 Truck Tracking level 1 with Scheduler level 2: the whole save changes nothing', r.statusCode === 200
    && hauls(await blob(K)).m3.row.notes === '' && idsIn(r, 'notSaved') === 'm3', show(r));
  const s31 = await new Sched(U.t3s1, T).load();             // Truck Tracking 3, Scheduler 1
  s31.booking('m3').b.resource = 'Driver Seven';
  r = await s31.flush(K);
  assert('T8 Truck Tracking level 3 with Scheduler level 1: the call changes nothing', r.statusCode === 200
    && hauls(await blob(K)).m3.row.driver === 'Driver Three' && idsIn(r, 'notSaved') === 'm3', show(r));
  r = await truck(U.t1s3, { key: K, base: { [P]: [bare(haul('m1'))] }, rows: { [P]: [Object.assign(bare(haul('m1')), { notes: 'S3 past call' })] } });
  assert('T8 Truck Tracking level 1 with Scheduler level 3: a past call lands (Scheduler level 3, any date, as before)', r.statusCode === 200
    && hauls(await blob(K)).m1.row.notes === 'S3 past call' && !r.body.notSaved, show(r));
}

async function t9() {
  console.log('\nT9  the crew Scheduler\'s call by the Scheduler level; the board from the office\'s day');
  const T = DE.officeDay(), P = addDays(T, -2), F = addDays(T, 3), F2 = addDays(T, 4);
  await clearSide();
  await seed(K, board({ [P]: [haul('n1')], [T]: [haul('n2', { driver: 'Driver Two' })], [F]: [haul('n3', { driver: 'Driver Three' }), haul('n4', { driver: 'Driver Four' })] }), '2 hours');
  // An old scheduler.html (956b1778): drops what `deleted` names, nothing else.
  const s2 = await new Sched(U.schedA, T).load();
  s2.booking('n2').b.resource = 'Driver Six';                // today: in reach
  const b4 = s2.booking('n4');
  s2.view[b4.date] = s2.view[b4.date].filter(x => x !== b4.b); // a forward take-off
  let r = await s2.flush(K);
  let v = await blob(K);
  assert('T9 Scheduler level 2: a change today and a forward take-off land', r.statusCode === 200 && hauls(v).n2.row.driver === 'Driver Six'
    && !hauls(v).n4 && !r.body.notSaved, show(r));
  // A call naming a haul stored on a past day (the page's day was behind the office's).
  r = await truck(U.schedA, { key: K, base: { [P]: [bare(haul('n1'))] }, rows: { [F2]: [bare(haul('n1'))] } });
  v = await blob(K);
  assert('T9 Scheduler level 2: a haul stored on a past day is not moved; its id in notSaved, no past date anywhere in the answer',
    r.statusCode === 200 && hauls(v).n1.date === P && idsIn(r, 'notSaved') === 'n1' && !JSON.stringify(r.body).includes(P), show(r));
  r = await truck(U.schedA, { key: K, base: {}, rows: { [P]: [{ id: 'n5', driver: 'Driver Five' }] } });
  assert('T9 Scheduler level 2: an add on a past day is not stored, its id in deleted and notSaved', r.statusCode === 200 && !hauls(await blob(K)).n5
    && idsIn(r, 'deleted') === 'n5' && idsIn(r, 'notSaved') === 'n5', show(r));
  r = await truck(U.schedA, { key: K, base: { [F]: [bare(haul('n3', { driver: 'Driver Three' }))] }, rows: { [P]: [bare(haul('n3', { driver: 'Driver Three' }))] } });
  assert('T9 Scheduler level 2: a forward haul moved to a past day stays', r.statusCode === 200 && hauls(await blob(K)).n3.date === F && idsIn(r, 'notSaved') === 'n3', show(r));
  r = await truck(U.schedB, { key: K, base: { [F]: [bare(haul('n3', { driver: 'Driver Three' }))] }, rows: { [F2]: [bare(haul('n3', { driver: 'Driver Three' }))] } });
  assert('(guard) T9 Scheduler level 3: a move lands, as before', r.statusCode === 200 && hauls(await blob(K)).n3.date === F2 && !r.body.notSaved, show(r));
  r = await truck(U.schedAd, { key: K, base: {}, rows: { [P]: [{ id: 'n6', driver: 'Driver Six' }] } });
  assert('(guard) T9 Scheduler admin: an add on any date lands, as before', r.statusCode === 200 && Boolean(hauls(await blob(K)).n6), show(r));

  // The board the Scheduler reads: never a day before the office's day less one.
  const asked = addDays(T, -30);
  const g = await run(schedBoard, { method: 'GET', query: { today: asked }, body: {}, headers: headersOf(U.schedA) });
  const days = Object.keys((g.body && g.body.truckingAssignments) || {});
  assert('T9 the board asked for "today" a month back serves no trucking day before the day before the office\'s',
    g.statusCode === 200 && days.length > 0 && days.every(d => d >= addDays(T, -1)) && !days.includes(P), `${g.statusCode} ${JSON.stringify(days)}`);
}

async function t10() {
  console.log('\nT10 a Manage Lists merge or unit rename lands at every level, after the lists save');
  const T = DE.officeDay(), P = addDays(T, -2), F = addDays(T, 3);
  const seedBoards = async () => {
    await clearSide();
    await seed(K, board({ [P]: [haul('r1', { driver: 'Drvier One' })], [F]: [haul('r2', { driver: 'Drvier One' }), haul('r3', { driver: 'Driver Two', unit: 'T-10' })] }), '2 hours');
    await seed(KL, board({ [P]: [haul('r4', { driver: 'Drvier One', unit: 'T-10' })] }), '2 hours');
  };
  const rename = (t, field, from, to) => {
    for (const d of Object.keys(t.st.assignments)) for (const x of t.st.assignments[d]) if (x[field] === from) x[field] = to;
  };
  // A merge of the misspelt "Drvier One" into "Driver One", as a 956b1778
  // trucking.html sends it: the lists first (the old name noted as removed),
  // then each board.
  await seedBoards();
  await lists(['Driver One', 'Driver Two'], ['Test Job 100'], ['T-10'], { removed: { drivers: ['Drvier One'] } });
  for (const key of [K, KL]) {
    const t = await new Tab(U.disp1, key).load();
    rename(t, 'driver', 'Drvier One', 'Driver One');
    const r = await t.flush();
    assert(`T10 level 1 merge (an old page's), ${key === K ? 'haul' : 'labor'} board: answered 200, nothing in notSaved`, r.statusCode === 200 && !r.body.notSaved, show(r));
  }
  let v = await blob(K), vl = await blob(KL);
  assert('T10 level 1 merge: every haul renamed, past and forward, on both boards', hauls(v).r1.row.driver === 'Driver One' && hauls(v).r2.row.driver === 'Driver One'
    && hauls(vl).r4.row.driver === 'Driver One', JSON.stringify([hauls(v), hauls(vl)]));
  const mine = await driverSched.assignmentsFor(sqlTag, CO, 'Driver One', P, F);
  const got = Object.keys(mine).sort().flatMap(d => mine[d].map(x => x.id)).sort().join(',');
  assert('T10 …and the driver\'s phone under the new name lists them all', got === 'r1,r2,r4', got);

  // The same merge as this build's page sends it: the lists note it as renamed.
  await seedBoards();
  await lists(['Driver One', 'Driver Two'], ['Test Job 100'], ['T-10'], { renamed: { drivers: { 'Drvier One': 'Driver One' } } });
  {
    const t = await new Tab(U.disp1, K).load();
    rename(t, 'driver', 'Drvier One', 'Driver One');
    const r = await t.flush();
    assert('T10 level 1 merge (this page\'s, noted as renamed): lands on the past haul too', r.statusCode === 200 && !r.body.notSaved
      && hauls(await blob(K)).r1.row.driver === 'Driver One', show(r));
  }

  // A unit rename at level 1 (noted as renamed; the old name is not "removed").
  await lists(['Driver One', 'Driver Two'], ['Test Job 100'], ['T-11'], { renamed: { units: { 'T-10': 'T-11' } } });
  for (const key of [K, KL]) {
    const t = await new Tab(U.disp1, key).load();
    rename(t, 'unit', 'T-10', 'T-11');
    await t.flush();
  }
  v = await blob(K); vl = await blob(KL);
  assert('T10 level 1 unit rename: every haul naming the unit renamed, on both boards', hauls(v).r1.row.unit === 'T-11' && hauls(v).r3.row.unit === 'T-11'
    && hauls(vl).r4.row.unit === 'T-11', JSON.stringify([hauls(v), hauls(vl)]));

  // A level 2 rename reaching a past haul.
  await seedBoards();
  await lists(['Driver One', 'Driver Two'], ['Test Job 100'], ['T-10'], { removed: { drivers: ['Drvier One'] } });
  let t = await new Tab(U.dispA, K).load();
  rename(t, 'driver', 'Drvier One', 'Driver One');
  let r = await t.flush();
  assert('T10 level 2 merge reaching a past haul: lands', r.statusCode === 200 && hauls(await blob(K)).r1.row.driver === 'Driver One' && !r.body.notSaved, show(r));

  // Refused: not a rename the lists record.
  await seedBoards();
  await lists(['Driver One', 'Drvier One', 'Driver Two'], ['Test Job 100'], ['T-10']);
  t = await new Tab(U.disp1, K).load();
  t.st.assignments[P][0].driver = 'Driver Two';              // one haul, to a listed name, the old one still listed
  r = await t.flush();
  assert('T10 refused: a level 1 change of one haul\'s driver while the old name is still on the list', r.statusCode === 200
    && hauls(await blob(K)).r1.row.driver === 'Drvier One' && idsIn(r, 'notSaved') === 'r1', show(r));
  await lists(['Driver One', 'Driver Two'], ['Test Job 100'], ['T-10'], { removed: { drivers: ['Drvier One'] } });
  t = await new Tab(U.disp1, K).load();
  t.st.assignments[P][0].driver = 'Driver One';              // r2 still names the old one
  r = await t.flush();
  assert('T10 refused: a rename whose copy leaves another haul on the old name', r.statusCode === 200
    && hauls(await blob(K)).r1.row.driver === 'Drvier One' && idsIn(r, 'notSaved') === 'r1', show(r));
  t = await new Tab(U.disp1, K).load();
  t.st.assignments[P][0].driver = 'Driver One';
  t.st.assignments[F] = t.st.assignments[F].filter(x => x.id !== 'r2');   // r2 left out of the copy, not renamed
  r = await t.flush();
  v = await blob(K);
  assert('T10 refused: one haul of a removed name renamed, the board\'s other haul on it left out of the copy', r.statusCode === 200
    && hauls(v).r1.row.driver === 'Drvier One' && hauls(v).r2 && hauls(v).r2.row.driver === 'Drvier One' && idsIn(r, 'notSaved') === 'r1,r2', `${show(r)} ${JSON.stringify(hauls(v))}`);
  t = await new Tab(U.disp1, K).load();
  rename(t, 'driver', 'Drvier One', 'Driver One');
  t.st.assignments[P][0].notes = 'and a note';
  r = await t.flush();
  v = await blob(K);
  assert('T10 refused: a name change with a notes change on a past haul (the other haul, renamed only, lands)', r.statusCode === 200
    && hauls(v).r1.row.driver === 'Drvier One' && hauls(v).r1.row.notes === '' && hauls(v).r2.row.driver === 'Driver One' && idsIn(r, 'notSaved') === 'r1',
    `${show(r)} ${JSON.stringify(hauls(v))}`);
  // The old name still on the list, even with a record of it renamed (a
  // name put back): every haul renamed is no merge.
  await seedBoards();
  await lists(['Driver One', 'Drvier One', 'Driver Two'], ['Test Job 100'], ['T-10'],
    { renamed: { drivers: { 'Drvier One': 'Driver One' } }, removed: { drivers: ['Drvier One'] } });
  t = await new Tab(U.disp1, K).load();
  rename(t, 'driver', 'Drvier One', 'Driver One');
  r = await t.flush();
  assert('T10 refused: every haul of a name renamed while that name is still on the list', r.statusCode === 200
    && hauls(await blob(K)).r1.row.driver === 'Drvier One' && /r1/.test(idsIn(r, 'notSaved')), show(r));
  // The lists say the old name went into another: only that one is taken.
  await seedBoards();
  await lists(['Driver One', 'Driver Two'], ['Test Job 100'], ['T-10'], { renamed: { drivers: { 'Drvier One': 'Driver One' } } });
  t = await new Tab(U.disp1, K).load();
  rename(t, 'driver', 'Drvier One', 'Driver Two');
  r = await t.flush();
  assert('T10 refused: the lists say "Drvier One" went into "Driver One"; a save putting it on "Driver Two" leaves the past haul', r.statusCode === 200
    && hauls(await blob(K)).r1.row.driver === 'Drvier One' && /r1/.test(idsIn(r, 'notSaved')), show(r));

  // Names that were never on the list: a crew Scheduler roster name, a job's
  // label as the customer, a unit typed in. Each haul names the old value
  // alone, and the new value is listed: still no list rename.
  await clearSide();
  await seed(K, board({ [P]: [haul('x1', { driver: 'Casual Driver', customer: 'One Off Job', unit: 'Hired 7' })], [F]: [haul('x2', { driver: 'Driver One' })] }), '2 hours');
  await lists(['Driver One', 'Driver Two'], ['Test Job 100'], ['T-10']);
  for (const [who, lv] of [[U.disp1, 1], [U.dispA, 2]]) {
    for (const [field, to] of [['driver', 'Driver Two'], ['customer', 'Test Job 100'], ['unit', 'T-10']]) {
      t = await new Tab(who, K).load();
      t.st.assignments[P][0][field] = to;
      r = await t.flush();
      const h = hauls(await blob(K)).x1.row;
      assert(`T10 refused: level ${lv}, a past haul's ${field} never on the list ("${field === 'driver' ? 'Casual Driver' : field === 'customer' ? 'One Off Job' : 'Hired 7'}") put on a listed one`,
        r.statusCode === 200 && h.driver === 'Casual Driver' && h.customer === 'One Off Job' && h.unit === 'Hired 7' && idsIn(r, 'notSaved') === 'x1', `${show(r)} ${JSON.stringify(h)}`);
    }
  }
}

// ── T11: the crew Scheduler's call takes off no haul outside its reach ─────
async function t11() {
  console.log('\nT11 the crew Scheduler\'s call: a take-off outside the level\'s reach is not stored');
  const T = DE.officeDay(), P = addDays(T, -2), F = addDays(T, 3);
  await clearSide();
  await seed(K, board({ [P]: [haul('c1', { driver: 'Driver One' })], [F]: [haul('c2', { driver: 'Driver Two' })] }), '2 hours');
  const tombsBefore = (await q('SELECT count(*)::int AS n FROM record_tombstones WHERE company_code = $1', [CO]))[0].n;
  let r = await truck(U.sched1, { key: K, base: { [F]: [bare(haul('c2', { driver: 'Driver Two' }))] }, rows: {} });
  let v = await blob(K);
  assert('T11 Scheduler level 1: a forward haul taken off stays; its id in notSaved', r.statusCode === 200 && Boolean(hauls(v).c2)
    && idsIn(r, 'notSaved') === 'c2' && !(v.deleted && v.deleted.c2), show(r));
  r = await truck(U.schedA, { key: K, base: { [P]: [bare(haul('c1', { driver: 'Driver One' }))] }, rows: {} });
  v = await blob(K);
  assert('T11 Scheduler level 2: a past haul taken off stays, not archived; its id in notSaved', r.statusCode === 200 && Boolean(hauls(v).c1)
    && idsIn(r, 'notSaved') === 'c1' && !(v.deleted && v.deleted.c1), show(r));
  const tombsAfter = (await q('SELECT count(*)::int AS n FROM record_tombstones WHERE company_code = $1', [CO]))[0].n;
  assert('T11 …and no tombstone written for either', tombsAfter === tombsBefore, `${tombsBefore} -> ${tombsAfter}`);
  r = await truck(U.schedA, { key: K, base: { [F]: [bare(haul('c2', { driver: 'Driver Two' }))] }, rows: {} });
  assert('(guard) T11 Scheduler level 2: a forward take-off lands', r.statusCode === 200 && !hauls(await blob(K)).c2 && !r.body.notSaved, show(r));
}

(async () => {
  try {
    await setup();
    for (const t of [t1, t1b, t1a, t1c, t1e, t1d, t2, t2c, t2a, t2b, t2d, t2e, t3, t3a, t3b, t4, t5, t6, others, t7, t8, t9, t10, t11]) {
      try { await t(); }
      catch (err) { failed++; Object.assign(console, CONSOLE); console.error(`  ✗ ${t.name} threw: ${err.stack}`); }
      finally { before = null; }
    }
  } finally {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
