#!/usr/bin/env node
'use strict';
/**
 * The shared write engine of the stored lists (api/lib/blob-entries.js), the
 * blob_write_leases table and the sweep's new part, against a real Postgres
 * with a second connection writing between an attempt's read and its write
 * (hooks._beforeWrite). Nothing calls the engine yet; each store here is an
 * invented one on invented keys (fct_test_blob_entries_*), of an invented
 * company (TESTCO), with invented names and round numbers.
 *
 *   T2  a write between the read and the write: read again, mutate again,
 *       both land; an op's six misses: Busy, nothing written; a whole save's
 *       six misses: the lease, a fresh merge, landed, no lease left; a missing
 *       row and a racing insert: one row
 *   T3  the lease: an op, an injection and a remover wait for it and land
 *       once it is dropped; an injection gives up after eight seconds; a
 *       lease whose holder never finishes lapses after five; two whole saves
 *       past six misses land one after the other, both merged, neither Busy
 *   T4  tombstones, notes and receipts exist exactly when the write landed
 *   T5  the millisecond version: a page's millisecond copy of it names it;
 *       two writes a millisecond apart; old writers' microsecond versions
 *   T6  the copy's read marker (exact, lower bound, none, a restored entry)
 *   T7  the lower-bound rule (the 5 → 6 → 7 hours example)
 *   T8  the merge, rule by rule; a map of values; a list of names
 *   T9  a mirror sync passed an old version does nothing
 *   T10 the sweep: receipts, notes and leases past their time, nothing else
 *   T11 the schema, split as the deploy splits it, run twice
 *   and: "may not have been saved" against "nothing was saved"; a receipt
 *   answered again at the login's level now; rows of two keys of one store
 *   never meet; reject payloads that would break jsonb; the kinds a store may
 *   not take; a Conflict redacted; the cron when the engine cannot load.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a test db> node scripts/test-blob-entries-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { Pool, Client } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'blob-entries-test-secret';
process.env.DATABASE_URL = URL;
process.env.CRON_SECRET = 'blob-entries-cron';

const CO = 'TESTCO';
const S = key => `${CO}:${key}`;
// The engine's connections run in a time zone that is not UTC: a version
// read or written must not depend on it.
const pool = new Pool({ connectionString: URL, max: 10, options: '-c TimeZone=America/New_York' });
// A colleague's write, and an older writer's.
const other = new Client({ connectionString: URL });

// The driver the engine gets. `before` (when set) sees each statement first,
// and may stand in for it ({ rows } is then its answer).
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
let breakEngineLoad = false;
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => sqlTag };
  if (breakEngineLoad && /(^|\/)blob-entries(\.js)?$/.test(request)) throw new Error('blob-entries could not load (test)');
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
const E = opt('api/lib/blob-entries.js');
const hooks = E ? E.hooks : {};
const LE = require(path.join(ROOT, 'api/lib/list-entries.js'));
const sweepCron = require(path.join(ROOT, 'api/cron/mathis-actions-sweep.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 900) : ''}`); }
}
const show = r => (r ? `${r.status} ${JSON.stringify(r.body)}` : String(r));
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const warned = [];
const CONSOLE = { warn: console.warn, error: console.error, log: console.log };
let quietDepth = 0;
const quiet = async fn => {
  if (quietDepth++ === 0) {
    console.warn = (...a) => { warned.push(a.map(String).join(' ')); };
    console.error = (...a) => { warned.push(a.map(String).join(' ')); };
    console.log = () => {};
  }
  try { return await fn(); } finally {
    if (--quietDepth === 0) Object.assign(console, CONSOLE);
  }
};
const canon = v => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const STAMPS = ['_c', '_t', '_l', '_r', '_a', '_ab'];
const bare = e => { const o = Object.assign({}, e); for (const k of STAMPS) delete o[k]; return o; };
const ids = v => (Array.isArray(v) ? v.map(e => e && e.id) : []);

// ── Records ──────────────────────────────────────────────────────────────
const seed = (key, value, ago = '1 minute') => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - $3::interval)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value), ago]);
const seedAt = (key, value, at) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, $3::timestamptz)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value), at]);
const dropKey = key => q(`DELETE FROM app_data WHERE key = $1`, [S(key)]);
const blob = async key => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].value : undefined; };
const VERSION_TEXT = `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const ver = async key => { const r = await q(`SELECT ${VERSION_TEXT} AS v FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].v : null; };
const rowsOf = (kind, scope) => q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = $2 AND ($3::text IS NULL OR scope = $3)
  ORDER BY deleted_at, record_id`, [CO, kind, scope === undefined ? null : scope]);
const tombOf = async (kind, scope, id) => (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = $2 AND scope = $3 AND record_id = $4`,
  [CO, kind, scope, id]))[0];
const notesOf = (kind, key) => q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = $2 AND left(scope, char_length($3)) = $3
  ORDER BY deleted_at, record_id`, [CO, `${kind}_was`, `${key}@`]);
const rejectsOf = (kind, scope) => q(`SELECT * FROM record_tombstone_rejects WHERE company_code = $1 AND kind = $2 AND scope = $3 ORDER BY id`,
  [CO, kind, scope]);
const leases = () => q(`SELECT * FROM blob_write_leases WHERE key LIKE $1`, [CO + ':%']);
const isWrite = t => /WITH s AS \(/.test(t) && /blob_write_leases/.test(t) && /INSERT INTO app_data/.test(t);
const writes = () => statements.filter(s => isWrite(s.text)).length;
// Microseconds since the epoch of a version (text).
const micros = v => BigInt(Date.parse(v.slice(0, 19) + 'Z')) * 1000n + BigInt((v.split('.')[1] || '0').replace('Z', '').padEnd(6, '0'));
const msFloor = v => micros(v) / 1000n;
// A database "now", and versions some hours before it (as the engine writes them).
let NOW_MS = 0;
const micro = iso => iso.replace(/\.(\d{3})Z$/, '.$1000Z');
const V = hours => micro(new Date(NOW_MS - hours * 3600e3).toISOString());
const bumpVersion = key => other.query(`UPDATE app_data SET updated_at = clock_timestamp() WHERE key = $1`, [S(key)]);

const LOGINS = { testclerk1: 9101, testclerk2: 9102, testclerk3: 9103 };
const as = (who, tier = 'level3', extra = {}) => Object.assign({ who, userId: LOGINS[who], tier }, extra);
let ridN = 0;
const newRid = () => `tbe${process.pid}.${++ridN}`;
const addNote = (kind, key, id, version, before, after, { via = 'op', op = 'set' } = {}) => q(
  `INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
   VALUES ($1, $2, $3, $4, 'quarry', 'changed', $5::jsonb, $6::timestamptz, 'testclerk9', $7)`,
  [CO, `${kind}_was`, `${key}@${version}`, id, JSON.stringify({ key, version, op, before, after }), version, via]);
const addTomb = (kind, key, id, snapshot, hoursAgo, by, via) => q(
  `INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
   VALUES ($1, $2, $3, $4, 'quarry', 'deleted', $5::jsonb, clock_timestamp() - ($6 || ' hours')::interval, $7, $8)`,
  [CO, kind, key, id, JSON.stringify(snapshot), String(hoursAgo), by, via]);

// ── Stores ───────────────────────────────────────────────────────────────
const below3 = t => !['level3', 'admin', 'platform'].includes(t);
let ROWS, SCOPE, MAP, NAMES, MIRROR, BOARD;
function defineStores() {
  ROWS = E.defineStore({
    kind: 'tbe_row', key: /^fct_test_blob_entries_\d+$/, division: 'quarry', shape: 'array', id: 'id',
    pageFields: t => (below3(t) ? ['id', 'name', 'hours', 'comments'] : ['id', 'name', 'hours', 'comments', 'rate']),
    serverOnly: ['made_by'], injected: { prefixes: ['tsq-'], tabFields: ['comments'] },
    redact: (e, t) => (below3(t) && e && typeof e === 'object' ? Object.assign({}, e, { rate: null }) : e),
  });
  SCOPE = E.defineStore({ kind: 'tbe_scope', key: /^fct_test_blob_entries_scope_[ab]$/, division: 'quarry', shape: 'object-array', path: 'rows', id: 'id' });
  MAP = E.defineStore({ kind: 'tbe_map', key: 'fct_test_blob_entries_map', division: 'quarry', shape: 'scalar-map', path: 'monthly' });
  NAMES = E.defineStore({ kind: 'tbe_names', key: 'fct_test_blob_entries_names', division: 'trucking', shape: 'name-list', path: 'drivers', removedPath: ['removed', 'drivers'] });
  BOARD = E.defineStore({ kind: 'tbe_board', key: 'fct_test_blob_entries_board', division: 'trucking', shape: 'map-of-arrays', path: 'assignments', id: 'id' });
  MIRROR = E.defineStore({
    kind: 'tbe_mirror', key: 'fct_test_blob_entries_mirror', division: 'quarry', shape: 'array', id: 'id',
    mirror: {
      async sync(sql, { co, key, version, value }) {
        const k = `${co}:${key}`;
        const rows = JSON.stringify((value || []).map(e => ({ id: e.id, name: e.name || null })));
        const keep = (value || []).map(e => e.id);
        await sql`
          INSERT INTO test_blob_entries_mirror (company_code, id, name)
          SELECT ${co}, x.id, x.name FROM jsonb_to_recordset(${rows}::jsonb) AS x(id text, name text)
           WHERE EXISTS (SELECT 1 FROM app_data WHERE key = ${k} AND updated_at = ${version}::timestamptz)
          ON CONFLICT (company_code, id) DO UPDATE SET name = EXCLUDED.name`;
        await sql`
          DELETE FROM test_blob_entries_mirror m
           WHERE m.company_code = ${co} AND NOT (m.id = ANY(${keep}::text[]))
             AND EXISTS (SELECT 1 FROM app_data WHERE key = ${k} AND updated_at = ${version}::timestamptz)`;
      },
    },
  });
}
const op = (key, req, o, store) => quiet(() => E.runOp(sqlTag, S(key), store || ROWS, req, o));
const whole = (key, copy, o, store) => quiet(() => E.saveWhole(sqlTag, S(key), store || ROWS, copy, o));
const cas = (key, mutate, o) => quiet(() => E.casBlob(sqlTag, S(key), mutate, o));

async function group(name, fn) {
  console.log(`\n[${name}]`);
  if (!E) { assert(`${name}: api/lib/blob-entries.js is there`, false, 'missing (the change adds it)'); return; }
  try { await fn(); } catch (err) { assert(`${name}: ran through`, false, err && err.stack); }
  finally { hooks._beforeWrite = null; hooks._breakTombstone = false; hooks._retryWait = null; before = null; }
}

// ── T2 ───────────────────────────────────────────────────────────────────
async function testRaces() {
  const K = 'fct_test_blob_entries_2';
  await seed(K, [{ id: 'a', name: 'Row A', hours: 1 }]);
  let n = 0;
  hooks._beforeWrite = async ({ attempt }) => {
    n++;
    if (attempt === 0) {
      await other.query(`UPDATE app_data SET value = value || $2::jsonb, updated_at = clock_timestamp() WHERE key = $1`,
        [S(K), JSON.stringify([{ id: 'z', name: 'Colleague Row' }])]);
    }
  };
  let r = await op(K, { op: 'add', entry: { id: 'b', name: 'Row B', hours: 2 } }, as('testclerk1', 'level3', { rid: newRid() }));
  let v = await blob(K);
  assert('T2 a colleague\'s write between the read and the write: read again, applied to it, both land (before: no engine)',
    r.status === 200 && r.landed && n === 2 && same(ids(v), ['a', 'z', 'b']), show(r) + ' hooks ' + n + ' ' + JSON.stringify(ids(v)));
  assert('…the entry stamped _c, _t and _l with the version written, every entry _l',
    v[2]._c === r.version && v[2]._t === r.version && v.every(e => e._l === r.version) && E.isWholeMs(r.version), JSON.stringify(v));

  hooks._retryWait = () => Promise.resolve();
  hooks._beforeWrite = async () => { n++; await bumpVersion(K); };
  n = 0;
  const rid = newRid();
  const w0 = writes();
  const before6 = await blob(K);
  r = await op(K, { op: 'set', id: 'a', fields: { name: 'Never' } }, as('testclerk1', 'level3', { rid }));
  assert('T2 an op that misses six times: 409 Busy in the plan\'s words, nothing written, no receipt, no note',
    r.status === 409 && r.body.error === 'Busy' && r.body.detail === 'Someone else is saving this list right now. Try again in a moment.'
    && n === 6 && writes() - w0 === 6 && same(await blob(K), before6)
    && !(await tombOf('tbe_row_req', K, rid)) && (await notesOf('tbe_row', K)).length === 0, show(r) + ' n=' + n);

  n = 0;
  hooks._beforeWrite = async ({ phase }) => { n++; if (phase === 'race') await bumpVersion(K); };
  warned.length = 0;
  const copy = (await blob(K)).map(e => Object.assign(bare(e), e.id === 'a' ? { name: 'Row A edited' } : {}));
  r = await whole(K, copy, as('testclerk1'));
  v = await blob(K);
  assert('T2 a whole save that misses six times takes the lease, merges on a fresh read, lands; never Busy; no lease left',
    r.status === 200 && r.landed && n === 7 && v.find(e => e.id === 'a').name === 'Row A edited' && (await leases()).length === 0,
    show(r) + ' n=' + n + ' leases ' + JSON.stringify(await leases()));
  assert('…the lease taken is logged', warned.some(w => /write lease taken/.test(w)), warned.join(' | '));

  const K2 = 'fct_test_blob_entries_3';
  await dropKey(K2);
  n = 0;
  hooks._beforeWrite = async ({ attempt }) => {
    n++;
    if (attempt === 0) {
      await other.query(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp())`,
        [S(K2), JSON.stringify([{ id: 'x', name: 'Racing Row' }])]);
    }
  };
  r = await op(K2, { op: 'add', entry: { id: 'y', name: 'Row Y' } }, as('testclerk1'));
  const cnt = await q(`SELECT count(*)::int AS n FROM app_data WHERE key = $1`, [S(K2)]);
  assert('T2 a missing row and a racing insert: both land, as one row', r.status === 200 && n === 2 && cnt[0].n === 1
    && same(ids(await blob(K2)), ['x', 'y']), show(r) + JSON.stringify(await blob(K2)));
  assert('T2 every write statement stamps MS_STAMP_SQL', statements.filter(s => isWrite(s.text)).every(s => s.text.includes(E.MS_STAMP_SQL)));
}

// ── T3 ───────────────────────────────────────────────────────────────────
async function testLease() {
  const K = 'fct_test_blob_entries_4';
  const hold = (holder, secs) => other.query(`INSERT INTO blob_write_leases (key, holder, until) VALUES ($1, $2, clock_timestamp() + ($3 || ' seconds')::interval)
    ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until`, [S(K), holder, String(secs)]);
  const release = () => other.query(`DELETE FROM blob_write_leases WHERE key = $1`, [S(K)]);
  await seed(K, [{ id: 'a', name: 'Row A', hours: 1 }]);

  // An op, while another holder's lease stands: misses, lands once dropped.
  await hold('another-request', 60);
  let waits = 0;
  hooks._retryWait = async (ms, attempt) => { waits++; if (attempt === 3) await release(); };
  let n = 0;
  hooks._beforeWrite = async () => { n++; };
  let r = await op(K, { op: 'set', id: 'a', fields: { hours: 2 } }, as('testclerk1'));
  assert('T3 an op meets another holder\'s live lease: misses, and lands once the lease is dropped',
    r.status === 200 && n === 4 && waits === 3 && (await blob(K))[0].hours === 2, show(r) + ' n=' + n + ' waits=' + waits);

  // An injection and a remover the same way.
  await hold('another-request', 60);
  n = 0;
  r = await cas(K, E.injectMutate(ROWS, { prefix: 'tsq-7-', rows: [{ id: 'tsq-7-a', name: 'Injected Row', hours: 8 }] }),
    as('testclerk1', 'level3', { store: ROWS, mode: 'inject' }));
  assert('T3 an injection meets the lease, waits, and lands once it is dropped', r.status === 200 && n === 4
    && (await blob(K)).some(e => e.id === 'tsq-7-a'), show(r) + ' n=' + n);
  await hold('another-request', 60);
  n = 0;
  r = await cas(K, E.injectMutate(ROWS, { prefix: 'tsq-7-', rows: [], reason: 'unapproved' }),
    as('testclerk1', 'level3', { store: ROWS, mode: 'inject' }));
  const tomb = await tombOf('tbe_row', K, 'tsq-7-a');
  assert('T3 a remover the same, its tombstone written with it (via remover, the reason given)', r.status === 200 && n === 4
    && !(await blob(K)).some(e => e.id === 'tsq-7-a') && tomb && tomb.via === 'remover' && tomb.reason === 'unapproved', show(r));
  hooks._retryWait = null;

  // An injection that never gets past a lease: fails after eight seconds.
  await hold('another-request', 60);
  n = 0;
  let t0 = Date.now();
  r = await cas(K, E.injectMutate(ROWS, { prefix: 'tsq-8-', rows: [{ id: 'tsq-8-a', name: 'Never Lands' }] }),
    as('testclerk1', 'level3', { store: ROWS, mode: 'inject' }));
  let took = Date.now() - t0;
  assert('T3 an injection waits up to eight seconds, then fails: 503, nothing was saved',
    r.status === 503 && r.body.detail === LE.UNAVAILABLE.detail && took >= 8000 && took < 11000
    && !(await blob(K)).some(e => e.id === 'tsq-8-a'), show(r) + ' took ' + took);

  // A lease whose holder never finishes lapses after five seconds.
  await hold('a-request-that-died', 5);
  t0 = Date.now();
  r = await cas(K, E.injectMutate(ROWS, { prefix: 'tsq-9-', rows: [{ id: 'tsq-9-a', name: 'After The Lapse' }] }),
    as('testclerk1', 'level3', { store: ROWS, mode: 'inject' }));
  took = Date.now() - t0;
  assert('T3 a lease whose holder never finishes lapses after five seconds; the next writer lands',
    r.status === 200 && took >= 4000 && took < 8000 && (await blob(K)).some(e => e.id === 'tsq-9-a'), show(r) + ' took ' + took);
  await release();

  // A whole save past six misses takes over a lapsed lease.
  await other.query(`INSERT INTO blob_write_leases (key, holder, until) VALUES ($1, 'lapsed', clock_timestamp() - interval '1 second')`, [S(K)]);
  hooks._retryWait = () => Promise.resolve();
  hooks._beforeWrite = async ({ phase }) => { if (phase === 'race') await bumpVersion(K); };
  const copy0 = (await blob(K)).map(bare);
  r = await whole(K, copy0.concat([{ id: 'w0', name: 'Whole Save Row' }]), as('testclerk1'));
  assert('T3 a whole save past six misses takes over a lapsed lease, lands, and leaves none',
    r.status === 200 && (await blob(K)).some(e => e.id === 'w0') && (await leases()).length === 0, show(r) + JSON.stringify(await leases()));

  // Two whole saves, both past six misses, overlapping on the lease: the one
  // holding it waits (before its write) until the other has met it.
  hooks._retryWait = null;
  const base = (await blob(K)).map(bare);
  const reads = [];
  const blockedBy = new Set();
  hooks._beforeWrite = async ({ phase, holder, read, holding }) => {
    if (phase === 'race') { await bumpVersion(K); return; }
    reads.push({ holder, read, holding });
    if (!holding) { blockedBy.add(holder); return; }
    for (let i = 0; i < 300 && ![...blockedBy].some(h => h !== holder); i++) await sleep(10);
  };
  warned.length = 0;
  const [ra, rb] = await Promise.all([
    whole(K, base.concat([{ id: 'wa', name: 'First Tab Row' }]), as('testclerk1')),
    whole(K, base.concat([{ id: 'wb', name: 'Second Tab Row' }]), as('testclerk2')),
  ]);
  const vb = await blob(K);
  assert('T3 two whole saves past six misses overlapping on the lease (one met the other\'s): both land, neither Busy, both rows kept',
    ra.status === 200 && rb.status === 200 && blockedBy.size > 0 && vb.some(e => e.id === 'wa') && vb.some(e => e.id === 'wb'),
    show(ra) + ' / ' + show(rb) + ' ' + JSON.stringify(ids(vb)) + ' ' + JSON.stringify(reads));
  const first = E.later(ra.version, rb.version) ? rb : ra;
  assert('…the second merged on a fresh read (at or after the first one\'s version), and no lease is left',
    reads.some(x => x.holding && (E.sameVersion(x.read, first.version) || E.later(x.read, first.version)))
    && (await leases()).length === 0 && warned.filter(w => /write lease taken/.test(w)).length >= 2,
    JSON.stringify(reads) + ' ' + first.version + ' ' + warned.join(' | '));
}

// ── T4 ───────────────────────────────────────────────────────────────────
async function testSideEffects() {
  const K = 'fct_test_blob_entries_5';
  await seed(K, [{ id: 'a', name: 'Row A', hours: 1 }, { id: 'b', name: 'Row B', hours: 2 }]);
  hooks._retryWait = () => Promise.resolve();
  hooks._beforeWrite = async () => { await bumpVersion(K); };
  const rid1 = newRid(), rid2 = newRid();
  let r = await op(K, { op: 'remove', id: 'b' }, as('testclerk1', 'level3', { rid: rid1 }));
  const r2 = await op(K, { op: 'set', id: 'a', fields: { hours: 5 } }, as('testclerk1', 'level3', { rid: rid2 }));
  assert('T4 a remove and a set forced to miss every time: no tombstone, no note, no receipt',
    r.status === 409 && r2.status === 409 && !(await tombOf('tbe_row', K, 'b')) && (await notesOf('tbe_row', K)).length === 0
    && !(await tombOf('tbe_row_req', K, rid1)) && !(await tombOf('tbe_row_req', K, rid2)), show(r) + show(r2));
  hooks._beforeWrite = null;
  hooks._breakTombstone = true;
  r = await op(K, { op: 'remove', id: 'b' }, as('testclerk1', 'level3', { rid: rid1 }));
  assert('T4 a write whose tombstone part fails: nothing of it lands (the entry, the receipt)',
    r.status === 503 && (await blob(K)).some(e => e.id === 'b') && !(await tombOf('tbe_row_req', K, rid1)), show(r));
  hooks._breakTombstone = false;
  r = await op(K, { op: 'remove', id: 'b', reason: 'entered twice' }, as('testclerk1', 'level3', { rid: rid1 }));
  const t = await tombOf('tbe_row', K, 'b');
  const rc = await tombOf('tbe_row_req', K, rid1);
  assert('T4 landed: the tombstone (snapshot, reason, via, login) and the receipt, in the same write',
    r.status === 200 && t && same(bare(t.snapshot), { id: 'b', name: 'Row B', hours: 2 }) && t.reason === 'entered twice'
    && t.via === 'op' && t.deleted_by === 'testclerk1' && rc && rc.reason === 'applied' && rc.snapshot.version === r.version
    && rc.deleted_by === 'testclerk1', show(r) + JSON.stringify(t) + JSON.stringify(rc));
  r = await op(K, { op: 'set', id: 'a', fields: { hours: 5, name: 'Row A renamed' } }, as('testclerk1', 'level3', { rid: rid2 }));
  const notes = await notesOf('tbe_row', K);
  assert('T4 a set: one history note, scoped <key>@<version>, with the before- and after-values of what changed',
    r.status === 200 && notes.length === 1 && notes[0].scope === `${K}@${r.version}` && notes[0].record_id === 'a'
    && same(notes[0].snapshot, { key: K, version: r.version, op: 'set', before: { hours: 1, name: 'Row A' }, after: { hours: 5, name: 'Row A renamed' } }),
    JSON.stringify(notes));
  r = await op(K, { op: 'remove', id: 'a' }, as('testclerk2', 'level3', { rid: newRid() }));
  r = await op(K, { op: 'remove', id: 'b' }, as('testclerk2', 'level3', { rid: newRid() }));
  assert('T4 a remove of what is gone: Gone, nothing written', r.status === 409 && r.body.error === 'Gone', show(r));
  r = await op(K, { op: 'restore', id: 'a' }, as('testclerk1', 'level3', { rid: newRid() }));
  assert('T4 a restore by another login than the one that removed it: refused', r.status === 409 && r.body === E.NOT_YOURS, show(r));
  r = await op(K, { op: 'restore', id: 'b' }, as('testclerk1', 'level3', { rid: newRid() }));
  const vb = await blob(K);
  assert('T4 a restore by the login that removed it within the day: back, _c kept, _r stamped, the tombstone lifted',
    r.status === 200 && vb.some(e => e.id === 'b' && e._r === r.version && e._c === undefined) && !(await tombOf('tbe_row', K, 'b')), show(r) + JSON.stringify(vb));
  await q(`UPDATE record_tombstones SET deleted_at = clock_timestamp() - interval '25 hours' WHERE company_code = $1 AND kind = 'tbe_row' AND record_id = 'a'`, [CO]);
  r = await op(K, { op: 'restore', id: 'a' }, as('testclerk2', 'level3', { rid: newRid() }));
  assert('T4 …and not after 24 hours', r.status === 409 && r.body === E.NOT_YOURS, show(r));
  const tw = await tombOf('tbe_row', K, 'a');
  await op(K, { op: 'add', entry: { id: 'c', name: 'Row C' } }, as('testclerk1'));
  await op(K, { op: 'remove', id: 'c' }, as('testclerk1'));
  await op(K, { op: 'restore', id: 'c' }, as('testclerk1'));
  await op(K, { op: 'remove', id: 'c' }, as('testclerk2'));
  const tc = await tombOf('tbe_row', K, 'c');
  assert('T4 a second remove of an id writes its tombstone again (the later login)', tc && tc.deleted_by === 'testclerk2' && tw, JSON.stringify(tc));
  r = await op(K, { op: 'add', entry: { id: 'c', name: 'Row C again' } }, as('testclerk1'));
  assert('T4 an add of a removed id (named only by the entry it carries) is refused while its tombstone stands',
    r.status === 409 && r.body === E.WAS_REMOVED && !(await blob(K)).some(e => e.id === 'c'), show(r));
}

// ── T5 and old writers ───────────────────────────────────────────────────
async function testMillisecond() {
  const K = 'fct_test_blob_entries_6';
  await seed(K, [{ id: 'a', name: 'Row A', _c: V(30), _t: V(30), _l: V(30) }]);
  let r = await op(K, { op: 'add', entry: { id: 'b', name: 'Row B' } }, as('testclerk1'));
  const v1 = r.version;
  const pageV1 = new Date(v1).toISOString();
  assert('T5 a version written is whole milliseconds; the page\'s millisecond copy of it names it exactly',
    E.isWholeMs(v1) && E.sameVersion(pageV1, v1) && v1 === (await ver(K)), v1 + ' ' + pageV1);
  r = await whole(K, [{ id: 'a', name: 'Row A' }], as('testclerk1', 'level3', { base: pageV1 }));
  let v = await blob(K);
  let t = await tombOf('tbe_row', K, 'b');
  assert('T5 a whole save on that base is at the stored version: the row it removed is removed, with a tombstone',
    r.status === 200 && same(ids(v), ['a']) && t && t.via === 'whole-save' && t.deleted_by === 'testclerk1', show(r) + JSON.stringify(v));

  await seed(K, [{ id: 'a', name: 'Row A', _c: V(30), _t: V(30), _l: V(30) }]);
  const r1 = await op(K, { op: 'set', id: 'a', fields: { hours: 1 } }, as('testclerk1'));
  const r2 = await op(K, { op: 'add', entry: { id: 'c', name: 'Row C' } }, as('testclerk1'));
  assert('T5 two writes in a row: versions at least a millisecond apart, each whole milliseconds',
    E.isWholeMs(r1.version) && E.isWholeMs(r2.version) && msFloor(r2.version) >= msFloor(r1.version) + 1n, r1.version + ' ' + r2.version);
  r = await whole(K, [{ id: 'a', name: 'Row A', hours: 1 }], as('testclerk1', 'level3', { base: new Date(r1.version).toISOString() }));
  assert('T5 a base from the first does not name the version after the second: the row added since is kept',
    r.status === 200 && (await blob(K)).some(e => e.id === 'c'), show(r));

  // Old writers: a stored version with microseconds.
  const K2 = 'fct_test_blob_entries_7';
  const seedMicro = () => q(`INSERT INTO app_data (key, value, updated_at)
    VALUES ($1, $2::jsonb, date_trunc('milliseconds', clock_timestamp()) - interval '1 second' + interval '123 microseconds')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [S(K2), JSON.stringify([{ id: 'a', name: 'Row A', hours: 1 }])]);
  let n = 0;
  hooks._beforeWrite = async () => { n++; };
  const check = async (label, run) => {
    await seedMicro();
    const was = await ver(K2);
    n = 0;
    const res = await run();
    const now = await ver(K2);
    assert(`old writers: ${label} on a microsecond version lands on the first attempt; whole milliseconds, a millisecond on`,
      res.status === 200 && n === 1 && was.endsWith('123Z') && E.isWholeMs(now) && msFloor(now) >= msFloor(was) + 1n && now === res.version,
      `${show(res)} n=${n} ${was} → ${now}`);
  };
  await check('an op', () => op(K2, { op: 'set', id: 'a', fields: { hours: 3 } }, as('testclerk1')));
  await check('a whole save', () => whole(K2, [{ id: 'a', name: 'Row A', hours: 4 }], as('testclerk1')));
  await check('an injection', () => cas(K2, E.injectMutate(ROWS, { prefix: 'tsq-1-', rows: [{ id: 'tsq-1-a', name: 'Injected' }] }),
    as('testclerk1', 'level3', { store: ROWS, mode: 'inject' })));
  await seedMicro();
  n = 0;
  hooks._beforeWrite = async ({ attempt }) => {
    n++;
    if (attempt === 0) await other.query(`UPDATE app_data SET value = value || '[{"id":"n","name":"Old Writer Row"}]'::jsonb, updated_at = NOW() WHERE key = $1`, [S(K2)]);
  };
  r = await op(K2, { op: 'set', id: 'a', fields: { hours: 9 } }, as('testclerk1'));
  assert('old writers: a NOW() write between the read and the write: that attempt misses, the next lands on it',
    r.status === 200 && n === 2 && same(ids(await blob(K2)), ['a', 'n']) && (await blob(K2))[0].hours === 9, show(r) + ' n=' + n);
  hooks._beforeWrite = null;

  // Two old versions in one millisecond: a page's millisecond base names neither.
  const K3 = 'fct_test_blob_entries_8';
  const [{ t: msBase }] = await q(`SELECT to_char((date_trunc('milliseconds', clock_timestamp()) - interval '2 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS t`);
  const v100 = msBase.replace('Z', '100Z'), v900 = msBase.replace('Z', '900Z');
  await seedAt(K3, [{ id: 'a', name: 'Row A', _c: V(30), _t: V(30), _l: V(30) }, { id: 'b', name: 'Row B', _c: v100, _t: v100, _l: v100 }], v100);
  await other.query(`UPDATE app_data SET updated_at = $2::timestamptz WHERE key = $1`, [S(K3), v900]);
  r = await whole(K3, [{ id: 'a', name: 'Row A' }], as('testclerk1', 'level3', { base: msBase }));
  assert('old writers: two versions in one millisecond (.123100, .123900 style): the page base .123Z is not taken as the base (the row the copy never saw is kept)',
    r.status === 200 && (await blob(K3)).some(e => e.id === 'b') && !(await tombOf('tbe_row', K3, 'b')), show(r) + ' ' + msBase + ' ' + (await ver(K3)));
}

// ── T6: the marker ───────────────────────────────────────────────────────
async function testMarker() {
  const L = list => list.map(e => ({ id: e.id, entry: e, group: null }));
  const stored = [{ id: 'a', _c: V(10) }, { id: 'b', _a: V(8), _ab: 'testclerk2' }, { id: 'x', _c: V(30), _r: V(2) }];
  let m = E.markerOf(ROWS, L(stored), L([{ id: 'a', _l: V(4) }, { id: 'b', _l: V(3) }]));
  assert('T6 a copy echoing _l: exact, the newest of them', m.kind === 'exact' && m.at === V(3), JSON.stringify(m));
  m = E.markerOf(ROWS, L(stored), L([{ id: 'a' }, { id: 'b' }]));
  assert('T6 a copy with no stamps holding stored entries: a lower bound, the newest _c or _a of them', m.kind === 'lower' && m.at === V(8), JSON.stringify(m));
  m = E.markerOf(ROWS, L(stored), L([{ id: 'new' }]));
  assert('T6 a copy with neither: none (older than every stamp)', m.kind === 'none' && m.at === null, JSON.stringify(m));
  m = E.markerOf(ROWS, L(stored), L([{ id: 'x' }]));
  assert('T6 a restored entry (_r) in a copy read before its remove: the marker is its _c, not the restore', m.kind === 'lower' && m.at === V(30), JSON.stringify(m));
  m = E.markerOf(ROWS, L(stored), L([{ id: 'a', _l: V(12) }]));
  assert('T6 the newest of the two sources: a lower bound later than the echoed _l wins', m.kind === 'lower' && m.at === V(10), JSON.stringify(m));
  // Through a save: no stamps, so the row added after the bound is kept.
  const K = 'fct_test_blob_entries_9';
  await seed(K, [{ id: 'a', name: 'Row A', _c: V(10), _t: V(10), _l: V(1) }, { id: 'b', name: 'Row B', _c: V(1), _t: V(1), _l: V(1) },
    { id: 'old', name: 'Legacy Row' }]);
  const r = await whole(K, [{ id: 'a', name: 'Row A' }], as('testclerk1'));
  assert('T6 through a save: a lower bound keeps the row added after it; a stamp-less row the copy dropped is removed',
    r.status === 200 && same(ids(await blob(K)), ['a', 'b']) && (await tombOf('tbe_row', K, 'old')), show(r) + JSON.stringify(await blob(K)));
}

// ── T7: the lower-bound rule ─────────────────────────────────────────────
async function testLowerBound() {
  const K = 'fct_test_blob_entries_10';
  for (const sent of [6, 8]) {
    await dropKey(K);
    await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND kind IN ('tbe_row', 'tbe_row_was', 'tbe_row_req')`, [CO]);
    await q(`DELETE FROM record_tombstone_rejects WHERE company_code = $1`, [CO]);
    await op(K, { op: 'add', entry: { id: 'r1', name: 'Pit 10 daily', hours: 5, comments: 'Start' } }, as('testclerk1'));
    await op(K, { op: 'set', id: 'r1', fields: { hours: 6 } }, as('testclerk1'));                  // t1: the endpoint, 5 → 6
    const tab = (await blob(K)).map(bare);                                                       // t2: an old tab reads (and drops stamps)
    await op(K, { op: 'set', id: 'r1', fields: { hours: 7 } }, as('testclerk2', 'level3', { rid: `mathis.${'a'.repeat(32)}.${sent}` })); // t3: Mathis, 6 → 7
    const copy = tab.map(e => Object.assign({}, e, { comments: 'Edited by the tab', hours: sent }));
    const r = await whole(K, copy, as('testclerk3'));
    const row = (await blob(K))[0];
    const rej = await rejectsOf('tbe_row', K);
    if (sent === 6) {
      assert('T7 a stamp-less copy carrying 6 hours (a value the field held since): 7 kept, the comments taken, the 6 logged as stale',
        r.status === 200 && row.hours === 7 && row.comments === 'Edited by the tab' && rej.length === 1 && rej[0].answer === 'stale'
        && same(rej[0].payload, { stale: { hours: 6 } }) && rej[0].username === 'testclerk3' && rej[0].user_id === LOGINS.testclerk3,
        show(r) + JSON.stringify(row) + JSON.stringify(rej));
    } else {
      assert('T7 the same copy carrying 8 hours (a value never held): 8 taken, nothing logged', r.status === 200 && row.hours === 8
        && row.comments === 'Edited by the tab' && rej.length === 0, show(r) + JSON.stringify(row) + JSON.stringify(rej));
    }
  }
}

// ── T8: the merge, rule by rule ──────────────────────────────────────────
async function testMergeRules() {
  let k = 20;
  const fresh = async value => {
    const key = `fct_test_blob_entries_${++k}`;
    await seed(key, value);
    return key;
  };
  const row = async (key, id) => (await blob(key)).find(e => e.id === id);

  // In both.
  let K = await fresh([{ id: 'r', name: 'Old Name', hours: 1, _c: V(10), _t: V(10), _l: V(10) }]);
  let r = await whole(K, [{ id: 'r', name: 'New Name', hours: 1, _l: V(10) }], as('testclerk1'));
  let e = await row(K, 'r');
  assert('T8 in both, no note since the read: the copy\'s fields taken, _t stamped, _c kept', r.status === 200 && e.name === 'New Name'
    && e._t === r.version && e._c === V(10), show(r) + JSON.stringify(e));

  K = await fresh([{ id: 'r', name: 'Stored', hours: 6, _c: V(10), _t: V(2), _l: V(2) }]);
  await addNote('tbe_row', K, 'r', V(2), { hours: 5 }, { hours: 6 });
  r = await whole(K, [{ id: 'r', name: 'From Copy', hours: 5, _l: V(5) }], as('testclerk1'));
  e = await row(K, 'r');
  assert('T8 in both, a note since an exact read: a field the copy did not change from the base keeps the stored value; one it changed is taken',
    r.status === 200 && e.hours === 6 && e.name === 'From Copy', show(r) + JSON.stringify(e));
  r = await whole(K, [{ id: 'r', name: 'From Copy', hours: 9, _l: V(5) }], as('testclerk1'));
  e = await row(K, 'r');
  assert('T8 …a field it changed from the base (5 → 9) is taken: the later save wins on what the user changed', e.hours === 9, JSON.stringify(e));

  K = await fresh([{ id: 'r', name: 'Stored', hours: 7, _c: V(10), _t: V(1), _l: V(1) }]);
  await addNote('tbe_row', K, 'r', V(3), { hours: 5 }, { hours: 6 });
  await addNote('tbe_row', K, 'r', V(1), { hours: 6 }, { hours: 7 });
  r = await whole(K, [{ id: 'r', name: 'Stored', hours: 5 }], as('testclerk1'));
  e = await row(K, 'r');
  let rej = await rejectsOf('tbe_row', K);
  assert('T8 in both, notes since a lower-bound read: a value the field held since (5) is stale, 7 kept, logged',
    r.status === 200 && e.hours === 7 && rej.length === 1 && rej[0].answer === 'stale', show(r) + JSON.stringify(e) + JSON.stringify(rej));

  // Base gone.
  K = await fresh([{ id: 'r', name: 'Stored', hours: 7, _c: V(100), _t: V(60), _l: V(60) }]);
  await addNote('tbe_row', K, 'r', V(60), { hours: 5 }, { hours: 7 });
  r = await whole(K, [{ id: 'r', name: 'Stored', hours: 5, _l: V(72) }], as('testclerk1'));
  e = await row(K, 'r');
  rej = await rejectsOf('tbe_row', K);
  assert('T8 base gone (the read older than the 48 hours of notes) with an exact marker: nothing taken, the difference logged as stale',
    r.status === 200 && e.hours === 7 && rej.length === 1 && same(rej[0].payload, { stale: { hours: 5 } }), show(r) + JSON.stringify(e) + JSON.stringify(rej));
  K = await fresh([{ id: 'r', name: 'Stored', hours: 7, _c: V(100), _t: V(60), _l: V(60) }]);
  r = await whole(K, [{ id: 'r', name: 'Stored', hours: 5 }], as('testclerk1'));
  e = await row(K, 'r');
  const notes = await notesOf('tbe_row', K);
  assert('T8 base gone with a lower-bound marker: the copy\'s fields taken, the stored entry kept as a history note',
    r.status === 200 && e.hours === 5 && notes.length === 1 && notes[0].via === 'whole-save'
    && same(notes[0].snapshot.before, { hours: 7 }) && same(notes[0].snapshot.after, { hours: 5 }), show(r) + JSON.stringify(e) + JSON.stringify(notes));

  // Only in the copy.
  const A = { id: 'a', name: 'Row A', _c: V(30), _t: V(30), _l: V(30) };
  K = await fresh([A]);
  await addTomb('tbe_row', K, 'x', { id: 'x', name: 'Row X', _c: V(40) }, 2, 'testclerk2', 'op');
  r = await whole(K, [{ id: 'a', name: 'Row A' }, { id: 'x', name: 'Row X edited' }], as('testclerk1'));
  rej = await rejectsOf('tbe_row', K);
  assert('T8 only in the copy, tombstoned by an op: stays deleted, answered in deleted, the edit logged as deleted',
    r.status === 200 && same(r.body.deleted, ['x']) && !(await row(K, 'x')) && rej.length === 1 && rej[0].answer === 'deleted'
    && rej[0].payload.name === 'Row X edited', show(r) + JSON.stringify(rej));
  K = await fresh([A]);
  await addTomb('tbe_row', K, 'y', { id: 'y', name: 'Row Y', _c: V(40), _a: V(40), _ab: 'testclerk2' }, 2, 'testclerk1', 'whole-save');
  r = await whole(K, [{ id: 'a', name: 'Row A' }, { id: 'y', name: 'Row Y' }], as('testclerk1'));
  e = await row(K, 'y');
  assert('T8 tombstoned by the same login\'s whole save within 24 hours (the page\'s own Undo): put back, _c kept, _r stamped, lifted',
    r.status === 200 && e && e._c === V(40) && e._r === r.version && !(await tombOf('tbe_row', K, 'y')), show(r) + JSON.stringify(e));
  K = await fresh([A]);
  await addTomb('tbe_row', K, 'y', { id: 'y', name: 'Row Y' }, 25, 'testclerk1', 'whole-save');
  r = await whole(K, [{ id: 'a', name: 'Row A' }, { id: 'y', name: 'Row Y' }], as('testclerk1'));
  assert('T8 …after 24 hours: stays deleted', r.status === 200 && !(await row(K, 'y')) && same(r.body.deleted, ['y']), show(r));
  K = await fresh([A]);
  await addTomb('tbe_row', K, 'y', { id: 'y', name: 'Row Y' }, 2, 'testclerk2', 'whole-save');
  r = await whole(K, [{ id: 'a', name: 'Row A' }, { id: 'y', name: 'Row Y' }], as('testclerk1'));
  rej = await rejectsOf('tbe_row', K);
  assert('T8 tombstoned by another login\'s whole save: stays deleted (nothing logged where the copy holds it as removed)',
    r.status === 200 && !(await row(K, 'y')) && (await tombOf('tbe_row', K, 'y')) && rej.length === 0, show(r));
  K = await fresh([A]);
  r = await whole(K, [{ id: 'a', name: 'Row A' }, { id: 'n', name: 'Page Add', made_by: 'forged', _c: V(1) }], as('testclerk1'));
  e = await row(K, 'n');
  assert('T8 only in the copy, no tombstone: added, stamped _t, _a and _ab (no _c; a server-only field and a sent stamp not taken)',
    r.status === 200 && e && e._a === r.version && e._ab === 'testclerk1' && e._t === r.version && e._c === undefined && e.made_by === undefined, JSON.stringify(e));

  // Only stored.
  K = await fresh([A, { id: 'b', name: 'Op Add', _c: V(2), _t: V(2), _l: V(2) }]);
  r = await whole(K, [{ id: 'a', name: 'Row A', _l: V(5) }], as('testclerk1'));
  assert('T8 only stored, _c newer than the read: kept', r.status === 200 && (await row(K, 'b')) && !(await tombOf('tbe_row', K, 'b')), show(r));
  K = await fresh([A, { id: 'b', name: 'Restored', _c: V(20), _r: V(2), _t: V(2), _l: V(2) }]);
  r = await whole(K, [{ id: 'a', name: 'Row A', _l: V(5) }], as('testclerk1'));
  assert('T8 only stored, _r newer than the read: kept', r.status === 200 && (await row(K, 'b')), show(r));
  K = await fresh([A, { id: 'b', name: 'Their Page Add', _a: V(2), _ab: 'testclerk2', _t: V(2), _l: V(2) }]);
  r = await whole(K, [{ id: 'a', name: 'Row A', _l: V(5) }], as('testclerk1'));
  assert('T8 only stored, _a newer than the read by another login: kept', r.status === 200 && (await row(K, 'b')), show(r));
  r = await whole(K, [{ id: 'a', name: 'Row A', _l: V(5) }], as('testclerk2'));
  assert('T8 …by the same login (two tabs of one login, the documented limit): removed, without a tombstone (_t newer than the read)',
    r.status === 200 && !(await row(K, 'b')) && !(await tombOf('tbe_row', K, 'b')), show(r));
  K = await fresh([A, { id: 'b', name: 'Seen', _c: V(20), _t: V(20), _l: V(20) }]);
  r = await whole(K, [{ id: 'a', name: 'Row A', _l: V(5) }], as('testclerk1'));
  const tb = await tombOf('tbe_row', K, 'b');
  assert('T8 only stored, the copy saw it as it stands: removed with a tombstone (via whole-save, the login)',
    r.status === 200 && !(await row(K, 'b')) && tb && tb.via === 'whole-save' && tb.deleted_by === 'testclerk1', show(r));
  K = await fresh([{ id: 'l1', name: 'Legacy One' }, { id: 'l2', name: 'Legacy Two' }]);
  r = await whole(K, [{ id: 'l1', name: 'Legacy One' }], as('testclerk1'));
  assert('T8 a copy with no marker at all: what it dropped is removed as today, without a tombstone',
    r.status === 200 && same(ids(await blob(K)), ['l1']) && !(await tombOf('tbe_row', K, 'l2')), show(r));

  // Injected entries.
  K = await fresh([A, { id: 'tsq-1-a', name: 'Injected', hours: 8, comments: 'From payroll', _c: V(3), _t: V(3), _l: V(3) },
    { id: 'tsq-2-a', name: 'Injected Two', hours: 4, _c: V(3), _t: V(3), _l: V(3) }]);
  r = await whole(K, [{ id: 'a', name: 'Row A' }, { id: 'tsq-1-a', name: 'Changed', hours: 1, comments: 'Office note' },
    { id: 'tsq-9-z', name: 'Not Payroll\'s', hours: 3 }], as('testclerk1'));
  const v = await blob(K);
  e = v.find(x => x.id === 'tsq-1-a');
  assert('T8 injected entries: only their tab fields taken; one only in the copy never added; one only stored never removed',
    r.status === 200 && e.hours === 8 && e.name === 'Injected' && e.comments === 'Office note' && !v.some(x => x.id === 'tsq-9-z')
    && v.some(x => x.id === 'tsq-2-a'), show(r) + JSON.stringify(v));

  // A map of values.
  const MK = 'fct_test_blob_entries_map';
  await seed(MK, { monthly: { jan: 5, feb: 3, mar: 9 }, other: 'kept as sent' });
  r = await op(MK, { op: 'set', path: 'jan', value: 6, expect: 5 }, as('testclerk1'), MAP);
  const r2 = await op(MK, { op: 'set', path: 'apr', value: 4 }, as('testclerk1'), MAP);
  assert('T8 a map of values: ops set a value and add one, with notes', r.status === 200 && r2.status === 200
    && same((await blob(MK)).monthly, { jan: 6, feb: 3, mar: 9, apr: 4 }) && (await notesOf('tbe_map', MK)).length === 2, show(r) + show(r2));
  r = await op(MK, { op: 'set', path: 'jan', value: 1, expect: 5 }, as('testclerk1'), MAP);
  assert('…a set expecting a value no longer there: Conflict, with the value now', r.status === 409 && r.body.error === 'Conflict' && r.body.value === 6, show(r));
  r = await whole(MK, { monthly: { jan: 5, feb: 3, mar: 9 }, other: 'kept as sent' }, as('testclerk2'), MAP);
  rej = await rejectsOf('tbe_map', MK);
  assert('T8 a map of values: a path the copy holds at a value an op replaced (jan 5) is stale: 6 kept, logged; a path an op added and the copy lacks (apr) kept',
    r.status === 200 && same((await blob(MK)).monthly, { jan: 6, feb: 3, mar: 9, apr: 4 }) && rej.length === 1 && rej[0].record_id === 'jan',
    show(r) + JSON.stringify(await blob(MK)) + JSON.stringify(rej));
  r = await whole(MK, { monthly: { jan: 6, feb: 7, mar: '', apr: 4 } }, as('testclerk2'), MAP);
  let mnotes = (await notesOf('tbe_map', MK)).filter(x => x.via === 'whole-save');
  assert('T8 …any other difference taken (feb 7); a value the save blanks (mar) is kept as a history note',
    r.status === 200 && same((await blob(MK)).monthly, { jan: 6, feb: 7, mar: '', apr: 4 }) && mnotes.length === 1 && mnotes[0].record_id === 'mar'
    && mnotes[0].snapshot.before === 9, show(r) + JSON.stringify(mnotes));
  r = await whole(MK, { monthly: { jan: 6, mar: '', apr: 4 } }, as('testclerk2'), MAP);
  mnotes = (await notesOf('tbe_map', MK)).filter(x => x.via === 'whole-save' && x.record_id === 'feb');
  assert('T8 …a value the save leaves out is removed and kept as a note', r.status === 200 && !('feb' in (await blob(MK)).monthly)
    && mnotes.length === 1 && mnotes[0].snapshot.before === 7, show(r) + JSON.stringify(mnotes));

  // A list of names.
  const NK = 'fct_test_blob_entries_names';
  await seed(NK, { drivers: ['Driver One', 'Driver Two'], removed: { drivers: ['Driver Old'] } });
  await op(NK, { op: 'add', name: 'Driver Three' }, as('testclerk1'), NAMES);
  await op(NK, { op: 'remove', name: 'Driver Two' }, as('testclerk1'), NAMES);
  r = await whole(NK, { drivers: ['Driver One', ' Driver Two '], removed: { drivers: ['Driver Old'] } }, as('testclerk2'), NAMES);
  let nv = await blob(NK);
  rej = await rejectsOf('tbe_names', NK);
  assert('T8 a list of names: a name an op added and the copy lacks is kept; one an op removed is not put back (by its trimmed name), logged; removed names a union',
    r.status === 200 && same(nv.drivers, ['Driver One', 'Driver Three']) && same(nv.removed.drivers, ['Driver Old', 'Driver Two'])
    && rej.length === 1 && rej[0].answer === 'deleted' && same(r.body.deleted, ['Driver Two']), show(r) + JSON.stringify(nv) + JSON.stringify(rej));
  await op(NK, { op: 'restore', name: 'Driver Two' }, as('testclerk1'), NAMES);
  r = await whole(NK, { drivers: ['Driver One', 'Driver Three'], removed: { drivers: ['Driver Old', 'Driver Two'] } }, as('testclerk2'), NAMES);
  nv = await blob(NK);
  assert('T8 …the removed names less those an op restored since the copy\'s read; the restored name kept',
    r.status === 200 && same(nv.removed.drivers, ['Driver Old']) && nv.drivers.includes('Driver Two'), show(r) + JSON.stringify(nv));
  assert('T8 …whole saves leave no tombstone for a name', (await rowsOf('tbe_names')).length === 0);

  // A map of arrays (a board's hauls by date).
  const BK = 'fct_test_blob_entries_board';
  await seed(BK, { assignments: { '2026-01-05': [{ id: 'h1', truck: 'Truck 1', _c: V(30), _t: V(30), _l: V(30) }] }, hidden: [] });
  r = await op(BK, { op: 'add', group: '2026-01-06', entry: { id: 'h2', truck: 'Truck 2' } }, as('testclerk1'), BOARD);
  r = await whole(BK, { assignments: { '2026-01-05': [], '2026-01-07': [{ id: 'h1', truck: 'Truck 1' }] }, hidden: [] }, as('testclerk2'), BOARD);
  const bv = await blob(BK);
  assert('T8 a map of arrays: an entry moved to another group by the copy moves; an op\'s add the copy never saw stays in its group',
    r.status === 200 && bv.assignments['2026-01-07'].some(x => x.id === 'h1') && bv.assignments['2026-01-06'].some(x => x.id === 'h2')
    && bv.assignments['2026-01-05'].length === 0, show(r) + JSON.stringify(bv));
}

// ── T9: the mirror ───────────────────────────────────────────────────────
async function testMirror() {
  await q(`DROP TABLE IF EXISTS test_blob_entries_mirror`);
  await q(`CREATE TABLE test_blob_entries_mirror (company_code TEXT NOT NULL, id TEXT NOT NULL, name TEXT, PRIMARY KEY (company_code, id))`);
  const K = 'fct_test_blob_entries_mirror';
  await dropKey(K);
  const r1 = await op(K, { op: 'add', entry: { id: 'm1', name: 'Mirror One' } }, as('testclerk1'), MIRROR);
  const value1 = await blob(K);
  const r2 = await op(K, { op: 'set', id: 'm1', fields: { name: 'Mirror One Renamed' } }, as('testclerk1'), MIRROR);
  await op(K, { op: 'add', entry: { id: 'm2', name: 'Mirror Two' } }, as('testclerk1'), MIRROR);
  const after = await q(`SELECT id, name FROM test_blob_entries_mirror WHERE company_code = $1 ORDER BY id`, [CO]);
  assert('T9 each write syncs its mirror on the version it wrote', r1.status === 200 && r2.status === 200
    && same(after, [{ id: 'm1', name: 'Mirror One Renamed' }, { id: 'm2', name: 'Mirror Two' }]), JSON.stringify(after));
  await E.syncMirror(sqlTag, MIRROR, { co: CO, key: K, version: r1.version, value: value1 });
  const stale = await q(`SELECT id, name FROM test_blob_entries_mirror WHERE company_code = $1 ORDER BY id`, [CO]);
  assert('T9 a sync passed an old version once a later write landed does nothing (no rename back, no delete)', same(stale, after), JSON.stringify(stale));
  const now = await ver(K);
  await q(`DELETE FROM test_blob_entries_mirror WHERE id = 'm2'`);
  await E.syncMirror(sqlTag, MIRROR, { co: CO, key: K, version: now, value: await blob(K) });
  const stands = await q(`SELECT id, name FROM test_blob_entries_mirror WHERE company_code = $1 ORDER BY id`, [CO]);
  assert('T9 the later write\'s own sync stands', same(stands, after), JSON.stringify(stands));
  let threw = '';
  try {
    E.defineStore({ kind: 'tbe_bad_mirror', key: 'fct_test_blob_entries_bad', shape: 'array', id: 'id',
      mirror: { async sync(sql, { co }) { await sql`DELETE FROM test_blob_entries_mirror WHERE company_code = ${co}`; } } });
  } catch (err) { threw = err.message; }
  assert('T9 a store whose mirror statement lacks the version guard is refused', /lacks AND EXISTS/.test(threw), threw);
}

// ── T10: the sweep ───────────────────────────────────────────────────────
async function testSweep() {
  const KEY = 'fct_test_blob_entries_sweep';
  const card = crypto.randomBytes(16).toString('hex');
  // Leftovers of the declared stores' kinds (other suites on this database) swept first, so the counts below are this test's.
  await quiet(() => E.sweepBlobEntries(sqlTag));
  await q(`INSERT INTO mathis_actions (id, company_code, user_id, username, source_text, kind, verb, division, status, card, expires_at)
           VALUES ($1, $2, 9101, 'testclerk1', 'test', 'test.kind', 'edit', 'quarry', 'interrupted', '{}'::jsonb, NOW() + interval '1 hour')`, [card, CO]);
  const put = (kind, scope, id, ago) => q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
    VALUES ($1, $2, $3, $4, 'quarry', 'applied', '{}'::jsonb, clock_timestamp() - $5::interval, 'testclerk1', 'op')`, [CO, kind, scope, id, ago]);
  await put('tbe_sweep_req', KEY, 'old-receipt', '3 days');
  await put('tbe_sweep_req', KEY, 'new-receipt', '1 day');
  await put('tbe_sweep_req', KEY, `mathis.${card}`, '3 days');
  await put('tbe_sweep_was', `${KEY}@x`, 'old-note', '50 hours');
  await put('tbe_sweep_was', `${KEY}@y`, 'new-note', '1 hour');
  await put('tbe_sweep', KEY, 'a-tombstone', '40 days');
  for (const kind of ['list_req', 'list_entry', 'unit_was', 'daily_row', 'po']) await put(kind, 'fct_lists', `old-${kind}`, '40 days');
  await q(`INSERT INTO blob_write_leases (key, holder, until) VALUES ($1, 'gone', clock_timestamp() - interval '1 minute'), ($2, 'live', clock_timestamp() + interval '1 minute')`,
    [S('fct_test_blob_entries_lapsed'), S('fct_test_blob_entries_live')]);
  let out = await quiet(() => E.sweepBlobEntries(sqlTag));
  assert('T10 the sweep with no kinds named (the declared stores\' only, none of them here): only the lease past its time', same(out, { blobReceiptsSwept: 0, blobNotesSwept: 0, blobLeasesSwept: 1 })
    && (await rowsOf('tbe_sweep_req')).length === 3, JSON.stringify(out));
  out = await quiet(() => E.sweepBlobEntries(sqlTag, { kinds: ['tbe_sweep', 'list'] }));
  const left = await q(`SELECT kind, record_id FROM record_tombstones WHERE company_code = $1 ORDER BY kind, record_id`, [CO]);
  const has = (kind, id) => left.some(x => x.kind === kind && x.record_id === id);
  assert('T10 named kinds: a receipt past 2 days and a note past 48 hours swept; one of each inside its window kept',
    out.blobReceiptsSwept === 1 && out.blobNotesSwept === 1 && !has('tbe_sweep_req', 'old-receipt') && has('tbe_sweep_req', 'new-receipt')
    && !has('tbe_sweep_was', 'old-note') && has('tbe_sweep_was', 'new-note'), JSON.stringify(out) + JSON.stringify(left));
  assert('T10 …a Mathis card\'s receipt kept while the card is interrupted; tombstones kept; a reserved kind passed is ignored',
    has('tbe_sweep_req', `mathis.${card}`) && has('tbe_sweep', 'a-tombstone'), JSON.stringify(left));
  assert('T10 …rows of list_req, list_entry, unit_was, daily_row and po older than their windows all survive',
    ['list_req', 'list_entry', 'unit_was', 'daily_row', 'po'].every(kind => has(kind, `old-${kind}`)), JSON.stringify(left));
  assert('T10 …the live lease kept', (await leases()).map(x => x.holder).join(',') === 'live', JSON.stringify(await leases()));
  const src = fs.readFileSync(path.join(ROOT, 'api/lib/blob-entries.js'), 'utf8');
  assert('T10 its deletes name their kinds (= ANY), never LIKE', /kind = ANY\(\$\{reqKinds\}::text\[\]\)/.test(src) && /kind = ANY\(\$\{wasKinds\}::text\[\]\)/.test(src)
    && !/DELETE FROM record_tombstones[^`]*LIKE/.test(src));
  await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [CO + ':%']);
}

// ── Maybe, replays, scopes, rejects, kinds ───────────────────────────────
async function testMaybe() {
  const K = 'fct_test_blob_entries_11';
  await seed(K, [{ id: 'a', name: 'Row A', hours: 1 }]);
  const rid = newRid();
  before = async (text, values) => {
    if (isWrite(text)) {
      const rows = (await pool.query(text, values)).rows;
      before = null;
      throw new Error('the connection was lost as it answered (test)');
    }
    return null;
  };
  let r = await op(K, { op: 'set', id: 'a', fields: { hours: 2 } }, as('testclerk1', 'level3', { rid }));
  assert('maybe: a write sent and then thrown: "may not have been saved" (it landed); not tried again',
    r.status === 503 && r.body.detail === LE.UNAVAILABLE_MAYBE.detail && (await blob(K))[0].hours === 2, show(r));
  const w0 = writes();
  r = await op(K, { op: 'set', id: 'a', fields: { hours: 2 } }, as('testclerk1', 'level3', { rid }));
  assert('maybe: the same rid sent again: answered from its receipt (replayed), nothing written twice',
    r.status === 200 && r.body.replayed === true && writes() === w0 && (await notesOf('tbe_row', K)).length === 1, show(r));
  before = async text => {
    if (/^\s*SELECT value, to_char\(updated_at/.test(text)) throw new Error('no connection (test)');
    return null;
  };
  r = await op(K, { op: 'set', id: 'a', fields: { hours: 3 } }, as('testclerk1', 'level3', { rid: newRid() }));
  before = null;
  assert('maybe: a failure before any write was sent: "nothing was saved", nothing landed',
    r.status === 503 && r.body.detail === LE.UNAVAILABLE.detail && (await blob(K))[0].hours === 2, show(r));
}

async function testReplayAndConflict() {
  const K = 'fct_test_blob_entries_12';
  await seed(K, []);
  const rid = newRid();
  const req = { op: 'add', entry: { id: 'p1', name: 'Priced Row', hours: 2, rate: 50 } };
  let r = await op(K, req, as('testclerk1', 'level3', { rid }));
  assert('replay: written at level 3, answered with the rate', r.status === 200 && r.body.entry.rate === 50, show(r));
  r = await op(K, req, as('testclerk1', 'level1', { rid }));
  const rc = await tombOf('tbe_row_req', K, rid);
  assert('replay: the same rid after the login dropped to level 1: answered from the receipt at level 1 now (rate null); the receipt keeps it',
    r.status === 200 && r.body.replayed === true && r.body.entry.rate === null && rc.snapshot.answer.entry.rate === 50, show(r));
  r = await op(K, req, as('testclerk2', 'level3', { rid }));
  assert('replay: another login\'s rid: Refused', r.status === 409 && r.body.error === 'Refused', show(r));
  r = await op(K, { op: 'remove', id: 'p1' }, as('testclerk1', 'level3', { rid }));
  assert('replay: a rid used again for another change: Refused', r.status === 409 && r.body.error === 'Refused' && (await blob(K)).length === 1, show(r));
  r = await op(K, { op: 'set', id: 'p1', fields: { hours: 3 }, expect: { id: 'p1', name: 'Priced Row', hours: 1, rate: null } }, as('testclerk2', 'level1'));
  assert('expect: the entry changed since it was read: Conflict, the stored entry redacted for the caller (rate null)',
    r.status === 409 && r.body.error === 'Conflict' && r.body.entry.hours === 2 && r.body.entry.rate === null && (await blob(K))[0].hours === 2, show(r));
  r = await op(K, { op: 'set', id: 'p1', fields: { hours: 3 }, expect: { id: 'p1', name: 'Priced Row', hours: 2, rate: null } }, as('testclerk2', 'level1'));
  assert('expect: the entry as read (at the caller\'s level): written', r.status === 200 && (await blob(K))[0].hours === 3, show(r));
  r = await op(K, { op: 'set', id: 'p1', fields: { rate: 60 } }, as('testclerk2', 'level1'));
  assert('levels: a field the tier may not write is refused, nothing written', r.status === 403 && (await blob(K))[0].rate === 50, show(r));
  r = await op(K, { op: 'set', id: 'gone', fields: { hours: 1 }, expect: { id: 'gone' } }, as('testclerk2', 'level1'));
  assert('expect: the entry gone: Gone', r.status === 409 && r.body.error === 'Gone', show(r));
  // A write that misses with nothing written since and no lease in the way.
  let stood = 0;
  before = async text => (isWrite(text) ? (stood++, { rows: [{ version: null, blocked: false }] }) : null);
  r = await op(K, { op: 'set', id: 'p1', fields: { hours: 4 } }, as('testclerk2', 'level1'));
  before = null;
  assert('an op whose write misses though nothing moved: Refused after one more read, nothing written, no "reload" in the words',
    r.status === 409 && r.body === E.REFUSED && stood === 1 && (await blob(K))[0].hours === 3 && !/reload/i.test(JSON.stringify(E.REFUSED) + JSON.stringify(E.GONE)),
    show(r) + ' writes ' + stood);
  await seed(K, [{ id: 'tsq-3-a', name: 'Injected', hours: 8 }]);
  r = await op(K, { op: 'set', id: 'tsq-3-a', fields: { hours: 1 } }, as('testclerk1'));
  const r2 = await op(K, { op: 'set', id: 'tsq-3-a', fields: { comments: 'Office note' } }, as('testclerk1'));
  const r3 = await op(K, { op: 'remove', id: 'tsq-3-a' }, as('testclerk1'));
  assert('injected: an op changes only its tab fields, and does not remove it', r.status === 403 && r2.status === 200 && r3.status === 403
    && same(bare((await blob(K))[0]), { id: 'tsq-3-a', name: 'Injected', hours: 8, comments: 'Office note' }), show(r) + show(r2) + show(r3));
  const pend = newRid();
  const st = await quiet(() => E.startReceipt(sqlTag, ROWS, { scopedKey: S(K), rid: pend, who: 'testclerk1', print: 'p' }));
  const again = await quiet(() => E.startReceipt(sqlTag, ROWS, { scopedKey: S(K), rid: pend, who: 'testclerk1', print: 'p' }));
  const theirs = await quiet(() => E.startReceipt(sqlTag, ROWS, { scopedKey: S(K), rid: pend, who: 'testclerk2', print: 'p' }));
  r = await cas(K, E.entryOpMutate(ROWS, { op: 'set', id: 'tsq-3-a', fields: { comments: 'Second step' } }, { who: 'testclerk1', tier: 'level3' }),
    as('testclerk1', 'level3', { store: ROWS, rid: pend, print: 'p' }));
  const done = await tombOf('tbe_row_req', K, pend);
  const replay = await quiet(() => E.startReceipt(sqlTag, ROWS, { scopedKey: S(K), rid: pend, who: 'testclerk1', print: 'p' }));
  assert('two-step receipts: pending, resumed by its own login, refused to another; the last write marks it applied',
    st.state === 'started' && again.state === 'resume' && theirs.state === 'refused' && r.status === 200 && done.reason === 'applied'
    && replay.state === 'applied' && replay.version === r.version, JSON.stringify([st, again, theirs, done && done.reason, replay]));
}

async function testScopes() {
  const KA = 'fct_test_blob_entries_scope_a', KB = 'fct_test_blob_entries_scope_b';
  const [{ t: future }] = await q(`SELECT to_char((date_trunc('milliseconds', clock_timestamp()) + interval '1 hour') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`);
  // Both keys at one stored version: each write stamps it plus a millisecond,
  // so the two writes share a version.
  await seedAt(KA, { rows: [{ id: 'same', name: 'In A' }] }, future);
  await seedAt(KB, { rows: [{ id: 'same', name: 'In B' }] }, future);
  const [ra, rb] = await Promise.all([
    op(KA, { op: 'set', id: 'same', fields: { name: 'In A, changed' } }, as('testclerk1'), SCOPE),
    op(KB, { op: 'set', id: 'same', fields: { name: 'In B, changed' } }, as('testclerk1'), SCOPE),
  ]);
  const na = await notesOf('tbe_scope', KA), nb = await notesOf('tbe_scope', KB);
  assert('scopes: same-millisecond writes to two keys of one store both land, each with its own note',
    ra.status === 200 && rb.status === 200 && ra.version === rb.version && na.length === 1 && nb.length === 1
    && na[0].snapshot.after.name === 'In A, changed' && nb[0].snapshot.after.name === 'In B, changed', show(ra) + show(rb) + JSON.stringify([na, nb]));
  let r = await op(KA, { op: 'remove', id: 'same' }, as('testclerk1'), SCOPE);
  const r2 = await op(KB, { op: 'set', id: 'same', fields: { name: 'B still here' } }, as('testclerk1'), SCOPE);
  const r3 = await op(KA, { op: 'add', entry: { id: 'only', name: 'Only In A' } }, as('testclerk1'), SCOPE);
  const r4 = await op(KA, { op: 'remove', id: 'only' }, as('testclerk1'), SCOPE);
  const r5 = await op(KB, { op: 'add', entry: { id: 'only', name: 'Only In B' } }, as('testclerk1'), SCOPE);
  assert('scopes: a remove in one key neither blocks the other key\'s entry of that id nor its add, and is no tombstone there',
    r.status === 200 && r2.status === 200 && r3.status === 200 && r4.status === 200 && r5.status === 200
    && (await tombOf('tbe_scope', KA, 'same')) && !(await tombOf('tbe_scope', KB, 'same'))
    && (await tombOf('tbe_scope', KA, 'only')) && !(await tombOf('tbe_scope', KB, 'only')), [r, r2, r3, r4, r5].map(show).join(' / '));
  const nb2 = await notesOf('tbe_scope', KB);
  assert('scopes: …and writes no note there', nb2.length === 2 && nb2.every(x => x.scope.startsWith(`${KB}@`)), JSON.stringify(nb2));
  r = await op(KB, { op: 'remove', id: 'same' }, as('testclerk1'), SCOPE);
  r = await op(KB, { op: 'restore', id: 'same' }, as('testclerk1'), SCOPE);
  assert('scopes: a restore in one key lifts that key\'s tombstone only', r.status === 200 && (await tombOf('tbe_scope', KA, 'same'))
    && !(await tombOf('tbe_scope', KB, 'same')), show(r));
  r = await op(KA, { op: 'restore', id: 'only' }, as('testclerk1'), SCOPE);
  const inA = (await blob(KA)).rows.find(e => e.id === 'only'), inB = (await blob(KB)).rows.find(e => e.id === 'only');
  assert('scopes: …and a restore of that id in the other key is that key\'s own (B\'s entry of the id does not stop it)',
    r.status === 200 && (await tombOf('tbe_scope', KA, 'only')) === undefined && inA && inA.name === 'Only In A' && inB && inB.name === 'Only In B',
    show(r) + JSON.stringify([inA, inB]));
}

async function testRejects() {
  const K = 'fct_test_blob_entries_13';
  const A = { id: 'a', name: 'Row A', _c: V(30), _t: V(30), _l: V(30) };
  const head = JSON.stringify({ id: 'g1', name: '' }).length - 2;   // {"id":"g1","name":"
  const cut = 65536 - 4096;                                          // the head a payload over 64 KB keeps
  // The emoji's first half is the last character the cut keeps.
  const big = 'a'.repeat(cut - 1 - head) + '\u{1F600}' + 'b'.repeat(8000);
  const cases = [
    ['a payload over 64 KB with an emoji at the cut', { id: 'g1', name: big }],
    ['a lone surrogate', { id: 'g1', name: 'half \ud83d of a pair' }],
    ['U+0000', { id: 'g1', name: 'nul \u0000 inside' }],
  ];
  for (const [label, entry] of cases) {
    await seed(K, [A]);
    await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND scope = $2`, [CO, K]);
    await q(`DELETE FROM record_tombstone_rejects WHERE company_code = $1 AND scope = $2`, [CO, K]);
    await addTomb('tbe_row', K, 'g1', { id: 'g1', name: 'Row G' }, 1, 'testclerk2', 'op');
    const r = await whole(K, [{ id: 'a', name: 'Row A' }, entry], as('testclerk1'));
    const rej = await rejectsOf('tbe_row', K);
    assert(`rejects: ${label}: the write lands and its reject row is stored`, r.status === 200 && r.landed && rej.length === 1
      && rej[0].answer === 'deleted', show(r) + JSON.stringify(rej).slice(0, 300));
  }
  const p = E.safePayload({ name: 'x'.repeat(cut - 1 - '{"name":"'.length) + '\u{1F600}' + 'y'.repeat(10000) });
  assert('rejects: the cap never ends inside a pair', p.truncated === true && p.head.length === cut - 1 && /x$/.test(p.head)
    && p.size > 65536, JSON.stringify(p).slice(-40));
  const loop = {}; loop.self = loop;
  assert('rejects: what cannot be written at all is {unreadable: true}', same(E.safePayload(loop), { unreadable: true }));
}

// ── T12: a taken rid's lease, text jsonb refuses, and rules pinned ───────
async function testPinned() {
  let k = 60;
  const fresh = async value => {
    const key = `fct_test_blob_entries_${++k}`;
    await seed(key, value);
    return key;
  };
  const row = async (key, id) => (await blob(key)).find(e => e.id === id);
  const leaseOn = key => q(`SELECT holder, EXTRACT(EPOCH FROM until - clock_timestamp())::float8 AS secs FROM blob_write_leases WHERE key = $1`, [S(key)]);
  const A = { id: 'a', name: 'Row A', _c: V(30), _t: V(30), _l: V(30) };

  // A whole save holding the lease meets its rid's receipt, written by
  // another login, or by its own login for another change: Refused, and its
  // lease goes with the answer.
  for (const [label, by, snap] of [
    ['another login\'s receipt', 'testclerk2', { answer: {} }],
    ['its own login\'s receipt of another change', 'testclerk1', { answer: {}, print: 'another-change' }],
  ]) {
    const K = await fresh([{ id: 'a', name: 'Row A', hours: 1 }]);
    const rid = newRid();
    let wrote = false;
    hooks._retryWait = () => Promise.resolve();
    hooks._beforeWrite = async ({ phase, holding }) => {
      if (phase === 'lease' && holding && !wrote) {
        wrote = true;
        await other.query(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
          VALUES ($1, 'tbe_row_req', $2, $3, 'quarry', 'applied', $4::jsonb, clock_timestamp(), $5, 'op')`, [CO, K, rid, JSON.stringify(snap), by]);
      }
      await bumpVersion(K);
    };
    const r = await whole(K, [{ id: 'a', name: 'Row A', hours: 2 }], as('testclerk1', 'level3', { rid, print: 'this-change' }));
    hooks._beforeWrite = null;
    hooks._retryWait = null;
    const left = await leaseOn(K);
    assert(`T12 a whole save holding the lease meets ${label} for its rid: Refused, and no lease is left`,
      wrote && r.status === 409 && r.body === E.RID_TAKEN && left.length === 0, show(r) + ' leases ' + JSON.stringify(left));
    const t0 = Date.now();
    const o = await op(K, { op: 'set', id: 'a', fields: { hours: 3 } }, as('testclerk3'));
    assert('…an op right after lands at once (the list is not Busy for five seconds)', o.status === 200 && Date.now() - t0 < 2000,
      show(o) + ' ' + (Date.now() - t0) + ' ms');
  }

  // Text jsonb refuses: written as U+FFFD, and the save lands.
  {
    const K = await fresh([{ id: 'a', name: 'Row A' }]);
    let r = await whole(K, [{ id: 'a', name: 'Row\u0000A' }, { id: 'b', name: 'half \ud83d of a pair' }], as('testclerk1'));
    const v = (await blob(K)) || [];
    const a = v.find(e => e.id === 'a') || {}, b = v.find(e => e.id === 'b') || {};
    assert('T12 a whole save with U+0000 and half of a surrogate pair in its text lands, U+FFFD in their place (before: 503 every time)',
      r.status === 200 && r.landed && a.name === 'Row\ufffdA' && b.name === 'half \ufffd of a pair', show(r) + JSON.stringify(v));
    r = await op(K, { op: 'add', entry: { id: 'c', name: 'Op \u0000 Row' } }, as('testclerk1'));
    const c = await row(K, 'c');
    assert('…an op the same, answered with what was stored', r.status === 200 && c && c.name === 'Op \ufffd Row'
      && r.body.entry && r.body.entry.name === 'Op \ufffd Row', show(r) + JSON.stringify(c));
    r = await whole(K, ((await blob(K)) || []).map(bare).concat([{ id: 'd', name: 'pair \u{1F600} kept' }]), as('testclerk1'));
    const d = await row(K, 'd');
    assert('…a whole pair is kept as it is', r.status === 200 && d && d.name === 'pair \u{1F600} kept', show(r));
  }

  // Undo puts back only what the same login's own whole save removed.
  const vias = ['op', 'mathis', 'remover', 'sweep'];
  const putBack = [];
  for (const via of vias) {
    const K = await fresh([A]);
    await addTomb('tbe_row', K, 'y', { id: 'y', name: 'Row Y' }, 2, 'testclerk1', via);
    const r = await whole(K, [{ id: 'a', name: 'Row A' }, { id: 'y', name: 'Row Y' }], as('testclerk1'));
    if (!(r.status === 200 && !(await row(K, 'y')) && (await tombOf('tbe_row', K, 'y')) && same(r.body.deleted, ['y']))) putBack.push(`${via}: ${show(r)}`);
  }
  assert('T12 a tombstone the same login left within 24 hours by an op, a Mathis card, a remover or the sweep: its whole save does not put it back',
    putBack.length === 0, putBack.join(' | '));

  // The sweep and Mathis cards: a receipt of a card that finished more than
  // 2 days ago goes; one of a card finished a day ago, or still executing, stays.
  const SK = 'fct_test_blob_entries_pinned_sweep';
  const card = async (status, finishedAgo) => {
    const id = crypto.randomBytes(16).toString('hex');
    await q(`INSERT INTO mathis_actions (id, company_code, user_id, username, source_text, kind, verb, division, status, card, expires_at, finished_at)
             VALUES ($1, $2, 9101, 'testclerk1', 'test', 'test.kind', 'edit', 'quarry', $3, '{}'::jsonb, NOW() + interval '1 hour',
                     CASE WHEN $4::text IS NULL THEN NULL ELSE NOW() - $4::interval END)`, [id, CO, status, finishedAgo]);
    return id;
  };
  const put = (kind, scope, id, ago) => q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
    VALUES ($1, $2, $3, $4, 'quarry', 'applied', '{}'::jsonb, clock_timestamp() - $5::interval, 'testclerk1', 'op')`, [CO, kind, scope, id, ago]);
  const oldDone = await card('done', '3 days'), newDone = await card('done', '1 day'), running = await card('executing', null);
  for (const id of [oldDone, newDone, running]) await put('tbe_pin_req', SK, `mathis.${id}`, '3 days');
  await put('tbe_pin_was', `${SK}@x`, 'note-30-hours', '30 hours');
  const out = await quiet(() => E.sweepBlobEntries(sqlTag, { kinds: ['tbe_pin'] }));
  const left = (await q(`SELECT kind, record_id FROM record_tombstones WHERE company_code = $1 AND kind LIKE 'tbe_pin%'`, [CO])).map(x => x.record_id);
  assert('T12 the sweep: the receipt of a card that finished 3 days ago goes; a card finished a day ago and one still executing keep theirs',
    !left.includes(`mathis.${oldDone}`) && left.includes(`mathis.${newDone}`) && left.includes(`mathis.${running}`), JSON.stringify(out) + JSON.stringify(left));
  assert('T12 …a history note 30 hours old stays (notes are kept 48 hours)', left.includes('note-30-hours'), JSON.stringify(left));

  // A note 30 hours old still counts in the merge.
  let K = await fresh([{ id: 'r', name: 'Stored', hours: 6, _c: V(40), _t: V(30), _l: V(30) }]);
  await addNote('tbe_row', K, 'r', V(30), { hours: 5 }, { hours: 6 });
  let r = await whole(K, [{ id: 'r', name: 'From Copy', hours: 5, _l: V(36) }], as('testclerk1'));
  let e = await row(K, 'r');
  assert('T12 a note 30 hours old counts in the merge: a field the copy did not change from the base keeps the stored value (6)',
    r.status === 200 && e.hours === 6 && e.name === 'From Copy', show(r) + JSON.stringify(e));

  // Rejects: written only with the write that lands, once per login and payload.
  K = await fresh([A]);
  await addTomb('tbe_row', K, 'x', { id: 'x', name: 'Row X' }, 1, 'testclerk2', 'op');
  hooks._beforeWrite = async ({ attempt }) => {
    if (attempt !== 0) return;
    // A colleague puts x back between this read and this write.
    await other.query(`DELETE FROM record_tombstones WHERE company_code = $1 AND kind = 'tbe_row' AND scope = $2 AND record_id = 'x'`, [CO, K]);
    await other.query(`UPDATE app_data SET value = value || $2::jsonb, updated_at = clock_timestamp() WHERE key = $1`,
      [S(K), JSON.stringify([{ id: 'x', name: 'Row X', _c: V(40) }])]);
  };
  r = await whole(K, [{ id: 'a', name: 'Row A' }, { id: 'x', name: 'Row X edited' }], as('testclerk1'));
  hooks._beforeWrite = null;
  let rej = await rejectsOf('tbe_row', K);
  e = await row(K, 'x');
  assert('T12 a whole save whose first write missed (it would have rejected x) and whose retry rejects nothing: no reject row',
    r.status === 200 && e && e.name === 'Row X edited' && rej.length === 0, show(r) + JSON.stringify(rej));
  K = await fresh([A]);
  await addTomb('tbe_row', K, 'x', { id: 'x', name: 'Row X' }, 1, 'testclerk2', 'op');
  const twice = [];
  for (let i = 0; i < 2; i++) twice.push(await whole(K, [{ id: 'a', name: 'Row A' }, { id: 'x', name: 'Row X edited' }], as('testclerk1')));
  rej = await rejectsOf('tbe_row', K);
  assert('T12 the same edit of a deleted entry saved twice by one login: one reject row', twice.every(x => x.status === 200) && rej.length === 1,
    twice.map(show).join(' / ') + JSON.stringify(rej));

  // The lease: five seconds; and a whole save past another's live lease
  // gives up after eight.
  K = await fresh([{ id: 'a', name: 'Row A', hours: 1 }]);
  let secs = null;
  hooks._retryWait = () => Promise.resolve();
  hooks._beforeWrite = async ({ phase, holding, holder }) => {
    if (phase === 'race') { await bumpVersion(K); return; }
    if (holding && secs === null) { const l = await leaseOn(K); secs = l.length && l[0].holder === holder ? l[0].secs : -1; }
  };
  r = await whole(K, [{ id: 'a', name: 'Row A', hours: 2 }], as('testclerk1'));
  hooks._beforeWrite = null;
  hooks._retryWait = null;
  assert('T12 the lease a whole save takes runs five seconds', r.status === 200 && secs > 3 && secs <= 5.05, show(r) + ' secs ' + secs);
  K = await fresh([{ id: 'a', name: 'Row A', hours: 1 }]);
  await other.query(`INSERT INTO blob_write_leases (key, holder, until) VALUES ($1, 'another-request', clock_timestamp() + interval '20 seconds')
    ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until`, [S(K)]);
  const t0 = Date.now();
  r = await whole(K, [{ id: 'a', name: 'Row A', hours: 2 }], as('testclerk1'));
  const took = Date.now() - t0;
  await other.query(`DELETE FROM blob_write_leases WHERE key = $1`, [S(K)]);
  assert('T12 a whole save that never gets past another request\'s live lease gives up after eight seconds: 503, nothing was saved',
    r.status === 503 && r.body.detail === LE.UNAVAILABLE.detail && took >= 8000 && took < 12000 && (await row(K, 'a')).hours === 1, show(r) + ' took ' + took);

  // An injection: lifts the tombstone of an id it writes again; keeps the
  // tab fields of an entry it writes again.
  K = await fresh([A, { id: 'tsq-5-b', name: 'Injected B', hours: 8, comments: 'Office note' }]);
  await addTomb('tbe_row', K, 'tsq-5-a', { id: 'tsq-5-a', name: 'Injected A' }, 2, 'testclerk2', 'remover');
  r = await cas(K, E.injectMutate(ROWS, { prefix: 'tsq-5-', rows: [{ id: 'tsq-5-a', name: 'Injected A', hours: 4 }, { id: 'tsq-5-b', name: 'Injected B', hours: 9 }] }),
    as('testclerk1', 'level3', { store: ROWS, mode: 'inject' }));
  const ia = await row(K, 'tsq-5-a'), ib = await row(K, 'tsq-5-b');
  assert('T12 an injection that writes an id again lifts its tombstone', r.status === 200 && ia && !(await tombOf('tbe_row', K, 'tsq-5-a')), show(r));
  assert('T12 …and keeps the tab fields (comments) of an entry it writes again, taking its own (hours 9)',
    ib && ib.comments === 'Office note' && ib.hours === 9, JSON.stringify(ib));

  // An entry kept because the copy never saw it keeps its place.
  K = await fresh([A, { id: 'b', name: 'Op Add', _c: V(2), _t: V(2), _l: V(2) }, { id: 'c', name: 'Row C', _c: V(30), _t: V(30), _l: V(30) }]);
  r = await whole(K, [{ id: 'a', name: 'Row A', _l: V(5) }, { id: 'c', name: 'Row C', _l: V(5) }], as('testclerk1'));
  assert('T12 an entry kept because the copy never saw it stays where it was in the list (a, b, c)', r.status === 200 && same(ids(await blob(K)), ['a', 'b', 'c']),
    show(r) + JSON.stringify(ids(await blob(K))));
}

function testKinds() {
  const refused = k => { try { E.defineStore({ kind: k, key: 'fct_test_blob_entries_kinds', shape: 'array', id: 'id' }); return false; } catch { return true; } };
  assert('kinds: the reserved list is pinned', same(E.RESERVED_KINDS, ['po', 'po_line', 'daily_row', 'list_entry', 'list_req', 'unit_was',
    'daily_req', 'trucking_req', 'trucking_was', 'inventory_req', 'inventory_was', 'rate_was', 'payroll_req', 'qsales_req'])
    && Object.isFrozen(E.RESERVED_KINDS) && Object.isFrozen(E.STORES), JSON.stringify(E.RESERVED_KINDS));
  // The stores the groups have declared so far: each a kind defineStore takes, on a key of the app's.
  const storeKinds = Object.entries(E.STORES).filter(([k, key]) => E.kindRefusal(k) !== null || typeof key !== 'string' || !/^fct_/.test(key));
  assert('kinds: every declared store is a kind defineStore takes, on an fct_ key', storeKinds.length === 0, JSON.stringify(E.STORES));
  const sideRefused = k => { try { E.defineStore({ kind: k, key: 'fct_test_blob_entries_side', shape: 'array', id: 'id', sideKinds: true }); return false; } catch { return true; } };
  assert('kinds: only a store SIDE_KINDS names may take reserved receipt and note kinds (sideKinds)', sideRefused('tbe_side_kind')
    && Object.keys(E.SIDE_KINDS || {}).every(k => k in E.STORES), JSON.stringify(E.SIDE_KINDS));
  const bad = ['list_req', 'unit_was', 'foo_req', 'foo_was', 'list', 'trucking', 'payroll', 'daily', 'inventory', 'rate', 'qsales', 'unit', 'po', 'Bad Kind'];
  const notRefused = bad.filter(k => !refused(k));
  assert('kinds: defineStore refuses list_req, unit_was, foo_req, foo_was, list, trucking, payroll and the rest', notRefused.length === 0, notRefused.join(','));
  assert('kinds: …and a second store of a kind another store has', refused('tbe_row'));
  assert('kinds: a new kind is taken once', !refused('tbe_fresh_kind') && refused('tbe_fresh_kind'));
}

async function testCron() {
  console.log('\n[the cron]');
  const call = async () => {
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; } };
    await quiet(() => sweepCron({ method: 'GET', headers: { authorization: 'Bearer blob-entries-cron' } }, res));
    return res;
  };
  breakEngineLoad = true;
  let res;
  try { res = await call(); } finally { breakEngineLoad = false; }
  assert('cron: with the engine unable to load, the actions sweep and the lists sweep still run, and the answer says blobSweep "not finished"',
    res.statusCode === 200 && res.body.ok === true && res.body.blobSweep === 'not finished' && 'listEntriesSwept' in res.body && 'expired' in res.body,
    JSON.stringify(res.body));
  assert('cron: …and linkedSweep "not finished" (the ticket store loads the engine), the daily parts still run',
    res.body.linkedSweep === 'not finished' && 'dailyRowsSwept' in res.body && 'dailyReceiptsSwept' in res.body, JSON.stringify(res.body));
  res = await call();
  const src = fs.readFileSync(path.join(ROOT, 'api/cron/mathis-actions-sweep.js'), 'utf8');
  const top = src.split('module.exports')[0];
  assert('cron: loaded, its answer gains the three counts and nothing else changes; the engine is required inside the handler, not at the top',
    res.statusCode === 200 && res.body.ok === true && 'blobReceiptsSwept' in res.body && 'blobNotesSwept' in res.body && 'blobLeasesSwept' in res.body
    && !('blobSweep' in res.body) && 'listReceiptsSwept' in res.body && 'expired' in res.body
    && !/blob-entries/.test(top) && /require\('\.\.\/lib\/blob-entries'\)/.test(src), JSON.stringify(res.body));
}

// ── T11: the schema as the deploy runs it ────────────────────────────────
// scripts/run-schema.js's own transform, copied (PR 6 makes that file a
// module); the check below fails if its three steps change.
function statementsIn(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8')
    .split('\n')
    .filter(line => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map(s => s.trim())
    .filter(s => s.length > 0);
}
async function testSchema() {
  console.log('\n[T11 the schema]');
  const rs = fs.readFileSync(path.join(ROOT, 'scripts/run-schema.js'), 'utf8');
  const splitsSo = rs.includes(".filter(line => !line.trim().startsWith('--'))") && rs.includes(".split(';')") && rs.includes('.filter(s => s.length > 0)');
  const errors = [];
  let n = 0;
  for (let run = 0; run < 2; run++) {
    for (const file of ['auth-schema.sql', 'neon-schema.sql']) {
      for (const stmt of statementsIn(file)) {
        n++;
        try { await other.query(stmt); } catch (err) { errors.push(`${file}: ${err.message}: ${stmt.slice(0, 80)}`); }
      }
    }
  }
  const cols = await q(`SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'blob_write_leases' ORDER BY ordinal_position`);
  const pk = await q(`SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
                       WHERE i.indrelid = 'public.blob_write_leases'::regclass AND i.indisprimary`).catch(() => []);
  assert(`T11 auth-schema.sql then neon-schema.sql, split as run-schema.js splits them (its three steps still there), each piece alone, twice: no error (${n} statements); blob_write_leases has key (the primary key), holder and until, none nullable`,
    splitsSo && errors.length === 0
    && same(cols, [{ column_name: 'key', data_type: 'text', is_nullable: 'NO' }, { column_name: 'holder', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'until', data_type: 'timestamp with time zone', is_nullable: 'NO' }]) && same(pk, [{ attname: 'key' }]),
    `splits ${splitsSo} ` + errors.slice(0, 5).join(' | ') + JSON.stringify(cols) + JSON.stringify(pk));
  const piece = statementsIn('neon-schema.sql').find(s => /blob_write_leases/.test(s));
  assert('T11 its statement comes whole through the split', piece && /^CREATE TABLE IF NOT EXISTS blob_write_leases \(/.test(piece) && /until\s+TIMESTAMPTZ\s+NOT NULL\s*\)$/.test(piece), piece);
}

// ── 7B-1: several ops all or nothing, serverSet, and the restore guard ──
async function testRestoreGuard() {
  // The payroll login un-approves a day: the remover takes its tsq- row out
  // of Daily Tracking with a tombstone of that login's
  // (timesheet-entries.js 7634, 8576). A restore by that same login is
  // refused: an injected row comes back only through its injector.
  const IS = require(path.join(ROOT, 'api/lib/injected-stores.js'));
  const DK = 'fct_quarry_daily';
  await seed(DK, [{ id: 'tsq-77-a', employeeName: 'Test Foreman One', hours: 8 }, { id: 'own-a', hours: 2 }]);
  await quiet(() => IS.removeFromBlob(sqlTag, CO, DK, { prefix: 'tsq-77-', tomb: { reason: 'unapproved', by: 'testclerk1', via: 'remover' } }));
  const t = await tombOf('quarry_row', DK, 'tsq-77-a');
  assert('7B-1 setup: the payroll login\'s un-approve takes its tsq- row with a tombstone of that login\'s',
    t && t.deleted_by === 'testclerk1' && !(await blob(DK)).some(e => e.id === 'tsq-77-a'), JSON.stringify(t));
  const v0 = await ver(DK);
  let r = await op(DK, { op: 'restore', id: 'tsq-77-a' }, as('testclerk1', 'level3', { rid: newRid() }), IS.QUARRY_ROW);
  assert('7B-1 a restore of that tsq- row by the same login, within the day: refused (403), nothing written (C1, P1)',
    r.status === 403 && r.body.error === 'Forbidden' && !(await blob(DK)).some(e => e.id === 'tsq-77-a') && (await ver(DK)) === v0
    && (await tombOf('quarry_row', DK, 'tsq-77-a')), show(r));
  const K = 'fct_test_blob_entries_21';
  await seed(K, [{ id: 'a', name: 'Row A', hours: 1 }]);
  await addTomb('tbe_row', K, 'tsq-9-x', { id: 'tsq-9-x', name: 'Payroll row' }, 1, 'testclerk1', 'remover');
  r = await op(K, { op: 'restore', id: 'tsq-9-x' }, as('testclerk1'));
  assert('7B-1 …in every store with injected rows (a test store\'s tsq- row too)', r.status === 403 && !(await blob(K)).some(e => e.id === 'tsq-9-x'), show(r));
  // tombAt: the restore undoes one remove only while the tombstone is that remove's.
  const rid = newRid();
  r = await op(K, { op: 'remove', id: 'a' }, as('testclerk1', 'level3', { rid }));
  const removedAt = r.version;
  r = await op(K, { op: 'restore', id: 'a', tombAt: '2000-01-01T00:00:00.000Z' }, as('testclerk1'));
  assert('7B-1 a restore naming another remove\'s version: refused', r.status === 409 && r.body && r.body.error === E.NOT_YOURS.error
    && r.body.detail === E.NOT_YOURS.detail && !(await blob(K)).some(e => e.id === 'a'), show(r));
  r = await op(K, { op: 'restore', id: 'a', tombAt: removedAt }, as('testclerk1'));
  assert('7B-1 …naming its remove\'s: back', r.status === 200 && (await blob(K)).some(e => e.id === 'a'), show(r));
}

async function testRunOps() {
  const K = 'fct_test_blob_entries_22';
  const many = (key, reqs, o, store) => quiet(() => E.runOps(sqlTag, S(key), store || ROWS, reqs, o));
  await seed(K, [{ id: 'a', name: 'Row A', hours: 1, rate: 30 }, { id: 'b', name: 'Row B', hours: 2 }, { id: 'c', name: 'Row C', hours: 3 }]);
  const w0 = writes();
  const rid = newRid();
  const reqs = [{ op: 'set', id: 'a', fields: { hours: 5 } }, { op: 'remove', id: 'b' }, { op: 'add', entry: { id: 'd', name: 'Row D' } }];
  let r = await many(K, reqs, as('testclerk1', 'level3', { rid }));
  let v = await blob(K);
  const rc = await tombOf('tbe_row_req', K, rid);
  const notes = await notesOf('tbe_row', K);
  assert('7B-1 runOps: a set, a remove and an add in one write, with the set\'s note, the remove\'s tombstone and one receipt holding every answer',
    r.status === 200 && writes() - w0 === 1 && Array.isArray(r.body.results) && r.body.results.length === 3
    && v.find(e => e.id === 'a').hours === 5 && !v.some(e => e.id === 'b') && v.some(e => e.id === 'd' && e._c === r.version)
    && (await tombOf('tbe_row', K, 'b')) && notes.some(n => n.record_id === 'a' && n.scope === `${K}@${r.version}`)
    && rc && rc.reason === 'applied' && rc.snapshot.answer.results.length === 3, show(r) + JSON.stringify(rc));
  r = await many(K, reqs, as('testclerk1', 'level3', { rid }));
  assert('7B-1 runOps: the same rid again is answered from the receipt', r.status === 200 && r.body.replayed === true && r.body.results.length === 3
    && writes() - w0 === 1, show(r));
  const v0 = await ver(K);
  r = await many(K, [{ op: 'set', id: 'a', fields: { hours: 6 } }, { op: 'set', id: 'zz', fields: { hours: 1 } }], as('testclerk1'));
  assert('7B-1 runOps: an op refused part-way refuses every op, naming it; nothing written',
    r.status === 409 && r.body.error === 'Gone' && r.body.at === 1 && r.body.id === 'zz' && (await ver(K)) === v0 && (await blob(K)).find(e => e.id === 'a').hours === 5, show(r));
  r = await many(K, [{ op: 'set', id: 'a', fields: { hours: 6 } }, { op: 'remove', id: 'a' }], as('testclerk1'));
  assert('7B-1 runOps: an entry named by two ops: refused', r.status === 400 && (await ver(K)) === v0, show(r));
  r = await many(K, [{ op: 'add', entry: { id: 'b', name: 'Row B again' } }], as('testclerk1'));
  assert('7B-1 runOps: the tombstones of every id named are read (an add of a removed id: refused)', r.status === 409 && r.body.at === 0 && r.body.id === 'b' && !(await blob(K)).some(e => e.id === 'b'), show(r));
  r = await many(K, [{ op: 'set', id: 'a', fields: { rate: 99 } }], as('testclerk1', 'level1'));
  assert('7B-1 runOps: each op held to the tier\'s fields (a rate below level 3: refused)', r.status === 403 && (await blob(K)).find(e => e.id === 'a').rate === 30, show(r));
  // The read check.
  const read = await ver(K);
  await sleep(3);
  await op(K, { op: 'set', id: 'c', fields: { hours: 9 } }, as('testclerk2'));
  const v1 = await ver(K);
  r = await many(K, [{ op: 'remove', id: 'a' }, { op: 'remove', id: 'c' }], as('testclerk1', 'level3', { read }));
  assert('7B-1 runOps: with read, an entry changed after it is a Conflict naming it, nothing written',
    r.status === 409 && r.body.error === 'Conflict' && JSON.stringify(r.body.ids) === '["c"]' && (await ver(K)) === v1, show(r));
  r = await many(K, [{ op: 'add', entry: { id: 'e', name: 'Row E' } }, { op: 'remove', id: 'a' }], as('testclerk1', 'level3', { read }));
  assert('7B-1 …an add, and an entry not changed since, are not weighed against it', r.status === 200, show(r));
  r = await many(K, [{ op: 'remove', id: 'c' }], as('testclerk1', 'level3', { read: 'not a version' }));
  assert('7B-1 …a read that is not a version: refused', r.status === 400, show(r));
  // confirmAll.
  const K2 = 'fct_test_blob_entries_23';
  await seed(K2, [{ id: 'x', name: 'Row X' }, { id: 'y', name: 'Row Y' }, { id: 'tsq-1-a', name: 'Payroll row' }]);
  const v2 = await ver(K2);
  r = await many(K2, [{ op: 'remove', id: 'x' }, { op: 'remove', id: 'y' }], as('testclerk1'));
  assert('7B-1 runOps: leaving none of the list\'s own entries (the injected one left) without confirmAll: refused', r.status === 409 && r.body.confirmAll === true
    && (await ver(K2)) === v2, show(r));
  r = await many(K2, [{ op: 'remove', id: 'x' }, { op: 'remove', id: 'y' }], as('testclerk1', 'level3', { confirmAll: true }));
  assert('7B-1 …with confirmAll: lands, a tombstone each, the injected entry kept', r.status === 200 && JSON.stringify((await blob(K2)).map(e => e.id)) === '["tsq-1-a"]'
    && (await tombOf('tbe_row', K2, 'x')) && (await tombOf('tbe_row', K2, 'y')), show(r));
  r = await many(K2, [{ op: 'restore', id: 'x' }, { op: 'restore', id: 'y' }], as('testclerk1'));
  assert('7B-1 …and both back in one step (an Undo of it)', r.status === 200 && (await blob(K2)).length === 3, show(r));
  // A scalar map.
  r = await many('fct_test_blob_entries_map', [{ op: 'set', path: 'm1', value: 10 }, { op: 'set', path: 'm2', value: 20 }], as('testclerk1'), MAP);
  const map = await blob('fct_test_blob_entries_map');
  assert('7B-1 runOps on a map of values: every value in one write', r.status === 200 && map && map.monthly && map.monthly.m1 === 10 && map.monthly.m2 === 20, show(r) + JSON.stringify(map));
  // serverSet.
  r = await op(K, { op: 'set', id: 'c', fields: { hours: 4 }, serverSet: { rate: 41 } }, as('testclerk1', 'level1'));
  v = await blob(K);
  const n2 = (await notesOf('tbe_row', K)).find(n => n.scope === `${K}@${r.version}`);
  assert('7B-1 serverSet: a field the tier may not write is written by the server with the op, into the op\'s history note',
    r.status === 200 && v.find(e => e.id === 'c').rate === 41 && v.find(e => e.id === 'c').hours === 4 && n2
    && n2.snapshot.before.rate === null && n2.snapshot.after.rate === 41 && n2.snapshot.after.hours === 4, show(r) + JSON.stringify(n2));
  r = await op(K, { op: 'set', id: 'c', fields: {}, serverSet: { _t: 'x' } }, as('testclerk1'));
  const r2 = await op(K2, { op: 'set', id: 'tsq-1-a', fields: { comments: 'ok' }, serverSet: { rate: 1 } }, as('testclerk1'));
  assert('7B-1 serverSet: never a stamp, nor on an injected entry', r.status === 400 && r2.status === 403 && !(await blob(K2)).find(e => e.id === 'tsq-1-a').rate, show(r) + show(r2));
}

// ── Setup ────────────────────────────────────────────────────────────────
async function teardown() {
  try { await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [CO + ':%']); } catch { /* not in this schema */ }
  for (const t of ['record_tombstones', 'record_tombstone_rejects', 'mathis_action_items', 'mathis_actions']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* not in this schema */ }
  }
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DROP TABLE IF EXISTS test_blob_entries_mirror`);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Company One', $2)`, [CO, ['quarry', 'trucking']]);
  const [{ ms }] = await q(`SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS ms`);
  NOW_MS = Math.floor(ms);
}

(async () => {
  await other.connect();
  try {
    await setup();
    if (E) defineStores();
    if (E) testKinds();
    else assert('kinds: api/lib/blob-entries.js is there', false, 'missing (the change adds it)');
    await group('T2 races', testRaces);
    await group('T3 the lease', testLease);
    await group('T4 side effects only with the write', testSideEffects);
    await group('T5 the millisecond version; old writers', testMillisecond);
    await group('T6 the marker', testMarker);
    await group('T7 the lower-bound rule', testLowerBound);
    await group('T8 the merge', testMergeRules);
    await group('T9 the mirror', testMirror);
    await group('T10 the sweep', testSweep);
    await group('maybe', testMaybe);
    await group('replays, expect, levels, two-step receipts', testReplayAndConflict);
    await group('scopes', testScopes);
    await group('rejects', testRejects);
    await group('T12 a taken rid\'s lease, text jsonb refuses, rules pinned', testPinned);
    await group('7B-1 the restore guard', testRestoreGuard);
    await group('7B-1 several ops all or nothing, serverSet', testRunOps);
    await testCron();
    await testSchema();
  } catch (err) {
    assert('the run finished', false, err && err.stack);
  } finally {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await other.end();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
