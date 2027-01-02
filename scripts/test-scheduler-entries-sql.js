#!/usr/bin/env node
'use strict';
/**
 * The crew Scheduler's bookings, site times, notes and crews one at a time,
 * and the page's whole saves of them merged by id (api/lib/scheduler-entries.js,
 * routed from api/data/[key].js; the board's gone lists in
 * api/scheduler/board.js), against a real Postgres through the real handlers,
 * with real logins (users rows and signed tokens). Everything here is
 * invented: one test company (TESTCO), made-up people, machines, jobs and
 * days off, round numbers.
 *
 *   T1  (P36) two schedulers save a crew each from the page: both kept; a
 *       crew added and deleted in one tab stays deleted
 *   T2  (P31) a hidden tab's keepalive save keeps the bookings another
 *       scheduler made since it read
 *   T3  (P33, P40) a booking removed one at a time is not put back by an old
 *       tab's merged save, nor by a replay of the page's cache; the answer
 *       names it in `deleted`
 *   T3a (S-F10) the page's Ctrl+Z puts its own delete back; another login's
 *       old copy does not
 *   T3b the board's goneTimes and goneCrews; a save replaying them is not
 *       taken; a save that blanks a time leaves a note under sched_booking_was
 *   T4  the booking rules, with the page's words; 503 on an unread roster or
 *       time off; a note line read back by the page's getJobNote
 *   T4a a person removed with the machine paired to them, and put back
 *   T6  (guard) buildBoard, the Mathis dataset and digest read the same with
 *       stamps present; the board GET fails soft on its tombstone read
 *   T7  (the known limit, pinned) a tab whose copy holds nothing else does
 *       not delete another person's booking
 *   and: who may do what; a rid answered again; a whole save past six
 *   misses lands under the lease; an op waits for a lease; a whole save
 *   racing an op lands both; a page's "mathis." rid; PATCH refused; the
 *   wipe guard unchanged.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a test db> node scripts/test-scheduler-entries-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const { Pool, Client, types } = require('pg');
// A DATE as the serverless driver hands it to the handlers: 'YYYY-MM-DD'.
types.setTypeParser(1082, v => v);

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'scheduler-entries-test-secret';
process.env.DATABASE_URL = URL;
const jwt = require('jsonwebtoken');

const CO = 'TESTCO';
const S = key => `${CO}:${key}`;
const AK = 'fct_scheduler_assignments';
const CK = 'fct_scheduler_crews';
const pool = new Pool({ connectionString: URL, max: 10, options: '-c TimeZone=America/New_York' });
// A colleague's write, between a request's read and its write.
const other = new Client({ connectionString: URL });

// The driver the handlers get. `before` (when set) sees each statement first:
// it may throw (a failed read), or stand in for it ({ rows }).
let before = null;
const statements = [];
const sqlTag = async (strings, ...values) => {
  let text;
  if (typeof strings === 'string') { text = strings; values = values[0] || []; }
  else text = strings.reduce((q, s, i) => q + s + (i < values.length ? '$' + (i + 1) : ''), '');
  statements.push({ text, values });
  if (before) {
    const r = await before(text, values);
    if (r) return r.rows;
  }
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
const E = require(path.join(ROOT, 'api/lib/blob-entries.js'));
const SE = opt('api/lib/scheduler-entries.js');
const H = require(path.join(ROOT, 'api/data/[key].js'));
const BOARD = require(path.join(ROOT, 'api/scheduler/board.js'));
const PLANNING = require(path.join(ROOT, 'api/lib/mathis-data/planning.js'));
const DIGESTS = require(path.join(ROOT, 'api/lib/mathis-digests.js'));
const { todayIn } = require(path.join(ROOT, 'api/lib/equipment-metrics.js'));
const { requireFn } = require(path.join(ROOT, 'scripts/lib/fn-source.js'));
const PAGE = fs.readFileSync(path.join(ROOT, 'scheduler.html'), 'utf8');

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
  try { return await fn(); } finally {
    if (--quietDepth === 0) Object.assign(console, CONSOLE);
  }
};
const canon = v => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const STAMPS = ['_c', '_t', '_l', '_r', '_a', '_ab'];
const bare = e => { const o = Object.assign({}, e); for (const k of STAMPS) delete o[k]; return o; };
const clone = v => JSON.parse(JSON.stringify(v));

// ── Calls ────────────────────────────────────────────────────────────────
function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
const MATHIS_CALL = Symbol.for('fct.mathis-call');
async function call(handler, method, query, { user, body, mathis } = {}) {
  const res = fakeRes();
  const headers = {};
  if (user) headers.authorization = 'Bearer ' + user.token;
  try {
    const req = { method, query, body: body === undefined ? {} : body, headers };
    if (mathis) req[MATHIS_CALL] = true;
    await quiet(() => handler(req, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message, stack: err.stack };
  }
  return res;
}
const post = (user, key, body, opts = {}) => call(H, 'POST', { key }, { user, body, mathis: opts.mathis });
const put = (user, key, value) => call(H, 'PUT', { key }, { user, body: { value } });
// A page of build 1: the value with the version it read (the updated_at of its last GET).
const putRead = (user, key, value, read) => call(H, 'PUT', { key }, { user, body: { value, read } });
const patch = (user, key, fields) => call(H, 'PATCH', { key }, { user, body: { fields } });
const get = (user, key) => call(H, 'GET', { key }, { user });
const boardGet = (user, today) => call(BOARD, 'GET', { today }, { user });
let ridN = 0;
const newRid = () => `tse${process.pid}.${++ridN}`;

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  L1: { roles: { scheduler: 'level1' } },
  A: { roles: { scheduler: 'level2' } },       // schedulerA
  B: { roles: { scheduler: 'level2' } },       // schedulerB
  L3: { roles: { scheduler: 'level3' } },
  ADMIN: { roles: { scheduler: 'admin' } },
  SALES: { roles: { scheduler: 'sales', turf: 'level2' } },
  TURF_ADMIN: { roles: { turf: 'admin' }, role: 'admin' },
  // An old account: no role map, its own division list holds the Scheduler.
  LEGACY: { roles: null, role: 'admin', divisions: ['turf', 'scheduler'] },
  PLAT: { roles: {}, platform: true },
  FIELD: { roles: { timesheet: 'level1' } },
};
const U = {};
const OFFICE_TODAY = todayIn('America/New_York', new Date());
const addDays = (ds, n) => { const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const D = n => addDays(OFFICE_TODAY, 10 + n);   // days well after the office's today
const monD = ds => new Date(ds + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

// Invented crew, machines and jobs.
const CREW = ['Pat Example', 'Lee Sample', 'Kim Placeholder', 'Ray Testman', 'Dee Offlist', 'Max Vacation', 'Jo Pending', 'Sam Partday', 'Zed Unpaid'];
const JOB1 = { division: 'turf', jobId: 'tj100', jobName: 'Test Job 100' };
const JOB2 = { division: 'turf', jobId: 'tj200', jobName: 'Test Job 200' };
const JOB3 = { division: 'paving', jobId: 'pj300', jobName: 'Test Job 300' };
const bk = (id, resource, job, costCode = '', extra = {}) => Object.assign({ id, resource, kind: 'emp' }, job, { costCode, half: false }, extra);
const mc = (id, machine, op, job, costCode = '', extra = {}) => Object.assign({ id, resource: machine, kind: 'equip', op }, job, { costCode, half: false }, extra);

async function teardown() {
  try { await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [CO + ':%']); } catch { /* not in this schema */ }
  for (const t of ['record_tombstones', 'record_tombstone_rejects', 'timesheet_entries', 'employees', 'mathis_action_items', 'mathis_actions']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* not in this schema */ }
  }
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Scheduler Entries Test', $2)`, [CO, ['turf', 'scheduler']]);
  for (const [name, p] of Object.entries(PEOPLE)) {
    const username = ('se_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles, divisions)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb, $6) RETURNING id`,
      [username, CO, p.role || 'level1', Boolean(p.platform), p.roles === null ? null : JSON.stringify(p.roles), p.divisions || null]);
    const token = jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, token, username };
  }
  const ids = {};
  for (const [i, name] of CREW.entries()) {
    const [row] = await q(`INSERT INTO employees (company_code, name, sort_order) VALUES ($1, $2, $3) RETURNING id`, [CO, name, i]);
    ids[name] = row.id;
  }
  // Dee Offlist is kept off the Scheduler (Manage System → Scheduler).
  await q(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)`, [S('fct_off_scheduler'), JSON.stringify({ people: { 'dee offlist': { at: '2026-01-01', by: 'se_admin' } } })]);
  // The field login is Pat Example (Manage Users → Login names).
  await q(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)`, [S('fct_login_links'), JSON.stringify({ links: { se_field: { person: 'Pat Example' } } })]);
  const off = (employee, date, status, type, hours) => q(
    `INSERT INTO timesheet_entries (company_code, user_id, username, employee_id, entry_type, work_date, status, time_off_type, time_off_hours)
     VALUES ($1, $2, 'se_field', $3, 'time_off', $4::date, $5, $6, $7)`,
    [CO, U.FIELD.id, employee ? ids[employee] : null, date, status, type, hours]);
  await off('Max Vacation', D(1), 'approved', 'vacation', null);    // a whole day, approved
  await off('Jo Pending', D(1), 'submitted', 'vacation', null);     // a request nobody has answered
  await off('Sam Partday', D(1), 'approved', 'sick', 4);            // half the day
  await off('Zed Unpaid', D(1), 'approved', 'vacation', 0);         // an unpaid whole day
  await off(null, D(2), 'approved', 'vacation', null);              // filed under the login: Pat Example's
}

// ── Records ──────────────────────────────────────────────────────────────
const blob = async key => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].value : undefined; };
const VERSION_TEXT = `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const ver = async key => { const r = await q(`SELECT ${VERSION_TEXT} AS v FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].v : null; };
const seed = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - interval '1 minute')
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value)]);
const dropKey = key => q(`DELETE FROM app_data WHERE key = $1`, [S(key)]);
const tombOf = async (kind, scope, id) => (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = $2 AND scope = $3 AND record_id = $4`,
  [CO, kind, scope, id]))[0];
const notesOf = (kind, key) => q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = $2 AND left(scope, char_length($3)) = $3
  ORDER BY deleted_at, record_id`, [CO, `${kind}_was`, `${key}@`]);
const bookings = v => {
  const out = [];
  const map = v && v.assignments && typeof v.assignments === 'object' ? v.assignments : {};
  for (const d of Object.keys(map)) for (const b of map[d] || []) out.push(Object.assign({ _d: d }, b));
  return out;
};
// What a tab reads (GET), or an empty list where nothing is stored yet.
const readVal = async (user, key) => {
  const r = await get(user, key);
  const v = r.body && r.body.value;
  return v && typeof v === 'object' ? v : key === CK ? { version: 1, crews: [] } : { version: 1, assignments: {}, siteTimes: {} };
};
const bookingIds = v => bookings(v).map(b => b.id).sort();
const byId = (v, id) => bookings(v).find(b => b.id === id);
const crewIds = v => (v && Array.isArray(v.crews) ? v.crews.map(c => c.id).sort() : []);
// What a tab reads, with the version it read at.
const readAt = async (user, key) => {
  const r = await get(user, key);
  const v = r.body && r.body.value;
  return { value: v && typeof v === 'object' ? v : key === CK ? { version: 1, crews: [] } : { version: 1, assignments: {}, siteTimes: {} }, read: r.body && r.body.updated_at };
};
const fresh = async () => { await dropKey(AK); await dropKey(CK); await q(`DELETE FROM record_tombstones WHERE company_code = $1`, [CO]); };
const isWrite = t => /WITH s AS \(/.test(t) && /blob_write_leases/.test(t) && /INSERT INTO app_data/.test(t);
const writes = () => statements.filter(s => isWrite(s.text)).length;

// The page's own functions, lifted from scheduler.html.
function pageFns(names, sandbox = {}) {
  const ctx = vm.createContext(Object.assign({ JSON, console }, sandbox));
  vm.runInContext(names.map(n => requireFn(PAGE, n, 'scheduler.html')).join('\n'), ctx);
  return ctx;
}

async function group(name, fn) {
  console.log(`\n[${name}]`);
  try { await fn(); } catch (err) { assert(`${name}: ran through`, false, err && err.stack); }
  finally { before = null; E.hooks._beforeWrite = null; E.hooks._retryWait = null; }
}

// ── T1: crews from two tabs ──────────────────────────────────────────────
async function testCrews() {
  await fresh();
  const north = { id: 'crA1', name: 'Test Crew North', members: [{ name: 'Pat Example', kind: 'emp' }, { name: 'Lee Sample', kind: 'emp' }] };
  const south = { id: 'crB1', name: 'Test Crew South', members: [{ name: 'Kim Placeholder', kind: 'emp' }] };
  // Both tabs read an empty crews list; A saves North, then B (read before) saves South.
  const bRead = (await get(U.B, CK)).body;
  const ra = await put(U.A, CK, { version: 1, crews: [north] });
  const bCopy = { version: 1, crews: ((bRead && bRead.value && bRead.value.crews) || []).concat([south]) };
  let r = await put(U.B, CK, bCopy);
  let v = await blob(CK);
  const n = (v && v.crews || []).find(c => c.id === 'crA1');
  assert('T1 schedulerA saves Test Crew North from the page ({ok:true}); schedulerB\'s tab, read before, saves Test Crew South: both are stored (before: North is gone)',
    ra.statusCode === 200 && same(ra.body, { ok: true }) && r.statusCode === 200 && same(crewIds(v), ['crA1', 'crB1']), show(ra) + ' ' + show(r) + ' ' + JSON.stringify(v));
  assert('T1 North carries _a and _ab schedulerA', !!n && typeof n._a === 'string' && n._ab === U.A.username, JSON.stringify(n));

  // A's tab reads, adds a crew, saves; deletes it, saves (the page keeps its own list).
  const aState = (await readVal(U.A, CK)).crews;
  const east = { id: 'crA2', name: 'Test Crew East', members: [{ name: 'Ray Testman', kind: 'emp' }] };
  r = await put(U.A, CK, { version: 1, crews: aState.concat([east]) });
  const r2 = await put(U.A, CK, { version: 1, crews: aState });
  v = await blob(CK);
  assert('T1 a crew added and deleted from the same tab: the delete sticks', r.statusCode === 200 && r2.statusCode === 200 && same(crewIds(v), ['crA1', 'crB1']),
    show(r2) + ' ' + JSON.stringify(crewIds(v)));
  // Crews saved before crews had ids follow the copy, as today (N8).
  const stored = await blob(CK);
  await seed(CK, { version: 1, crews: stored.crews.concat([{ name: 'Test Crew Old One', members: [{ name: 'Pat Example', kind: 'emp' }] }]) });
  const tab = (await readVal(U.B, CK));
  const copy = tab.crews.filter(c => c.id).concat([{ name: 'Test Crew Old Two', members: [{ name: 'Lee Sample', kind: 'emp' }] }]);
  r = await put(U.B, CK, { version: 1, crews: copy });
  v = await blob(CK);
  assert('T1 a crew with no id follows the copy, as today', r.statusCode === 200 && same(v.crews.filter(c => !c.id).map(c => c.name), ['Test Crew Old Two'])
    && same(crewIds(v).filter(Boolean), ['crA1', 'crB1']), show(r) + ' ' + JSON.stringify(v.crews.map(c => c.id || c.name)));
}

// ── T2: a keepalive PUT keeps what another scheduler made since ──────────
async function testKeepalive() {
  await fresh();
  let r = await put(U.A, AK, { version: 1, assignments: { [D(3)]: [bk('a1', 'Pat Example', JOB1)] }, siteTimes: {} });
  const aRead = (await readVal(U.A, AK));   // A's tab reads, then is hidden
  const bRead = (await readVal(U.B, AK));
  const bMap = clone(bRead.assignments);
  bMap[D(3)].push(bk('b1', 'Lee Sample', JOB1), bk('b2', 'Kim Placeholder', JOB1));
  bMap[D(4)] = [bk('b3', 'Ray Testman', JOB2)];
  const rb = await put(U.B, AK, { version: 1, assignments: bMap, siteTimes: bRead.siteTimes || {} });
  // A's hidden tab: its unmerged keepalive PUT of what it read, with its own edit.
  const aMap = clone(aRead.assignments);
  aMap[D(3)][0].half = true;
  r = await put(U.A, AK, { version: 1, assignments: aMap, siteTimes: aRead.siteTimes || {} });
  const v = await blob(AK);
  assert('T2 A\'s hidden tab\'s keepalive PUT does not drop the three bookings B made since A read (before: gone), and A\'s own edit lands',
    rb.statusCode === 200 && r.statusCode === 200 && same(bookingIds(v), ['a1', 'b1', 'b2', 'b3']) && byId(v, 'a1').half === true,
    show(r) + ' ' + JSON.stringify(bookingIds(v)) + ' ' + JSON.stringify(byId(v, 'a1')));
}

// ── T3: a removal one at a time stays removed ────────────────────────────
async function testRemoveSticks() {
  await fresh();
  await put(U.A, AK, { version: 1, assignments: { [D(3)]: [bk('r1', 'Pat Example', JOB1), bk('r2', 'Lee Sample', JOB1)], [D(6)]: [bk('r5', 'Kim Placeholder', JOB1)] }, siteTimes: {} });
  const oldTab = (await readVal(U.B, AK));          // read before the removal
  const cachedTab = clone(oldTab.assignments);               // the page's cache, never confirmed
  let r = await post(U.A, AK, { rid: newRid(), op: 'remove', date: D(3), id: 'r1' });
  assert('T3 r1 removed one at a time: 200 (before: 404 Not a list)', r.statusCode === 200 && r.body.ok === true && r.body.id === 'r1', show(r));
  // The old tab edits r2 and saves through the page's merge (flushSaves): it
  // reads again, merges its edit by id, and PUTs.
  const P = pageFns(['_flat', '_unflat', 'mergeAssignments', '_recoverAdds']);
  const mine = clone(oldTab.assignments);
  mine[D(3)].find(b => b.id === 'r2').costCode = '200';
  const theirs = (await readVal(U.B, AK)).assignments;
  // The tab's baseline is what it read; the merge keeps r1 because the tab
  // never removed it, and its edit of r2.
  const merged = JSON.parse(JSON.stringify(P.mergeAssignments(JSON.stringify(oldTab.assignments), mine, oldTab.assignments)));
  r = await put(U.B, AK, { version: 1, assignments: merged, siteTimes: {} });
  let v = await blob(AK);
  assert('T3 an old tab\'s merged save holding r1 does not put it back, and its answer lists r1 in deleted; its edit of r2 lands',
    r.statusCode === 200 && !byId(v, 'r1') && Array.isArray(r.body.deleted) && r.body.deleted.includes('r1') && byId(v, 'r2') && byId(v, 'r2').costCode === '200',
    show(r) + ' ' + JSON.stringify(bookingIds(v)));
  void theirs;
  // The cache replay (loadAll 567-575): every cached booking missing from the server is put back.
  const server = (await readVal(U.B, AK)).assignments;
  const recovered = JSON.parse(JSON.stringify(P._recoverAdds(server, cachedTab)));
  r = await put(U.B, AK, { version: 1, assignments: recovered, siteTimes: {} });
  v = await blob(AK);
  assert('T3 a PUT replaying the page\'s cache (_recoverAdds, lifted) does not put r1 back, and names it in deleted',
    r.statusCode === 200 && !byId(v, 'r1') && (r.body.deleted || []).includes('r1'), show(r) + ' ' + JSON.stringify(bookingIds(v)));

  // The same through the page alone: A deletes r2 from the page; B's old copy holding it saves.
  const bOld = (await readVal(U.B, AK));
  const aNow = (await readVal(U.A, AK));
  const aMap = clone(aNow.assignments);
  aMap[D(3)] = aMap[D(3)].filter(b => b.id !== 'r2');
  if (!aMap[D(3)].length) delete aMap[D(3)];
  aMap[D(4)] = [bk('r3', 'Kim Placeholder', JOB2)];
  r = await put(U.A, AK, { version: 1, assignments: aMap, siteTimes: {} });
  const bMap = clone(bOld.assignments);
  bMap[D(5)] = [bk('r4', 'Ray Testman', JOB2)];
  const rb = await put(U.B, AK, { version: 1, assignments: bMap, siteTimes: {} });
  v = await blob(AK);
  assert('T3 a booking A deleted from the page is not put back by B\'s old copy (before: put back), and B\'s new one lands',
    r.statusCode === 200 && rb.statusCode === 200 && !byId(v, 'r2') && !!byId(v, 'r4') && !!byId(v, 'r3') && (rb.body.deleted || []).includes('r2'),
    show(rb) + ' ' + JSON.stringify(bookingIds(v)));
}

// ── T3a: the page's Ctrl+Z ───────────────────────────────────────────────
async function testUndo() {
  await fresh();
  await put(U.A, AK, { version: 1, assignments: { [D(3)]: [bk('u1', 'Pat Example', JOB1), bk('u2', 'Lee Sample', JOB1), bk('u3', 'Kim Placeholder', JOB2)] }, siteTimes: {} });
  const bOld = (await readVal(U.B, AK));
  // A's tab: loads, deletes u1 (removeAssignment pushes the map first), saves, then Ctrl+Z.
  const aRead = (await readVal(U.A, AK));
  const P = pageFns(['_undoSnap', 'pushUndo', '_stepTo', 'undo'], {
    state: { assignments: clone(aRead.assignments), assignCtx: null }, _undo: [], _redo: [],
    updateUndoButtons() {}, closeAssign() {}, _scheduleFlush() {}, render() {}, _dirtyAssign: false,
    // No haul on this board: none is held back from the step.
    _holdHauls() { return 0; },
  });
  P.pushUndo();
  P.state.assignments[D(3)] = P.state.assignments[D(3)].filter(b => b.id !== 'u1');
  let r = await put(U.A, AK, { version: 1, assignments: clone(P.state.assignments), siteTimes: {} });
  let v = await blob(AK);
  const deletedFirst = r.statusCode === 200 && !byId(v, 'u1');
  P.undo();
  r = await put(U.A, AK, { version: 1, assignments: clone(P.state.assignments), siteTimes: {} });
  v = await blob(AK);
  const undone = deletedFirst && r.statusCode === 200 && !!byId(v, 'u1');
  const undoSaid = show(r) + ' ' + JSON.stringify(bookingIds(v));
  // A deletes u2 from the page; B's old copy holding it saves within the 24 hours.
  const aNow = (await readVal(U.A, AK));
  const aMap = clone(aNow.assignments);
  aMap[D(3)] = aMap[D(3)].filter(b => b.id !== 'u2');
  await put(U.A, AK, { version: 1, assignments: aMap, siteTimes: {} });
  const bMap = clone(bOld.assignments);
  bMap[D(3)].find(b => b.id === 'u3').half = true;
  r = await put(U.B, AK, { version: 1, assignments: bMap, siteTimes: {} });
  v = await blob(AK);
  assert('T3a A deletes u1 from the page, then Ctrl+Z (the lifted undo): u1 is back; another login\'s old copy holding u2, which A deleted, does not put it back (before: it does)',
    undone && r.statusCode === 200 && !byId(v, 'u2') && (r.body.deleted || []).includes('u2') && byId(v, 'u3').half === true,
    undoSaid + ' | ' + show(r) + ' ' + JSON.stringify(bookingIds(v)));
}

// ── T3b: gone lists ──────────────────────────────────────────────────────
async function testGoneLists() {
  await fresh();
  await put(U.A, AK, { version: 1, assignments: { [D(3)]: [bk('g1', 'Pat Example', JOB1)] }, siteTimes: { [D(4)]: { 'shop¦turf::tj100': '06:00' } } });
  await put(U.L3, CK, { version: 1, crews: [{ id: 'crG1', name: 'Test Crew West', members: [{ name: 'Pat Example', kind: 'emp' }] }] });
  const oldCrews = (await readVal(U.L3, CK));
  const oldAssign = (await readVal(U.A, AK));
  let r = await post(U.A, AK, { rid: newRid(), op: 'time-set', date: D(3), key: 'turf::tj100', value: '07:00' });
  const set = r;
  r = await post(U.A, AK, { rid: newRid(), op: 'time-clear', date: D(3), key: 'turf::tj100' });
  const cleared = r;
  const rc = await post(U.L3, CK, { rid: newRid(), op: 'remove', id: 'crG1' });
  const b = await boardGet(U.A, OFFICE_TODAY);
  assert('T3b a site time cleared one at a time is in goneTimes, a crew removed one at a time in goneCrews (before: no op, no lists)',
    set.statusCode === 200 && cleared.statusCode === 200 && rc.statusCode === 200 && b.statusCode === 200
    && (b.body.goneTimes || []).some(t => t.date === D(3) && t.key === 'turf::tj100') && (b.body.goneCrews || []).includes('crG1'),
    show(set) + ' ' + show(cleared) + ' ' + show(rc) + ' ' + JSON.stringify({ t: b.body.goneTimes, c: b.body.goneCrews }));
  // Whole saves replaying them.
  const replay = clone(oldAssign);
  replay.siteTimes[D(3)] = { 'turf::tj100': '07:00' };
  r = await put(U.B, AK, replay);
  let v = await blob(AK);
  // The page's cache restore into the now empty crews list, with a crew of its own.
  const rcw = await put(U.B, CK, { version: 1, crews: oldCrews.crews.concat([{ id: 'crG2', name: 'Test Crew East', members: [{ name: 'Lee Sample', kind: 'emp' }] }]) });
  const vc = await blob(CK);
  assert('T3b a whole save replaying the cleared time does not take it; a crews list replayed into the empty list is taken less the removed crew (named in deleted)',
    r.statusCode === 200 && !(v.siteTimes[D(3)] && v.siteTimes[D(3)]['turf::tj100']) && rcw.statusCode === 200
    && same(crewIds(vc), ['crG2']) && same(rcw.body.deleted, ['crG1']), show(r) + ' ' + JSON.stringify(v.siteTimes) + ' ' + show(rcw) + ' ' + JSON.stringify(crewIds(vc)));
  // A whole save that blanks a time.
  const now = (await readVal(U.A, AK));
  const blank = clone(now);
  delete blank.siteTimes[D(4)];
  r = await put(U.A, AK, blank);
  v = await blob(AK);
  const path = `${D(4)}/shop¦turf::tj100`;
  const notes = await notesOf('sched_booking', AK);
  const b2 = await boardGet(U.A, OFFICE_TODAY);
  assert('T3b a whole save that blanks a site time: taken, a note under sched_booking_was with the path as id, and goneTimes does not list it',
    r.statusCode === 200 && !(v.siteTimes[D(4)]) && notes.some(n => n.record_id === path && n.via === 'whole-save' && n.snapshot.before === '06:00')
    && Array.isArray(b2.body.goneTimes) && !b2.body.goneTimes.some(t => t.date === D(4)), JSON.stringify(notes.map(n => [n.record_id, n.via])) + ' ' + JSON.stringify(b2.body.goneTimes));
}

// ── T4: the rules ────────────────────────────────────────────────────────
async function testRules() {
  await fresh();
  const add = (date, booking, user = U.A) => post(user, AK, { rid: newRid(), op: 'add', date, booking });
  const refusedWith = (r, words) => r.statusCode === 409 && r.body && r.body.detail === words;
  let r = await add(D(1), { resource: 'Dee Offlist', kind: 'emp', ...JOB1 });
  assert('T4 a person kept off the Scheduler: refused, in the page\'s words', refusedWith(r, 'Dee Offlist is off the Scheduler (Manage System → Scheduler)'), show(r));
  r = await add(D(1), { resource: 'Test Loader 10', kind: 'equip', op: 'Dee Offlist', ...JOB1 });
  assert('T4 a machine whose operator is kept off: refused, naming the operator', refusedWith(r, 'Dee Offlist is off the Scheduler (Manage System → Scheduler)'), show(r));
  r = await add(D(1), { resource: 'Max Vacation', kind: 'emp', ...JOB1 });
  assert(`T4 an approved whole day off: refused, "Max Vacation is approved off ${monD(D(1))}"`, refusedWith(r, `Max Vacation is approved off ${monD(D(1))}`), show(r));
  r = await add(D(1), { resource: 'Zed Unpaid', kind: 'emp', ...JOB1 });
  assert('T4 an approved zero-hour (unpaid) day off: refused', refusedWith(r, `Zed Unpaid is approved off ${monD(D(1))}`), show(r));
  r = await add(D(2), { resource: 'Pat Example', kind: 'emp', ...JOB1 });
  assert('T4 a day off filed under a login refuses its person; nothing was written by any of the refusals',
    refusedWith(r, `Pat Example is approved off ${monD(D(2))}`) && (await blob(AK)) === undefined, show(r) + ' ' + JSON.stringify(await blob(AK)));
  r = await add(D(1), { resource: 'Jo Pending', kind: 'emp', ...JOB1 });
  assert('T4 a pending request: booked, with the warning', r.statusCode === 200 && r.body.outcome === 'added'
    && r.body.warning === `${monD(D(1))}: vacation · off (requested)`, show(r));
  r = await add(D(1), { resource: 'Sam Partday', kind: 'emp', ...JOB1, costCode: '100' });
  const samId = r.body && r.body.id;
  assert('T4 a part day: booked, with the warning', r.statusCode === 200 && r.body.outcome === 'added'
    && r.body.warning === `${monD(D(1))}: sick · 4 h off (approved)`, show(r));
  // One a day.
  const v0 = await ver(AK);
  const w0 = writes();
  r = await add(D(1), { resource: 'Sam Partday', kind: 'emp', ...JOB1, costCode: '100' });
  const sameCode = r;
  r = await add(D(1), { resource: 'Sam Partday', kind: 'emp', ...JOB1 });
  assert('T4 the same code, and no code: \'exists\' with the booking\'s id, nothing written',
    sameCode.statusCode === 200 && sameCode.body.outcome === 'exists' && sameCode.body.id === samId
    && r.statusCode === 200 && r.body.outcome === 'exists' && r.body.id === samId && (await ver(AK)) === v0 && writes() === w0,
    show(sameCode) + ' ' + show(r));
  r = await add(D(1), { resource: 'Sam Partday', kind: 'emp', ...JOB1, costCode: '200' });
  let v = await blob(AK);
  assert('T4 a new code: \'retagged\' on the same booking, the old code in before',
    r.statusCode === 200 && r.body.outcome === 'retagged' && r.body.id === samId && same(r.body.before, { costCode: '100' })
    && byId(v, samId).costCode === '200' && bookings(v).filter(b => b.resource === 'Sam Partday').length === 1, show(r));
  // Hauls.
  r = await add(D(1), { resource: 'Lee Sample', kind: 'emp', ...JOB1, src: { key: 'fct_trucking_schedule', id: 'h1' } });
  const withSrc = r;
  r = await post(U.A, AK, { rid: newRid(), op: 'add', date: D(1), id: 'tk¦fct_trucking_schedule¦h2', booking: { resource: 'Lee Sample', kind: 'emp', ...JOB1 } });
  const tkId = r;
  r = await add(D(1), { resource: 'Lee Sample', kind: 'emp', division: 'trucking', jobId: 'fct_trucking_schedule¦test customer', jobName: 'Test Customer' });
  assert('T4 a haul is refused: by its src, by its id, and on a trucking job',
    [withSrc, tkId, r].every(x => refusedWith(x, 'Hauls are changed on the dispatch board')), [withSrc, tkId, r].map(show).join(' | '));
  const stored = (await blob(AK)) || { version: 1, assignments: {}, siteTimes: {} };
  stored.assignments[D(6)] = [{ id: 'tk¦fct_trucking_schedule¦h3', resource: 'Lee Sample', kind: 'emp', division: 'trucking', jobId: 'x', jobName: 'X', costCode: '', half: false, src: { key: 'fct_trucking_schedule', id: 'h3' } }];
  await seed(AK, stored);
  const half = await post(U.A, AK, { rid: newRid(), op: 'set', date: D(6), id: 'tk¦fct_trucking_schedule¦h3', fields: { half: true } });
  const rm = await post(U.A, AK, { rid: newRid(), op: 'remove', date: D(6), id: 'tk¦fct_trucking_schedule¦h3' });
  assert('T4 a haul stored on the board: no half day, no removal here', refusedWith(half, 'Hauls are changed on the dispatch board') && refusedWith(rm, 'Hauls are changed on the dispatch board'),
    show(half) + ' | ' + show(rm));
  // A machine goes with its operator.
  r = await add(D(1), { resource: 'Test Truck 20', kind: 'equip', op: 'Lee Sample', ...JOB1 });
  const alone = r;
  const lee = await add(D(1), { resource: 'Lee Sample', kind: 'emp', ...JOB1 });
  r = await add(D(1), { resource: 'Test Truck 20', kind: 'equip', op: 'Lee Sample', ...JOB1 });
  assert('T4 a machine without its operator in the cell: refused; with him: booked',
    refusedWith(alone, 'Test Truck 20 goes on a job with Lee Sample, who is not booked on that job and cost code that day')
    && lee.statusCode === 200 && r.statusCode === 200 && r.body.outcome === 'added', show(alone) + ' | ' + show(r));
  // Unread facts: 503, nothing written.
  const failOn = test => { before = async (text, values) => { if (test(text, values)) throw new Error('read failed (test)'); return null; }; };
  const cases = [
    ['time off', t => /FROM\s+timesheet_entries/.test(t)],
    ['the crew roster', t => /FROM\s+employees\b/.test(t)],
    ['part of the crew roster', t => /quarry_employees/.test(t)],
    ['the off-scheduler list', (t, vals) => /SELECT value FROM app_data WHERE key/.test(t) && String(vals[0]).endsWith(':fct_off_scheduler')],
  ];
  for (const [what, test] of cases) {
    const vb = await ver(AK);
    failOn(test);
    r = await add(D(1), { resource: 'Kim Placeholder', kind: 'emp', ...JOB2 });
    before = null;
    assert(`T4 ${what} unread: 503, nothing written`, r.statusCode === 503 && (await ver(AK)) === vb && !bookings(await blob(AK)).some(b => b.resource === 'Kim Placeholder'), show(r));
  }
  // Notes and times.
  r = await post(U.A, AK, { rid: newRid(), op: 'note-set', date: D(1), key: 'note¦turf::tj100', value: '  Gate   code is 1000  ' });
  v = await blob(AK);
  const P = pageFns(['noteKey', 'getJobNote'], { state: { siteTimes: v.siteTimes } });
  assert('T4 a note-set on line one writes note¦…, cleaned, and the page\'s getJobNote (lifted) reads it back',
    r.statusCode === 200 && v.siteTimes[D(1)]['note¦turf::tj100'] === 'Gate code is 1000' && P.getJobNote(D(1), 'turf', 'tj100', 0) === 'Gate code is 1000', show(r));
  const bad = [
    await post(U.A, AK, { rid: newRid(), op: 'note-set', date: D(1), key: 'note1¦turf::tj100', value: 'x' }),
    await post(U.A, AK, { rid: newRid(), op: 'time-set', date: D(1), key: 'turf::tj100', value: '7 am' }),
    await post(U.A, AK, { rid: newRid(), op: 'time-set', date: D(1), key: 'note2¦turf::tj100', value: '07:00' }),
    await post(U.A, AK, { rid: newRid(), op: 'note-set', date: D(1), key: 'whatever', value: 'x' }),
  ];
  assert('T4 a note1¦ key, a time that is not HH:MM, a time on a note line and a key of no form: 400', bad.every(x => x.statusCode === 400), bad.map(show).join(' | '));
  r = await post(U.A, AK, { rid: newRid(), op: 'time-set', date: D(1), key: 'shop¦turf::tj100', value: '06:30' });
  v = await blob(AK);
  assert('T4 a shop time set one at a time', r.statusCode === 200 && v.siteTimes[D(1)]['shop¦turf::tj100'] === '06:30' && r.body.key === 'shop¦turf::tj100', show(r));
  // A set that would book somebody again.
  const kim = await add(D(1), { resource: 'Kim Placeholder', kind: 'emp', ...JOB2 });
  r = await post(U.A, AK, { rid: newRid(), op: 'set', date: D(1), id: kim.body.id, fields: { resource: 'Max Vacation' } });
  const r2 = await post(U.A, AK, { rid: newRid(), op: 'set', date: D(1), id: kim.body.id, fields: { half: true } });
  v = await blob(AK);
  assert('T4 a set handing a booking to somebody approved off: refused; a half day: taken',
    refusedWith(r, `Max Vacation is approved off ${monD(D(1))}`) && r2.statusCode === 200 && byId(v, kim.body.id).half === true, show(r) + ' | ' + show(r2));
}

// ── T4a: paired machines ─────────────────────────────────────────────────
async function testPaired() {
  await fresh();
  const add = (date, booking, id) => post(U.A, AK, { rid: newRid(), op: 'add', date, id, booking });
  const made = [
    await add(D(3), { resource: 'Lee Sample', kind: 'emp', ...JOB1 }, 'p1'),
    await add(D(3), { resource: 'Test Loader 10', kind: 'equip', op: 'Lee Sample', ...JOB1 }, 'm1'),
    // Lee on another job that day, with a machine there: not in p1's cell.
    await add(D(3), { resource: 'Lee Sample', kind: 'emp', ...JOB2 }, 'p2'),
    await add(D(3), { resource: 'Test Truck 20', kind: 'equip', op: 'Lee Sample', ...JOB2 }, 'm2'),
  ];
  assert('T4a set up: a person, the machine paired to them, and the same person with a machine on another job', made.every(r => r.statusCode === 200 && r.body.outcome === 'added'),
    made.map(show).join(' | '));
  let v;
  const w0 = writes();
  let r = await post(U.A, AK, { rid: newRid(), op: 'remove', date: D(3), id: 'p1' });
  v = await blob(AK);
  const tp = await tombOf('sched_booking', AK, 'p1');
  const tm = await tombOf('sched_booking', AK, 'm1');
  assert('T4a removing a person removes the machine paired to them in one write, answered paired',
    r.statusCode === 200 && same(r.body.paired, ['m1']) && !byId(v, 'p1') && !byId(v, 'm1') && !!byId(v, 'p2') && !!byId(v, 'm2') && writes() - w0 === 1,
    show(r) + ' ' + JSON.stringify(bookingIds(v)) + ' writes ' + (writes() - w0));
  assert('…each with its own tombstone: the person\'s lists the machine, the machine\'s names the person',
    tp && same(tp.snapshot.paired, ['m1']) && tp.snapshot.group === D(3) && tm && tm.snapshot.with === 'p1', JSON.stringify([tp && tp.snapshot, tm && tm.snapshot]));
  r = await post(U.B, AK, { rid: newRid(), op: 'restore', id: 'p1' });
  const notYours = r;
  r = await post(U.A, AK, { rid: newRid(), op: 'restore', id: 'p1' });
  v = await blob(AK);
  assert('T4a restoring the person (same login, within 24 hours) brings both back and lifts both tombstones; another login cannot',
    notYours.statusCode === 409 && r.statusCode === 200 && same(r.body.paired, ['m1']) && !!byId(v, 'p1') && !!byId(v, 'm1')
    && !(await tombOf('sched_booking', AK, 'p1')) && !(await tombOf('sched_booking', AK, 'm1')), show(notYours) + ' | ' + show(r));
  // Removed, then booked on that job again: putting the old booking back would book him twice.
  await post(U.A, AK, { rid: newRid(), op: 'remove', date: D(3), id: 'p2' });
  const again = await add(D(3), { resource: 'Lee Sample', kind: 'emp', ...JOB2 }, 'p2b');
  r = await post(U.A, AK, { rid: newRid(), op: 'restore', id: 'p2' });
  v = await blob(AK);
  assert('T4a a restore of a person booked on that job that day again since: refused, one booking stands',
    again.statusCode === 200 && r.statusCode === 409 && r.body.detail === 'Lee Sample is already on that job that day'
    && bookings(v).filter(b => b.resource === 'Lee Sample' && b.jobId === JOB2.jobId).length === 1, show(again) + ' | ' + show(r));
}

// ── Who ──────────────────────────────────────────────────────────────────
async function testLevels() {
  await fresh();
  const addBody = () => ({ rid: newRid(), op: 'add', date: D(3), booking: { resource: 'Ray Testman', kind: 'emp', ...JOB1 } });
  const crewBody = () => ({ rid: newRid(), op: 'add', crew: { name: 'Test Crew Level', members: [{ name: 'Ray Testman', kind: 'emp' }] } });
  const l1 = await post(U.L1, AK, addBody());
  const sales = await post(U.SALES, AK, addBody());
  const legacy = await post(U.LEGACY, AK, addBody());
  const turfAdmin = await post(U.TURF_ADMIN, AK, addBody());
  assert('levels: Scheduler level 1, sales (no access), a legacy login with no Scheduler role and a Turf admin get 403 on a booking op',
    [l1, sales, legacy, turfAdmin].every(r => r.statusCode === 403), [l1, sales, legacy, turfAdmin].map(show).join(' | '));
  const l2crew = await post(U.A, CK, crewBody());
  const l3crew = await post(U.L3, CK, crewBody());
  const adminCrew = await post(U.ADMIN, CK, crewBody());
  const platCrew = await post(U.PLAT, CK, crewBody());
  assert('levels: a level 2 crew op is 403; level 3, admin and platform add crews',
    l2crew.statusCode === 403 && [l3crew, adminCrew, platCrew].every(r => r.statusCode === 200), [l2crew, l3crew, adminCrew, platCrew].map(show).join(' | '));
  const l2 = await post(U.A, AK, addBody());
  const plat = await post(U.PLAT, AK, { rid: newRid(), op: 'add', date: D(3), booking: { resource: 'Kim Placeholder', kind: 'emp', ...JOB1 } });
  assert('levels: level 2 and platform make bookings', l2.statusCode === 200 && plat.statusCode === 200, show(l2) + ' | ' + show(plat));
  // Whole saves keep today's reach, but for a legacy login with no
  // Scheduler role: the page turns it away (scheduler.html hasAccess), and
  // the server now does too (SFX-7 NEW-5, auth.js mapOnlyHeld).
  const now = (await readVal(U.L1, AK));
  const l1put = await put(U.L1, AK, Object.assign({}, now, { assignments: Object.assign({}, now.assignments, { [D(4)]: [bk('lv1', 'Pat Example', JOB2)] }) }));
  const legacyGet = await get(U.LEGACY, AK);
  const legacyPut = await put(U.LEGACY, AK, Object.assign({}, now, { assignments: Object.assign({}, now.assignments, { [D(5)]: [bk('lv2', 'Lee Sample', JOB2)] }) }));
  const salesPut = await put(U.SALES, AK, now);
  const v = await blob(AK);
  assert('(guard) levels: a level 1 still saves the page whole (today\'s reach); sales still cannot',
    l1put.statusCode === 200 && !!byId(v, 'lv1') && salesPut.statusCode === 403,
    [l1put, salesPut].map(show).join(' | '));
  assert('levels: a legacy login with no Scheduler role can neither read nor save the page whole (403), nothing written (regression: before, it saved)',
    legacyGet.statusCode === 403 && legacyPut.statusCode === 403 && !byId(v, 'lv2'),
    [legacyGet, legacyPut].map(show).join(' | '));
  // A Mathis card's rid from a page; the same from the action layer.
  const fromPage = await post(U.A, AK, { rid: `mathis.${'a'.repeat(32)}`, op: 'add', date: D(5), booking: { resource: 'Ray Testman', kind: 'emp', ...JOB2 } });
  const fromCard = await post(U.A, AK, { rid: `mathis.${'b'.repeat(32)}`, op: 'add', date: D(5), booking: { resource: 'Ray Testman', kind: 'emp', ...JOB2 } }, { mathis: true });
  const tomb = fromCard.body && fromCard.body.id
    ? (await q(`SELECT via FROM record_tombstones WHERE company_code = $1 AND kind = 'sched_booking_req' AND record_id = $2`, [CO, `mathis.${'b'.repeat(32)}`]))[0] : null;
  assert('a page\'s "mathis." rid: 400; the action layer\'s: taken, filed as mathis',
    fromPage.statusCode === 400 && fromCard.statusCode === 200 && tomb && tomb.via === 'mathis', show(fromPage) + ' | ' + show(fromCard) + ' ' + JSON.stringify(tomb));
  // PATCH.
  const pa = await patch(U.ADMIN, AK, { assignments: {} });
  const pc = await patch(U.ADMIN, CK, { crews: [] });
  await seed('fct_scheduler_rows', {});
  const rows = await patch(U.ADMIN, 'fct_scheduler_rows', { 'turf::tj100': 'show' });
  assert('PATCH of the bookings or the crews: 400 (Q13); the board rows are still patched',
    pa.statusCode === 400 && pc.statusCode === 400 && /partial update/.test(pa.body.error) && rows.statusCode === 200, [pa, pc, rows].map(show).join(' | '));
}

// ── A rid answered again; leases; a whole save racing an op ──────────────
async function testReceiptsAndRaces() {
  await fresh();
  const rid = newRid();
  const body = { rid, op: 'add', date: D(3), booking: { resource: 'Pat Example', kind: 'emp', ...JOB1 } };
  const r1 = await post(U.A, AK, body);
  const r2 = await post(U.A, AK, body);
  const other1 = await post(U.A, AK, Object.assign({}, body, { booking: { resource: 'Lee Sample', kind: 'emp', ...JOB1 } }));
  const otherLogin = await post(U.B, AK, body);
  const v = await blob(AK);
  assert('a rid sent again: answered from its receipt (replayed, the same id), one booking; other work under it, or another login: 409',
    r1.statusCode === 200 && r2.statusCode === 200 && r2.body.replayed === true && r2.body.id === r1.body.id && bookings(v).length === 1
    && other1.statusCode === 409 && otherLogin.statusCode === 409, [r1, r2, other1, otherLogin].map(show).join(' | '));

  // A whole save that misses six times takes the lease and lands, never Busy.
  E.hooks._retryWait = () => Promise.resolve();
  let n = 0;
  E.hooks._beforeWrite = async ({ phase, key }) => {
    if (key !== AK) return;
    n++;
    if (phase === 'race') await other.query(`UPDATE app_data SET updated_at = clock_timestamp() WHERE key = $1`, [S(AK)]);
  };
  const now = (await readVal(U.A, AK));
  const copy = clone(now);
  copy.assignments[D(4)] = [bk('ls1', 'Lee Sample', JOB2)];
  let r = await put(U.A, AK, copy);
  E.hooks._beforeWrite = null;
  const leases = await q(`SELECT * FROM blob_write_leases WHERE key = $1`, [S(AK)]);
  assert('a whole save that misses six times: the lease, then it lands; {ok:true}, no lease left',
    r.statusCode === 200 && same(r.body, { ok: true }) && n === 7 && !!byId(await blob(AK), 'ls1') && leases.length === 0, show(r) + ' n=' + n);

  // An op arriving while another request holds the lease waits for it.
  await other.query(`INSERT INTO blob_write_leases (key, holder, until) VALUES ($1, 'someone#1', clock_timestamp() + interval '5 seconds')
                     ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until`, [S(AK)]);
  let waits = 0;
  E.hooks._retryWait = async () => { if (++waits === 2) await other.query(`DELETE FROM blob_write_leases WHERE key = $1`, [S(AK)]); };
  r = await post(U.A, AK, { rid: newRid(), op: 'add', date: D(4), booking: { resource: 'Kim Placeholder', kind: 'emp', ...JOB2 } });
  E.hooks._retryWait = null;
  assert('an op under another request\'s lease waits, and lands once it is dropped', r.statusCode === 200 && waits >= 2 && r.body.outcome === 'added', show(r) + ' waits=' + waits);

  // A whole save racing an op: the op lands between the save's read and its write.
  const tab = (await readVal(U.B, AK));
  const tabCopy = clone(tab);
  tabCopy.assignments[D(4)].find(b => b.id === 'ls1').half = true;
  let opAnswer = null;
  E.hooks._beforeWrite = async ({ attempt, mode, key }) => {
    if (key !== AK || mode !== 'whole' || attempt !== 0 || opAnswer) return;
    const hook = E.hooks._beforeWrite;
    E.hooks._beforeWrite = null;
    opAnswer = await post(U.A, AK, { rid: newRid(), op: 'add', date: D(4), booking: { resource: 'Ray Testman', kind: 'emp', ...JOB2 } });
    E.hooks._beforeWrite = hook;
  };
  r = await put(U.B, AK, tabCopy);
  E.hooks._beforeWrite = null;
  const after = await blob(AK);
  assert('a whole PUT racing an op: both land (the op\'s booking kept, the save\'s edit taken)',
    r.statusCode === 200 && opAnswer && opAnswer.statusCode === 200 && bookings(after).some(b => b.resource === 'Ray Testman')
    && byId(after, 'ls1').half === true, show(r) + ' | ' + show(opAnswer));

  // The wipe guard runs first, unchanged.
  const many = {};
  for (let i = 0; i < 25; i++) (many[D(20)] = many[D(20)] || []).push(bk(`w${i}`, `Test Person ${i}`, JOB1));
  await seed(AK, { version: 1, assignments: many, siteTimes: {} });
  r = await put(U.A, AK, { version: 1, assignments: { [D(21)]: [bk('wnew', 'Pat Example', JOB1)] }, siteTimes: {} });
  assert('(guard) the wipe guard still refuses a save that keeps none of 25 stored bookings, in its words',
    r.statusCode === 409 && r.body.error === 'Reload' && /^Not saved: it would have erased 25 saved/.test(r.body.detail) && bookings(await blob(AK)).length === 25, show(r));
}

// ── T6: readers unchanged ────────────────────────────────────────────────
const BOARD_KEYS = ['today', 'employees', 'offScheduler', 'loginNames', 'unmatchedLogins', 'manualLogins', 'offCrewLogins', 'loginGuesses',
  'equipment', 'jobs', 'plannedAssignments', 'timeOff', 'excludedJobs', 'truckingAssignments', 'sourceDivisions', 'projectDivisions', 'unreadable'];
async function testReaders() {
  await fresh();
  const plain = { version: 1, assignments: {
    [OFFICE_TODAY]: [bk('x1', 'Pat Example', JOB1), bk('x2', 'Pat Example', JOB3), mc('x3', 'Test Loader 10', 'Pat Example', JOB1)],
    [D(3)]: [bk('x4', 'Lee Sample', JOB2, '100', { half: true })],
  }, siteTimes: {} };
  await seed(AK, plain);
  const c = { sql: sqlTag, companyCode: CO, authz: { isPlatformAdmin: true, divisionRoles: {} } };
  const ds = PLANNING.datasets.find(d => d.key === 'scheduler_assignments');
  PLANNING._deps.today = () => OFFICE_TODAY;
  const s0 = statements.length;
  const boardPlain = await quiet(() => BOARD.buildBoard(sqlTag, CO, OFFICE_TODAY));
  const boardStatements = statements.slice(s0).map(s => s.text);
  const rowsPlain = await quiet(() => ds.load(c));
  const digestPlain = await quiet(() => DIGESTS.buildDigest(c, 'scheduler', { today: OFFICE_TODAY }));
  // The same bookings written through the engine (stamped).
  const rput = await put(U.A, AK, Object.assign(clone(plain), { assignments: Object.assign(clone(plain.assignments), { [D(4)]: [bk('x5', 'Kim Placeholder', JOB2)] }) }));
  const rset = await put(U.A, AK, plain);
  const stamped = await blob(AK);
  const boardStamped = await quiet(() => BOARD.buildBoard(sqlTag, CO, OFFICE_TODAY));
  const rowsStamped = await quiet(() => ds.load(c));
  const digestStamped = await quiet(() => DIGESTS.buildDigest(c, 'scheduler', { today: OFFICE_TODAY }));
  const strip = d => JSON.parse(JSON.stringify(d, (k, v) => (k === 'generatedAt' ? undefined : v)));
  assert('T6 (guard) buildBoard answers the same fields, and reads no tombstone', same(Object.keys(boardPlain).sort(), BOARD_KEYS.slice().sort())
    && !boardStatements.some(t => /record_tombstones/.test(t)), JSON.stringify(Object.keys(boardPlain)));
  assert('T6 (guard) with stamps on the bookings: buildBoard, scheduler_assignments (planning.js) and the Scheduler digest read the same',
    rput.statusCode === 200 && rset.statusCode === 200 && bookings(stamped).every(b => typeof b._l === 'string')
    && same(strip(boardPlain), strip(boardStamped)) && same(rowsPlain, rowsStamped) && same(strip(digestPlain), strip(digestStamped)),
    JSON.stringify(bookings(stamped).map(b => b._l)) + ' ' + JSON.stringify(rowsPlain).slice(0, 300) + ' / ' + JSON.stringify(rowsStamped).slice(0, 300));
  // The board GET.
  await post(U.A, AK, { rid: newRid(), op: 'remove', date: D(3), id: 'x4' });
  let b = await boardGet(U.A, OFFICE_TODAY);
  assert('T6 the board GET adds goneBookings, goneCrews and goneTimes (before: none)',
    b.statusCode === 200 && same(b.body.goneBookings, ['x4']) && Array.isArray(b.body.goneCrews) && Array.isArray(b.body.goneTimes)
    && !b.body.unreadable.includes('deleted bookings'), JSON.stringify({ g: b.body.goneBookings, u: b.body.unreadable }));
  before = async (text, values) => {
    if (/record_tombstones/.test(text) && values.some(x => /^sched_/.test(String(x)))) throw new Error('tombstones unread (test)');
    return null;
  };
  b = await boardGet(U.A, OFFICE_TODAY);
  before = null;
  assert('T6 the board GET with its tombstone read failing: the board, without the lists, \'deleted bookings\' in unreadable',
    b.statusCode === 200 && Array.isArray(b.body.jobs) && !('goneBookings' in b.body) && !('goneCrews' in b.body) && !('goneTimes' in b.body)
    && b.body.unreadable.includes('deleted bookings'), JSON.stringify({ keys: Object.keys(b.body), u: b.body.unreadable }));
}

// ── T7: the known limit ──────────────────────────────────────────────────
async function testLimit() {
  await fresh();
  // B adds a booking from the page; A's tab, holding nothing else, deletes it.
  const bRead = (await readVal(U.B, AK));
  await put(U.B, AK, { version: 1, assignments: Object.assign({}, bRead ? bRead.assignments : {}, { [D(3)]: [bk('k1', 'Pat Example', JOB1)] }), siteTimes: {} });
  const aRead = (await readVal(U.A, AK));
  const aMap = clone(aRead.assignments);
  aMap[D(3)] = aMap[D(3)].filter(b => b.id !== 'k1');
  if (!aMap[D(3)].length) delete aMap[D(3)];
  const r = await put(U.A, AK, { version: 1, assignments: aMap, siteTimes: {} });
  const next = (await readVal(U.A, AK));
  assert('T7 (the known limit, pinned, build 0 only) another person\'s booking, deleted by a tab whose copy holds nothing else and that says nothing of what it read, is kept and comes back on the next read',
    r.statusCode === 200 && !!byId(next, 'k1'), show(r) + ' ' + JSON.stringify(bookingIds(next)));
}


// ── T8: a tab's own add is no proof of what it read ──────────────────────
async function testOwnAdds() {
  await fresh();
  await put(U.B, AK, { version: 1, assignments: { [D(3)]: [bk('o0', 'Ray Testman', JOB2)] }, siteTimes: {} });
  await put(U.B, CK, { version: 1, crews: [{ id: 'crO0', name: 'Test Crew Zero', members: [] }] });
  // A's tab reads, and goes on drawing what it read (build 0 reads no more).
  const aRead = await readVal(U.A, AK);
  const aCrews = await readVal(U.A, CK);
  // B, on a tab read since, books Lee and makes a crew.
  const bNow = await readVal(U.B, AK);
  bNow.assignments[D(3)].push(bk('o1', 'Lee Sample', JOB1));
  const rb = await put(U.B, AK, bNow);
  const bCrews = await readVal(U.B, CK);
  const rbc = await put(U.B, CK, { version: 1, crews: bCrews.crews.concat([{ id: 'crO1', name: 'Test Crew One', members: [] }]) });
  // A's tab books Kim and makes a crew of its own, and saves; then changes them and saves again.
  const aMap = clone(aRead.assignments);
  aMap[D(3)].push(bk('o2', 'Kim Placeholder', JOB2));
  let r1 = await put(U.A, AK, { version: 1, assignments: aMap, siteTimes: {} });
  aMap[D(3)].find(b => b.id === 'o2').half = true;
  let r2 = await put(U.A, AK, { version: 1, assignments: aMap, siteTimes: {} });
  let v = await blob(AK);
  assert('T8 a stale tab saving twice: its own booking added the first time is no proof it read Lee\'s booking (before: Lee\'s deleted, a tombstone made)',
    rb.statusCode === 200 && r1.statusCode === 200 && r2.statusCode === 200 && !!byId(v, 'o1') && byId(v, 'o2').half === true
    && !(await tombOf('sched_booking', AK, 'o1')) && !(r2.body.deleted || []).includes('o1'), show(r2) + ' ' + JSON.stringify(bookingIds(v)));
  const myCrew = { id: 'crO2', name: 'Test Crew Two', members: [] };
  r1 = await put(U.A, CK, { version: 1, crews: aCrews.crews.concat([myCrew]) });
  r2 = await put(U.A, CK, { version: 1, crews: aCrews.crews.concat([Object.assign({}, myCrew, { name: 'Test Crew Two B' })]) });
  v = await blob(CK);
  assert('T8 …and the same for crews: its own crew is no proof it read B\'s (before: B\'s crew deleted)',
    rbc.statusCode === 200 && r1.statusCode === 200 && r2.statusCode === 200 && same(crewIds(v), ['crO0', 'crO1', 'crO2'])
    && !(await tombOf('sched_crew', CK, 'crO1')), show(r2) + ' ' + JSON.stringify(crewIds(v)));
  // (guard) Another login's add the copy holds still dates the read: what it lacks of before that is its delete.
  const bOld = await readVal(U.B, AK);
  const aNow = await readVal(U.A, AK);
  aNow.assignments[D(3)] = aNow.assignments[D(3)].filter(b => b.id !== 'o1');
  const ra = await put(U.A, AK, aNow);
  void bOld;
  v = await blob(AK);
  assert('(guard) T8 a tab that read Lee\'s booking and drops it: deleted', ra.statusCode === 200 && !byId(v, 'o1'), show(ra) + ' ' + JSON.stringify(bookingIds(v)));
}

// ── T9: the version a page read ──────────────────────────────────────────
async function testReadSent() {
  await fresh();
  await put(U.B, AK, { version: 1, assignments: { [D(3)]: [bk('k1', 'Pat Example', JOB1)] }, siteTimes: {} });
  await put(U.B, CK, { version: 1, crews: [{ id: 'crK1', name: 'Test Crew Only', members: [] }] });
  const a = await readAt(U.A, AK);
  const ac = await readAt(U.A, CK);
  // Since A read: B books Lee.
  const bNow = await readVal(U.B, AK);
  bNow.assignments[D(4)] = [bk('k3', 'Lee Sample', JOB2)];
  await put(U.B, AK, bNow);
  // A deletes the only booking it read, and the only crew.
  const copy = clone(a.value);
  delete copy.assignments[D(3)];
  let r = await putRead(U.A, AK, copy, a.read);
  let v = await blob(AK);
  assert('T9 the only booking a page read, deleted with the version it read: deleted, a tombstone made; Lee\'s, booked since, kept (before: kept, back on the next read)',
    typeof a.read === 'string' && r.statusCode === 200 && !byId(v, 'k1') && !!(await tombOf('sched_booking', AK, 'k1')) && !!byId(v, 'k3'),
    show(r) + ' ' + JSON.stringify(bookingIds(v)) + ' read ' + a.read);
  r = await putRead(U.A, CK, { version: 1, crews: [] }, ac.read);
  v = await blob(CK);
  assert('T9 the only crew, deleted with the version read: deleted', r.statusCode === 200 && same(crewIds(v), []) && !!(await tombOf('sched_crew', CK, 'crK1')),
    show(r) + ' ' + JSON.stringify(crewIds(v)));
  // A read later than the stored version, or not a time: no read.
  await fresh();
  await put(U.B, AK, { version: 1, assignments: { [D(3)]: [bk('k5', 'Kim Placeholder', JOB1)] }, siteTimes: {} });
  const empty = { version: 1, assignments: {}, siteTimes: {} };
  const rFuture = await putRead(U.A, AK, empty, '2999-01-01T00:00:00.000Z');
  const rWords = await putRead(U.A, AK, empty, 'yesterday');
  const rNum = await putRead(U.A, AK, empty, 1700000000000);
  v = await blob(AK);
  assert('T9 a read later than the stored version, a read that is not a time, and a number: no read, the booking kept',
    [rFuture, rWords, rNum].every(x => x.statusCode === 200) && !!byId(v, 'k5') && !(await tombOf('sched_booking', AK, 'k5')),
    [rFuture, rWords, rNum].map(show).join(' | ') + ' ' + JSON.stringify(bookingIds(v)));
}

// ── T10: site times and notes after an op ────────────────────────────────
async function testTimesAfterOps() {
  const SITE = 'turf::tj100', SHOP = 'shop¦turf::tj100', NOTE = 'note¦turf::tj100';
  const ops = async () => {
    await post(U.A, AK, { rid: newRid(), op: 'time-set', date: D(3), key: SITE, value: '08:00' });
    await post(U.A, AK, { rid: newRid(), op: 'time-set', date: D(3), key: SHOP, value: '06:00' });
    await post(U.A, AK, { rid: newRid(), op: 'note-set', date: D(3), key: NOTE, value: 'Bring the test roller' });
  };
  // A page of build 1, the board empty.
  await fresh();
  await seed(AK, { version: 1, assignments: {}, siteTimes: { [D(3)]: { [SITE]: '07:00' } } });
  const stale = await readAt(U.B, AK);
  await ops();
  const a = await readAt(U.L3, AK);
  const copy = clone(a.value);
  copy.siteTimes[D(3)] = { [SITE]: '07:00' };
  let r = await putRead(U.L3, AK, copy, a.read);
  let v = await blob(AK);
  assert('T10 a page that read the ops\' changes sets the site time back and clears the shop time and the note: all taken (before: none)',
    r.statusCode === 200 && same(v.siteTimes[D(3)], { [SITE]: '07:00' }), show(r) + ' ' + JSON.stringify(v.siteTimes));
  // (guard) A copy read before the ops: the ops' changes stand.
  await fresh();
  await seed(AK, { version: 1, assignments: {}, siteTimes: { [D(3)]: { [SITE]: '07:00' } } });
  const old = await readAt(U.B, AK);
  await ops();
  r = await putRead(U.B, AK, old.value, old.read);
  v = await blob(AK);
  assert('(guard) T10 a copy read before the ops: the ops\' time, shop time and note stand',
    r.statusCode === 200 && same(v.siteTimes[D(3)], { [SITE]: '08:00', [SHOP]: '06:00', [NOTE]: 'Bring the test roller' }), show(r) + ' ' + JSON.stringify(v.siteTimes));
  void stale;
  // A page of build 0 (no read sent) with a booking on the board: an op on
  // the times moves the bookings' _l, which the page holds.
  await fresh();
  await put(U.B, AK, { version: 1, assignments: { [D(3)]: [bk('t1', 'Pat Example', JOB1)] }, siteTimes: { [D(3)]: { [SITE]: '07:00' } } });
  const before0 = await readVal(U.B, AK);
  await ops();
  const b0 = await readVal(U.L3, AK);
  const c0 = clone(b0);
  c0.siteTimes[D(3)] = { [SITE]: '07:00' };
  r = await put(U.L3, AK, c0);
  v = await blob(AK);
  assert('T10 build 0, a booking on the board: the page that read the ops sets the time back and clears the rest; taken (before: none)',
    r.statusCode === 200 && same(v.siteTimes[D(3)], { [SITE]: '07:00' }) && typeof byId(b0, 't1')._l === 'string' && byId(b0, 't1')._l > byId(before0, 't1')._l,
    show(r) + ' ' + JSON.stringify(v.siteTimes) + ' ' + JSON.stringify([byId(before0, 't1'), byId(b0, 't1')]));
  // A note an op cleared: build 1 sets it again after reading the clear (taken);
  // build 0's copy holding it (a cache put back over a fresh read) does not bring it back.
  await post(U.A, AK, { rid: newRid(), op: 'note-set', date: D(3), key: NOTE, value: 'First note' });
  await post(U.A, AK, { rid: newRid(), op: 'note-clear', date: D(3), key: NOTE });
  const g0 = await readVal(U.L3, AK);
  const replay = clone(g0);
  replay.siteTimes[D(3)] = Object.assign({}, replay.siteTimes[D(3)], { [NOTE]: 'First note' });
  r = await put(U.L3, AK, replay);
  v = await blob(AK);
  const replayKept = r.statusCode === 200 && !(NOTE in (v.siteTimes[D(3)] || {}));
  const g1 = await readAt(U.L3, AK);
  const typed = clone(g1.value);
  typed.siteTimes[D(3)] = Object.assign({}, typed.siteTimes[D(3)], { [NOTE]: 'Gate code is 1000' });
  r = await putRead(U.L3, AK, typed, g1.read);
  v = await blob(AK);
  assert('T10 a note an op cleared: build 0\'s copy holding it does not bring it back; build 1, having read the clear, types a new one: taken',
    replayKept && r.statusCode === 200 && (v.siteTimes[D(3)] || {})[NOTE] === 'Gate code is 1000', show(r) + ' ' + JSON.stringify(v.siteTimes));
  // The 48 hours: an op's change older than that is no longer weighed.
  await fresh();
  await seed(AK, { version: 1, assignments: {}, siteTimes: { [D(3)]: { [SITE]: '07:00' } } });
  const old2 = await readAt(U.B, AK);
  await post(U.A, AK, { rid: newRid(), op: 'time-set', date: D(3), key: SITE, value: '08:00' });
  await q(`UPDATE record_tombstones SET deleted_at = deleted_at - interval '49 hours' WHERE company_code = $1 AND kind = 'sched_time_was'`, [CO]);
  r = await put(U.B, AK, old2.value);
  v = await blob(AK);
  assert('T10 an op\'s change of a time more than 48 hours old: a copy read before it is taken, as before the ops',
    r.statusCode === 200 && same(v.siteTimes[D(3)], { [SITE]: '07:00' }), show(r) + ' ' + JSON.stringify(v.siteTimes));
}

// ── T11: machines go with the person who runs them ───────────────────────
async function testMachinesFollow() {
  await fresh();
  const add = (booking, id, date = D(3)) => post(U.A, AK, { rid: newRid(), op: 'add', date, id, booking });
  const set = (id, fields, date = D(3)) => post(U.A, AK, { rid: newRid(), op: 'set', date, id, fields });
  const made = [
    await add({ resource: 'Pat Example', kind: 'emp', ...JOB1 }, 'f1'),
    await add({ resource: 'Test Loader 10', kind: 'equip', op: 'Pat Example', ...JOB1 }, 'fm1'),
    await add({ resource: 'Lee Sample', kind: 'emp', ...JOB1, costCode: '100' }, 'f2'),
    await add({ resource: 'Test Roller 20', kind: 'equip', op: 'Lee Sample', ...JOB1, costCode: '100' }, 'fm2'),
  ];
  assert('T11 set up: two people, each with a machine', made.every(x => x.statusCode === 200 && x.body.outcome === 'added'), made.map(show).join(' | '));
  let r = await set('f1', { jobId: JOB2.jobId, jobName: JOB2.jobName });
  let v = await blob(AK);
  const notes = await notesOf('sched_booking', AK);
  assert('T11 a person moved to another job: the machine they run there goes with them, answered moved, with its own history note (before: left behind)',
    r.statusCode === 200 && same(r.body.moved, ['fm1']) && byId(v, 'fm1').jobId === JOB2.jobId && byId(v, 'fm1').jobName === JOB2.jobName
    && byId(v, 'fm1').op === 'Pat Example' && notes.some(n => n.record_id === 'fm1' && n.snapshot.after && n.snapshot.after.jobId === JOB2.jobId),
    show(r) + ' ' + JSON.stringify(byId(v, 'fm1')) + ' ' + JSON.stringify(notes.map(n => [n.record_id, n.snapshot])));
  r = await set('f1', { resource: 'Kim Placeholder' }, D(3));
  v = await blob(AK);
  assert('T11 a person\'s booking handed to another: their machine\'s operator is the new person (before: the old one, not booked there)',
    r.statusCode === 200 && same(r.body.moved, ['fm1']) && byId(v, 'fm1').op === 'Kim Placeholder', show(r) + ' ' + JSON.stringify(byId(v, 'fm1')));
  r = await add({ resource: 'Lee Sample', kind: 'emp', ...JOB1, costCode: '200' });
  v = await blob(AK);
  assert('T11 a person re-tagged to another cost code (the page\'s placeOnJob): their machine goes to that code too (before: left on 100)',
    r.statusCode === 200 && r.body.outcome === 'retagged' && same(r.body.moved, ['fm2']) && byId(v, 'fm2').costCode === '200', show(r) + ' ' + JSON.stringify(byId(v, 'fm2')));
  // A machine of theirs already on the job they go to: refused, nothing written.
  const stored = await blob(AK);
  stored.assignments[D(3)].push(mc('fm3', 'Test Roller 20', 'Lee Sample', JOB1, '300'));
  await seed(AK, stored);
  const v0 = await ver(AK);
  r = await set('f2', { costCode: '300' });
  assert('T11 a move that would put their machine on that job twice: refused, nothing written',
    r.statusCode === 409 && r.body.detail === 'Test Roller 20 is already on that job that day' && (await ver(AK)) === v0, show(r));
  // A machine of theirs on another code of the job is not theirs here: it stays (pairedWith by cost code).
  const s2 = await blob(AK);
  s2.assignments[D(3)] = s2.assignments[D(3)].filter(b => b.id !== 'fm3');
  s2.assignments[D(3)].push(mc('fm4', 'Test Truck 40', 'Lee Sample', JOB1, '400'));
  await seed(AK, s2);
  r = await set('f2', { jobId: JOB2.jobId, jobName: JOB2.jobName });
  v = await blob(AK);
  assert('T11 a machine with them on another cost code of that job stays where it is',
    r.statusCode === 200 && same(r.body.moved, ['fm2']) && byId(v, 'fm4').jobId === JOB1.jobId, show(r) + ' ' + JSON.stringify(byId(v, 'fm4')));
  r = await post(U.A, AK, { rid: newRid(), op: 'remove', date: D(3), id: 'f2' });
  v = await blob(AK);
  assert('T11 removing them removes the machine in their cell only', r.statusCode === 200 && same(r.body.paired, ['fm2']) && !!byId(v, 'fm4'),
    show(r) + ' ' + JSON.stringify(bookingIds(v)));
}

// ── T12: a restore is booked again ───────────────────────────────────────
async function testRestoreRules() {
  await fresh();
  // Booked before they went off (stored as the page saved them).
  await seed(AK, { version: 1, assignments: { [D(1)]: [bk('rr1', 'Max Vacation', JOB1), bk('rr2', 'Dee Offlist', JOB1), bk('rr3', 'Jo Pending', JOB1)] }, siteTimes: {} });
  const rm = [];
  for (const id of ['rr1', 'rr2', 'rr3']) rm.push(await post(U.A, AK, { rid: newRid(), op: 'remove', date: D(1), id }));
  const back = [];
  for (const id of ['rr1', 'rr2', 'rr3']) back.push(await post(U.A, AK, { rid: newRid(), op: 'restore', id }));
  const v = await blob(AK);
  assert('T12 the same login\'s restore of somebody approved off that day, or kept off the Scheduler: refused in the page\'s words (before: booked again)',
    rm.every(x => x.statusCode === 200) && back[0].statusCode === 409 && back[0].body.detail === `Max Vacation is approved off ${monD(D(1))}`
    && back[1].statusCode === 409 && back[1].body.detail === 'Dee Offlist is off the Scheduler (Manage System → Scheduler)'
    && !byId(v, 'rr1') && !byId(v, 'rr2'), back.map(show).join(' | '));
  assert('T12 a restore of somebody with a request nobody answered: booked, with the warning',
    back[2].statusCode === 200 && !!byId(v, 'rr3') && back[2].body.warning === `${monD(D(1))}: vacation · off (requested)`, show(back[2]));
  // A machine put back whose operator is not booked there now.
  await fresh();
  await post(U.A, AK, { rid: newRid(), op: 'add', date: D(3), id: 'ro1', booking: { resource: 'Pat Example', kind: 'emp', ...JOB1 } });
  await post(U.A, AK, { rid: newRid(), op: 'add', date: D(3), id: 'ro2', booking: { resource: 'Test Loader 10', kind: 'equip', op: 'Pat Example', ...JOB1 } });
  const offM = await post(U.A, AK, { rid: newRid(), op: 'remove', date: D(3), id: 'ro2' });
  const offP = await post(U.B, AK, { rid: newRid(), op: 'remove', date: D(3), id: 'ro1' });
  const r = await post(U.A, AK, { rid: newRid(), op: 'restore', id: 'ro2' });
  assert('T12 a machine put back whose operator is no longer booked there: refused (before: put back alone)',
    offM.statusCode === 200 && offP.statusCode === 200 && r.statusCode === 409
    && r.body.detail === 'Test Loader 10 goes on a job with Pat Example, who is not booked on that job and cost code that day' && !byId(await blob(AK), 'ro2'), show(r));
  // The 24 hours.
  await post(U.B, AK, { rid: newRid(), op: 'restore', id: 'ro1' });
  await post(U.A, AK, { rid: newRid(), op: 'remove', date: D(3), id: 'ro1' });
  await q(`UPDATE record_tombstones SET deleted_at = deleted_at - interval '25 hours' WHERE company_code = $1 AND kind = 'sched_booking' AND record_id = 'ro1'`, [CO]);
  const late = await post(U.A, AK, { rid: newRid(), op: 'restore', id: 'ro1' });
  assert('T12 a restore more than 24 hours after the delete: refused', late.statusCode === 409 && !byId(await blob(AK), 'ro1'), show(late));
  // Facts unread: 503.
  await post(U.A, AK, { rid: newRid(), op: 'add', date: D(5), id: 'ro5', booking: { resource: 'Ray Testman', kind: 'emp', ...JOB2 } });
  await post(U.A, AK, { rid: newRid(), op: 'remove', date: D(5), id: 'ro5' });
  before = async t => { if (/FROM\s+timesheet_entries/.test(t)) throw new Error('read failed (test)'); return null; };
  const unread = await post(U.A, AK, { rid: newRid(), op: 'restore', id: 'ro5' });
  before = null;
  assert('T12 a restore with time off unread: 503, nothing put back', unread.statusCode === 503 && !byId(await blob(AK), 'ro5'), show(unread));
  // The person's tombstone changed between its first read and the write: nothing put back half-way.
  await post(U.A, AK, { rid: newRid(), op: 'add', date: D(6), id: 'rh1', booking: { resource: 'Kim Placeholder', kind: 'emp', ...JOB1 } });
  await post(U.A, AK, { rid: newRid(), op: 'add', date: D(6), id: 'rh2', booking: { resource: 'Test Loader 10', kind: 'equip', op: 'Kim Placeholder', ...JOB1 } });
  await post(U.A, AK, { rid: newRid(), op: 'remove', date: D(6), id: 'rh1' });
  before = async (t, vals) => (/SELECT snapshot FROM record_tombstones/.test(t) && vals.includes('rh1') ? { rows: [{ snapshot: { group: D(6) } }] } : null);
  const half = await post(U.A, AK, { rid: newRid(), op: 'restore', id: 'rh1' });
  before = null;
  const hv = await blob(AK);
  assert('T12 a restore whose tombstone names a machine it did not read: refused, nothing put back',
    half.statusCode === 409 && !byId(hv, 'rh1') && !byId(hv, 'rh2'), show(half) + ' ' + JSON.stringify(bookingIds(hv)));
}

// ── T13: names as the roster has them ────────────────────────────────────
async function testNames() {
  await fresh();
  const add = (date, booking) => post(U.A, AK, { rid: newRid(), op: 'add', date, booking });
  const kept = await add(D(3), { resource: 'DEE  offlist', kind: 'emp', ...JOB1 });
  const off = await add(D(1), { resource: ' max vacation ', kind: 'emp', ...JOB1 });
  const opOff = await add(D(3), { resource: 'Test Loader 10', kind: 'equip', op: 'dee offlist', ...JOB1 });
  assert('T13 a name typed in another case or spacing: still kept off, still approved off, as an operator too (before: booked)',
    kept.statusCode === 409 && kept.body.detail === 'Dee Offlist is off the Scheduler (Manage System → Scheduler)'
    && off.statusCode === 409 && off.body.detail === `Max Vacation is approved off ${monD(D(1))}`
    && opOff.statusCode === 409 && opOff.body.detail === 'Dee Offlist is off the Scheduler (Manage System → Scheduler)', [kept, off, opOff].map(show).join(' | '));
  const pat = await add(D(3), { resource: 'pat  EXAMPLE', kind: 'emp', ...JOB1 });
  const again = await add(D(3), { resource: 'Pat Example', kind: 'emp', ...JOB1 });
  const nobody = await add(D(3), { resource: 'Test Nobody', kind: 'emp', ...JOB1 });
  const v = await blob(AK);
  assert('T13 a person is booked as the roster spells them, so one a day holds; somebody not on the roster: refused',
    pat.statusCode === 200 && byId(v, pat.body.id).resource === 'Pat Example' && again.statusCode === 200 && again.body.outcome === 'exists'
    && nobody.statusCode === 409 && nobody.body.detail === 'Test Nobody is not on the roster', [pat, again, nobody].map(show).join(' | '));
  const handed = await post(U.A, AK, { rid: newRid(), op: 'set', date: D(3), id: pat.body.id, fields: { resource: 'kim placeholder' } });
  const handedOff = await post(U.A, AK, { rid: newRid(), op: 'set', date: D(3), id: pat.body.id, fields: { resource: 'dee offlist' } });
  assert('T13 a booking handed to a name in another case: the roster\'s spelling; to a kept-off one so typed: refused',
    handed.statusCode === 200 && byId(await blob(AK), pat.body.id).resource === 'Kim Placeholder' && handedOff.statusCode === 409, show(handed) + ' | ' + show(handedOff));
}

// ── T14: what readers are sent ───────────────────────────────────────────
async function testReaderShape() {
  await fresh();
  await post(U.A, AK, { rid: newRid(), op: 'add', date: D(3), id: 'h1', booking: { resource: 'Pat Example', kind: 'emp', ...JOB1 } });
  await post(U.L3, CK, { rid: newRid(), op: 'add', id: 'crH1', crew: { name: 'Test Crew Hidden', members: [{ name: 'Pat Example', kind: 'emp' }] } });
  const one = await get(U.A, AK);
  const crews = await get(U.A, CK);
  const batch = await call(H, 'GET', { key: '_batch', keys: `${AK},${CK}` }, { user: U.A });
  const hidden = ['_c', '_t', '_r', '_a', '_ab'];
  const clean = e => e && typeof e._l === 'string' && hidden.every(k => !(k in e));
  const stored = await blob(AK);
  assert('T14 a GET of the bookings or crews, one key or in a batch: each entry with its _l, without who added it or when (before: _a, _ab, _c, _t sent)',
    clean(byId(one.body.value, 'h1')) && clean(crews.body.value.crews[0]) && clean(byId(batch.body.values[AK], 'h1')) && clean(batch.body.values[CK].crews[0])
    && typeof byId(stored, 'h1')._c === 'string', JSON.stringify([byId(one.body.value, 'h1'), crews.body.value.crews[0], batch.body.values, byId(stored, 'h1')]));
  // The board: a job's bid as shares, never dollars; the percentages the same.
  const jobs = [{ division: 'turf', id: 'j1', bidValue: 3000, subCodes: [{ key: 'a', bidValue: 1000, pctComplete: 50 }, { key: 'b', bidValue: 2000, pctComplete: 20 }] },
    { division: 'turf', id: 'j2', bidValue: 0, subCodes: [{ key: 'c', bidValue: 0, pctComplete: 10 }] }, { division: 'dust', id: 'c1', subCodes: [] }];
  const shares = BOARD.bidShares ? BOARD.bidShares(jobs) : jobs;
  const P = pageFns(['weightedPct'], { isDone: c => !!c.isComplete });
  const pct = list => list.map(j => (j.subCodes.length ? Math.round(P.weightedPct(j.subCodes) * 1000) / 1000 : null));
  assert('T14 the board GET sends each sub code\'s share of its job\'s bid and the job as 1: no dollars, the page\'s % complete the same (before: dollars)',
    !!BOARD.bidShares && shares[0].bidValue === 1 && shares[0].subCodes[0].bidValue === 1 / 3 && shares[0].subCodes[1].bidValue === 2 / 3
    && shares[1].bidValue === 0 && shares[1].subCodes[0].bidValue === 0 && same(pct(jobs), pct(shares)),
    JSON.stringify(shares) + ' ' + JSON.stringify([pct(jobs), pct(shares)]));
  const b = await boardGet(U.A, OFFICE_TODAY);
  const big = (b.body.jobs || []).filter(j => j.bidValue > 1 || (j.subCodes || []).some(c => c.bidValue > 1));
  assert('T14 the board GET answers with no bid over 1', b.statusCode === 200 && big.length === 0, JSON.stringify(big).slice(0, 400));
}

// ── T15: the rest of the one-at-a-time rules ─────────────────────────────
async function testSetRules() {
  await fresh();
  const add = (booking, id, date = D(3)) => post(U.A, AK, { rid: newRid(), op: 'add', date, id, booking });
  const set = (id, fields, date = D(3)) => post(U.A, AK, { rid: newRid(), op: 'set', date, id, fields });
  await add({ resource: 'Pat Example', kind: 'emp', ...JOB1 }, 'x1');
  await add({ resource: 'Lee Sample', kind: 'emp', ...JOB1 }, 'x2');
  await add({ resource: 'Test Loader 10', kind: 'equip', op: 'Pat Example', ...JOB1 }, 'x3');
  const stored = await blob(AK);
  stored.assignments[D(3)].push(bk('x4', 'Ray Testman', { division: 'trucking', jobId: 'tq1', jobName: 'Test Haul Job' }));
  await seed(AK, stored);
  const v0 = await ver(AK);
  const otherDay = await set('x1', { half: true }, D(4));
  const twice = await set('x2', { resource: 'Pat Example' });
  const alone = await set('x3', { jobId: JOB2.jobId, jobName: JOB2.jobName });
  const truck = await set('x4', { costCode: '100' });
  const opCell = await add({ resource: 'Test Roller 20', kind: 'equip', op: 'Lee Sample', ...JOB1, costCode: '300' });
  assert('T15 a set naming another day than the booking\'s: 409, the booking in the answer',
    otherDay.statusCode === 409 && otherDay.body.entry && otherDay.body.entry.id === 'x1', show(otherDay));
  assert('T15 a set handing a booking to somebody on that job that day: refused', twice.statusCode === 409 && twice.body.detail === 'Pat Example is already on that job that day', show(twice));
  assert('T15 a set moving a machine away from its operator: refused', alone.statusCode === 409
    && alone.body.detail === 'Test Loader 10 goes on a job with Pat Example, who is not booked on that job and cost code that day', show(alone));
  assert('T15 a set on a booking stored on a trucking job: refused', truck.statusCode === 409 && truck.body.detail === 'Hauls are changed on the dispatch board', show(truck));
  assert('T15 a machine on a cost code its operator is not on: refused (the cost code counts)', opCell.statusCode === 409
    && opCell.body.detail === 'Test Roller 20 goes on a job with Lee Sample, who is not booked on that job and cost code that day' && (await ver(AK)) === v0, show(opCell));
  // A whole save of the wrong shape; an empty note; a crew removed with a stale expect.
  const v1 = await ver(AK);
  const shape = [await put(U.A, AK, { version: 1, assignments: [] }), await put(U.A, CK, { version: 1, crews: {} }), await put(U.A, AK, { version: 1, assignments: {}, siteTimes: [] })];
  assert('T15 a whole save of a shape the board is not: 400, nothing saved', shape.every(x => x.statusCode === 400) && (await ver(AK)) === v1, shape.map(show).join(' | '));
  const note = await post(U.A, AK, { rid: newRid(), op: 'note-set', date: D(3), key: 'note¦turf::tj100', value: '   ' });
  assert('T15 a note-set of nothing: 400 (a clear is note-clear)', note.statusCode === 400, show(note));
  await post(U.L3, CK, { rid: newRid(), op: 'add', id: 'crX1', crew: { name: 'Test Crew Expect', members: [{ name: 'Pat Example', kind: 'emp' }] } });
  await post(U.L3, CK, { rid: newRid(), op: 'set', id: 'crX1', fields: { name: 'Test Crew Expect B' } });
  const staleRm = await post(U.L3, CK, { rid: newRid(), op: 'remove', id: 'crX1', expect: { id: 'crX1', name: 'Test Crew Expect', members: [{ name: 'Pat Example', kind: 'emp' }] } });
  assert('T15 a crew removed with what it was before a change since: 409, the crew kept',
    staleRm.statusCode === 409 && crewIds(await blob(CK)).includes('crX1'), show(staleRm));
  // Gone bookings: thirty days.
  await post(U.A, AK, { rid: newRid(), op: 'remove', date: D(3), id: 'x2' });
  await q(`UPDATE record_tombstones SET deleted_at = deleted_at - interval '31 days' WHERE company_code = $1 AND kind = 'sched_booking' AND record_id = 'x2'`, [CO]);
  const b = await boardGet(U.A, OFFICE_TODAY);
  assert('T15 a booking deleted more than 30 days ago is not in goneBookings', b.statusCode === 200 && Array.isArray(b.body.goneBookings) && !b.body.goneBookings.includes('x2'),
    JSON.stringify(b.body.goneBookings));
  // The office's day: at 8 pm in the office, a whole day off that day is read
  // (in a zone already on the next day it would not be).
  const [ray] = await q(`SELECT id FROM employees WHERE company_code = $1 AND name = 'Ray Testman'`, [CO]);
  await q(`INSERT INTO timesheet_entries (company_code, user_id, username, employee_id, entry_type, work_date, status, time_off_type, time_off_hours)
           VALUES ($1, $2, 'se_field', $3, 'time_off', $4::date, 'approved', 'vacation', NULL)`, [CO, U.FIELD.id, ray.id, D(8)]);
  const eight = new Date(`${D(8)}T20:00:00-05:00`);
  const res = fakeRes();
  const payload = { userId: U.ADMIN.id, username: U.ADMIN.username, companyCode: CO, role: 'admin', isPlatformAdmin: true, divisionRoles: { scheduler: 'admin' } };
  await quiet(() => SE.handlePost(sqlTag, { method: 'POST', body: { rid: newRid(), op: 'add', date: D(8), booking: { resource: 'Ray Testman', kind: 'emp', ...JOB2 } }, headers: {} },
    res, payload, AK, S(AK), { now: () => eight }));
  await q(`DELETE FROM timesheet_entries WHERE company_code = $1 AND employee_id = $2 AND work_date = $3::date`, [CO, ray.id, D(8)]);
  assert('T15 the rules read time off from the office\'s today: at 8 pm there, that day\'s day off still refuses',
    res.statusCode === 409 && res.body.detail === `Ray Testman is approved off ${monD(D(8))}`, show(res));
}

(async () => {
  await other.connect();
  try {
    await setup();
    if (!SE) assert('api/lib/scheduler-entries.js is there', false, 'missing (the change adds it)');
    await group('T1 crews from two tabs', testCrews);
    await group('T2 a keepalive save', testKeepalive);
    await group('T3 a removal stays removed', testRemoveSticks);
    await group('T3a Ctrl+Z', testUndo);
    await group('T3b the gone lists', testGoneLists);
    await group('T4 the rules', testRules);
    await group('T4a paired machines', testPaired);
    await group('who may do what', testLevels);
    await group('receipts, leases and races', testReceiptsAndRaces);
    await group('T6 readers', testReaders);
    await group('T7 the known limit', testLimit);
    await group('T8 a tab\'s own adds', testOwnAdds);
    await group('T9 the version read', testReadSent);
    await group('T10 times after an op', testTimesAfterOps);
    await group('T11 machines go with their operator', testMachinesFollow);
    await group('T12 a restore is booked again', testRestoreRules);
    await group('T13 names as the roster has them', testNames);
    await group('T14 what readers are sent', testReaderShape);
    await group('T15 the set rules', testSetRules);
  } finally {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await other.end();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
