#!/usr/bin/env node
'use strict';
/**
 * Driver logins one at a time, and the merge of the Truck Tracking page's
 * whole-map saves (api/driver/logins.js, api/lib/driver-logins.js), against a
 * real Postgres. Invented company (TESTCO, and TESTCO2 for a login of another
 * company), invented logins (dispatcherA, dispatcherB, testdriver1-4) and
 * invented drivers (Driver One to Driver Four).
 *
 *   T1   (regression, P19) dispatcher B links testdriver1 one at a time at
 *        8:05; dispatcher A's panel, which read the map at 8:00, saves
 *        testdriver2 at 8:10: both links are stored, and the save names
 *        testdriver1 in `kept`
 *   T1a  (guard, a known limit) B links testdriver1 from a fresh panel's save
 *        at 8:05; A's 8:00 panel saves at 8:10: testdriver1 is dropped, as
 *        today
 *   T2   (regression, P21) B unlinks testdriver1 one at a time: A's old map,
 *        which still holds it, does not link it again and lists it in
 *        `deleted`; testdriver3, linked one at a time after A read, is kept
 *        (and named in `kept`); a later link one at a time lifts the
 *        unlink's tombstone
 *   T2a  (guard) on maps stored before this change (no meta): a page's own
 *        link then unlink sticks; unlinking the last link sticks; A unlinking
 *        B's newest page link from a panel opened after it sticks; a driver
 *        merge re-points its logins
 *   T3   (regression) a login of another company or none, a driver not on the
 *        company's list (or only on the unprefixed list, which is never
 *        echoed) are refused with words; a whole save naming a driver not yet
 *        on the list lands; a Mathis rid from a page, or any rid beginning
 *        "mathis." in any letter case: 400; sales, no access:
 *        403 on both; levels 1 and 2: 403 on the op, level 3, admin, platform
 *        land; a login with no Truck Tracking role of its own: 403 on the
 *        op, its page save lands; an unlink of a login not linked: 409 Gone;
 *        expect; the stored spellings; one key a login
 *   T4   (guard) resolveDriver (api/driver/schedule.js) and driverOwnDigest
 *        read the stored map as before: with meta beside it, after a copy
 *        that spells a username in another case, after a merged save, and
 *        after every write of this suite
 *   T5   (regression) a save with `base` equal to the stored version links an
 *        unlinked login again and lifts its tombstone; without one (or with
 *        an old one) it stays unlinked and is listed in `deleted`
 *   and: a replayed rid; another login's rid; a whole save racing an op (and
 *        the other way round) lands both; six misses: an op is Busy, a whole
 *        save never; the drivers list or the logins unreadable (or the list's
 *        drivers not a list): 503, nothing written; the answers' shapes; the
 *        history notes and the 48-hour stale rule; the known limits pinned
 *        (a kept link named in `kept`); the sweep of the new kinds.
 *
 * Fails on the code before: the POST is 405 there, and a whole save writes
 * over the stored map.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a test db> node scripts/test-driver-logins-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database.
 */

const path = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'driver-logins-test-secret';
process.env.DATABASE_URL = URL;

const CO = 'TESTCO';
const CO2 = 'TESTCO2';
const LOGINS = 'fct_trucking_driver_logins';
const LISTS = 'fct_truck_division_lists';
const BOARD = 'fct_trucking_schedule';
const S = key => `${CO}:${key}`;
const pool = new Pool({ connectionString: URL, max: 10, options: '-c TimeZone=America/New_York' });

// The driver the handlers get. `before` (when set) sees each statement first
// and may throw in its place.
let before = null;
const sqlTag = async (strings, ...values) => {
  let text;
  if (typeof strings === 'string') { text = strings; values = values[0] || []; }
  else text = strings.reduce((q, s, i) => q + s + (i < values.length ? '$' + (i + 1) : ''), '');
  if (before) await before(text, values);
  return (await pool.query(text, values)).rows;
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => sqlTag };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
const ROOT = path.resolve(__dirname, '..');
const handler = require(path.join(ROOT, 'api/driver/logins.js'));
const sched = require(path.join(ROOT, 'api/driver/schedule.js'));
const digests = require(path.join(ROOT, 'api/lib/mathis-digests.js'));
const E = require(path.join(ROOT, 'api/lib/blob-entries.js'));
const hooks = E.hooks;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 900) : ''}`); }
}
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const CONSOLE = { warn: console.warn, error: console.error, log: console.log };
let quietDepth = 0;
const quiet = async fn => {
  if (quietDepth++ === 0) { console.warn = () => {}; console.error = () => {}; console.log = () => {}; }
  try { return await fn(); } finally { if (--quietDepth === 0) Object.assign(console, CONSOLE); }
};
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const canon = v => (Array.isArray(v) ? v.map(canon)
  : isObj(v) ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const show = r => (r ? `${r.statusCode} ${JSON.stringify(r.body)}` : String(r));

// ── People ───────────────────────────────────────────────────────────────
// roles: the division_roles map as stored (null: an account with no map);
// divisions: users.divisions; role: users.role; plat: a platform admin.
const PEOPLE = {
  dispatcherA: { roles: { trucking: 'level1' } },
  dispatcherB: { roles: { trucking: 'level3' } },
  truckL2:     { roles: { trucking: 'level2' } },
  truckAdmin:  { roles: { trucking: 'admin' } },
  platformOne: { roles: {}, plat: true, role: 'admin' },
  legacyTruck: { roles: null, divisions: ['trucking'], role: 'admin' },
  salesTruck:  { roles: { trucking: 'sales', turf: 'level1' } },
  turfOnly:    { roles: { turf: 'level3' } },
  truckNone:   { roles: { trucking: 'no_access', turf: 'level1' } },
  testdriver1: { roles: { driver: 'level1' } },
  TestDriver2: { roles: { driver: 'level1' } },
  testdriver3: { roles: { driver: 'level1' } },
  testdriver4: { roles: { driver: 'level1' } },
};
const OTHER = { testdriver9: { roles: { driver: 'level1' } } };
const U = {};
const LIST_VALUE = () => ({ drivers: ['Driver One', 'Driver Two', 'Driver Three', 'Driver Four'], customers: ['Test Customer One'], units: [], removed: {} });
// Shown to a company with no list of its own (api/truck-division.js); never
// a list a link may name.
const UNPREFIXED = { drivers: ['Driver Nine', 'Driver Eleven'], customers: ['Test Customer Nine'], units: [] };
let unprefixedWas;      // the unprefixed row as it was before the run
let madeCompanies = [];

async function teardown() {
  await q(`DELETE FROM record_tombstones WHERE company_code = ANY($1) AND kind IN ('driver_login', 'driver_login_req', 'driver_login_was')`, [[CO, CO2]]);
  await q(`DELETE FROM record_tombstone_rejects WHERE company_code = ANY($1) AND kind = 'driver_login'`, [[CO, CO2]]);
  await q(`DELETE FROM blob_write_leases WHERE key = $1`, [S(LOGINS)]);
  await q(`DELETE FROM app_data WHERE key = ANY($1)`, [[S(LOGINS), S(LISTS), S(BOARD), `${CO2}:${LOGINS}`]]);
  await q(`DELETE FROM users WHERE company_code = $1 AND username = ANY($2)`, [CO, Object.keys(PEOPLE)]);
  await q(`DELETE FROM users WHERE company_code = $1 AND username = ANY($2)`, [CO2, Object.keys(OTHER)]);
}
async function setup() {
  await teardown();
  for (const [code, name] of [[CO, 'Test Company One'], [CO2, 'Test Company Two']]) {
    const made = await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3) ON CONFLICT (code) DO NOTHING RETURNING code`,
      [code, name, ['turf', 'trucking', 'driver', 'scheduler']]);
    if (made.length) madeCompanies.push(code);
  }
  const add = async (co, username, spec) => {
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, divisions, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5, $6::jsonb) RETURNING id`,
      [username, co, spec.role || 'level1', spec.divisions || null, Boolean(spec.plat), spec.roles === null ? null : JSON.stringify(spec.roles)]);
    U[username] = { id: row.id, username, co,
      token: jwt.sign({ userId: row.id, username, companyCode: co, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  };
  for (const [u, spec] of Object.entries(PEOPLE)) await add(CO, u, spec);
  for (const [u, spec] of Object.entries(OTHER)) await add(CO2, u, spec);
  const was = await q(`SELECT value FROM app_data WHERE key = $1`, [LISTS]);
  unprefixedWas = was.length ? was[0].value : undefined;
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [LISTS, JSON.stringify(UNPREFIXED)]);
  await putValue(S(LISTS), LIST_VALUE());
  await putValue(S(BOARD), { version: 1, assignments: { [TOMORROW]: [].concat(HAULS['Driver One'], HAULS['Driver Two'], HAULS['Driver Three']) }, hidden: [], deleted: {} });
}
async function finish() {
  await teardown();
  if (unprefixedWas === undefined) await q(`DELETE FROM app_data WHERE key = $1`, [LISTS]);
  else await q(`UPDATE app_data SET value = $2::jsonb WHERE key = $1`, [LISTS, JSON.stringify(unprefixedWas)]);
  if (madeCompanies.length) await q(`DELETE FROM companies WHERE code = ANY($1)`, [madeCompanies]);
}

// ── Records ──────────────────────────────────────────────────────────────
// A value as a writer before this change wrote it: NOW(), microseconds.
const putValue = (scopedKey, value, ago = '1 minute') => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - $3::interval)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [scopedKey, JSON.stringify(value), ago]);
const seed = (map, extra) => putValue(S(LOGINS), Object.assign({ version: 1, map }, extra || {}));
const reset = async () => {
  await q(`DELETE FROM app_data WHERE key = $1`, [S(LOGINS)]);
  await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND kind IN ('driver_login', 'driver_login_req', 'driver_login_was')`, [CO]);
  await q(`DELETE FROM record_tombstone_rejects WHERE company_code = $1 AND kind = 'driver_login'`, [CO]);
};
const stored = async () => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [S(LOGINS)]); return r.length ? r[0].value : undefined; };
const mapNow = async () => { const v = await stored(); return v && isObj(v.map) ? v.map : {}; };
const verNow = async () => {
  const r = await q(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM app_data WHERE key = $1`, [S(LOGINS)]);
  return r.length ? r[0].v : null;
};
const tombOf = async id => (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'driver_login' AND scope = $2 AND record_id = $3`,
  [CO, LOGINS, id]))[0];
const notesOf = id => q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'driver_login_was' AND record_id = $2 ORDER BY deleted_at`, [CO, id]);
const rejectsOf = id => q(`SELECT * FROM record_tombstone_rejects WHERE company_code = $1 AND kind = 'driver_login' AND record_id = $2 ORDER BY id`, [CO, id]);

// ── Requests ─────────────────────────────────────────────────────────────
function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(method, who, body, extra = {}) {
  const res = fakeRes();
  const req = { method, query: {}, body: body === undefined ? {} : body, headers: { authorization: 'Bearer ' + U[who].token } };
  if (extra.mark) req[Symbol.for('fct.mathis-call')] = true;
  try { await quiet(() => handler(req, res)); } catch (err) { res.statusCode = 599; res.body = { threw: err.message }; }
  return res;
}
const get = who => call('GET', who);
const put = (who, map, base) => call('PUT', who, base === undefined ? { map } : { map, base });
const post = (who, body, extra) => call('POST', who, body, extra);
const link = (who, username, driver, more) => post(who, Object.assign({ op: 'link', username, driver }, more || {}));
const unlink = (who, username, more) => post(who, Object.assign({ op: 'unlink', username }, more || {}));

// ── Readers ──────────────────────────────────────────────────────────────
// How the readers read the stored map: the first key matching the username
// case-insensitively with a driver (api/driver/schedule.js resolveDriver).
const refResolve = (value, username) => {
  const map = value && isObj(value.map) ? value.map : {};
  const want = String(username || '').trim().toLowerCase();
  if (!want) return null;
  for (const [u, d] of Object.entries(map)) {
    if (String(u).trim().toLowerCase() === want && typeof d === 'string' && d.trim()) return d;
  }
  return null;
};
const resolve = username => sched.resolveDriver(sqlTag, CO, username);
const ALL_NAMES = ['testdriver1', 'TESTDRIVER1', 'testdriver2', 'TestDriver2', 'testdriver3', 'testdriver4', 'dispatcherA', 'testdriver9'];
const TOMORROW = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
const HAULS = {
  'Driver One':   [{ id: 'th-100', driver: 'Driver One', unit: '101', job: 'Test Job 100', customer: 'Test Customer One', start_time: '07:00' }],
  'Driver Two':   [{ id: 'th-200', driver: 'Driver Two', unit: '102', job: 'Test Job 100', customer: 'Test Customer One', start_time: '07:00' },
                   { id: 'th-201', driver: 'Driver Two', unit: '102', job: 'Test Job 100', customer: 'Test Customer One', start_time: '12:00' }],
  'Driver Three': [{ id: 'th-300', driver: 'Driver Three', unit: '103', job: 'Test Job 100', customer: 'Test Customer One', start_time: '08:00' }],
};
const haulsOf = driver => (HAULS[driver] || []).length;
const digestOf = username => quiet(() => digests.driverOwnDigest({ sql: sqlTag, companyCode: CO, authz: { username } }));

/** The readers agree with the stored map for every login of the suite (T4). */
async function checkReaders(label) {
  const value = await stored();
  const bad = [];
  for (const name of ALL_NAMES) {
    const want = refResolve(value, name);
    const got = await resolve(name);
    if (got !== want) bad.push(`resolveDriver(${name}) ${got} ≠ ${want}`);
  }
  for (const name of ['testdriver1', 'testdriver3']) {
    const want = refResolve(value, name);
    const d = await digestOf(name);
    const ok = want === null ? d.unlinked === true : (!d.unlinked && d.assignments && d.assignments.total === haulsOf(want));
    if (!ok) bad.push(`driverOwnDigest(${name}) ${JSON.stringify(d.unlinked ? 'unlinked' : d.assignments)} for ${want}`);
  }
  assert(`T4 the readers read the stored map as before (${label})`, !bad.length, bad.join('; '));
}
/** One key a login in the stored map. */
async function oneKeyEach() {
  const keys = Object.keys(await mapNow()).map(k => k.trim().toLowerCase());
  return new Set(keys).size === keys.length;
}

// ── T1, T1a: a link another person made since the panel read ─────────────
async function testT1() {
  await reset();
  const panelA = await get('dispatcherA');                                         // 8:00
  const rB = await link('dispatcherB', 'testdriver1', 'Driver One');             // 8:05
  assert('T1 8:05 B links testdriver1 → Driver One one at a time: 200 with the link',
    rB.statusCode === 200 && rB.body.ok === true && rB.body.username === 'testdriver1' && rB.body.driver === 'Driver One' && typeof rB.body.version === 'string', show(rB));
  const mapA = Object.assign({}, panelA.body.map, { testdriver2: 'Driver Three' });
  const rA = await put('dispatcherA', mapA);                                       // 8:10
  assert('T1 8:10 A\'s panel (read at 8:00) saves testdriver2 → Driver Three: 200 { ok, count: 2 }',
    rA.statusCode === 200 && rA.body.ok === true && rA.body.count === 2 && rA.body.deleted === undefined, show(rA));
  assert('T1 …and the answer names testdriver1 in `kept`: a link its map did not carry that stays',
    rA.statusCode === 200 && same(rA.body.kept, ['testdriver1']), show(rA));
  assert('T1 both links are stored (testdriver1 is not dropped by A\'s older map)',
    same(await mapNow(), { testdriver1: 'Driver One', testdriver2: 'Driver Three' }), JSON.stringify(await mapNow()));
  assert('T1 testdriver1 signs in to Driver One\'s hauls, TestDriver2 to Driver Three\'s',
    await resolve('testdriver1') === 'Driver One' && await resolve('TestDriver2') === 'Driver Three');
  const v = await stored();
  assert('T1 meta beside the map: testdriver1 linked one at a time (c and t), testdriver2 by a page (t only)',
    v && isObj(v.meta) && v.meta.testdriver1 && typeof v.meta.testdriver1.c === 'string' && typeof v.meta.testdriver1.t === 'string'
    && v.meta.testdriver2 && v.meta.testdriver2.c === undefined && typeof v.meta.testdriver2.t === 'string' && v.version === 1, JSON.stringify(v));
  await checkReaders('T1');

  // T1a: the same, with B's link made from a panel: dropped, as today.
  await reset();
  const panelA2 = await get('dispatcherA');                                        // 8:00
  const panelB2 = await get('dispatcherB');
  const rB2 = await put('dispatcherB', Object.assign({}, panelB2.body.map, { testdriver1: 'Driver One' }));   // 8:05
  const rA2 = await put('dispatcherA', Object.assign({}, panelA2.body.map, { testdriver2: 'Driver Three' })); // 8:10
  assert('T1a (a known limit, pinned) a link B made from a panel at 8:05 is dropped by A\'s 8:00 panel at 8:10, as today',
    rB2.statusCode === 200 && rA2.statusCode === 200 && same(await mapNow(), { testdriver2: 'Driver Three' }), JSON.stringify(await mapNow()));
  await checkReaders('T1a');
}

// ── T2, T2a: unlinks ─────────────────────────────────────────────────────
async function testT2() {
  await reset();
  await link('dispatcherB', 'testdriver1', 'Driver One');
  const panelA = await get('dispatcherA');
  const rU = await unlink('dispatcherB', 'testdriver1');
  assert('T2 B unlinks testdriver1 one at a time: 200, driver null',
    rU.statusCode === 200 && rU.body.ok === true && rU.body.username === 'testdriver1' && rU.body.driver === null, show(rU));
  const t = await tombOf('testdriver1');
  assert('T2 the unlink leaves a driver_login tombstone: the username, its driver, via op, by B',
    t && t.via === 'op' && t.deleted_by === 'dispatcherB' && t.division === 'trucking'
    && t.snapshot && t.snapshot.username === 'testdriver1' && t.snapshot.driver === 'Driver One', JSON.stringify(t));
  const rL3 = await link('dispatcherB', 'testdriver3', 'Driver Three');
  const rA = await put('dispatcherA', panelA.body.map);
  assert('T2 A\'s old map, which still holds testdriver1, saves: 200 with deleted [testdriver1], count 1',
    rA.statusCode === 200 && rA.body.ok === true && same(rA.body.deleted, ['testdriver1']) && rA.body.count === 1, show(rA));
  assert('T2 testdriver1 is not linked again, and testdriver3 (linked after A read) is kept',
    rL3.statusCode === 200 && same(await mapNow(), { testdriver3: 'Driver Three' }), JSON.stringify(await mapNow()));
  assert('T2 …and the answer names testdriver3 in `kept`', same(rA.body.kept, ['testdriver3']), show(rA));
  const rej = await rejectsOf('testdriver1');
  assert('T2 the refused re-link is in the reject log as deleted, by A',
    rej.length === 1 && rej[0].answer === 'deleted' && rej[0].username === 'dispatcherA' && rej[0].via === 'whole-save'
    && rej[0].payload && rej[0].payload.driver === 'Driver One', JSON.stringify(rej));
  assert('T2 testdriver1 now signs in to nobody\'s hauls', await resolve('testdriver1') === null);
  const again = await put('dispatcherA', panelA.body.map);
  assert('T2 the same old map saved again: still not linked, listed again',
    again.statusCode === 200 && same(again.body.deleted, ['testdriver1']) && same(await mapNow(), { testdriver3: 'Driver Three' }), show(again));
  // A link one at a time of a login unlinked one at a time lifts the
  // unlink's tombstone: once a panel has taken the link off again (with the
  // version it read), a later page link of that login lands as any does.
  const relink = await link('dispatcherB', 'testdriver1', 'Driver Two');
  const left = await tombOf('testdriver1');
  const panelV = await get('dispatcherA');
  const offAgain = Object.assign({}, panelV.body.map);
  delete offAgain.testdriver1;
  const rOff = await put('dispatcherA', offAgain, panelV.body.version);
  const rOn = await put('dispatcherA', Object.assign({}, offAgain, { testdriver1: 'Driver Four' }));
  assert('T2 a link one at a time lifts the unlink\'s tombstone: a later page link of that login lands, nothing set aside',
    relink.statusCode === 200 && !left && rOff.statusCode === 200 && rOn.statusCode === 200 && rOn.body.deleted === undefined
    && (await mapNow()).testdriver1 === 'Driver Four', show(relink) + show(rOn) + JSON.stringify(left));
  await checkReaders('T2');
}

async function testT2a() {
  // A page's own link, then its unlink, from one panel.
  await reset();
  await seed({});
  const panel = Object.assign({}, (await get('dispatcherA')).body.map);
  panel.testdriver1 = 'Driver One';
  const r1 = await put('dispatcherA', panel);
  delete panel.testdriver1;
  const r2 = await put('dispatcherA', panel);
  assert('T2a a page\'s own link then unlink from one panel: the unlink sticks',
    r1.statusCode === 200 && r2.statusCode === 200 && same(await mapNow(), {}), JSON.stringify(await mapNow()));

  // Unlinking the last link, on a map stored before this change.
  await seed({ testdriver1: 'Driver One' });
  const p2 = Object.assign({}, (await get('dispatcherA')).body.map);
  delete p2.testdriver1;
  const r3 = await put('dispatcherA', p2);
  assert('T2a unlinking the last link (a map with no meta) sticks: count 0',
    r3.statusCode === 200 && r3.body.count === 0 && same(await mapNow(), {}), show(r3));
  const notes = await notesOf('testdriver1');
  assert('notes: a page unlink leaves a 48-hour note with the driver, and no tombstone (a later page link works)',
    notes.length >= 1 && notes[notes.length - 1].via === 'whole-save' && notes[notes.length - 1].snapshot.before.driver === 'Driver One'
    && !(await tombOf('testdriver1')), JSON.stringify(notes));
  const r3b = await put('dispatcherA', { testdriver1: 'Driver Two' });
  assert('T2a …and the page links it again: lands', r3b.statusCode === 200 && same(await mapNow(), { testdriver1: 'Driver Two' }), show(r3b));

  // B's newest page link, unlinked by A from a panel opened after it.
  await seed({ testdriver1: 'Driver One' });
  const pB = Object.assign({}, (await get('dispatcherB')).body.map, { testdriver3: 'Driver Three' });
  await put('dispatcherB', pB);
  const pA = Object.assign({}, (await get('dispatcherA')).body.map);
  delete pA.testdriver3;
  const r4 = await put('dispatcherA', pA);
  assert('T2a A unlinks B\'s newest page link from a panel opened after it: the unlink sticks',
    r4.statusCode === 200 && same(await mapNow(), { testdriver1: 'Driver One' }), JSON.stringify(await mapNow()));

  // A driver merge in Manage Lists re-points the merged name's logins.
  await seed({ testdriver1: 'Driver Two', TestDriver2: 'Driver Two', testdriver3: 'Driver Three' });
  const pM = Object.assign({}, (await get('dispatcherA')).body.map);
  for (const u of Object.keys(pM)) if (pM[u] === 'Driver Two') pM[u] = 'Driver One';
  const r5 = await put('dispatcherA', pM);
  assert('T2a a driver merge re-points its logins (the usernames stay, with the new driver)',
    r5.statusCode === 200 && same(await mapNow(), { testdriver1: 'Driver One', TestDriver2: 'Driver One', testdriver3: 'Driver Three' }), JSON.stringify(await mapNow()));
  await checkReaders('T2a');
}

// ── T3: who, and what may be linked ──────────────────────────────────────
async function testT3() {
  await reset();
  let r = await link('dispatcherB', 'testdriver9', 'Driver One');
  assert('T3 a login of another company is refused: 400 "That login is not one of this company\'s"',
    r.statusCode === 400 && r.body.error === 'Invalid' && /not one of this company's/.test(r.body.detail) && (await stored()) === undefined, show(r));
  r = await link('dispatcherB', 'nobodyhere', 'Driver One');
  assert('T3 a username no login has is refused the same way', r.statusCode === 400 && /not one of this company's/.test(r.body.detail), show(r));
  r = await link('dispatcherB', 'testdriver1', 'Driver Ten');
  assert('T3 a driver not on the drivers list is refused: "Driver Ten is not on the Truck Tracking drivers list"',
    r.statusCode === 400 && r.body.detail === 'Driver Ten is not on the Truck Tracking drivers list.' && (await stored()) === undefined, show(r));
  r = await link('dispatcherB', 'testdriver1', 'Driver Nine');
  const text = JSON.stringify(r.body);
  assert('T3 a driver only on the unprefixed list is refused, and nothing else of that list is in the answer',
    r.statusCode === 400 && /Driver Nine is not on the Truck Tracking drivers list/.test(r.body.detail)
    && !/Driver Eleven|Test Customer Nine/.test(text), text);
  await q(`DELETE FROM app_data WHERE key = $1`, [S(LISTS)]);
  r = await link('dispatcherB', 'testdriver1', 'Driver Nine');
  const r2 = await link('dispatcherB', 'testdriver1', 'Driver One');
  assert('T3 a company with no drivers list of its own has no driver a link may name (the unprefixed list is not read)',
    r.statusCode === 400 && r2.statusCode === 400 && /Driver One is not on/.test(r2.body.detail) && !/Driver Eleven/.test(JSON.stringify(r.body)), show(r) + show(r2));
  await putValue(S(LISTS), LIST_VALUE());

  r = await put('dispatcherA', { testdriver4: 'Driver Twelve' });
  assert('T3 a whole save naming a driver not yet on the list lands (the page adds the driver and its link at once)',
    r.statusCode === 200 && same(await mapNow(), { testdriver4: 'Driver Twelve' }), show(r));

  // The spellings: the login's own and the list's; one key a login.
  await seed({ TestDriver1: 'Driver Two', testdriver3: 'Driver Three' });
  r = await link('dispatcherB', ' TESTDRIVER1 ', 'driver one');
  assert('T3 a link names the login and the driver in their stored spellings, whatever case was typed',
    r.statusCode === 200 && r.body.username === 'testdriver1' && r.body.driver === 'Driver One', show(r));
  assert('T3 …and the login\'s other-case key is dropped in the same write (one key a login)',
    same(await mapNow(), { testdriver1: 'Driver One', testdriver3: 'Driver Three' }) && await oneKeyEach(), JSON.stringify(await mapNow()));
  const notes = await notesOf('testdriver1');
  assert('T3 a link that replaces another driver leaves a note keeping the old driver (via op)',
    notes.length === 1 && notes[0].via === 'op' && notes[0].snapshot.before.driver === 'Driver Two' && notes[0].snapshot.after.driver === 'Driver One',
    JSON.stringify(notes.map(n => [n.via, n.snapshot])));
  await checkReaders('T3 spellings');

  // expect.
  r = await link('dispatcherB', 'testdriver3', 'Driver Four', { expect: 'Driver Two' });
  assert('T3 expect not the login\'s driver: 409 Conflict naming the stored driver, nothing written',
    r.statusCode === 409 && r.body.error === 'Conflict' && r.body.driver === 'Driver Three' && (await mapNow()).testdriver3 === 'Driver Three', show(r));
  r = await link('dispatcherB', 'testdriver3', 'Driver Four', { expect: 'Driver Three' });
  assert('T3 expect the login\'s driver: lands', r.statusCode === 200 && (await mapNow()).testdriver3 === 'Driver Four', show(r));
  r = await link('dispatcherB', 'testdriver4', 'Driver Four', { expect: null });
  assert('T3 expect null for a login not linked: lands', r.statusCode === 200 && (await mapNow()).testdriver4 === 'Driver Four', show(r));
  r = await unlink('dispatcherB', 'testdriver4', { expect: 'Driver One' });
  assert('T3 an unlink with the wrong expect: 409 Conflict, still linked', r.statusCode === 409 && (await mapNow()).testdriver4 === 'Driver Four', show(r));
  r = await unlink('dispatcherB', 'testdriver2');
  assert('T3 an unlink of a login not linked: 409 Gone', r.statusCode === 409 && r.body.error === 'Gone', show(r));
  const before4 = await stored();
  r = await link('dispatcherB', 'testdriver4', 'Driver Four');
  assert('T3 a link already as stored writes nothing', r.statusCode === 200 && r.body.driver === 'Driver Four' && same(await stored(), before4), show(r));

  // A Mathis card's rid.
  const card = 'mathis.' + '0123456789abcdef0123456789abcdef';
  const vBefore = await verNow();
  r = await link('dispatcherB', 'testdriver1', 'Driver Two', { rid: card });
  assert('T3 a Mathis card\'s rid sent by a page: 400, nothing written', r.statusCode === 400 && r.body.error === 'Invalid' && (await verNow()) === vBefore, show(r));
  // Any rid that begins "mathis." in any letter case, as the other stores
  // refuse it (list-entries.js, dispatch-entries.js).
  const lookalikes = ['MATHIS.' + '0123456789abcdef0123456789abcdef', 'Mathis.x', 'mathis.x'];
  const looked = [];
  for (const id of lookalikes) looked.push(await link('dispatcherB', 'testdriver1', 'Driver Two', { rid: id }));
  assert('T3 a page rid beginning "mathis." in any letter case (MATHIS.<hex>, Mathis.x, mathis.x): 400, nothing written',
    looked.every(x => x.statusCode === 400 && x.body.error === 'Invalid') && (await verNow()) === vBefore, looked.map(show).join(' | '));
  r = await post('dispatcherB', { op: 'link', username: 'testdriver1', driver: 'Driver Two', rid: card }, { mark: true });
  const tb = await q(`SELECT via FROM record_tombstones WHERE company_code = $1 AND kind = 'driver_login_req' AND record_id = $2`, [CO, card]);
  assert('T3 …the same from the action layer (its mark on the request) lands, filed as Mathis\'s',
    r.statusCode === 200 && (await mapNow()).testdriver1 === 'Driver Two' && tb.length === 1 && tb[0].via === 'mathis', show(r) + JSON.stringify(tb));

  // Who.
  const who = {};
  for (const name of ['salesTruck', 'turfOnly', 'truckNone']) {
    who[name] = [await link(name, 'testdriver1', 'Driver One'), await put(name, { testdriver1: 'Driver One' }), await get(name)];
  }
  assert('T3 sales in Truck Tracking, no Truck Tracking, and no_access: 403 on the op, the save and the read',
    Object.values(who).every(rs => rs.every(x => x.statusCode === 403)), JSON.stringify(Object.fromEntries(Object.entries(who).map(([k, v]) => [k, v.map(x => x.statusCode)]))));
  const v1 = await verNow();
  const l1 = await link('dispatcherA', 'testdriver1', 'Driver One');
  const l2 = await link('truckL2', 'testdriver1', 'Driver One');
  const u1 = await unlink('truckL2', 'testdriver1');
  assert('T3 Truck Tracking level 1 and level 2: 403 Refused on the op (link and unlink), nothing written',
    l1.statusCode === 403 && l2.statusCode === 403 && u1.statusCode === 403 && l1.body.error === 'Refused'
    && /level 3 and admins/.test(l2.body.detail) && (await verNow()) === v1, show(l1) + show(l2) + show(u1));
  const p1 = await put('dispatcherA', Object.assign({}, await mapNow(), { testdriver3: 'Driver Three' }));
  const p2 = await put('truckL2', Object.assign({}, await mapNow(), { testdriver3: 'Driver One' }));
  assert('T3 …while their page saves land, as today', p1.statusCode === 200 && p2.statusCode === 200 && (await mapNow()).testdriver3 === 'Driver One', show(p1) + show(p2));
  const a3 = await link('dispatcherB', 'testdriver3', 'Driver Two');
  const aa = await link('truckAdmin', 'testdriver3', 'Driver Three');
  const ap = await link('platformOne', 'testdriver3', 'Driver Four');
  assert('T3 level 3, admin and a platform admin: the op lands',
    a3.statusCode === 200 && aa.statusCode === 200 && ap.statusCode === 200 && (await mapNow()).testdriver3 === 'Driver Four', show(a3) + show(aa) + show(ap));
  const lg = await link('legacyTruck', 'testdriver3', 'Driver One');
  const lp = await put('legacyTruck', Object.assign({}, await mapNow(), { TestDriver2: 'Driver One' }));
  assert('T3 a login with no Truck Tracking role of its own (an old account, Truck Tracking by its list): 403 on the op, its page save lands',
    lg.statusCode === 403 && /no Truck Tracking role of its own/.test(lg.body.detail) && lp.statusCode === 200
    && (await mapNow()).testdriver3 === 'Driver Four' && (await mapNow()).TestDriver2 === 'Driver One', show(lg) + show(lp));

  // Bodies.
  const bad = [
    [{ op: 'rename', username: 'testdriver1' }, 'an unknown op'],
    [{ op: 'link', driver: 'Driver One' }, 'no username'],
    [{ op: 'link', username: 'testdriver1' }, 'a link with no driver'],
    [{ op: 'unlink', username: 'testdriver1', driver: 'Driver One' }, 'an unlink naming a driver'],
    [{ op: 'link', username: 'testdriver1', driver: 'Driver One', rid: 'has space' }, 'a malformed rid'],
    [{ op: 'link', username: 'testdriver1', driver: 'Driver One', extra: 1 }, 'an unknown field'],
    [{ op: 'link', username: 'testdriver1', driver: 'Driver One', expect: 5 }, 'an expect that is not a driver'],
  ];
  const v2 = await verNow();
  const got = [];
  for (const [body, what] of bad) { const x = await post('dispatcherB', body); if (x.statusCode !== 400 || x.body.error !== 'Invalid') got.push(`${what}: ${show(x)}`); }
  assert('T3 a malformed op: 400 Invalid with words, nothing written', !got.length && (await verNow()) === v2, got.join('; '));
  const opts = fakeRes();
  await quiet(() => handler({ method: 'OPTIONS', headers: {} }, opts));
  assert('T3 the CORS methods name POST', /POST/.test(opts.headers['access-control-allow-methods'] || ''), JSON.stringify(opts.headers));
  await checkReaders('T3');
}

// ── T4: the readers ──────────────────────────────────────────────────────
async function testT4() {
  await reset();
  await seed({ testdriver1: 'Driver One', TestDriver2: 'Driver Two' },
    { meta: { testdriver1: { c: '2026-12-20T13:00:00.000000Z', t: '2026-12-20T13:00:00.000000Z' }, testdriver2: { t: '2026-12-20T13:00:00.000000Z' } } });
  assert('T4 with meta beside the map: testdriver1 → Driver One, TESTDRIVER2 → Driver Two, testdriver3 → none',
    await resolve('TestDriver1') === 'Driver One' && await resolve('TESTDRIVER2') === 'Driver Two' && await resolve('testdriver3') === null);
  const d1 = await digestOf('testdriver1'), d3 = await digestOf('testdriver3');
  assert('T4 driverOwnDigest with meta beside the map: testdriver1 sees Driver One\'s haul, testdriver3 is not linked',
    !d1.unlinked && d1.assignments.total === 1 && d1.assignments.rows[0].unit === '101' && d3.unlinked === true, JSON.stringify([d1.assignments, d3.unlinked]));
  await checkReaders('T4 meta');

  // A copy that spells a username in another case.
  await seed({ TestDriver2: 'Driver Two' });
  let r = await put('dispatcherA', { testdriver2: 'Driver Two' });
  assert('T4 a copy spelling a username in another case: TestDriver2 still signs in to Driver Two',
    r.statusCode === 200 && await resolve('TestDriver2') === 'Driver Two' && await resolve('testdriver2') === 'Driver Two', show(r));
  await checkReaders('T4 another case');
  await seed({ TestDriver2: 'Driver Two' });
  r = await put('dispatcherA', { testdriver2: 'Driver Three' });
  assert('T4 a copy spelling a username in another case with another driver: it signs in to that driver',
    r.statusCode === 200 && await resolve('TestDriver2') === 'Driver Three', show(r));
  await checkReaders('T4 another case, another driver');

  // A merged save that changes a driver.
  await seed({ testdriver1: 'Driver One', testdriver3: 'Driver Three' });
  r = await put('dispatcherA', { testdriver1: 'Driver Two', testdriver3: 'Driver Three' });
  const d = await digestOf('testdriver1');
  assert('T4 a merged save moving testdriver1 to Driver Two: resolveDriver and driverOwnDigest follow it',
    r.statusCode === 200 && await resolve('testdriver1') === 'Driver Two' && !d.unlinked && d.assignments.total === 2, show(r) + JSON.stringify(d.assignments));
  await checkReaders('T4 merged save');
}

// ── T5: a save that names the version it read ────────────────────────────
async function testT5() {
  await reset();
  await link('dispatcherB', 'testdriver1', 'Driver One');
  await link('dispatcherB', 'testdriver3', 'Driver Three');
  const old = await get('dispatcherA');
  await unlink('dispatcherB', 'testdriver1');
  let r = await put('dispatcherA', { testdriver1: 'Driver One', testdriver3: 'Driver Three' });
  assert('T5 without base: the unlinked login stays unlinked and is listed in deleted',
    r.statusCode === 200 && same(r.body.deleted, ['testdriver1']) && same(await mapNow(), { testdriver3: 'Driver Three' }), show(r));
  r = await put('dispatcherA', { testdriver1: 'Driver One', testdriver3: 'Driver Three' }, old.body.version);
  assert('T5 with an old base (not the stored version): the same',
    r.statusCode === 200 && same(r.body.deleted, ['testdriver1']) && same(await mapNow(), { testdriver3: 'Driver Three' }) && Boolean(await tombOf('testdriver1')), show(r));
  const fresh = await get('dispatcherA');
  assert('T5 the read answers the stored version', typeof fresh.body.version === 'string' && fresh.body.version === await verNow(), JSON.stringify(fresh.body));
  r = await put('dispatcherA', Object.assign({}, fresh.body.map, { testdriver1: 'Driver One' }), fresh.body.version);
  assert('T5 with base equal to the stored version: testdriver1 is linked again and its tombstone lifted',
    r.statusCode === 200 && r.body.deleted === undefined && same(await mapNow(), { testdriver1: 'Driver One', testdriver3: 'Driver Three' })
    && !(await tombOf('testdriver1')), show(r));
  // A base the page holds to the millisecond names the version this wrote
  // (whole milliseconds): only the copy-is-the-map path links an unlinked login again.
  await unlink('dispatcherB', 'testdriver3');
  const v = await get('dispatcherA');
  const ms = String(v.body.version).slice(0, 23) + 'Z';
  r = await put('dispatcherA', Object.assign({}, v.body.map, { testdriver3: 'Driver Three' }), ms);
  assert('T5 a base read to the millisecond names the stored version (this writes whole milliseconds): testdriver3 linked again',
    /\.\d{3}000Z$/.test(v.body.version) && r.statusCode === 200 && r.body.deleted === undefined
    && (await mapNow()).testdriver3 === 'Driver Three' && !(await tombOf('testdriver3')), v.body.version + ' ' + show(r));
  // With base, the copy is the map: what it drops is removed, even a link made one at a time.
  await link('dispatcherB', 'testdriver4', 'Driver Four');
  const v2 = await get('dispatcherA');
  const m2 = Object.assign({}, v2.body.map);
  delete m2.testdriver4;
  r = await put('dispatcherA', m2, v2.body.version);
  const n4 = await notesOf('testdriver4');
  assert('T5 with base, the copy is the map: testdriver4 (linked one at a time) is removed, with a note and no tombstone',
    r.statusCode === 200 && (await mapNow()).testdriver4 === undefined && !(await tombOf('testdriver4'))
    && n4.some(n => n.via === 'whole-save' && n.snapshot.after.driver === null), show(r));
  await checkReaders('T5');
}

// ── The rest ─────────────────────────────────────────────────────────────
async function testReceipts() {
  await reset();
  const r1 = await link('dispatcherB', 'testdriver4', 'Driver Four', { rid: 'test-rid-100' });
  const v1 = await verNow();
  const r2 = await link('dispatcherB', 'testdriver4', 'Driver Four', { rid: 'test-rid-100' });
  assert('a replayed rid is answered from its receipt (replayed, the first version), nothing written again',
    r1.statusCode === 200 && r2.statusCode === 200 && r2.body.replayed === true && r2.body.version === r1.body.version && (await verNow()) === v1, show(r1) + show(r2));
  const r3 = await link('truckAdmin', 'testdriver4', 'Driver Four', { rid: 'test-rid-100' });
  assert('another login\'s rid: 409 Refused, nothing written', r3.statusCode === 409 && r3.body.error === 'Refused' && (await verNow()) === v1, show(r3));
  const r4 = await link('dispatcherB', 'testdriver4', 'Driver One', { rid: 'test-rid-100' });
  assert('the same rid for another change: 409 Refused', r4.statusCode === 409 && r4.body.error === 'Refused' && (await mapNow()).testdriver4 === 'Driver Four', show(r4));
}

async function testRaces() {
  // A whole save racing an op: the op lands between the save's read and its write.
  await reset();
  await seed({ testdriver1: 'Driver One' });
  const panelA = await get('dispatcherA');
  let fired = false;
  hooks._beforeWrite = async info => {
    if (fired || info.mode !== 'whole') return;
    fired = true;
    await link('dispatcherB', 'testdriver2', 'Driver Two');
  };
  let r;
  try { r = await put('dispatcherA', Object.assign({}, panelA.body.map, { testdriver3: 'Driver Three' })); } finally { hooks._beforeWrite = null; }
  assert('a whole save racing an op lands both (the op\'s link and the save\'s)',
    fired && r.statusCode === 200 && same(await mapNow(), { testdriver1: 'Driver One', TestDriver2: 'Driver Two', testdriver3: 'Driver Three' }), show(r) + JSON.stringify(await mapNow()));

  // An op racing a whole save.
  await reset();
  await seed({ testdriver1: 'Driver One' });
  const panelA2 = await get('dispatcherA');
  fired = false;
  hooks._beforeWrite = async info => {
    if (fired || info.mode !== 'op') return;
    fired = true;
    await put('dispatcherA', Object.assign({}, panelA2.body.map, { testdriver3: 'Driver Three' }));
  };
  try { r = await link('dispatcherB', 'testdriver2', 'Driver Two'); } finally { hooks._beforeWrite = null; }
  assert('an op racing a whole save lands both',
    fired && r.statusCode === 200 && same(await mapNow(), { testdriver1: 'Driver One', TestDriver2: 'Driver Two', testdriver3: 'Driver Three' }), show(r) + JSON.stringify(await mapNow()));

  // Six misses: an op is Busy; a whole save takes the lease and lands.
  const bump = () => q(`UPDATE app_data SET updated_at = updated_at + interval '1 millisecond' WHERE key = $1`, [S(LOGINS)]);
  hooks._retryWait = () => Promise.resolve();
  hooks._beforeWrite = async info => { if (info.mode === 'op') await bump(); };
  const vB = await mapNow();
  try { r = await link('dispatcherB', 'testdriver4', 'Driver Four'); } finally { hooks._beforeWrite = null; }
  assert('an op that misses six times: 409 Busy, nothing written', r.statusCode === 409 && r.body.error === 'Busy' && same(await mapNow(), vB), show(r));
  let misses = 0;
  hooks._beforeWrite = async info => { if (info.mode === 'whole' && misses < 6) { misses++; await bump(); } };
  try { r = await put('dispatcherA', Object.assign({}, await mapNow(), { testdriver4: 'Driver Four' })); } finally { hooks._beforeWrite = null; hooks._retryWait = null; }
  const leases = await q(`SELECT * FROM blob_write_leases WHERE key = $1`, [S(LOGINS)]);
  assert('a whole save that misses six times is never Busy: it takes the lease, lands, and leaves no lease',
    misses === 6 && r.statusCode === 200 && r.body.ok === true && (await mapNow()).testdriver4 === 'Driver Four' && leases.length === 0, show(r));
}

async function testUnreadable() {
  await reset();
  await seed({ testdriver1: 'Driver One' });
  const v = await verNow();
  const readsList = (text, values) => (values || []).some(x => x === S(LISTS));
  const readsLogins = text => /FROM users\s+WHERE company_code = \$1 AND LOWER\(username\)/.test(text);
  for (const [what, hit] of [['the drivers list', readsList], ['the company\'s logins', readsLogins]]) {
    before = async (text, values) => { if (hit(text, values)) throw new Error('connection lost (test)'); };
    let r;
    try { r = await link('dispatcherB', 'testdriver3', 'Driver Three'); } finally { before = null; }
    assert(`${what} cannot be read: 503, nothing written`, r.statusCode === 503 && (await verNow()) === v && (await mapNow()).testdriver3 === undefined, show(r));
  }
  await putValue(S(LISTS), ['not', 'a', 'list']);
  let r = await link('dispatcherB', 'testdriver3', 'Driver Three');
  assert('a drivers list stored in a form that is not a list: 503, nothing written', r.statusCode === 503 && (await verNow()) === v, show(r));
  await putValue(S(LISTS), { drivers: 'Driver Three', customers: [], units: [] });
  r = await link('dispatcherB', 'testdriver3', 'Driver Three');
  assert('a drivers list whose `drivers` is not a list: 503 (not "not on the list"), nothing written',
    r.statusCode === 503 && (await verNow()) === v, show(r));
  await putValue(S(LISTS), LIST_VALUE());
  await putValue(S(LOGINS), ['not', 'a', 'map']);
  const o = await link('dispatcherB', 'testdriver3', 'Driver Three');
  const w = await put('dispatcherA', { testdriver3: 'Driver Three' });
  assert('logins stored in a form that is not a map: the op is refused (409), the page\'s save lands over it as today',
    o.statusCode === 409 && w.statusCode === 200 && same(await mapNow(), { testdriver3: 'Driver Three' }), show(o) + show(w));
}

async function testAnswers() {
  await reset();
  let r = await put('dispatcherA', ['testdriver1']);
  const r0 = await put('dispatcherA', null);
  assert('the save\'s checks as today: a map that is not an object is 400 with the same words',
    r.statusCode === 400 && r0.statusCode === 400 && r.body.error === 'map must be an object of username → driver name', show(r));
  const big = {};
  for (let i = 0; i < 501; i++) big['testlogin' + i] = 'Driver One';
  r = await put('dispatcherA', big);
  assert('the save\'s checks as today: more than 500 links is 400', r.statusCode === 400 && /max 500/.test(r.body.error), show(r));
  r = await put('dispatcherA', { '  testdriver1  ': '  Driver One  ', testdriver3: '', testdriver4: null, ['x'.repeat(250)]: 'y'.repeat(250) });
  const m = await mapNow();
  assert('the save trims, drops an empty driver (the page\'s unlink) and keeps 200 characters, as today; answered { ok, count }',
    r.statusCode === 200 && r.body.ok === true && r.body.count === 2 && m.testdriver1 === 'Driver One' && !('testdriver3' in m)
    && m['x'.repeat(200)] === 'y'.repeat(200), show(r));
  const g = await get('dispatcherA');
  const users = g.body.users || [];
  const names = users.map(u => u.username);
  assert('the read answers { map, users, version }: every TESTCO login as { id, username }, by name; the map as stored',
    g.statusCode === 200 && same(g.body.map, m) && Object.keys(PEOPLE).every(u => names.includes(u))
    && same(names, names.slice().sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0)))
    && users.every(u => Number.isInteger(u.id) && typeof u.username === 'string' && Object.keys(u).length === 2)
    && !users.some(u => u.username === 'testdriver9') && typeof g.body.version === 'string', JSON.stringify(g.body).slice(0, 400));
  await reset();
  const none = await get('dispatcherA');
  assert('the read with nothing stored: an empty map, version null', none.statusCode === 200 && same(none.body.map, {}) && none.body.version === null, JSON.stringify(none.body).slice(0, 200));
}

async function testStale() {
  await reset();
  await link('dispatcherB', 'testdriver1', 'Driver One');
  const panelA = await get('dispatcherA');
  const re = await link('dispatcherB', 'testdriver1', 'Driver Two');
  let r = await put('dispatcherA', Object.assign({}, panelA.body.map, { testdriver3: 'Driver Three' }));
  const rej = await rejectsOf('testdriver1');
  assert('an old panel holding the driver an op replaced (48 hours) does not put it back: Driver Two stays, the copy\'s to the reject log as stale',
    re.statusCode === 200 && r.statusCode === 200 && same(await mapNow(), { testdriver1: 'Driver Two', testdriver3: 'Driver Three' })
    && rej.some(x => x.answer === 'stale' && x.payload.driver === 'Driver One'), show(r) + JSON.stringify(rej));
  // A panel that read after the op (it holds a link made one at a time
  // later still) moving testdriver1 back to Driver One: taken.
  await link('dispatcherB', 'testdriver4', 'Driver Four');
  const panelC = await get('dispatcherA');
  r = await put('dispatcherA', Object.assign({}, panelC.body.map, { testdriver1: 'Driver One' }));
  assert('a panel read after the op, moving testdriver1 back to Driver One: taken (its read is later than the op\'s)',
    r.statusCode === 200 && (await mapNow()).testdriver1 === 'Driver One', show(r));
  const v = await stored();
  assert('…and testdriver1 is now a page link (t, no c)', v && isObj(v.meta) && isObj(v.meta.testdriver1)
    && v.meta.testdriver1.c === undefined && typeof v.meta.testdriver1.t === 'string', JSON.stringify(v));
  // Known limit, pinned: a panel with no base, read after the op but holding
  // no later link made one at a time, moving a login back to a driver an op
  // replaced in the last 48 hours, cannot be told from an old panel: the
  // stored driver stays. With the version it read (7D G4) it is taken.
  await reset();
  await link('dispatcherB', 'testdriver3', 'Driver One');
  await link('dispatcherB', 'testdriver3', 'Driver Two');
  const fresh = await get('dispatcherA');
  r = await put('dispatcherA', Object.assign({}, fresh.body.map, { testdriver3: 'Driver One' }));
  assert('(known limit, pinned) a panel with no base moving a login back to a driver an op replaced in the last 48 hours: the stored driver stays',
    r.statusCode === 200 && r.body.ok === true && (await mapNow()).testdriver3 === 'Driver Two', show(r));
  const fresh2 = await get('dispatcherA');
  r = await put('dispatcherA', Object.assign({}, fresh2.body.map, { testdriver3: 'Driver One' }), fresh2.body.version);
  assert('…the same save with the version it read: taken', r.statusCode === 200 && (await mapNow()).testdriver3 === 'Driver One', show(r));
  // Known limit, pinned: a page unlink, from a panel opened after it, of a
  // link made one at a time, while the panel holds no later one: kept.
  await reset();
  await link('dispatcherB', 'testdriver1', 'Driver One');
  const pa = Object.assign({}, (await get('dispatcherA')).body.map);
  delete pa.testdriver1;
  r = await put('dispatcherA', pa);
  assert('(known limit, pinned) a page unlink of a link made one at a time, from a panel holding no later one: the link stays',
    r.statusCode === 200 && (await mapNow()).testdriver1 === 'Driver One', show(r));
  assert('…and the save says so: testdriver1 is named in `kept`', r.statusCode === 200 && same(r.body.kept, ['testdriver1']), show(r));
  // A copy with two spellings of one login.
  await seed({ testdriver3: 'Driver Three' });
  r = await put('dispatcherA', { testdriver3: 'Driver Three', TESTDRIVER3: 'Driver Four' });
  assert('a copy holding a login in two spellings: one key (the stored spelling), with the driver the readers would have read from it',
    r.statusCode === 200 && same(await mapNow(), { testdriver3: 'Driver Four' }) && await oneKeyEach(), JSON.stringify(await mapNow()));
  await checkReaders('stale and spellings');
}

async function testSweep() {
  assert('the store\'s kinds are swept: STORES names driver_login', E.STORES.driver_login === LOGINS, JSON.stringify(E.STORES));
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via) VALUES
    ($1, 'driver_login_was', $2, 'old-note', 'trucking', 'changed', '{}'::jsonb, clock_timestamp() - interval '50 hours', 'dispatcherB', 'op'),
    ($1, 'driver_login_req', $3, 'old-receipt', 'trucking', 'applied', '{}'::jsonb, clock_timestamp() - interval '3 days', 'dispatcherB', 'op'),
    ($1, 'driver_login', $3, 'old-tombstone', 'trucking', 'unlinked', '{}'::jsonb, clock_timestamp() - interval '40 days', 'dispatcherB', 'op')`,
  [CO, `${LOGINS}@2026-01-01T00:00:00.000000Z`, LOGINS]);
  await quiet(() => E.sweepBlobEntries(sqlTag));
  const left = await q(`SELECT kind, record_id FROM record_tombstones WHERE company_code = $1 AND record_id LIKE 'old-%' AND kind LIKE 'driver_login%'`, [CO]);
  assert('the sweep removes the old note and receipt and keeps the tombstone',
    left.length === 1 && left[0].kind === 'driver_login' && left[0].record_id === 'old-tombstone', JSON.stringify(left));
}

(async () => {
  try {
    await setup();
    console.log('\nT1 a link made since the panel read');
    await testT1();
    console.log('\nT2 an unlink made since the panel read');
    await testT2();
    console.log('\nT2a page unlinks stick');
    await testT2a();
    console.log('\nT3 who, and what may be linked');
    await testT3();
    console.log('\nT4 the readers');
    await testT4();
    console.log('\nT5 a save that names the version it read');
    await testT5();
    console.log('\nReceipts, races, failures, answers');
    await testReceipts();
    await testRaces();
    await testUnreadable();
    await testAnswers();
    await testStale();
    await testSweep();
  } catch (err) {
    failed++;
    console.error('  ✗ the run stopped:', err && err.stack);
  } finally {
    hooks._beforeWrite = null;
    hooks._retryWait = null;
    try { await finish(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
