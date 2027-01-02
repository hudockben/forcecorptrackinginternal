#!/usr/bin/env node
'use strict';
/**
 * A job save that names the version it was read at, against a real Postgres
 * (api/lib/job-version.js; the real api/data/[key].js and api/bid-items.js,
 * real sign-in tokens, requireAuth reading each users row).
 *
 * Two people with the same job open each save their own copy of it, and the
 * later save was written over the earlier whole: a field the other had
 * changed went back, an invoice the other had added was dropped, and a bid
 * line the other had deleted came back. The check a few callers send
 * (`baseUpdatedAt`) is a read of its own, to the millisecond, so a save could
 * still land between it and the write.
 *
 * A save sends `baseVersion`: the record's updated_at to the microsecond, as
 * fixed text, which a read hands out when it asks with versions=1. It is
 * written only over the record at that version, in the write's own
 * statement. A whole save that sends none only makes a record that is not
 * there yet; a partial update or a bid line that sends none is answered 400,
 * and so is `baseUpdatedAt` on these keys. Pages of a build before 5, which
 * send no version, save none of these keys (the build gate). Checked here,
 * by the spec's numbers:
 *
 *   T1  the token: the single read, the batch read and the save answer hand
 *       out the same version; a second save on it is told Conflict; a base
 *       that is no stamp the database can read (year 0000 too) is told 400
 *   T2  atomic: a write committed while the save is under way (a second
 *       connection holding its transaction open across the save's
 *       statement) is never written over
 *   T3  every branch of the whole save: below level 3 (with and without
 *       costFree, and under contention: Conflict, never the 503 'busy'), a
 *       bid saved whole, a job saved whole, a construction schedule, the
 *       bonus settings, a delete with a version and one without
 *   T4  create-only: a whole save naming no version, over a record (each
 *       branch): Conflict, over a deleted job Deleted, over an archived one
 *       Archived, nothing written; where there is none it makes it, stamped
 *       by the database, and answers its version; a record a colleague makes
 *       while the save's statement waits: Conflict
 *   T5  the base: `baseUpdatedAt` on these keys is 400, a base that is no
 *       version is 400; the purchase-order list keeps `baseUpdatedAt`
 *       (guard); the lists' (Procurement's old add) is refused from a page
 *       before build 8, and 400 from build 8 (G5)
 *   T6  a partial update: stale, archived, missing, landed; none: 400; the
 *       schedule templates, a list, by G5's rules
 *   T7  a bid line: stale (a colleague's change to the line kept), a line
 *       deleted since (not put back), a new line, the index's stamp; below
 *       level 3, a save landing while the price check reads: Conflict;
 *       none: 400
 *   T8  the stamp: past a stamp an hour ahead by one microsecond; never two
 *       writes on one version
 *   T9  a schedule's version is checked before its wipe check: a tab behind
 *       a colleague's template or added rows is told Conflict, not reload; a
 *       wipe on the current version is still refused, and lands with force;
 *       a matching `baseUpdatedAt` no longer passes it (400), and a tab's
 *       first save over a schedule saved meanwhile is told Conflict
 *   T10 no money in any answer below level 3, the new answers included
 *   T10a the money check itself: a version's or an age's digits are never read
 *       as a figure (a version such as 07:13:44.446808Z holds "44.44"); a
 *       figure and a money key still are
 *   T11 the build gate: builds 2, 3 and 4, and none, at every level: a
 *       job's save, partial update and bid line 409 Reload (a bid line from
 *       no build 404), a schedule save 401 with the sign-in note's cookie,
 *       the bonus settings 409 at level 3 (403 below, as always); build 5
 *       lands; the job index from an old build moves its stamp alone; an
 *       archived job reads as archived from build 3 on
 *   T13 the restore SQL and the rename pass move the version
 *   T14 a write between a page's read and its write: the page is told
 *   T15 every statement in api/data/[key].js and api/bid-items.js that
 *       writes app_data is stamped and hands back its version, or says it
 *       writes no versioned key; and every such write this suite sent was
 *   T35 the archive: a copy put back onto an archived record is not written
 *       into the archive; a restore and a new archive still land
 *   T36 a level 1, level 2 or sales copy saved back on its version leaves
 *       the record byte for byte as it was; every key the redaction takes
 *       (redactJob, and salesJobShown on top of it) has its keeper
 *   T37 `renames` on reads: names only, by division, only with versions=1
 *   T50 a save that missed though nothing moved: Refused, never Conflict
 *   F5  the sales level on a version: its save keeps the stored contract,
 *       change orders, split by year, retention and invoices and lands on
 *       its current version, and a stale one is told Conflict with no
 *       record in it; a tab opened at level 1 or 2, its login moved down to
 *       sales since, is answered 200 with `kept` (and the version, asked
 *       with versions=1); a sales merge of any of them is refused 403 before
 *       its version is weighed; a sales save on a version of a job with no
 *       record is refused 'insert-sales', as without a version, never made
 *       nor told Deleted; a miss is still answered Deleted, Archived,
 *       Conflict, then Refused; without a version a save over the record
 *       is told Conflict, and one of a job with no record 'insert-sales'
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a test db> node scripts/test-job-version-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const { Pool, Client } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'job-version-test-secret';
process.env.DATABASE_URL = URL;

const CO = 'JOBVERSION';
const S = key => `${CO}:${key}`;
const pool = new Pool({ connectionString: URL, max: 10 });
// The second connection: a colleague's write, and a transaction held open
// across a statement of the handler's.
const other = new Client({ connectionString: URL });

// The driver the handlers get: each statement as the neon driver sends it.
// `before` (when set) sees each statement first, and may stand in for it
// (an object { rows } is the statement's answer; it is then not sent).
let before = null;
let statements = [];
// Every write of app_data the handlers sent, over the whole suite (T15).
const allWrites = [];
const sqlTag = async (strings, ...values) => {
  let text;
  if (typeof strings === 'string') { text = strings; values = values[0] || []; }
  else text = strings.reduce((q, s, i) => q + s + (i < values.length ? '$' + (i + 1) : ''), '');
  statements.push({ text, values });
  if (/\b(UPDATE\s+app_data|INSERT\s+INTO\s+app_data)\b/i.test(text)) allWrites.push({ text, values });
  if (before) {
    const r = await before(text, values);
    if (r) return r.rows;
  }
  return (await pool.query(text, values)).rows;
};
const ROOT = path.resolve(__dirname, '..');
const SYNC = path.join(ROOT, 'api/lib/sync-normalized.js');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: () => sqlTag };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  // The normalized mirror is not what is checked here.
  if (resolved === SYNC) return { syncForKey: async () => {} };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
const { MIN_PAGE_REV } = require(path.join(ROOT, 'api/lib/page-rev.js'));
const H = {
  bid:  require(path.join(ROOT, 'api/bid-items.js')),
  data: require(path.join(ROOT, 'api/data/[key].js')),
};
const { invoke } = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'));
const R = require(path.join(ROOT, 'api/lib/equipment-rename.js'));
const { restoreSql } = require(path.join(ROOT, 'api/lib/data-backup.js'));
const { redactJob, SALES_HIDDEN_JOB_KEYS } = require(path.join(ROOT, 'api/lib/money-redact.js'));
const { REFUSALS, salesKeptDetail } = require(path.join(ROOT, 'api/lib/job-money-keep.js'));
const JV = require(path.join(ROOT, 'api/lib/job-version.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const sleep = ms => new Promise(r => setTimeout(r, ms));
// What the handlers warn, kept (the old-page refusals are logged so).
const warned = [];
const quiet = async fn => {
  const w = console.warn, e = console.error;
  console.warn = (...a) => { warned.push(a.map(String).join(' ')); }; console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; }
};
// Equal whatever order their keys come in.
const canon = v => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const clone = v => JSON.parse(JSON.stringify(v));
// An answer's keys, in order.
const keysOf = o => Object.keys(o || {}).sort();

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(handler, method, query, body, user) {
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': String(MIN_PAGE_REV) };
  if (user) headers.authorization = 'Bearer ' + user.token;
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  T_ADMIN: { turf: 'admin', kiewit: 'admin', paving: 'admin' },
  T_L3: { turf: 'level3' }, T_L2: { turf: 'level2' }, T_L1: { turf: 'level1' },
  TK_L3: { turf: 'level3', kiewit: 'level3', paving: 'level3' },
  // The sales level in Turf and in Paving, and a level 2 login in each that
  // is moved down to sales while its tab is open (F5).
  T_SALES: { turf: 'sales' }, P_SALES: { paving: 'sales' }, P_L3: { paving: 'level3' },
  T_L2_DOWN: { turf: 'level2' }, P_L2_DOWN: { paving: 'level2' },
};
const U = {};
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Job Version Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    // users.role holds the four levels only: the sales level is a division's.
    const legacy = roles.turf && roles.turf !== 'sales' ? roles.turf : 'level1';
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, FALSE, $4::jsonb) RETURNING id`,
      [('jv_' + name).toLowerCase(), CO, legacy, JSON.stringify(roles)]);
    const token = jwt.sign({ userId: row.id, username: ('jv_' + name).toLowerCase(), companyCode: CO, role: 'admin' },
      process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, token };
  }
}
async function teardown() {
  const tables = ['equipment_rename_backup', 'equipment_aliases', 'equipment_job_aliases', 'equipment_units', 'equipment_list',
    'bid_items', 'cost_items', 'purchase_orders', 'procurement_items', 'projects', 'daily_tracking', 'app_data_snapshots'];
  for (const t of tables) { try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* not in this schema */ } }
  try { await q(`DELETE FROM equipment_rename_batches WHERE company_code = $1`, [CO]); } catch { /* ok */ }
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}

// ── Records ──────────────────────────────────────────────────────────────
let jobN = 0;
const PREFIX = { turf: 'fct_project_', paving: 'fct_paving_project_', kiewit: 'fct_kiewit_project_', mansio: 'fct_mansio_project_' };
const INDEX = { turf: 'fct_projects_index', paving: 'fct_paving_projects_index', kiewit: 'fct_kiewit_projects_index', mansio: 'fct_mansio_projects_index' };
const line = (id, uc, extra) => Object.assign({ id, cost_code: 'Sod', sub_code: 'S-' + id, description: 'Line ' + id,
  quantity: 10, unit: 'SY', unit_cost: uc, start_date: '2027-03-01', target_date: '2027-03-20', planned_rate: 100, change_orders: [] }, extra || {});
// A job with money under every name it is kept by: a price under each of its
// four keys, a weighing basis, a year's bid budget and a carried daily row's
// money. The figures are odd so that an answer naming one is caught.
const MONEY = ['7.77', '8.88', '9.99', '6.66', '1234.56', '55.55', '44.44', '4321.5', '3.33', '2.22', '1.11'];
const RICH = () => ({
  status: 'In Progress', 'contract-amount': '100000', notes: 'as stored',
  invoices: [{ id: 'i1', date: '2026-11-20', amount: '90000', number: '1001' }],
  bidItems: [
    line('a', 7.77, { change_orders: [{ id: 'co1', date: '2027-02-01', qty_delta: 2, note: 'more' }] }),
    Object.assign(line('b', undefined), { unit_cost: undefined, unitCost: '8.88' }),
    Object.assign(line('c', undefined), { unit_cost: undefined, bid_item_cost: 9.99 }),
    Object.assign(line('d', undefined), { unit_cost: undefined, bidItemCost: '6.66', pctBasis: { quantity: 8, change_orders: [] } }),
  ].map(l => JSON.parse(JSON.stringify(l))),
  'contract-years': { years: [{ year: 2026, amount: '60000', bid: '1234.56' }, { year: 2027, amount: '40000', bid: '' }] },
  dailyRows: [{ id: 'dr1', date: '2026-11-02', hours: 8, rate: 55.55, equip_unit_cost: 44.44, total_cost: 4321.5,
    unit_cost: 3.33, material_cost: 2.22, equip_total_override: 1.11 }],
});
// RICH with its contract and invoices under every key the sales level is not
// sent (SALES_HIDDEN_JOB_KEYS), each figure odd and with cents, so that no
// version or age can read as one.
const CONTRACT_FIGURES = ['271828.18', '314159.26', '42331.08', '161803.39', '173205.08', '98623.10'];
const CONTRACTED = () => Object.assign(RICH(), {
  'contract-amount': '271828.18', contract_amount: '271828.18', 'contract-value': '271828.18', contract_value: '271828.18',
  'revised-amount': '314159.26', revised_amount: '314159.26', retention: '7',
  'contract-cos': [{ id: 'cco1', amount: '42331.08', note: 'Extra field', date: '2026-10-02' }],
  'contract-years': { years: [{ year: 2026, amount: '173205.08', bid: '1234.56' }, { year: 2027, amount: '98623.10', bid: '' }] },
  invoices: [{ id: 'i1', date: '2026-11-20', amount: '161803.39', number: '1001' }],
  invoiced: '161803.39',
  invoiceCombosGone: { combo9: { rev: 2, at: '2026-11-01T00:00:00.000Z', from: 'otherjob' } },
});
async function seed(division, record, key) {
  const id = `jv${++jobN}${division[0]}`;
  const k = key || PREFIX[division] + id;
  const value = record === null ? null : Object.assign({ id, 'project-name': 'Job ' + id }, record);
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 minute')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(k), JSON.stringify(value)]);
  return { id, key: k, division };
}
const seedKey = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 minute')
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value)]);
const blob = async key => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].value : undefined; };
const raw = async key => { const r = await q(`SELECT value::text AS v FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].v : undefined; };
// The version as the server hands it out (read here, so a base can be sent
// whatever the server under test hands out).
const VERSION_TEXT = `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const dbVersion = async key => { const r = await q(`SELECT ${VERSION_TEXT} AS v FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].v : null; };
// Microseconds since the epoch of a version, as a BigInt.
const micros = v => BigInt(Date.parse(v.slice(0, 19) + 'Z')) * 1000n + BigInt(v.slice(20, 26));
const lineOf = async (key, id) => (((await blob(key)) || {}).bidItems || []).find(b => b && b.id === id);

// A colleague's save, on the second connection, committed at once.
const colleague = (key, value) => other.query(
  `UPDATE app_data SET value = $2::jsonb, updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 microsecond') WHERE key = $1`,
  [S(key), JSON.stringify(value)]);
const isWriteOf = (text, values, key) => /\b(UPDATE\s+app_data|INSERT\s+INTO\s+app_data)\b/i.test(text) && values.includes(S(key));
// Before the handler's next write of `key` (each one, with `every`): a
// colleague's save lands.
function landBefore(key, value, every) {
  let n = 0;
  before = async (text, values) => {
    if (!isWriteOf(text, values, key)) return null;
    if (!every) before = null;
    n++;
    await colleague(key, typeof value === 'function' ? value(n) : value);
    return null;
  };
  return () => n;
}
// The handler's next write of `key` sent while a colleague's transaction
// holds the row: the colleague's write is made, the handler's statement is
// sent and waits on the row, and only then does the colleague commit. A
// conditional write re-reads the row then; an upsert writes over it.
async function waitForLockWait() {
  for (let i = 0; i < 150; i++) {
    const r = await q(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (r[0].n > 0) return true;
    await sleep(20);
  }
  return false;
}
let heldWaited = null;
function holdOpen(key, value) {
  heldWaited = null;
  before = async (text, values) => {
    if (!isWriteOf(text, values, key)) return null;
    before = null;
    await other.query('BEGIN');
    await other.query(`UPDATE app_data SET value = $2::jsonb, updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 microsecond') WHERE key = $1`,
      [S(key), JSON.stringify(value)]);
    const p = pool.query(text, values);
    p.catch(() => {});
    heldWaited = await waitForLockWait();
    await other.query('COMMIT');
    return { rows: (await p).rows };
  };
}
// The handler's next write of `key` on a version (the statements that hold
// `updated_at = $n::timestamptz`) misses with nothing changed: what a
// condition the read cannot show does.
function missNext(key) {
  let n = 0;
  before = async (text, values) => {
    if (!isWriteOf(text, values, key) || !/updated_at = \$\d+::timestamptz/.test(text)) return null;
    before = null;
    n++;
    return { rows: [] };
  };
  return () => n;
}

// Requests.
const V1 = { versions: '1' };
const get = (user, key, query) => call(H.data, 'GET', Object.assign({ key }, query || {}), undefined, user);
const batch = (user, keys, query) => call(H.data, 'GET', Object.assign({ key: '_batch', keys: keys.join(',') }, query || {}), undefined, user);
const put = (user, key, value, extra, query) => call(H.data, 'PUT', Object.assign({ key }, query || {}), Object.assign({ value }, extra || {}), user);
const patch = (user, key, fields, extra, query) => call(H.data, 'PATCH', Object.assign({ key }, query || {}), Object.assign({ fields }, extra || {}), user);
const putLine = (user, job, item, extra, query) => call(H.bid, 'PUT',
  Object.assign({ id: item.id, projectId: job.id, projectKey: job.key }, query || {}), Object.assign({ bidItem: item, ts: 4242 }, extra || {}), user);
const on = v => ({ baseVersion: v });
const isConflict = r => r.statusCode === 409 && r.body && r.body.error === 'Conflict';
const isRefused = r => r.statusCode === 409 && r.body && r.body.error === 'Refused';
const isArchived = r => r.statusCode === 409 && r.body && r.body.error === 'Archived';
const isDeleted = r => r.statusCode === 409 && r.body && r.body.error === 'Deleted';
// The Conflict answer carries no record and no stamp.
const conflictOnly = r => isConflict(r) && same(keysOf(r.body), ['detail', 'error']);

// An answer with its times taken out, for the figure searches: the version,
// the batch's versions, the age (and ages), and any time written out in a
// string. A version is a clock time to the microsecond, and one such as
// 2026-12-24T07:13:44.446808Z holds "44.44" as text, so a search of the whole
// answer once found a seeded figure in it. The key checks still read the
// whole answer.
const TIME_KEYS = new Set(['version', 'versions', 'age', 'ages', 'baseVersion', 'updated_at', 'updatedAt']);
const TIME_TEXT = /\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d(?::?\d\d)?)?/g;
function withoutTimes(v) {
  if (v instanceof Date) return '<time>';
  if (Array.isArray(v)) return v.map(withoutTimes);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) if (!TIME_KEYS.has(k)) out[k] = withoutTimes(v[k]);
    return out;
  }
  return typeof v === 'string' ? v.replace(TIME_TEXT, '<time>') : v;
}
const figureText = body => JSON.stringify(withoutTimes(body === undefined ? null : body));

// What a caller below level 3 must not be sent: a price under any of its
// names, a weighing basis, a year's bid budget, a daily row's money, or any
// of the figures the record holds.
function moneyIn(body) {
  // A version stamp's own digits ("…T17:01:38.880147Z") are no figure.
  const text = JSON.stringify(body === undefined ? null : body).replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '(stamp)');
  const found = [];
  for (const k of ['unit_cost', 'unitCost', 'bid_item_cost', 'bidItemCost', 'pctBasis', 'bid', 'rate', 'equip_unit_cost',
    'material_cost', 'total_cost', 'equip_total_override']) {
    if (text.includes(JSON.stringify(k) + ':')) found.push(k);
  }
  const figures = figureText(body);
  for (const m of MONEY) if (figures.includes(m)) found.push(m);
  return found;
}

// The money check itself: a version's digits are not a figure; a figure is.
function testMoneyCheck() {
  console.log('\n[T10a] the money check reads past the times in an answer');
  const V = '2026-12-24T07:13:44.446808Z';
  assert('(the version holds a seeded figure as text: the old whole-answer search found it)', JSON.stringify({ version: V }).includes('44.44'));
  assert('an answer with that version, its age and no money: nothing found', moneyIn({ ok: true, version: V, age: 4444 }).length === 0,
    JSON.stringify(moneyIn({ ok: true, version: V, age: 4444 })));
  const batchBody = { values: { k1: { notes: 'as stored' } }, versions: { k1: V, k2: '2026-12-24T07:13:55.556000Z' }, ages: { k1: 61234 } };
  assert('a batch answer with versions and ages and no money: nothing found', moneyIn(batchBody).length === 0, JSON.stringify(moneyIn(batchBody)));
  assert('a time in another key or inside words: nothing found', moneyIn({ value: { archivedAt: V, note: `saved at ${V}`, at: new Date(V) } }).length === 0,
    JSON.stringify(moneyIn({ value: { archivedAt: V, note: `saved at ${V}`, at: new Date(V) } })));
  assert('a seeded figure beside the version is still found', JSON.stringify(moneyIn({ version: V, value: { notes: 'cost 44.44' } })) === JSON.stringify(['44.44']),
    JSON.stringify(moneyIn({ version: V, value: { notes: 'cost 44.44' } })));
  assert('…and in a daily row beside it',
    moneyIn({ version: V, value: { dailyRows: [{ hours: 8, equip_unit_cost: 44.44 }] } }).includes('44.44'));
  assert('a money key is still found, whatever the times', JSON.stringify(moneyIn({ version: V, value: { bidItems: [{ unit_cost: 7.77 }] } })) === JSON.stringify(['unit_cost', '7.77']),
    JSON.stringify(moneyIn({ version: V, value: { bidItems: [{ unit_cost: 7.77 }] } })));
  assert('the contract check reads past the times too, and still finds a contract figure',
    contractIn({ version: V }).length === 0 && JSON.stringify(contractIn({ version: V, value: { 'contract-amount': '271828.18' } })) === JSON.stringify(['271828.18']));
}

// ── T1: the token ─────────────────────────────────────────────────────────
async function testToken() {
  console.log('\n[T1] the version: handed out by the read, the batch read and the save, the same text');
  const job = await seed('turf', { status: 'In Progress', notes: 'first' });
  const v0 = await dbVersion(job.key);
  let r = await get(U.T_L3, job.key, V1);
  assert('a read with versions=1 hands out the version, the stamp to the microsecond as fixed text',
    r.statusCode === 200 && r.body.version === v0 && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(String(r.body.version)), `${v0} ${show(r)}`);
  assert('…and how long ago the record was last written, in whole milliseconds (about a minute here)',
    typeof r.body.age === 'number' && Number.isInteger(r.body.age) && r.body.age >= 55000 && r.body.age < 600000, show(r));
  r = await batch(U.T_L3, [job.key, INDEX.turf], V1);
  assert('the batch read hands out the same version and age, beside the values, for the job key only (the index carries none)',
    r.statusCode === 200 && r.body.versions && (r.body.versions || {})[job.key] === v0 && typeof (r.body.ages || {})[job.key] === 'number'
    && !Object.prototype.hasOwnProperty.call(r.body.versions, INDEX.turf), show(r));
  const first = Object.assign({}, await blob(job.key), { notes: 'second' });
  r = await put(U.T_L3, job.key, first, on(v0), V1);
  const v1 = await dbVersion(job.key);
  assert('a save on that version lands, and its answer is { ok, version }: the version it wrote',
    r.statusCode === 200 && same(keysOf(r.body), ['ok', 'version']) && r.body.version === v1 && v1 !== v0, `${v1} ${show(r)}`);
  r = await get(U.T_L3, job.key, V1);
  const b = await batch(U.T_L3, [job.key], V1);
  assert('…and the read and the batch read now hand out that version', r.body.version === v1 && b.body.versions && (b.body.versions || {})[job.key] === v1,
    `${show(r)} ${show(b)}`);
  r = await put(U.T_L3, job.key, Object.assign({}, first, { notes: 'third, on the old version' }), on(v0), V1);
  assert('a second save on the first version is told Conflict, with no record and no stamp in it (regression: before, it was written)',
    conflictOnly(r), show(r));
  assert('…and the stored record is the first save\'s', (await blob(job.key)).notes === 'second', JSON.stringify(await blob(job.key)));
  r = await get(U.T_L3, job.key);
  assert('a read without versions=1 is answered as before: { value, updated_at } only (guard)',
    r.statusCode === 200 && same(keysOf(r.body), ['updated_at', 'value']), show(r));
  r = await put(U.T_L3, job.key, Object.assign({}, first, { notes: 'fourth' }));
  assert('a save without a version over the record makes nothing: Conflict, with no record in it, nothing written (create-only, T4)',
    conflictOnly(r) && (await blob(job.key)).notes === 'second', show(r));
  r = await put(U.T_L3, job.key, Object.assign({}, first, { notes: 'fifth' }), on('2026-12-19T17:04:44.113Z'));
  assert('a version that is not the fixed form (milliseconds only) is answered 400, nothing written',
    r.statusCode === 400 && (await blob(job.key)).notes === 'second', show(r));

  // Year 0000 is in the fixed form and JavaScript reads it as a date, but the
  // database cannot: the cast in the write would fail the save. Every save
  // is answered 400 for it, as for any other base that is no stamp.
  let isVersion = null;
  try { ({ isVersion } = require(path.join(ROOT, 'api/lib/job-version.js'))); } catch { /* a tree without versions */ }
  assert('a version is a stamp the database can read: year 0000 is not one, year 0001 and 9999 are; 31 February is not',
    typeof isVersion === 'function' && !isVersion('0000-01-01T00:00:00.000000Z') && isVersion('0001-01-01T00:00:00.000000Z')
    && isVersion('9999-12-31T23:59:59.999999Z') && !isVersion('2026-02-31T00:00:00.000000Z'), typeof isVersion);
  const y0 = on('0000-01-01T00:00:00.000000Z');
  const cs = 'fct_conschedule_' + job.id;
  await seedKey(cs, { rows: [{ id: 'r1', description: 'Mobilize' }] });
  const csBefore = await raw(cs);
  const zero = [
    ['a job saved whole (level 3)', await put(U.T_L3, job.key, Object.assign({}, first, { notes: 'year 0' }), y0, V1)],
    ['the keepers (level 2, costFree)', await put(U.T_L2, job.key, Object.assign({}, first, { notes: 'year 0' }), Object.assign({ costFree: true }, y0), V1)],
    ['a delete', await put(U.T_L3, job.key, null, y0, V1)],
    ['a partial update', await patch(U.T_L3, job.key, { notes: 'year 0' }, y0, V1)],
    ['a bid line', await putLine(U.T_L3, job, line('a', 5), y0, V1)],
    ['a construction schedule', await put(U.T_L3, cs, { rows: [{ id: 'r1', description: 'Mobilize' }, { id: 'r2' }] }, y0, V1)],
    ['the bonus settings', await put(U.T_L3, 'fct_fin_settings', { overhead: 1 }, y0, V1)],
  ];
  for (const [what, r0] of zero) {
    assert(`baseVersion 0000-01-01T00:00:00.000000Z, ${what}: 400 (regression: before, the cast threw, or Conflict was answered)`,
      r0.statusCode === 400, show(r0));
  }
  const kept = (await blob(job.key)) || {};
  assert('…nothing written: the job, its schedule and the bonus settings as they were',
    kept.notes === 'second' && !kept.bidItems && (await raw(cs)) === csBefore
    && (await blob('fct_fin_settings')) === undefined, `${JSON.stringify(await blob(job.key))} ${await raw(cs)}`);
}

// ── T2: atomic ────────────────────────────────────────────────────────────
async function testAtomic() {
  console.log('\n[T2] atomic: a write committed while the save\'s own statement waits on the row is not written over');
  // A job saved whole (level 3, no bid).
  let job = await seed('turf', { status: 'In Progress', notes: 'read' });
  let v0 = await dbVersion(job.key);
  holdOpen(job.key, Object.assign({}, await blob(job.key), { notes: 'the colleague\'s' }));
  let r = await put(U.T_L3, job.key, Object.assign({}, await blob(job.key), { notes: 'the page\'s' }), on(v0), V1);
  before = null;
  assert('a job saved whole (level 3): the statement waited on the colleague\'s open transaction', heldWaited === true, heldWaited);
  assert('…and is told Conflict, not Archived (regression: before, the upsert wrote over the colleague\'s save)', conflictOnly(r), show(r));
  assert('…the stored record is the colleague\'s', (await blob(job.key)).notes === 'the colleague\'s', JSON.stringify(await blob(job.key)));

  // Below level 3: the keepers read the record, then write it on its version.
  job = await seed('turf', { status: 'In Progress', notes: 'read', bidItems: [line('a', 5)] });
  v0 = await dbVersion(job.key);
  const page = redactJob(await blob(job.key));
  landBefore(job.key, Object.assign({}, await blob(job.key), { notes: 'the colleague\'s' }));
  r = await put(U.T_L2, job.key, Object.assign({}, page, { notes: 'the page\'s' }), Object.assign(on(v0), { costFree: true }), V1);
  before = null;
  assert('a level 2 save (the keepers): a save landing between its read and its write gets Conflict (regression: before, the compare-and-set read again and wrote over it)',
    conflictOnly(r), show(r));
  assert('…the stored record is the colleague\'s, its price as stored', (await blob(job.key)).notes === 'the colleague\'s'
    && (await lineOf(job.key, 'a')).unit_cost === 5, JSON.stringify(await blob(job.key)));

  // A construction schedule.
  const cs = 'fct_conschedule_' + job.id;
  await seedKey(cs, { rows: [{ id: 'r1', description: 'Mobilize' }] });
  v0 = await dbVersion(cs);
  holdOpen(cs, { rows: [{ id: 'r1', description: 'Mobilize' }, { id: 'r2', description: 'The colleague\'s row' }] });
  r = await put(U.T_L3, cs, { rows: [{ id: 'r1', description: 'Mobilize crew' }] }, on(v0), V1);
  before = null;
  assert('a construction schedule: Conflict, and the colleague\'s row stands', heldWaited === true && conflictOnly(r)
    && (await blob(cs)).rows.length === 2, `${heldWaited} ${show(r)} ${JSON.stringify(await blob(cs))}`);

  // A partial update and a bid line.
  job = await seed('turf', { status: 'In Progress', notes: 'read', bidItems: [line('a', 5)] });
  v0 = await dbVersion(job.key);
  holdOpen(job.key, Object.assign({}, await blob(job.key), { notes: 'the colleague\'s' }));
  r = await patch(U.T_L3, job.key, { pinned: true }, on(v0), V1);
  before = null;
  assert('a partial update: Conflict, nothing merged (regression: before, merged over the colleague\'s save)',
    heldWaited === true && conflictOnly(r) && (await blob(job.key)).pinned === undefined, show(r));
  v0 = await dbVersion(job.key);
  holdOpen(job.key, Object.assign({}, await blob(job.key), { notes: 'the colleague\'s again' }));
  r = await putLine(U.T_L3, job, line('a', 5, { quantity: 99 }), on(v0), V1);
  before = null;
  assert('a bid line: Conflict, the line as it was (regression: before, the line was written over the colleague\'s save)',
    heldWaited === true && conflictOnly(r) && (await lineOf(job.key, 'a')).quantity === 10, show(r));
}

// ── T3: every branch ──────────────────────────────────────────────────────
async function testBranches() {
  console.log('\n[T3] every branch of the whole save, on a version');
  // J1: a level 2 save that says its page draws no money.
  let job = await seed('turf', RICH());
  let v0 = await dbVersion(job.key);
  const stored0 = await blob(job.key);
  let page = (await get(U.T_L2, job.key, V1)).body.value;
  let r = await put(U.T_L2, job.key, Object.assign({}, page, { notes: 'level 2, costFree' }), Object.assign(on(v0), { costFree: true }), V1);
  let v1 = await dbVersion(job.key);
  assert('the keepers (Turf level 2, costFree), on the current version: 200, the version it wrote, and the weights',
    r.statusCode === 200 && r.body.version === v1 && r.body.weights && same(keysOf(r.body), ['ok', 'version', 'weights']), show(r));
  const after = await blob(job.key);
  assert('…the stored prices, weighing basis, year bid and carried row\'s money kept (guard)', after.notes === 'level 2, costFree'
    && same(after.bidItems, stored0.bidItems) && same(after['contract-years'], stored0['contract-years']) && same(after.dailyRows, stored0.dailyRows),
    JSON.stringify(after));
  r = await put(U.T_L2, job.key, Object.assign({}, page, { notes: 'on the old version' }), Object.assign(on(v0), { costFree: true }), V1);
  assert('…on the old version: Conflict, nothing written', conflictOnly(r) && (await blob(job.key)).notes === 'level 2, costFree', show(r));

  // J1: a level 2 save from a page that draws the money (it sends them as stored).
  const full = await blob(job.key);
  v0 = await dbVersion(job.key);
  r = await put(U.T_L2, job.key, Object.assign({}, full, { notes: 'level 2, priced copy' }), on(v0), V1);
  v1 = await dbVersion(job.key);
  assert('the keepers (Turf level 2, without costFree, the prices as stored): 200 and its version',
    r.statusCode === 200 && r.body.version === v1 && (await blob(job.key)).notes === 'level 2, priced copy', show(r));
  r = await put(U.T_L2, job.key, Object.assign({}, full, { notes: 'stale' }), on(v0), V1);
  assert('…on the old version: Conflict', conflictOnly(r) && (await blob(job.key)).notes === 'level 2, priced copy', show(r));

  // J1 under contention: every attempt meets a newer save.
  v0 = await dbVersion(job.key);
  page = (await get(U.T_L2, job.key, V1)).body.value;
  const lands = landBefore(job.key, n => Object.assign({}, full, { notes: 'colleague ' + n }), true);
  r = await put(U.T_L2, job.key, Object.assign({}, page, { notes: 'under contention' }), Object.assign(on(v0), { costFree: true }), V1);
  before = null;
  assert('the keepers under contention: Conflict after one write, never 503 busy (regression: before, six rounds then 503)',
    conflictOnly(r) && lands() === 1, `${lands()} ${show(r)}`);
  assert('…and the colleague\'s save stands', (await blob(job.key)).notes === 'colleague 1', JSON.stringify((await blob(job.key)).notes));

  // J3: a bid saved whole (level 3).
  job = await seed('turf', { status: 'In Progress', bidItems: [line('a', 5), line('b', 6)] });
  v0 = await dbVersion(job.key);
  let rec = await blob(job.key);
  rec.bidItems[0].sub_code = 'S-renamed';
  r = await put(U.T_L3, job.key, rec, on(v0), V1);
  v1 = await dbVersion(job.key);
  assert('a bid saved whole (level 3), on the current version: 200 and its version',
    r.statusCode === 200 && r.body.version === v1 && (await lineOf(job.key, 'a')).sub_code === 'S-renamed', show(r));
  rec.bidItems[1].quantity = 1;
  r = await put(U.T_L3, job.key, rec, on(v0), V1);
  assert('…on the old version: Conflict, nothing written', conflictOnly(r) && (await lineOf(job.key, 'b')).quantity === 10, show(r));

  // J4: a job saved whole, no bid (level 3).
  job = await seed('turf', { status: 'In Progress', notes: 'x' });
  v0 = await dbVersion(job.key);
  r = await put(U.T_L3, job.key, Object.assign({}, await blob(job.key), { notes: 'y' }), on(v0), V1);
  v1 = await dbVersion(job.key);
  assert('a job saved whole (level 3, no bid), on the current version: 200 and its version', r.statusCode === 200 && r.body.version === v1, show(r));
  r = await put(U.T_L3, job.key, Object.assign({}, await blob(job.key), { notes: 'z' }), on(v0), V1);
  assert('…on the old version: Conflict', conflictOnly(r) && (await blob(job.key)).notes === 'y', show(r));

  // J5: a construction schedule and the bonus settings.
  const cs = 'fct_conschedule_' + job.id;
  await seedKey(cs, { rows: [{ id: 'r1', description: 'Mobilize' }] });
  v0 = await dbVersion(cs);
  r = await put(U.T_L3, cs, { rows: [{ id: 'r1', description: 'Mobilize crew' }] }, on(v0), V1);
  v1 = await dbVersion(cs);
  assert('a construction schedule, on the current version: 200 and its version', r.statusCode === 200 && r.body.version === v1, show(r));
  r = await put(U.T_L3, cs, { rows: [{ id: 'r1', description: 'Stale' }] }, on(v0), V1);
  assert('…on the old version: Conflict, in the schedule\'s words', conflictOnly(r) && /construction schedule/.test(r.body.detail)
    && (await blob(cs)).rows[0].description === 'Mobilize crew', show(r));
  await seedKey('fct_fin_settings', { overhead: 10, target: 20, share: 30 });
  v0 = await dbVersion('fct_fin_settings');
  r = await put(U.T_L3, 'fct_fin_settings', { overhead: 11, target: 20, share: 30 }, on(v0), V1);
  v1 = await dbVersion('fct_fin_settings');
  assert('the bonus settings, on the current version: 200 and its version', r.statusCode === 200 && r.body.version === v1, show(r));
  r = await put(U.T_L3, 'fct_fin_settings', { overhead: 10, target: 25, share: 30 }, on(v0), V1);
  assert('…on the old version: Conflict, in the settings\' words', conflictOnly(r) && /bonus settings/.test(r.body.detail)
    && (await blob('fct_fin_settings')).overhead === 11 && (await blob('fct_fin_settings')).target === 20, show(r));

  // A job's delete: with a version (the archived-job delete), and without.
  job = await seed('turf', { status: 'Complete', archived: true, archivedAt: '2026-12-01T00:00:00.000Z' });
  v0 = await dbVersion(job.key);
  await colleague(job.key, Object.assign({}, await blob(job.key), { notes: 'changed since' }));
  r = await put(U.T_L3, job.key, null, on(v0), V1);
  assert('a delete on an old version: Conflict, the record kept', conflictOnly(r) && (await blob(job.key)).notes === 'changed since', show(r));
  v0 = await dbVersion(job.key);
  r = await put(U.T_L3, job.key, null, on(v0), V1);
  assert('a delete on the current version: 200, its version, the record null', r.statusCode === 200 && r.body.version === await dbVersion(job.key)
    && (await blob(job.key)) === null, show(r));
  job = await seed('turf', { status: 'Complete' });
  r = await put(U.T_L3, job.key, null);
  assert('a delete without a version lands as before, answered { ok: true } (guard)', r.statusCode === 200
    && JSON.stringify(r.body) === JSON.stringify({ ok: true }) && (await blob(job.key)) === null, show(r));
  r = await put(U.T_L3, job.key, { id: job.id, 'project-name': 'Back again' }, on(v0), V1);
  assert('a save on a version over a deleted job: Deleted, and it stays deleted', isDeleted(r) && (await blob(job.key)) === null, show(r));
  r = await put(U.T_L3, PREFIX.turf + 'nosuchjob', { id: 'nosuchjob' }, on(v0), V1);
  assert('a save on a version of a job with no record: Deleted, nothing made', isDeleted(r) && (await blob(PREFIX.turf + 'nosuchjob')) === undefined, show(r));
}

// ── T6: the partial update ────────────────────────────────────────────────
async function testPatch() {
  console.log('\n[T6] a partial update on a version');
  let job = await seed('turf', { status: 'In Progress', notes: 'x' });
  let v0 = await dbVersion(job.key);
  await colleague(job.key, Object.assign({}, await blob(job.key), { notes: 'the colleague\'s' }));
  let r = await patch(U.T_L2, job.key, { pinned: true }, on(v0), V1);
  assert('on an old version: Conflict, nothing merged (regression: before, merged over newer work)',
    conflictOnly(r) && (await blob(job.key)).pinned === undefined && (await blob(job.key)).notes === 'the colleague\'s', show(r));
  v0 = await dbVersion(job.key);
  r = await patch(U.T_L2, job.key, { pinned: true }, on(v0), V1);
  assert('on the current version: 200 and the version it wrote', r.statusCode === 200 && same(keysOf(r.body), ['ok', 'version'])
    && r.body.version === await dbVersion(job.key) && (await blob(job.key)).pinned === true, show(r));
  v0 = await dbVersion(job.key);
  r = await patch(U.T_L2, job.key, { pinned: false }, on(v0));
  assert('without versions=1 the answer is { ok: true } alone', r.statusCode === 200 && JSON.stringify(r.body) === JSON.stringify({ ok: true }), show(r));
  job = await seed('turf', { status: 'Complete', archived: true, archivedAt: '2026-12-01T00:00:00.000Z' });
  v0 = await dbVersion(job.key);
  r = await patch(U.T_L2, job.key, { pinned: true }, on(v0), V1);
  assert('into an archived job, on its current version: 409 Archived, nothing merged', isArchived(r)
    && /archived/.test(r.body.detail) && (await blob(job.key)).pinned === undefined, show(r));
  r = await patch(U.T_L2, PREFIX.turf + 'nosuchjob', { pinned: true }, on(v0), V1);
  assert('into a job with no record: 404, as before', r.statusCode === 404, show(r));
  job = await seed('turf', null);
  v0 = await dbVersion(job.key);
  r = await patch(U.T_L2, job.key, { pinned: true }, on(v0), V1);
  assert('into a deleted job: 404, as before, and it stays null', r.statusCode === 404 && (await blob(job.key)) === null, show(r));
}

// ── T7: a bid line ────────────────────────────────────────────────────────
async function testBidLine() {
  console.log('\n[T7] a bid line on a version');
  for (const [who, user] of [['level 3', U.T_L3], ['level 2', U.T_L2]]) {
    let job = await seed('turf', { status: 'In Progress', bidItems: [line('a', 5), line('b', 6)] });
    await seedKey(INDEX.turf, { ids: [job.id], _ts: 1 });
    let v0 = await dbVersion(job.key);
    const was = await blob(job.key);
    const theirs = clone(was);
    theirs.bidItems[0].description = 'The colleague\'s description';
    await colleague(job.key, theirs);
    const mine = clone(was.bidItems[0]);
    mine.quantity = 42;
    let r = await putLine(user, job, mine, on(v0), V1);
    let a = await lineOf(job.key, 'a');
    assert(`${who}: a line read before a colleague's save: Conflict (regression: before, the page's copy replaced the line)`, conflictOnly(r), show(r));
    assert(`${who}:   the colleague's description stands, the quantity as it was`, a.description === 'The colleague\'s description' && a.quantity === 10, JSON.stringify(a));

    const gone = clone(theirs);
    gone.bidItems = gone.bidItems.filter(l => l.id !== 'b');
    await colleague(job.key, gone);
    r = await putLine(user, job, Object.assign(clone(was.bidItems[1]), { quantity: 7 }), on(v0), V1);
    assert(`${who}: a line a colleague deleted since: Conflict, and it is not put back (regression: before, it was appended)`,
      conflictOnly(r) && !(await lineOf(job.key, 'b')), show(r));

    v0 = await dbVersion(job.key);
    r = await putLine(user, job, line('n', '', { description: 'New line' }), Object.assign(on(v0), user === U.T_L2 ? { costFree: true } : {}), V1);
    assert(`${who}: a new line on the current version is added, and the answer carries the version it wrote (guard)`,
      r.statusCode === 200 && r.body.version === await dbVersion(job.key) && !!(await lineOf(job.key, 'n')), show(r));
    assert(`${who}:   the job index's stamp moved to the request's (guard)`, (await blob(INDEX.turf))._ts === 4242, JSON.stringify(await blob(INDEX.turf)));
    if (user === U.T_L2) {
      assert(`${who}:   the answer below level 3 says what it said, with the version beside it`,
        same(keysOf(r.body), ['ok', 'priced', 'pricesKept', 'version', 'weights']), show(r));
    }
    await seedKey(INDEX.turf, { ids: [job.id], _ts: 1 });
    const stale = await dbVersion(job.key);
    await colleague(job.key, Object.assign({}, await blob(job.key), { notes: 'later' }));
    r = await putLine(user, job, line('m', ''), Object.assign(on(stale), user === U.T_L2 ? { costFree: true } : {}), V1);
    assert(`${who}: a refused line leaves the index's stamp as it was`, conflictOnly(r) && (await blob(INDEX.turf))._ts === 1, show(r));
  }
  const job = await seed('turf', { status: 'Complete', archived: true, archivedAt: '2026-12-01T00:00:00.000Z', bidItems: [line('a', 5)] });
  const v0 = await dbVersion(job.key);
  let r = await putLine(U.T_L3, job, line('a', 5, { quantity: 3 }), on(v0), V1);
  assert('into an archived job, on its current version: 409 Archived', isArchived(r) && (await lineOf(job.key, 'a')).quantity === 10, show(r));
  r = await putLine(U.T_L3, { id: 'nosuch', key: PREFIX.turf + 'nosuch' }, line('a', 5), on(v0), V1);
  assert('into a job with no record: 404, as before', r.statusCode === 404, show(r));
  const del = await seed('turf', null);
  r = await putLine(U.T_L3, del, line('a', 5), on(await dbVersion(del.key)), V1);
  assert('into a deleted job: Deleted, as before', isDeleted(r) && (await blob(del.key)) === null, show(r));

  // Below level 3 with no costFree (a caller with no read markers), step 0
  // weighs the line's price against the stored line before the write. The
  // version is read in the same statement as that line, so a colleague's save
  // landing as step 0 reads, or just after, is told Conflict, never the price
  // refusal (409 Reload) for a line its page did not read.
  const STEP0_READ = /jsonb_agg\(e\.v ORDER BY e\.ord\)/;
  for (const [what, change] of [
    ['a level 3 price change', l => Object.assign({}, l, { unit_cost: 12.34 })],
    ['the line deleted', null],
  ]) {
    for (const [when, after] of [['as step 0 reads the line', false], ['just after step 0 read it', true]]) {
      const j = await seed('turf', { status: 'In Progress', bidItems: [line('a', 5), line('b', 6)] });
      const stored = await blob(j.key);
      const theirs = Object.assign({}, stored, {
        bidItems: change ? stored.bidItems.map(l => (l.id === 'a' ? change(l) : l)) : stored.bidItems.filter(l => l.id !== 'a'),
      });
      const base = await dbVersion(j.key);
      let fired = 0;
      before = async (text, values) => {
        if (!STEP0_READ.test(text)) return null;
        before = null;
        fired++;
        if (!after) { await colleague(j.key, theirs); return null; }
        const rows = (await pool.query(text, values)).rows;
        await colleague(j.key, theirs);
        return { rows };
      };
      r = await putLine(U.T_L2, j, Object.assign(clone(stored.bidItems[0]), { quantity: 41 }), on(base), V1);
      before = null;
      const a = await lineOf(j.key, 'a');
      assert(`level 2, no costFree: ${what} ${when}: Conflict, not the price refusal`
        + (after ? ' (guard)' : ' (regression: before, 409 Reload: the version and the line were read apart)'),
        fired === 1 && conflictOnly(r), `fired ${fired} ${show(r)}`);
      assert('…the colleague\'s save stands', change ? !!a && a.unit_cost === 12.34 && a.quantity === 10 : !a, JSON.stringify(a));
    }
  }
}

// ── T8: the stamp ─────────────────────────────────────────────────────────
async function testStamp() {
  console.log('\n[T8] the stamp');
  const job = await seed('turf', { status: 'In Progress', notes: 'x' });
  await q(`UPDATE app_data SET updated_at = clock_timestamp() + interval '1 hour' WHERE key = $1`, [S(job.key)]);
  const ahead = await dbVersion(job.key);
  let r = await put(U.T_L3, job.key, Object.assign({}, await blob(job.key), { notes: 'y' }), on(ahead), V1);
  assert('a record stamped an hour ahead: the save is stamped one microsecond past it',
    r.statusCode === 200 && typeof r.body.version === 'string' && micros(r.body.version) - micros(ahead) === 1n, `${ahead} ${show(r)}`);
  const g = await get(U.T_L3, job.key, V1);
  assert('…and its age reads negative (ahead of the database\'s clock)', typeof g.body.age === 'number' && g.body.age < 0, show(g));
  const seen = new Set([ahead]);
  let v = r.body.version;
  let distinct = typeof v === 'string';
  for (let i = 0; i < 5 && distinct; i++) {
    seen.add(v);
    r = i % 2
      ? await patch(U.T_L3, job.key, { notes: 'quick ' + i }, on(v), V1)
      : await put(U.T_L3, job.key, Object.assign({}, await blob(job.key), { notes: 'quick ' + i }), on(v), V1);
    distinct = r.statusCode === 200 && typeof r.body.version === 'string' && !seen.has(r.body.version);
    v = r.body.version;
  }
  assert('saves and partial updates one after another, each on the last one\'s version: every one lands, no two share a version',
    distinct, show(r));
}

// ── T9: the wipe check comes after the version ────────────────────────────
const row = (id, d) => ({ id, description: d || 'Row ' + id, start: '2027-03-01', end: '2027-03-05' });
async function testWipe() {
  console.log('\n[T9] a schedule\'s version before its wipe check');
  const cs = 'fct_conschedule_wipe1';
  await seedKey(cs, { rows: [row('r1'), row('r2')] });
  let v0 = await dbVersion(cs);
  let r = await put(U.T_L3, cs, { rows: [row('r3')] }, on(v0), V1);
  assert('on the current version, a save that drops both filled rows and adds one is refused as a wipe (409 Reload, guard)',
    r.statusCode === 409 && r.body.error === 'Reload' && r.body.wipe && (await blob(cs)).rows.length === 2, show(r));
  r = await put(U.T_L3, cs, { rows: [row('r3')] }, on(v0), { versions: '1', force: '1' });
  assert('…the same with force and the version lands', r.statusCode === 200 && (await blob(cs)).rows.length === 1, show(r));

  // A template applied in another tab, then this tab's edit of an old row.
  const t1 = 'fct_conschedule_wipe2';
  const old = { rows: [row('o1'), row('o2'), row('o3')] };
  await seedKey(t1, old);
  v0 = await dbVersion(t1);
  await colleague(t1, { rows: [1, 2, 3, 4, 5, 6, 7, 8].map(i => row('t' + i, 'Template ' + i)) });
  const edited = clone(old);
  edited.rows[0].description = 'This tab\'s edit';
  r = await put(U.T_L3, t1, edited, on(v0), V1);
  assert('a tab behind a colleague\'s template (8 rows) edits an old row: Conflict, not Reload (regression: before, refused as a wipe)',
    conflictOnly(r), show(r));
  assert('…nothing written: the template stands', (await blob(t1)).rows.length === 8 && (await blob(t1)).rows[0].id === 't1', JSON.stringify(await blob(t1)));

  // Seven rows added to a six-row schedule in another tab, then this tab adds one.
  const t2 = 'fct_conschedule_wipe3';
  const six = { rows: [1, 2, 3, 4, 5, 6].map(i => row('s' + i)) };
  await seedKey(t2, six);
  v0 = await dbVersion(t2);
  await colleague(t2, { rows: six.rows.concat([1, 2, 3, 4, 5, 6, 7].map(i => row('c' + i, 'Colleague ' + i))) });
  r = await put(U.T_L3, t2, { rows: six.rows.concat([row('mine', 'This tab\'s row')]) }, on(v0), V1);
  assert('a tab behind 7 rows a colleague added to 6 adds one: Conflict, not Reload (regression: before, refused as a wipe)',
    conflictOnly(r), show(r));
  assert('…nothing written: the 13 rows stand', (await blob(t2)).rows.length === 13, (await blob(t2)).rows.length);

  // The read the check needs fails.
  v0 = await dbVersion(t2);
  before = async (text, values) => {
    if (/^\s*SELECT\b/i.test(text) && values.includes(S(t2))) { before = null; throw new Error('connection lost (test)'); }
    return null;
  };
  r = await put(U.T_L3, t2, { rows: [row('x')] }, on(v0), V1);
  before = null;
  assert('a read for the check that fails: 503 Unavailable, as today, nothing written',
    r.statusCode === 503 && r.body.error === 'Unavailable' && (await blob(t2)).rows.length === 13, show(r));
}

// ── T10: no money below level 3 ───────────────────────────────────────────
async function testNoMoney() {
  console.log('\n[T10] no money in any answer below level 3');
  // The check itself: a figure the record holds is found; a version stamp
  // whose digits happen to hold one ("…38.880147Z") is not.
  assert('(the check) a stamp\'s digits are no figure: "…38.880147Z" reads clean, "8.88" in a box does not',
    !moneyIn({ ok: true, version: '2026-12-23T17:01:38.880147Z' }).length && moneyIn({ ok: true, amount: '8.88' }).includes('8.88'),
    [moneyIn({ ok: true, version: '2026-12-23T17:01:38.880147Z' }), moneyIn({ ok: true, amount: '8.88' })]);
  for (const [who, user] of [['level 1', U.T_L1], ['level 2', U.T_L2]]) {
    const job = await seed('turf', RICH());
    let r = await get(user, job.key, V1);
    assert(`${who}: the read carries the version and the age, and no money`, r.statusCode === 200 && typeof r.body.version === 'string'
      && typeof r.body.age === 'number' && !moneyIn(r.body).length, `${moneyIn(r.body)} ${show(r)}`);
    const page = r.body.value;
    r = await batch(user, [job.key], V1);
    assert(`${who}: the batch read too`, r.statusCode === 200 && (r.body.versions || {})[job.key] === await dbVersion(job.key)
      && !moneyIn(r.body).length, `${moneyIn(r.body)} ${show(r)}`);
    let v = await dbVersion(job.key);
    r = await put(user, job.key, Object.assign({}, page, { notes: who }), Object.assign(on(v), { costFree: true }), V1);
    assert(`${who}: a save's answer: 200, its version, no money`, r.statusCode === 200 && typeof r.body.version === 'string'
      && !moneyIn(r.body).length, `${moneyIn(r.body)} ${show(r)}`);
    r = await put(user, job.key, Object.assign({}, page, { notes: who + ' stale' }), Object.assign(on(v), { costFree: true }), V1);
    assert(`${who}: the Conflict answer: no money`, conflictOnly(r) && !moneyIn(r.body).length, show(r));
    v = await dbVersion(job.key);
    r = await patch(user, job.key, { notes: who + ' patched' }, on(v), V1);
    assert(`${who}: a partial update's answer: no money`, r.statusCode === 200 && !moneyIn(r.body).length, show(r));
    v = await dbVersion(job.key);
    const lineA = Object.assign({}, page.bidItems[0], { quantity: 11 });
    r = await putLine(user, job, lineA, Object.assign(on(v), { costFree: true }), V1);
    assert(`${who}: a bid line's answer (${user === U.T_L1 ? '403: level 1 edits no line' : '200'}): no money`,
      r.statusCode === (user === U.T_L1 ? 403 : 200) && !moneyIn(r.body).length, show(r));
    v = await dbVersion(job.key);
    const misses = missNext(job.key);
    r = await put(user, job.key, Object.assign({}, page, { notes: who + ' refused' }), Object.assign(on(v), { costFree: true }), V1);
    before = null;
    assert(`${who}: the Refused answer: no money`, isRefused(r) && misses() === 1 && !moneyIn(r.body).length, show(r));
    assert(`${who}: the stored prices all stand`, same((await blob(job.key)).bidItems.map(l => [l.unit_cost, l.unitCost, l.bid_item_cost, l.bidItemCost]),
      RICH().bidItems.map(l => [l.unit_cost, l.unitCost, l.bid_item_cost, l.bidItemCost])), JSON.stringify((await blob(job.key)).bidItems));
  }
}

// ── T13: the restore SQL and the rename pass ──────────────────────────────
async function testRestoreAndRename() {
  console.log('\n[T13] the restore SQL and the rename pass move the version');
  // The restore a person runs from the backup email (api/lib/data-backup.js).
  const job = await seed('turf', { status: 'In Progress', notes: 'good', invoices: [{ id: 'i1', amount: '500' }] });
  const good = await blob(job.key);
  await q(`INSERT INTO app_data_snapshots (key, taken_at, company_code, value, value_hash, source_updated_at)
           VALUES ($1, NOW() - interval '2 hours', $2, $3::jsonb, md5($3::jsonb::text), NOW() - interval '2 hours')`,
    [S(job.key), CO, JSON.stringify(good)]);
  await colleague(job.key, Object.assign({}, good, { notes: 'emptied by accident', invoices: [] }));
  const pageV = await dbVersion(job.key);
  const pageCopy = await blob(job.key);
  const since = (await q(`SELECT to_char(NOW() - interval '1 hour', 'YYYY-MM-DD"T"HH24:MI:SSOF') AS t`))[0].t;
  await other.query(restoreSql(CO, job.key, since));
  assert('the restore SQL put the record back', (await blob(job.key)).invoices.length === 1, JSON.stringify(await blob(job.key)));
  let r = await put(U.T_L3, job.key, Object.assign({}, pageCopy, { status: 'Complete' }), on(pageV), V1);
  assert('a page\'s copy from before the restore: Conflict (regression: before, it wrote the emptied copy back over the restore)', conflictOnly(r), show(r));
  r = await get(U.T_L3, job.key, V1);
  r = await put(U.T_L3, job.key, Object.assign({}, r.body.value, { status: 'Complete' }), on(r.body.version), V1);
  const now = await blob(job.key);
  assert('…its change put on the record read again lands: the restored record plus that change only',
    r.statusCode === 200 && now.status === 'Complete' && now.notes === 'good' && now.invoices.length === 1, `${show(r)} ${JSON.stringify(now)}`);

  // The rename pass (api/lib/equipment-rename.js), run as the rename handler runs it.
  const j2 = await seed('turf', { status: 'In Progress', assigned_equipment: ['Cat 315', 'Laser'],
    ppSchedule: { 'Sod||S-a': { '2027-03-01': { equipment: ['Cat 315'], employees: ['Bob'] } } } });
  const v2 = await dbVersion(j2.key);
  const tab = await blob(j2.key);
  const map = { turf: { [R.normName('Cat 315')]: 'Cat 315 Excavator - 1234' } };
  const st = R.buildApplyStatements(CO, map, { kind: 'rename', divisions: ['turf'], originals: { turf: { [R.normName('Cat 315')]: 'Cat 315' } },
    expectLastBatchId: null, appliedBy: 'tester', held: R.heldForScheduler(R.emptyHolding(), {}), now: 7 });
  await other.query('BEGIN');
  try {
    for (const s of st) await other.query(s.text, s.params);
    await other.query('COMMIT');
  } catch (err) { await other.query('ROLLBACK'); throw err; }
  const renamed = await blob(j2.key);
  assert('the rename pass renamed the job\'s machines', renamed.assigned_equipment[0] === 'Cat 315 Excavator - 1234', JSON.stringify(renamed));
  r = await put(U.T_L3, j2.key, Object.assign({}, tab, { status: 'Complete' }), on(v2), V1);
  assert('a page\'s copy from before the rename pass: Conflict (regression: before, it was written)', conflictOnly(r), show(r));
  r = await get(U.T_L3, j2.key, V1);
  assert('…read again with versions=1, the record names the new name, and the read carries the rename',
    r.body.renames && r.body.renames['cat 315'] === 'Cat 315 Excavator - 1234', show(r));
  r = await put(U.T_L3, j2.key, Object.assign({}, r.body.value, { status: 'Complete' }), on(r.body.version), V1);
  const after = await blob(j2.key);
  assert('…its change put on it lands, the renamed names kept', r.statusCode === 200 && after.status === 'Complete'
    && same(after.assigned_equipment, ['Cat 315 Excavator - 1234', 'Laser'])
    && same(after.ppSchedule['Sod||S-a']['2027-03-01'].equipment, ['Cat 315 Excavator - 1234']), `${show(r)} ${JSON.stringify(after)}`);
}

// ── T14: a write between a page's read and its write ──────────────────────
async function testBetween() {
  console.log('\n[T14] a write between a page\'s read and its write');
  // Every partial update of a job, schedule or bonus key names the version
  // it read (400 without one): Mathis's reads it just before.
  const mathisPatch = async (key, fields) => {
    const baseVersion = await dbVersion(key);
    return quiet(() => invoke('data/[key]', {
      method: 'PATCH', query: { key }, body: { fields, baseVersion }, authorization: 'Bearer ' + U.T_L3.token, mathis: { note: 'a hand-made knob' } }));
  };
  const job = await seed('turf', { status: 'In Progress', notes: 'x', bidItems: [line('a', 5)] });
  // Its whole save.
  let read = await get(U.T_L3, job.key, V1);
  let read0 = { value: read.body.value, version: read.body.version || await dbVersion(job.key) };
  let m = await mathisPatch(job.key, { notes: 'Mathis\'s note' });
  assert('Mathis\'s partial update (req.mathis set) lands between', m.status === 200, JSON.stringify(m));
  let r = await put(U.T_L3, job.key, Object.assign({}, read0.value, { status: 'Complete' }), on(read0.version), V1);
  assert('the page\'s whole save on the version it read: Conflict (regression: before, it wrote Mathis\'s note away)',
    conflictOnly(r) && (await blob(job.key)).notes === 'Mathis\'s note', show(r));
  // Its line save.
  read = await get(U.T_L3, job.key, V1);
  read0 = { value: read.body.value, version: read.body.version || await dbVersion(job.key) };
  r = await patch(U.T_L2, job.key, { notes: 'a colleague\'s note' }, on(await dbVersion(job.key)));
  assert('another page\'s partial update, on the version it read just now, lands between', r.statusCode === 200, show(r));
  r = await putLine(U.T_L3, job, Object.assign({}, read0.value.bidItems[0], { quantity: 77 }), on(read0.version), V1);
  assert('the page\'s line save on the version it read: Conflict', conflictOnly(r) && (await lineOf(job.key, 'a')).quantity === 10, show(r));
  // Its pin.
  r = await patch(U.T_L2, job.key, { pinned: true }, on(read0.version), V1);
  assert('the page\'s pin on the version it read: Conflict', conflictOnly(r) && (await blob(job.key)).pinned === undefined, show(r));
  // Its schedule save.
  const cs = 'fct_conschedule_' + job.id;
  await seedKey(cs, { rows: [row('r1'), row('r2')], header: { pm: 'Ann' } });
  read = await get(U.T_L3, cs, V1);
  read0 = { value: read.body.value, version: read.body.version || await dbVersion(cs) };
  // Mathis changes a schedule by a whole save on the version it read
  // (kinds/conschedule.js); its partial update of one is refused (G6).
  m = await mathisPatch(cs, { header: { pm: 'Zed' } });
  assert('Mathis\'s partial update of a schedule: 403, nothing merged (G6)', m.status === 403 && (await blob(cs)).header.pm === 'Ann', JSON.stringify(m));
  const mathisSave = async (key, change) => {
    const baseVersion = await dbVersion(key);
    const value = change(clone(await blob(key)));
    return quiet(() => invoke('data/[key]', {
      method: 'PUT', query: { key, versions: '1' }, body: { value, baseVersion }, authorization: 'Bearer ' + U.T_L3.token }));
  };
  m = await mathisSave(cs, v => Object.assign(v, { header: Object.assign({}, v.header, { pm: 'Bea' }) }));
  assert('Mathis\'s whole save of the schedule, on the version it read, lands between', m.status === 200, JSON.stringify(m));
  const mine = clone(read0.value);
  mine.rows[1].description = 'Edited';
  r = await put(U.T_L3, cs, mine, on(read0.version), V1);
  assert('the page\'s schedule save on the version it read: Conflict', conflictOnly(r) && (await blob(cs)).header.pm === 'Bea'
    && (await blob(cs)).rows[1].description === 'Row r2', show(r));
}

// ── T35: the archive ──────────────────────────────────────────────────────
async function testArchive() {
  console.log('\n[T35] the archive: a whole save over an archived record lands only as its restore');
  const ARCH = '2026-12-01T00:00:00.000Z';
  const cases = [
    ['level 3, a job with no bid (a job saved whole)', U.T_L3, () => ({ status: 'Complete', archived: true, archivedAt: ARCH, notes: 'as archived' }), {}],
    ['level 3, a job with a bid (a bid saved whole)', U.T_L3, () => ({ status: 'Complete', archived: true, archivedAt: ARCH, notes: 'as archived', bidItems: [line('a', 5)] }), {}],
    ['level 2, costFree (the keepers)', U.T_L2, () => ({ status: 'Complete', archived: true, archivedAt: ARCH, notes: 'as archived', bidItems: [line('a', 5)] }), { costFree: true }],
  ];
  for (const [who, user, rec, extra] of cases) {
    const job = await seed('turf', rec());
    const before0 = await raw(job.key);
    const v = await dbVersion(job.key);
    const fresh = (await get(user, job.key, V1)).body.value;
    const r = await put(user, job.key, Object.assign({}, fresh, { notes: 'an invoice note put on the archived copy' }), Object.assign(on(v), extra), V1);
    assert(`${who}: the archived record read again with a change put on it: 409 Archived (regression: before, written into the archive)`,
      isArchived(r) && /archived/.test(r.body.detail), show(r));
    assert(`${who}:   the record as it was archived`, (await raw(job.key)) === before0, await raw(job.key));
  }
  // A copy from before the archive.
  const job = await seed('turf', { status: 'Complete', notes: 'active' });
  const v0 = await dbVersion(job.key);
  const activeCopy = await blob(job.key);
  await colleague(job.key, Object.assign({}, activeCopy, { archived: true, archivedAt: ARCH }));
  let r = await put(U.T_L3, job.key, Object.assign({}, activeCopy, { notes: 'stale edit' }), on(v0), V1);
  assert('a copy from before the archive, on its old version: Archived, not Conflict', isArchived(r) && /archived/.test(r.body.detail), show(r));
  // The restore, as the page sends it.
  let v = await dbVersion(job.key);
  const cur = await blob(job.key);
  r = await put(U.T_L3, job.key, Object.assign({}, cur, { archived: false, restoredAt: '2026-12-10T00:00:00.000Z', restoredBy: 'tester' }), on(v), V1);
  assert('the restore on the current version lands', r.statusCode === 200 && (await blob(job.key)).archived === false, show(r));
  // A new archive, as Mathis would send it (through the page's handler, req.mathis set).
  v = await dbVersion(job.key);
  const now = await blob(job.key);
  const m = await quiet(() => invoke('data/[key]', { method: 'PUT', query: { key: job.key, versions: '1' },
    body: { value: Object.assign({}, now, { archived: true, archivedAt: '2026-12-15T00:00:00.000Z' }), baseVersion: v },
    authorization: 'Bearer ' + U.T_L3.token, mathis: { note: 'a hand-made knob' } }));
  assert('a new archive over the active record, on its version (Mathis\'s way): lands', m.status === 200
    && (await blob(job.key)).archived === true && (await blob(job.key)).archivedAt === '2026-12-15T00:00:00.000Z', JSON.stringify(m));
  v = await dbVersion(job.key);
  r = await put(U.T_L3, job.key, Object.assign({}, await blob(job.key), { archivedAt: '2026-12-16T00:00:00.000Z' }), on(v), V1);
  assert('another archive over the archived record: Archived', isArchived(r) && (await blob(job.key)).archivedAt === '2026-12-15T00:00:00.000Z', show(r));
  r = await put(U.T_L3, job.key, Object.assign({}, activeCopy, { notes: 'never archived copy' }), on(v), V1);
  assert('a copy carrying no archive, on the archived record\'s current version: Archived', isArchived(r), show(r));
  const before0 = await raw(job.key);
  r = await put(U.T_L3, job.key, Object.assign({}, await blob(job.key), { notes: 'without a version' }));
  assert('without a version, over the archived record: Archived, nothing written (create-only; before, the record as it stands was written)',
    isArchived(r) && (await raw(job.key)) === before0, show(r));
}

// ── T36: a level 1, level 2 or sales copy saved back ──────────────────────
async function testRoundTrip() {
  console.log('\n[T36] a copy read below level 3 and saved back on its version leaves the record as it was');
  for (const [who, user, record] of [['level 1', U.T_L1, RICH], ['level 2', U.T_L2, RICH], ['the sales level', U.T_SALES, CONTRACTED]]) {
    const job = await seed('turf', record());
    const before0 = await raw(job.key);
    const r0 = await get(user, job.key, V1);
    const v = r0.body.version || await dbVersion(job.key);
    const r = await put(user, job.key, r0.body.value, Object.assign(on(v), { costFree: true }), V1);
    assert(`${who}: saved back unchanged: 200`, r.statusCode === 200, show(r));
    assert(`${who}:   the stored record byte for byte as it was (prices under each name, the weighing basis, the year bids, the carried row's money`
      + (user === U.T_SALES ? '; the contract, change orders, split by year, retention and invoices it was not sent; no mark stored)' : ')'),
      (await raw(job.key)) === before0, `${await raw(job.key)}\n   vs ${before0}`);
  }
  // Every key the redaction takes, with its keeper.
  const src = fs.readFileSync(path.join(ROOT, 'api/lib/money-redact.js'), 'utf8');
  const start = src.indexOf('function redactJob(');
  const body = start < 0 ? '' : src.slice(start, src.indexOf('\n}\n', start));
  const taken = new Set();
  for (const m of body.matchAll(/for \(const k of (\w+)\) delete (\w+)\[k\]/g)) taken.add(`${m[2]}.${m[1]}`);
  for (const m of body.matchAll(/delete (\w+)\.(\w+)/g)) taken.add(`${m[1]}.${m[2]}`);
  for (const m of body.matchAll(/out\.(\w+) = record\.\1\.map\((\w+)\)/g)) taken.add(`${m[1]}.${m[2]}`);
  const KEEPERS = {
    'line.PRICE_KEYS': 'keepBid (each line keeps its stored price keys)',
    'line.READ_MARKERS': 'withoutReadMarkers (markers never stored)',
    'line.pctBasis': 'keepBid (the stored weighing basis)',
    'year.bid': 'keepYears (each year\'s bid the server\'s)',
    'dailyRows.dailyRowWithoutMoney': 'keepCarriedRows (the stored rows kept whole)',
  };
  assert('redactJob was found and takes something', taken.size > 0, body.slice(0, 200));
  const unpaired = [...taken].filter(k => !KEEPERS[k]);
  assert('every key redactJob takes from a job is paired with the keeper that keeps it on a save below level 3',
    !unpaired.length, `unpaired: ${unpaired.join(', ')} (a redaction with no keeper: a copy saved back would wipe it)`);
  const keepSrc = fs.readFileSync(path.join(ROOT, 'api/data/[key].js'), 'utf8');
  assert('…and the whole save below level 3 runs each of those keepers', ['keepBid(', 'keepCarriedRows(', 'withoutReadMarkers('].every(f => keepSrc.includes(f))
    && /keepYears\(/.test(fs.readFileSync(path.join(ROOT, 'api/lib/job-money-keep.js'), 'utf8')), 'a keeper is missing');
  // And what the sales level's copy goes without, or carries in addition,
  // on top of redactJob's (salesJobShown): each with its keeper too.
  const sStart = src.indexOf('function salesJobShown(');
  const sBody = sStart < 0 ? '' : src.slice(sStart, src.indexOf('\n}\n', sStart));
  const salesTaken = new Set();
  for (const m of sBody.matchAll(/for \(const k of (\w+)\) delete (\w+)\[k\]/g)) salesTaken.add(`${m[2]}.${m[1]}`);
  for (const m of sBody.matchAll(/delete (\w+)\.(\w+)/g)) salesTaken.add(`${m[1]}.${m[2]}`);
  for (const m of sBody.matchAll(/(\w+)\[(\w+)\] = /g)) salesTaken.add(`${m[1]}.${m[2]}`);
  const SALES_KEEPERS = {
    'out.SALES_HIDDEN_JOB_KEYS': 'keepSalesHidden(',
    'out.SALES_COPY_MARKER': 'withoutSalesMarker(',
    // Who worked each row the record still carries: the stored rows kept whole.
    'row.DAILY_PEOPLE_KEYS': 'keepCarriedRows(',
  };
  assert('salesJobShown was found, built on redactJob, and takes something', salesTaken.size > 0 && /redactJob\(record\)/.test(sBody), sBody.slice(0, 200));
  const salesUnpaired = [...salesTaken].filter(k => !SALES_KEEPERS[k] || !keepSrc.includes(SALES_KEEPERS[k]));
  assert('every key salesJobShown takes or adds is paired with the keeper the whole save runs (keepSalesHidden, withoutSalesMarker)',
    !salesUnpaired.length, `unpaired: ${salesUnpaired.join(', ')} (a sales copy saved back on its version would wipe it)`);
}

// ── T37: renames on reads ─────────────────────────────────────────────────
async function testRenames() {
  console.log('\n[T37] the machines renamed in a job\'s division, on reads that ask with versions=1');
  await q(`DELETE FROM equipment_aliases WHERE company_code = $1`, [CO]);
  await q(`INSERT INTO equipment_aliases (company_code, division, old_norm, old_name, new_name) VALUES
           ($1, 'turf', 'excavator 1', 'Excavator 1', 'Cat 320 Excavator - 5678'),
           ($1, 'kiewit', 'loader 2', 'Loader 2', 'Volvo L60 Loader - 2222')`, [CO]);
  const turfMap = { 'excavator 1': 'Cat 320 Excavator - 5678' };
  const tj = await seed('turf', { status: 'In Progress', assigned_equipment: ['Cat 320 Excavator - 5678'] });
  const kj = await seed('kiewit', { status: 'In Progress' });
  const pj = await seed('paving', { status: 'In Progress' });
  for (const [who, user] of [['level 1', U.T_L1], ['level 2', U.T_L2], ['level 3', U.T_L3]]) {
    const r = await get(user, tj.key, V1);
    const b = await batch(user, [tj.key, INDEX.turf], V1);
    assert(`${who}: a Turf job's read and batch read carry Turf's renames, names only`,
      same(r.body.renames, turfMap) && same(b.body.renames, turfMap)
      && Object.values(r.body.renames || {}).every(n => typeof n === 'string'), `${show(r)} ${show(b)}`);
  }
  let r = await get(U.TK_L3, kj.key, V1);
  assert('a Kiewit job\'s read carries Kiewit\'s', same(r.body.renames, { 'loader 2': 'Volvo L60 Loader - 2222' }), show(r));
  r = await get(U.TK_L3, pj.key, V1);
  assert('a Paving job\'s, with no rename there: {}', same(r.body.renames, {}), show(r));
  r = await batch(U.TK_L3, [tj.key, kj.key], V1);
  assert('a batch of two divisions\' jobs: each division\'s, by division', r.body.renames === undefined
    && same(r.body.renamesByDivision, { turf: turfMap, kiewit: { 'loader 2': 'Volvo L60 Loader - 2222' } }), show(r));
  const cs = 'fct_conschedule_' + tj.id;
  await seedKey(cs, { rows: [row('r1')] });
  r = await get(U.T_L3, cs, V1);
  const b = await batch(U.T_L3, [cs, 'fct_lists'], V1);
  assert('a schedule\'s read with versions=1: its version, and no renames (other keys carry none)',
    typeof r.body.version === 'string' && r.body.renames === undefined && b.body.renames === undefined
    && typeof (b.body.versions || {})[cs] === 'string', `${show(r)} ${show(b)}`);
  r = await get(U.T_L3, tj.key);
  const nb = await batch(U.T_L3, [tj.key]);
  assert('without versions=1: no renames, no version and no versions (guard)',
    same(keysOf(r.body), ['updated_at', 'value']) && same(keysOf(nb.body), ['values']), `${show(r)} ${show(nb)}`);
}

// ── T50: a miss with nothing moved ────────────────────────────────────────
async function testRefused() {
  console.log('\n[T50] a save that missed though its version did not move: Refused, never Conflict');
  const stub = [
    ['the keepers (level 2, costFree)', U.T_L2, { bidItems: [line('a', 5)] }, { costFree: true }, null],
    ['a bid saved whole (level 3)', U.T_L3, { bidItems: [line('a', 5)] }, {}, null],
    ['a job saved whole (level 3)', U.T_L3, { notes: 'x' }, {}, null],
    ['a construction schedule', U.T_L3, null, {}, 'fct_conschedule_refused1'],
  ];
  for (const [who, user, rec, extra, key] of stub) {
    let k;
    if (key) { k = key; await seedKey(k, { rows: [row('r1')] }); }
    else k = (await seed('turf', Object.assign({ status: 'In Progress' }, rec))).key;
    const before0 = await raw(k);
    const v = await dbVersion(k);
    const value = key ? { rows: [row('r1', 'Changed')] } : Object.assign({}, await blob(k), { notes: 'refused' });
    const misses = missNext(k);
    statements = [];
    const r = await put(user, k, value, Object.assign(on(v), extra), V1);
    before = null;
    const writes = statements.filter(s => isWriteOf(s.text, s.values, k)).length;
    assert(`${who}: its write missed with nothing changed: 409 Refused (regression: before, it was written)`,
      isRefused(r) && misses() === 1 && writes === 1 && /Reload the page/.test(r.body.detail), `${misses()} ${writes} ${show(r)}`);
    assert(`${who}:   nothing written`, (await raw(k)) === before0, await raw(k));
  }
  // The partial update and the line, into a record that is not an object.
  const job = await seed('turf', { status: 'x' });
  await q(`UPDATE app_data SET value = '["not", "a", "job"]'::jsonb WHERE key = $1`, [S(job.key)]);
  const before0 = await raw(job.key);
  const v = await dbVersion(job.key);
  let r = await patch(U.T_L3, job.key, { pinned: true }, on(v), V1);
  assert('a partial update into a record that is not an object, on its version: 409 Refused (regression: before, 404)',
    isRefused(r) && (await raw(job.key)) === before0, show(r));
  r = await putLine(U.T_L3, job, line('a', 5), on(v), V1);
  assert('a bid line into it: 409 Refused (regression: before, 404)', isRefused(r) && (await raw(job.key)) === before0, show(r));
}

// ── F5: the sales level on a version ──────────────────────────────────────
// The sales level is sent a job's identity alone (api/lib/money-redact.js
// salesJobShown) and its save keeps the rest as stored (api/lib/job-money-keep.js
// keepSalesHidden). A save on a version runs those keepers, then writes once
// on the version.
const hiddenIn = v => SALES_HIDDEN_JOB_KEYS.filter(k => v && typeof v === 'object' && Object.prototype.hasOwnProperty.call(v, k));
const contractIn = body => CONTRACT_FIGURES.filter(f => figureText(body).includes(f));
const hiddenAsStored = (after, was) => SALES_HIDDEN_JOB_KEYS.every(k => same(after[k] === undefined ? null : after[k], was[k] === undefined ? null : was[k]));
const isInsertSales = r => r.statusCode === 409 && r.body && r.body.error === 'Refused' && r.body.detail === REFUSALS['insert-sales'].detail;
const moveTo = (user, roles) => q(`UPDATE users SET division_roles = $1::jsonb WHERE id = $2`, [JSON.stringify(roles), user.id]);
async function testSales() {
  console.log('\n[F5] the sales level on a version: the contract and invoices kept, the version checked');
  for (const [d, sales, l3, down] of [['turf', U.T_SALES, U.T_L3, 'T_L2_DOWN'], ['paving', U.P_SALES, U.P_L3, 'P_L2_DOWN']]) {
    // Its own copy, read with versions=1: the identity alone, the version beside it.
    let job = await seed(d, CONTRACTED());
    const stored0 = await blob(job.key);
    let v0 = await dbVersion(job.key);
    let r0 = await get(sales, job.key, V1);
    assert(`${d} sales: the read with versions=1 carries the version and age, none of the contract or invoices, marked contractHidden`,
      r0.statusCode === 200 && r0.body.version === v0 && typeof r0.body.age === 'number' && !hiddenIn(r0.body.value).length
      && r0.body.value.contractHidden === true && !contractIn(r0.body).length, show(r0));
    const b = await batch(sales, [job.key], V1);
    assert(`${d} sales: the batch read too`, b.statusCode === 200 && (b.body.versions || {})[job.key] === v0
      && !hiddenIn((b.body.values || {})[job.key]).length && !contractIn(b.body).length, show(b));
    const own = r0.body.value;

    // On its current version: lands, every one of them as stored.
    let r = await put(sales, job.key, Object.assign({}, own, { 'end-date': 'sales, on its version' }), Object.assign(on(v0), { costFree: true }), V1);
    let v1 = await dbVersion(job.key);
    let after = await blob(job.key);
    assert(`${d} sales: its own copy saved on its current version: 200 { ok, version, weights }, nothing named kept`,
      r.statusCode === 200 && same(keysOf(r.body), ['ok', 'version', 'weights']) && r.body.version === v1 && v1 !== v0
      && !contractIn(r.body).length, show(r));
    assert(`${d} sales:   the contract, change orders, split by year, retention and invoices as stored; its end date taken; the prices as stored; no mark stored`,
      hiddenAsStored(after, stored0) && after['end-date'] === 'sales, on its version' && same(after.bidItems, stored0.bidItems)
      && !('contractHidden' in after), JSON.stringify(after));

    // Blank or 0 on its version (a page's copy of fresh, re-sent): kept as stored all the same.
    r = await put(sales, job.key, Object.assign({}, own, {
      'contract-amount': '', 'contract-value': '0', retention: '', invoices: [], invoiced: '0', 'contract-cos': [], 'contract-years': null, pinned: true,
    }), Object.assign(on(v1), { costFree: true }), V1);
    after = await blob(job.key);
    // The job's Home pin is the card's, not the sales level's (the owner's
    // call of 2026-12-22): kept as stored too.
    assert(`${d} sales: them blank or 0 on its version: 200, each as stored, its pin kept as stored`,
      r.statusCode === 200 && r.body.version === await dbVersion(job.key) && hiddenAsStored(after, stored0) && JSON.stringify(after.pinned) === JSON.stringify(stored0.pinned)
      && !contractIn(r.body).length, `${show(r)} ${JSON.stringify(after)}`);

    // On an old version: Conflict, with no record and none of its money; nothing written.
    let before0 = await raw(job.key);
    r = await put(sales, job.key, Object.assign({}, own, { 'end-date': 'sales, stale' }), Object.assign(on(v0), { costFree: true }), V1);
    assert(`${d} sales: on an old version: Conflict, with no record, no stamp and no figure in it (regression: before, written)`,
      conflictOnly(r) && !contractIn(r.body).length, show(r));
    assert(`${d} sales:   nothing written`, (await raw(job.key)) === before0, await raw(job.key));

    // A tab opened at level 2, its login moved down to sales since, changes
    // the contract and the retention on the job card.
    job = await seed(d, CONTRACTED());
    const was = await blob(job.key);
    v0 = await dbVersion(job.key);
    const l2copy = (await get(U[down], job.key, V1)).body.value;
    await moveTo(U[down], { [d]: 'sales' });
    try {
      const change = Object.assign({}, l2copy, { 'contract-amount': '300000.01', retention: '9', 'end-date': 'moved down', dailyRows: [] });
      r = await put(U[down], job.key, change, Object.assign(on(v0), { costFree: true }), V1);
      v1 = await dbVersion(job.key);
      after = await blob(job.key);
      assert(`${d}: a level 2 tab moved down to sales, on its version, changes the contract and retention: 200 { ok, weights, kept, detail, version }`,
        r.statusCode === 200 && same(keysOf(r.body), ['detail', 'kept', 'ok', 'version', 'weights']) && r.body.version === v1, show(r));
      // Named by what the copy sent, never by the stored value (SF-009):
      // every hidden key the level 2 copy carries, the two changed among them.
      const sentHidden = SALES_HIDDEN_JOB_KEYS.filter(k => Object.prototype.hasOwnProperty.call(change, k));
      assert(`${d}:   kept names every hidden key the copy sent, the two among them, with the line the pages show`, same(r.body.kept, sentHidden)
        && r.body.kept.includes('contract-amount') && r.body.kept.includes('retention') && r.body.detail === salesKeptDetail(sentHidden), show(r));
      assert(`${d}:   both kept as stored, its end date taken`, hiddenAsStored(after, was) && after['end-date'] === 'moved down', JSON.stringify(after));
      // Without versions=1: kept, and no version.
      r = await put(U[down], job.key, Object.assign({}, change, { 'end-date': 'moved down again' }), Object.assign(on(v1), { costFree: true }));
      assert(`${d}:   the same on its version without versions=1: 200 { ok, weights, kept, detail }, no version`,
        r.statusCode === 200 && same(keysOf(r.body), ['detail', 'kept', 'ok', 'weights']) && same(r.body.kept, sentHidden)
        && (await blob(job.key))['end-date'] === 'moved down again', show(r));
      // On an old version: Conflict, nothing named, nothing written.
      before0 = await raw(job.key);
      r = await put(U[down], job.key, Object.assign({}, change, { 'end-date': 'stale' }), Object.assign(on(v0), { costFree: true }), V1);
      assert(`${d}:   on an old version: Conflict alone (no kept, no record), nothing written`,
        conflictOnly(r) && (await raw(job.key)) === before0, show(r));
      // Without a version: a create only, so over the record it makes
      // nothing (T4): Conflict, nothing named, nothing written.
      before0 = await raw(job.key);
      r = await put(U[down], job.key, Object.assign({}, change, { 'end-date': 'no version' }), { costFree: true });
      assert(`${d}:   without a version: Conflict alone (create-only), nothing written`,
        conflictOnly(r) && (await raw(job.key)) === before0, show(r));
    } finally { await moveTo(U[down], PEOPLE[down]); }

    // A copy read by the sales level, saved on its version by a login that
    // may set the contract (a tab opened as sales, its login moved up): kept.
    job = await seed(d, CONTRACTED());
    const was3 = await blob(job.key);
    const sCopy = (await get(sales, job.key, V1)).body;
    r = await put(l3, job.key, Object.assign({}, sCopy.value, { 'end-date': 'level 3, a sales copy' }), on(sCopy.version), V1);
    after = await blob(job.key);
    assert(`${d}: a sales copy saved on its version by level 3: 200 and its version, the contract and invoices as stored, no mark stored`,
      r.statusCode === 200 && r.body.version === await dbVersion(job.key) && hiddenAsStored(after, was3) && same(after.bidItems, was3.bidItems)
      && after['end-date'] === 'level 3, a sales copy' && !('contractHidden' in after), `${show(r)} ${JSON.stringify(after)}`);

    // A partial update of any of them: refused 403 before its version is
    // weighed, on an old version as on the current one; nothing stored.
    job = await seed(d, CONTRACTED());
    v0 = await dbVersion(job.key);
    await colleague(job.key, Object.assign({}, await blob(job.key), { notes: 'the colleague\'s' }));
    v1 = await dbVersion(job.key);
    before0 = await raw(job.key);
    for (const [when, base] of [['an old version', v0], ['the current version', v1]]) {
      for (const fields of [{ invoices: [] }, { 'contract-amount': '1' }, { retention: '' }]) {
        r = await patch(sales, job.key, fields, on(base), V1);
        assert(`${d} sales: merges ${Object.keys(fields)[0]} on ${when}: 403, not ${when === 'an old version' ? 'Conflict' : 'merged'}; nothing stored`,
          r.statusCode === 403 && (await raw(job.key)) === before0 && (await dbVersion(job.key)) === v1, show(r));
      }
    }
    r = await patch(sales, job.key, { invoices: [] }, on('2026-12-19T17:04:44.113Z'), V1);
    assert(`${d} sales: the same with a base that is no version: 400 (the base's form is read first)`, r.statusCode === 400, show(r));
    r = await patch(sales, job.key, { pinned: true }, on(v1), V1);
    assert(`${d} sales: its pin on the current version: 403 (the job's card), nothing stored`,
      r.statusCode === 403 && (await raw(job.key)) === before0 && (await dbVersion(job.key)) === v1, show(r));
    r = await patch(sales, job.key, { status: 'On Hold' }, on(await dbVersion(job.key)), V1);
    assert(`${d} sales: its status on the current version: 200 and its version (not vacuous)`,
      r.statusCode === 200 && r.body.version === await dbVersion(job.key) && (await blob(job.key)).status === 'On Hold', show(r));

    // A job with no record, saved on a version by the sales level, or from a
    // copy read by it: refused as without a version, never made.
    const none = PREFIX[d] + 'salesnorecord' + d[0];
    const bare = Object.fromEntries(Object.entries(own).filter(([k]) => k !== 'bidItems' && k !== 'dailyRows'));
    r = await put(sales, none, Object.assign({}, bare, { id: 'salesnorecord' + d[0] }), Object.assign(on(v0), { costFree: true }), V1);
    assert(`${d} sales: a job with no record, on a version: 409 Refused 'insert-sales', nothing made, never Deleted (regression against the version check as first put on this rule: Deleted)`,
      isInsertSales(r) && (await blob(none)) === undefined, show(r));
    r = await put(sales, none, Object.assign({}, bare, { id: 'salesnorecord' + d[0] }), { costFree: true }, V1);
    assert(`${d} sales:   the same without a version: 'insert-sales', as before (guard)`, isInsertSales(r) && (await blob(none)) === undefined, show(r));
    r = await put(l3, none, Object.assign({}, bare, { id: 'salesnorecord' + d[0] }), on(v0), V1);
    assert(`${d}: a sales copy of a job with no record, saved on a version by level 3: 'insert-sales', nothing made, never Deleted (regression, as above)`,
      isInsertSales(r) && (await blob(none)) === undefined, show(r));
    const plain = Object.fromEntries(Object.entries(bare).filter(([k]) => k !== 'contractHidden'));
    r = await put(l3, none, Object.assign({}, plain, { id: 'salesnorecord' + d[0] }), on(v0), V1);
    assert(`${d}: level 3's own copy of a job with no record, on a version: Deleted, as before (guard: the sales rule only)`,
      isDeleted(r) && (await blob(none)) === undefined, show(r));

    // A miss, in missAnswer's order: Deleted, Archived, Conflict, Refused.
    job = await seed(d, CONTRACTED());
    v0 = await dbVersion(job.key);
    let copy = (await get(sales, job.key, V1)).body.value;
    await colleague(job.key, null);
    r = await put(sales, job.key, Object.assign({}, copy, { notes: 'x' }), Object.assign(on(v0), { costFree: true }), V1);
    assert(`${d} sales: on a version over a job deleted since: Deleted, it stays deleted`, isDeleted(r) && (await blob(job.key)) === null, show(r));
    job = await seed(d, CONTRACTED());
    v0 = await dbVersion(job.key);
    copy = (await get(sales, job.key, V1)).body.value;
    await colleague(job.key, Object.assign({}, await blob(job.key), { archived: true, archivedAt: '2026-12-01T00:00:00.000Z' }));
    before0 = await raw(job.key);
    r = await put(sales, job.key, Object.assign({}, copy, { notes: 'x' }), Object.assign(on(v0), { costFree: true }), V1);
    assert(`${d} sales: a copy from before an archive, on its old version: Archived, not Conflict; nothing written`,
      isArchived(r) && (await raw(job.key)) === before0, show(r));
    job = await seed(d, CONTRACTED());
    v0 = await dbVersion(job.key);
    copy = (await get(sales, job.key, V1)).body.value;
    const misses = missNext(job.key);
    before0 = await raw(job.key);
    r = await put(sales, job.key, Object.assign({}, copy, { notes: 'x' }), Object.assign(on(v0), { costFree: true }), V1);
    before = null;
    assert(`${d} sales: its write missed with nothing moved: 409 Refused (the version's words, not 'insert-sales'), nothing written`,
      isRefused(r) && misses() === 1 && r.body.detail === 'This change could not be saved. Reload the page, then make the change again.'
      && (await raw(job.key)) === before0, show(r));

    // Without a version: a create only (T4), so over the record: Conflict,
    // no record and no figure in it, nothing written.
    job = await seed(d, CONTRACTED());
    copy = (await get(sales, job.key)).body.value;
    before0 = await raw(job.key);
    r = await put(sales, job.key, Object.assign({}, copy, { notes: 'no version' }), { costFree: true });
    assert(`${d} sales: without a version over the record: Conflict, no figure in it, nothing written (create-only)`,
      conflictOnly(r) && !contractIn(r.body).length && (await raw(job.key)) === before0, show(r));
  }
}

// ── G1b: the version required ─────────────────────────────────────────────
// A request from a page of a build: `rev` the X-FCT-Page-Rev it names (null:
// none), `extra` more headers (a Referer).
async function callAt(rev, handler, method, query, body, user, extra) {
  const res = fakeRes();
  const headers = Object.assign({}, extra || {});
  if (rev !== null) headers['x-fct-page-rev'] = String(rev);
  if (user) headers.authorization = 'Bearer ' + user.token;
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}
const SEND_BASE = JV.SEND_BASE_VERSION;
const NEEDS_BASE = JV.NEEDS_BASE_VERSION;
const told400 = (r, text) => r.statusCode === 400 && typeof text === 'string' && r.body && r.body.error === text;
// A colleague's record made while the save is under way: its INSERT held
// open across the handler's next write of `key` (which waits on it, then
// finds the record there), then committed.
function holdOpenInsert(key, value) {
  heldWaited = null;
  before = async (text, values) => {
    if (!isWriteOf(text, values, key)) return null;
    before = null;
    await other.query('BEGIN');
    await other.query(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp())`, [S(key), JSON.stringify(value)]);
    const p = pool.query(text, values);
    p.catch(() => {});
    heldWaited = await waitForLockWait();
    await other.query('COMMIT');
    return { rows: (await p).rows };
  };
}

// ── T4: a whole save that names no version only makes the record ──────────
async function testCreateOnly() {
  console.log('\n[T4] create-only: a whole save naming no version makes the record where there is none, and nothing over one');
  const over = [
    ['a job saved whole (level 3, no bid)', U.T_L3, { status: 'In Progress', notes: 'stored' }, {}],
    ['a bid saved whole (level 3)', U.T_L3, { status: 'In Progress', notes: 'stored', bidItems: [line('a', 5)] }, {}],
    ['the keepers (level 2, costFree)', U.T_L2, { status: 'In Progress', notes: 'stored', bidItems: [line('a', 5)] }, { costFree: true }],
    ['the keepers (level 2, the prices as stored)', U.T_L2, { status: 'In Progress', notes: 'stored', bidItems: [line('a', 5)] }, {}],
    ['the keepers (level 1, costFree)', U.T_L1, { status: 'In Progress', notes: 'stored', bidItems: [line('a', 5)] }, { costFree: true }],
  ];
  for (const [who, user, rec, extra] of over) {
    const job = await seed('turf', rec);
    const page = extra.costFree ? (await get(user, job.key)).body.value : await blob(job.key);
    const before0 = await raw(job.key);
    let r = await put(user, job.key, Object.assign({}, page, { notes: 'no version' }), extra, V1);
    assert(`${who}, over the record: Conflict, with no record in it (regression: before, written over it)`, conflictOnly(r), show(r));
    assert(`${who}:   nothing written`, (await raw(job.key)) === before0, await raw(job.key));
    await q(`UPDATE app_data SET value = 'null'::jsonb WHERE key = $1`, [S(job.key)]);
    r = await put(user, job.key, Object.assign({}, page, { notes: 'no version, deleted' }), extra, V1);
    assert(`${who}, over a deleted job (its stored null): Deleted, and it stays deleted`, isDeleted(r) && (await blob(job.key)) === null, show(r));
  }
  // Over an archived record: Archived, at every branch (T35 has level 3's).
  for (const [who, user, extra] of [['a bid saved whole (level 3)', U.T_L3, {}], ['the keepers (level 2, costFree)', U.T_L2, { costFree: true }]]) {
    const job = await seed('turf', { status: 'Complete', archived: true, archivedAt: '2026-12-01T00:00:00.000Z', bidItems: [line('a', 5)] });
    const before0 = await raw(job.key);
    const page = (await get(user, job.key)).body.value;
    const r = await put(user, job.key, Object.assign({}, page, { notes: 'no version' }), extra, V1);
    assert(`${who}, over an archived job: Archived, nothing written`, isArchived(r) && (await raw(job.key)) === before0, show(r));
  }

  // A job with no record: made, on the database's clock, its version answered.
  const made = [
    ['a job saved whole (level 3, no bid)', U.T_L3, { status: 'Not Started', notes: 'new' }, {}],
    ['a bid saved whole (level 3)', U.T_L3, { status: 'Not Started', notes: 'new', bidItems: [line('a', 5)] }, {}],
    ['the keepers (level 2, costFree, a bid with no price)', U.T_L2, { status: 'Not Started', notes: 'new', bidItems: [line('a')] }, { costFree: true }],
  ];
  for (const [who, user, rec, extra] of made) {
    const id = 'jvnew' + (++jobN);
    const key = PREFIX.turf + id;
    const value = Object.assign({ id, 'project-name': 'New ' + id }, clone(rec));
    const r = await put(user, key, value, extra, V1);
    const v = await dbVersion(key);
    assert(`${who}, a job with no record: made, 200 and the version it wrote`,
      r.statusCode === 200 && typeof v === 'string' && r.body.version === v, `${v} ${show(r)}`);
    const got = await blob(key);
    assert(`${who}:   stored as sent`, got && got.id === id && got.notes === 'new'
      && same((got.bidItems || []).map(l => l.id), (rec.bidItems || []).map(l => l.id)), JSON.stringify(got));
    const age = (await q(`SELECT EXTRACT(EPOCH FROM (clock_timestamp() - updated_at)) AS s FROM app_data WHERE key = $1`, [S(key)]))[0].s;
    assert(`${who}:   stamped by the database's clock, just now`, Number(age) >= 0 && Number(age) < 30, age);
  }
  let id = 'jvnew' + (++jobN);
  let r = await put(U.T_L3, PREFIX.turf + id, { id, 'project-name': 'New ' + id, status: 'Not Started' });
  assert('a job made without versions=1: answered exactly { ok: true }, as a save always was (guard)',
    r.statusCode === 200 && JSON.stringify(r.body) === JSON.stringify({ ok: true }) && (await blob(PREFIX.turf + id)).id === id, show(r));

  // A record made by a colleague while the save is under way.
  id = 'jvrace' + (++jobN);
  let key = PREFIX.turf + id;
  holdOpenInsert(key, { id, 'project-name': 'The colleague\'s', notes: 'theirs' });
  r = await put(U.T_L3, key, { id, 'project-name': 'Mine', notes: 'mine' }, {}, V1);
  before = null;
  assert('a job a colleague makes while the save\'s own statement waits on it: Conflict, the colleague\'s record stands (regression: before, written over)',
    heldWaited === true && conflictOnly(r) && (await blob(key)).notes === 'theirs', `${heldWaited} ${show(r)} ${JSON.stringify(await blob(key))}`);
  id = 'jvrace' + (++jobN);
  key = PREFIX.turf + id;
  holdOpenInsert(key, { id, 'project-name': 'The colleague\'s', notes: 'theirs', bidItems: [line('a', 5)] });
  r = await put(U.T_L2, key, { id, 'project-name': 'Mine', notes: 'mine', bidItems: [line('a')] }, { costFree: true }, V1);
  before = null;
  assert('the same below level 3 (the keepers): Conflict, the colleague\'s record and price stand',
    heldWaited === true && conflictOnly(r) && (await blob(key)).notes === 'theirs' && (await lineOf(key, 'a')).unit_cost === 5,
    `${heldWaited} ${show(r)} ${JSON.stringify(await blob(key))}`);

  // A construction schedule and a division's bonus settings.
  const cs = 'fct_conschedule_create1';
  r = await put(U.T_L3, cs, { rows: [row('r1'), row('r2')] }, {}, V1);
  assert('a construction schedule with none stored: made, 200 and its version', r.statusCode === 200 && r.body.version === await dbVersion(cs), show(r));
  let before0 = await raw(cs);
  r = await put(U.T_L3, cs, { rows: [row('r1', 'Changed'), row('r2')] }, {}, V1);
  assert('…a second save naming no version: Conflict, in the schedule\'s words, nothing written (regression: before, written over)',
    conflictOnly(r) && /construction schedule/.test(r.body.detail) && (await raw(cs)) === before0, show(r));
  const fin = 'fct_kiewit_fin_settings';
  r = await put(U.TK_L3, fin, { overhead: 12, target: 20, share: 30 }, {}, V1);
  assert('bonus settings with none stored: made, 200 and their version', r.statusCode === 200 && r.body.version === await dbVersion(fin), show(r));
  before0 = await raw(fin);
  r = await put(U.TK_L3, fin, { overhead: 12, target: 25, share: 30 }, {}, V1);
  assert('…a second save naming no version: Conflict, in the settings\' words, nothing written (regression: before, written over)',
    conflictOnly(r) && /bonus settings/.test(r.body.detail) && (await raw(fin)) === before0, show(r));
  r = await put(U.TK_L3, fin, { overhead: 12, target: 25, share: 30 }, on(await dbVersion(fin)), V1);
  assert('…on its version: lands', r.statusCode === 200 && (await blob(fin)).target === 25, show(r));
}

// ── T5: the base ──────────────────────────────────────────────────────────
async function testBaseRules() {
  console.log('\n[T5] the base: baseVersion, never baseUpdatedAt, on a key that carries a version');
  const job = await seed('turf', { status: 'In Progress', notes: 'stored', bidItems: [line('a', 5)] });
  const cs = 'fct_conschedule_' + job.id;
  await seedKey(cs, { rows: [row('r1'), row('r2')] });
  const fin = 'fct_paving_fin_settings';
  await seedKey(fin, { overhead: 1, target: 2, share: 3 });
  const was = async () => [await raw(job.key), await raw(cs), await raw(fin)].join('|');
  const before0 = await was();
  const at = async k => (await get(U.TK_L3, k)).body.updated_at;
  const atJob = await at(job.key), atCs = await at(cs), atFin = await at(fin);
  const v = await dbVersion(job.key);
  const sent = [
    ['a job saved whole (level 3)', await put(U.T_L3, job.key, Object.assign({}, await blob(job.key), { notes: 'x' }), { baseUpdatedAt: atJob }, V1)],
    ['the keepers (level 2, costFree)', await put(U.T_L2, job.key, Object.assign({}, (await get(U.T_L2, job.key)).body.value, { notes: 'x' }), { baseUpdatedAt: atJob, costFree: true }, V1)],
    ['a job\'s delete (what an archived job\'s delete sent)', await put(U.T_L3, job.key, null, { baseUpdatedAt: atJob })],
    ['a job saved whole with both baseVersion and baseUpdatedAt (before: 400, "not both")', await put(U.T_L3, job.key, Object.assign({}, await blob(job.key), { notes: 'x' }), { baseVersion: v, baseUpdatedAt: atJob }, V1)],
    ['a partial update', await patch(U.T_L3, job.key, { notes: 'x' }, { baseUpdatedAt: atJob }, V1)],
    ['a bid line', await putLine(U.T_L3, job, line('a', 5, { quantity: 3 }), { baseUpdatedAt: atJob }, V1)],
    ['a construction schedule', await put(U.T_L3, cs, { rows: [row('r1', 'x'), row('r2')] }, { baseUpdatedAt: atCs }, V1)],
    ['the bonus settings', await put(U.TK_L3, fin, { overhead: 9, target: 2, share: 3 }, { baseUpdatedAt: atFin }, V1)],
  ];
  for (const [what, r] of sent) {
    assert(`baseUpdatedAt, ${what}: 400, the line to send baseVersion${/before:/.test(what) ? '' : ' (regression: before, checked by a read of its own and taken)'}`,
      told400(r, SEND_BASE), show(r));
  }
  assert('…nothing written: the job, its schedule and the bonus settings as they were', (await was()) === before0, await was());
  const bad = [
    ['a number', 1766000000000], ['a word', 'yesterday'], ['an object', { at: v }], ['milliseconds only', '2026-12-19T17:04:44.113Z'],
  ];
  for (const [what, base] of bad) {
    const rs = [
      await put(U.T_L3, job.key, Object.assign({}, await blob(job.key), { notes: 'x' }), { baseVersion: base }, V1),
      await patch(U.T_L3, job.key, { notes: 'x' }, { baseVersion: base }, V1),
      await putLine(U.T_L3, job, line('a', 5, { quantity: 3 }), { baseVersion: base }, V1),
      await put(U.T_L3, cs, { rows: [row('r1', 'x'), row('r2')] }, { baseVersion: base }, V1),
    ];
    assert(`a baseVersion that is ${what}: 400 on a whole save, a partial update, a bid line and a schedule`,
      rs.every(r => r.statusCode === 400 && /baseVersion/.test(String(r.body && r.body.error))), rs.map(show).join(' | '));
  }
  assert('…nothing written', (await was()) === before0, await was());

  // G5 changed this guard, which said a supplier added by Procurement on
  // the lists' baseUpdatedAt lands (and a stale stamp gets Conflict): the
  // lists are saved one entry at a time from build 6, and from G5 a whole
  // save of them is refused from a page before build 8 (MIN_LIST_REV), that
  // page's Procurement add included (409 Reload, which it shows as "The
  // supplier was not added"). From build 8, baseUpdatedAt on a list is 400
  // as on the keys above (test-g5-gate-sql.js).
  await seedKey('fct_lists', { suppliers: [{ name: 'Acme Sod' }], employees: [], equipment: [] });
  const listsWere = await raw('fct_lists');
  for (const [who, user] of [['level 3', U.T_L3], ['level 2', U.T_L2]]) {
    const got = await get(user, 'fct_lists');
    const next = Object.assign({}, got.body.value, { suppliers: (got.body.value.suppliers || []).concat([{ name: 'Supplier ' + who }]) });
    const r = await put(user, 'fct_lists', next, { baseUpdatedAt: got.body.updated_at });
    assert(`a supplier added (${who}) on the lists' baseUpdatedAt from a page of build 5: refused 409 Reload, nothing written (G5)`,
      r.statusCode === 409 && r.body.error === 'Reload' && (await raw('fct_lists')) === listsWere, show(r));
  }
  {
    const got = await get(U.T_L3, 'fct_lists');
    const r = await callAt(8, H.data, 'PUT', { key: 'fct_lists' }, { value: got.body.value, baseUpdatedAt: got.body.updated_at }, U.T_L3);
    assert('…from a page of build 8 (level 3): 400, the line to send baseVersion, nothing written (G5)', told400(r, SEND_BASE)
      && (await raw('fct_lists')) === listsWere, show(r));
  }
  const po = require(path.join(ROOT, 'api/purchase-orders.js'));
  const poGet = await call(po, 'GET', { division: 'turf' }, undefined, U.T_L3);
  const poBase = poGet.body && (poGet.body.updatedAt || poGet.body.updated_at) || null;
  const order = { id: 'jvpo1', poNumber: 'JV-1', vendor: 'Acme Sod', projectId: job.id, date: '2026-12-01', lines: [] };
  const r = await call(po, 'PUT', { division: 'turf' }, { purchaseOrders: [order], baseUpdatedAt: poBase || new Date().toISOString(),
    editedFields: { jvpo1: ['vendor'] }, editedLineFields: {}, deletedLineIds: {}, deletedOrderIds: [] }, U.T_L3);
  assert('the purchase-order list saved with its baseUpdatedAt: taken, never the 400 (guard)', r.statusCode === 200, show(r));
}

// ── T6, T7: a partial update and a bid line name their version ────────────
async function testNoBase() {
  console.log('\n[T6/T7] a partial update or a bid line that names no version: 400');
  const job = await seed('turf', { status: 'In Progress', notes: 'stored', bidItems: [line('a', 5)] });
  await seedKey(INDEX.turf, { ids: [job.id], _ts: 7 });
  const cs = 'fct_conschedule_' + job.id;
  await seedKey(cs, { rows: [row('r1')], header: { pm: 'Ann' } });
  await seedKey('fct_fin_settings', { overhead: 1, target: 2, share: 3 });
  const was = async () => [await raw(job.key), await raw(cs), await raw('fct_fin_settings'), await raw(INDEX.turf)].join('|');
  const before0 = await was();
  for (const [who, user] of [['admin', U.T_ADMIN], ['level 3', U.T_L3], ['level 2', U.T_L2], ['level 1', U.T_L1]]) {
    const r = await patch(user, job.key, { pinned: true }, {}, V1);
    assert(`${who}: a job's partial update naming no version: 400, the line to send one (regression: before, merged over newer work)`,
      told400(r, NEEDS_BASE), show(r));
  }
  let r = await patch(U.T_L3, cs, { header: { pm: 'Bea' } });
  assert('a schedule\'s partial update naming no version: 400', told400(r, NEEDS_BASE), show(r));
  r = await patch(U.T_L3, 'fct_fin_settings', { target: 9 });
  assert('the bonus settings\' partial update naming no version: 400', told400(r, NEEDS_BASE), show(r));
  r = await patch(U.T_L3, PREFIX.turf + 'nosuchjob', { pinned: true });
  assert('…into a job with no record: 400 all the same (the base is read before the record)', told400(r, NEEDS_BASE), show(r));
  for (const [who, user, extra] of [['level 3', U.T_L3, {}], ['level 2', U.T_L2, { costFree: true }]]) {
    r = await putLine(user, job, line('a', 5, { quantity: 99 }), extra, V1);
    assert(`${who}: a bid line naming no version: 400 (regression: before, the line was written over newer work)`, told400(r, NEEDS_BASE), show(r));
    r = await putLine(user, job, line('z', 5), extra, V1);
    assert(`${who}: a new bid line naming no version: 400, not appended`, told400(r, NEEDS_BASE), show(r));
  }
  assert('…nothing written: the job, its schedule, the bonus settings, and the index\'s stamp as they were', (await was()) === before0, await was());
  // G5 changed this guard, which said the schedule templates (a key that
  // carries no job version) are merged and saved whole without one, twice
  // over: the templates are a list, changed one entry at a time since build
  // 7, and from G5 a whole save or merge of a list is taken only from a page
  // of build 8 (MIN_LIST_REV), on the version it read, or, naming none, only
  // where there is no list yet. Before, an old tab's whole copy took back a
  // colleague's templates (test-g5-gate-sql.js).
  await seedKey('fct_conschedule_templates', { a: 1 });
  r = await patch(U.T_L3, 'fct_conschedule_templates', { b: 2 });
  assert('a partial update of the schedule templates from a page of build 5: 409 Reload, nothing merged (G5)',
    r.statusCode === 409 && r.body.error === 'Reload' && same(await blob('fct_conschedule_templates'), { a: 1 }), show(r));
  r = await callAt(8, H.data, 'PATCH', { key: 'fct_conschedule_templates' }, { fields: { b: 2 } }, U.T_L3);
  assert('…from a page of build 8 naming no version: 409 Conflict, nothing merged (G5)', r.statusCode === 409 && r.body.error === 'Conflict'
    && same(await blob('fct_conschedule_templates'), { a: 1 }), show(r));
  r = await callAt(8, H.data, 'PATCH', { key: 'fct_conschedule_templates' }, { fields: { b: 2 }, baseVersion: await dbVersion('fct_conschedule_templates') }, U.T_L3);
  assert('…on the version it read: merged', r.statusCode === 200 && same(await blob('fct_conschedule_templates'), { a: 1, b: 2 }), show(r));
  await q(`DELETE FROM app_data WHERE key = $1`, [S('fct_conschedule_templates')]);
  r = await callAt(8, H.data, 'PUT', { key: 'fct_conschedule_templates' }, { value: [{ id: 't1', name: 'Sod job' }] }, U.T_L3);
  const r2 = await callAt(8, H.data, 'PUT', { key: 'fct_conschedule_templates' }, { value: [{ id: 't1', name: 'Sod job' }, { id: 't2', name: 'Seed job' }] }, U.T_L3);
  assert('…saved whole twice from build 8 naming no version: the first made, the second 409 Conflict (create-only, G5)',
    r.statusCode === 200 && r2.statusCode === 409 && r2.body.error === 'Conflict' && (await blob('fct_conschedule_templates')).length === 1, `${show(r)} ${show(r2)}`);
  r = await put(U.T_L3, 'fct_conschedule_templates', [{ id: 't9' }]);
  assert('…and whole from a page of build 5: 409 Reload (G5)', r.statusCode === 409 && r.body.error === 'Reload'
    && (await blob('fct_conschedule_templates')).length === 1, show(r));
}

// ── T9: the wipe check, without a base it can take for leave ──────────────
async function testWipeNoBase() {
  console.log('\n[T9] a schedule\'s wipe check: no baseUpdatedAt passes it; a save naming no version meets Conflict, not Reload');
  const cs = 'fct_conschedule_wipe4';
  await seedKey(cs, { rows: [row('r1'), row('r2')] });
  const at = (await get(U.T_L3, cs)).body.updated_at;
  const before0 = await raw(cs);
  let r = await put(U.T_L3, cs, { rows: [row('r3')] }, { baseUpdatedAt: at });
  assert('a save on a matching baseUpdatedAt that empties both filled rows and adds one: 400 (regression: before, 200 and the rows were gone)',
    told400(r, SEND_BASE), show(r));
  assert('…the two rows stand', (await raw(cs)) === before0 && (await blob(cs)).rows.length === 2, await raw(cs));
  r = await put(U.T_L3, cs, { rows: [row('r3')] }, { baseUpdatedAt: at }, { force: '1' });
  assert('…the same with force: 400 all the same, the rows stand', told400(r, SEND_BASE) && (await raw(cs)) === before0, show(r));

  // A tab's first save of a job's schedule (it read none) after a colleague saved one.
  const cs2 = 'fct_conschedule_wipe5';
  const read = await get(U.T_L3, cs2, V1);
  assert('a schedule that is not there reads as none, with no version', read.statusCode === 200 && read.body.value === null && read.body.version == null, show(read));
  await other.query(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp())`,
    [S(cs2), JSON.stringify({ rows: [row('c1', 'Colleague 1'), row('c2', 'Colleague 2')] })]);
  const theirs = await raw(cs2);
  r = await put(U.T_L3, cs2, { rows: [row('mine', 'This tab\'s first row')] }, {}, V1);
  assert('its save (no version: a create) over the colleague\'s: Conflict in the schedule\'s words, never Reload (regression: before, refused as a wipe)',
    conflictOnly(r) && /construction schedule/.test(r.body.detail), show(r));
  assert('…nothing written: the colleague\'s rows stand', (await raw(cs2)) === theirs, await raw(cs2));
  r = await put(U.T_L3, cs2, { rows: [row('mine', 'This tab\'s first row')] }, {}, { versions: '1', force: '1' });
  assert('…with force too: Conflict, nothing written (force passes the wipe check, never the version)', conflictOnly(r) && (await raw(cs2)) === theirs, show(r));
  // Its re-apply: the colleague's rows plus its own, on their version.
  const fresh = await get(U.T_L3, cs2, V1);
  r = await put(U.T_L3, cs2, { rows: fresh.body.value.rows.concat([row('mine', 'This tab\'s first row')]) }, on(fresh.body.version), V1);
  assert('…its row put on the schedule read again, on its version: lands, all three rows', r.statusCode === 200 && (await blob(cs2)).rows.length === 3, show(r));
}

// ── T11: the build gate ───────────────────────────────────────────────────
async function testBuildGate() {
  console.log('\n[T11] builds 2, 3 and 4 (and none) save no job, schedule or bonus settings, at any level; build 5 does');
  const PR = require(path.join(ROOT, 'api/lib/page-rev.js'));
  const isReload = r => r.body && r.body.error === 'Reload' && r.body.detail === PR.RELOAD.detail;
  const cookieOf = r => r.headers['set-cookie'];
  const job = await seed('turf', { status: 'In Progress', notes: 'stored', bidItems: [line('a', 5)] });
  const cs = 'fct_conschedule_' + job.id;
  await seedKey(cs, { rows: [row('r1')] });
  const fin = 'fct_fin_settings';
  await seedKey(fin, { overhead: 1, target: 2, share: 3 });
  const levels = [['admin', U.T_ADMIN], ['level 3', U.T_L3], ['level 2', U.T_L2], ['level 1', U.T_L1]];
  const was = async () => [await raw(job.key), await raw(cs), await raw(fin)].join('|');
  for (const [build, rev] of [['build 2', '2'], ['build 3', '3'], ['build 4', '4'], ['a page naming no build', null]]) {
    for (const [who, user] of levels) {
      const before0 = await was();
      const v = await dbVersion(job.key), vcs = await dbVersion(cs), vfin = await dbVersion(fin);
      const page = (await get(user, job.key)).body.value;
      const cf = who === 'admin' || who === 'level 3' ? {} : { costFree: true };
      warned.length = 0;
      const jp = await callAt(rev, H.data, 'PUT', { key: job.key }, Object.assign({ value: Object.assign({}, page, { notes: build }), baseVersion: v }, cf), user);
      const pp = await callAt(rev, H.data, 'PATCH', { key: job.key }, { fields: { pinned: true }, baseVersion: v }, user);
      const lp = await callAt(rev, H.bid, 'PUT', { id: 'a', projectId: job.id, projectKey: job.key },
        Object.assign({ bidItem: Object.assign({}, page.bidItems[0], { quantity: 42 }), ts: 4242, baseVersion: v }, cf), user);
      const sp = await callAt(rev, H.data, 'PUT', { key: cs }, { value: { rows: [row('r1', build)] }, baseVersion: vcs }, user);
      const fp = await callAt(rev, H.data, 'PUT', { key: fin }, { value: { overhead: 9, target: 2, share: 3 }, baseVersion: vfin }, user);
      const at = `${build}, ${who}`;
      assert(`${at}: a job's save, partial update and bid line: 409 Reload${rev === null ? ' (the bid line 404 Reload: what such a page shows)' : ''}, no cookie`,
        jp.statusCode === 409 && isReload(jp) && pp.statusCode === 409 && isReload(pp) && lp.statusCode === (rev === null ? 404 : 409) && isReload(lp)
        && !cookieOf(jp) && !cookieOf(pp) && !cookieOf(lp), `${show(jp)} | ${show(pp)} | ${show(lp)}`);
      assert(`${at}: its schedule save: 401 with the Reload body and the sign-in note's cookie (regression: before, taken)`,
        sp.statusCode === 401 && isReload(sp) && cookieOf(sp) === PR.SIGNOUT_NOTE_COOKIE, `${show(sp)} ${cookieOf(sp)}`);
      const mayFin = who === 'admin' || who === 'level 3';
      assert(`${at}: the bonus settings: ${mayFin ? '409 Reload (regression: before, taken)' : '403, as below level 3 always (guard)'}, no cookie`,
        (mayFin ? fp.statusCode === 409 && isReload(fp) : fp.statusCode === 403) && !cookieOf(fp), show(fp));
      assert(`${at}:   nothing written, and each refusal logged [old-page]`, (await was()) === before0
        && warned.filter(w => /^\[old-page\] refused/.test(w)).length === (mayFin ? 5 : 4), `${warned.join(' / ')}`);
    }
  }
  for (const [who, user] of levels) {
    const cf = who === 'admin' || who === 'level 3' ? {} : { costFree: true };
    let v = await dbVersion(job.key);
    const page = (await get(user, job.key)).body.value;
    const jp = await callAt('5', H.data, 'PUT', { key: job.key, versions: '1' }, Object.assign({ value: Object.assign({}, page, { notes: 'build 5 ' + who }), baseVersion: v }, cf), user);
    v = await dbVersion(job.key);
    const pp = await callAt('5', H.data, 'PATCH', { key: job.key, versions: '1' }, { fields: { notes: 'build 5 patch ' + who }, baseVersion: v }, user);
    v = await dbVersion(job.key);
    const lp = await callAt('5', H.bid, 'PUT', { id: 'a', projectId: job.id, projectKey: job.key, versions: '1' },
      Object.assign({ bidItem: Object.assign({}, page.bidItems[0], { quantity: 50 }), ts: 4242, baseVersion: v }, cf), user);
    const sp = await callAt('5', H.data, 'PUT', { key: cs, versions: '1' }, { value: { rows: [row('r1', 'build 5 ' + who)] }, baseVersion: await dbVersion(cs) }, user);
    const fp = await callAt('5', H.data, 'PUT', { key: fin, versions: '1' }, { value: { overhead: 5, target: 2, share: 3 }, baseVersion: await dbVersion(fin) }, user);
    const mayFin = who === 'admin' || who === 'level 3';
    const mayLine = who !== 'level 1';
    assert(`build 5, ${who}: the job's save and partial update land`, jp.statusCode === 200 && pp.statusCode === 200
      && (await blob(job.key)).notes === 'build 5 patch ' + who, `${show(jp)} | ${show(pp)}`);
    assert(`build 5, ${who}: the bid line ${mayLine ? 'lands' : 'is 403, as level 1 edits no line (guard)'}`,
      mayLine ? lp.statusCode === 200 && (await lineOf(job.key, 'a')).quantity === 50 : lp.statusCode === 403, show(lp));
    // Level 1 edits no schedule (no Construction tab on any page), nor does
    // Turf's level 2 (no Construction tab on the Turf page): 403.
    const maySched = who !== 'level 1' && who !== 'level 2';
    assert(`build 5, ${who}: the schedule save ${maySched ? 'lands' : `is 403, as Turf ${who} edits no schedule (guard)`}, no cookie`,
      (maySched ? sp.statusCode === 200 && (await blob(cs)).rows[0].description === 'build 5 ' + who : sp.statusCode === 403)
      && !cookieOf(sp), `${show(sp)} ${cookieOf(sp)}`);
    assert(`build 5, ${who}: the bonus settings ${mayFin ? 'land' : '403, as always'}`, mayFin ? fp.statusCode === 200 : fp.statusCode === 403, show(fp));
    if (lp.statusCode === 200) await q(`UPDATE app_data SET value = jsonb_set(value, '{bidItems,0,quantity}', '10') WHERE key = $1`, [S(job.key)]);
  }

  // The job index from an old build: the stamp moves, the list is the stored one's.
  await seedKey(INDEX.turf, { ids: [job.id, 'jvother'], archived: ['jvold'], _ts: 1000 });
  for (const [build, rev] of [['build 2', '2'], ['build 3', '3'], ['build 4', '4']]) {
    const ts = 2000 + Number(rev);
    const r = await callAt(rev, H.data, 'PUT', { key: INDEX.turf }, { value: { ids: [job.id], archived: [], _ts: ts } }, U.T_L2);
    const idx = await blob(INDEX.turf);
    assert(`${build}: its save of the job index: { ok, listKept }, the stamp moved, the list as stored (guard)`,
      r.statusCode === 200 && r.body.listKept === true && idx._ts === ts && same(idx.ids, [job.id, 'jvother']) && same(idx.archived, ['jvold']),
      `${show(r)} ${JSON.stringify(idx)}`);
  }
  // An archived job, read by an old job page (the Referer names it).
  const arch = await seed('turf', { status: 'Complete', archived: true, archivedAt: '2026-12-01T00:00:00.000Z' });
  const ref = { referer: 'https://app.example/tracker.html' };
  for (const [build, rev, asArchived] of [['build 2', '2', false], ['build 3', '3', true], ['build 4', '4', true], ['build 5', '5', true]]) {
    const r = await callAt(rev, H.data, 'GET', { key: arch.key }, undefined, U.T_L3, ref);
    const b = await callAt(rev, H.data, 'GET', { key: '_batch', keys: arch.key }, undefined, U.T_L3, ref);
    const one = r.body && r.body.value;
    const many = b.body && b.body.values ? b.body.values[arch.key] : undefined;
    assert(`${build}: reads an archived job as ${asArchived ? 'archived' : 'deleted (null)'}, in the read and the batch read (guard: MIN_READ_REV)`,
      r.statusCode === 200 && (asArchived ? one && one.archived === true && many && many.archived === true : one === null && many === null),
      `${show(r)} | ${show(b)}`);
  }
}

// ── T15: every statement that writes a versioned key is stamped and versioned ──
// The SQL of each tagged template in a file (sql`...`), as written.
function sqlTemplates(src) {
  const out = [];
  let i = 0;
  for (;;) {
    const at = src.indexOf('sql`', i);
    if (at < 0) break;
    let j = at + 4, depth = 0, text = '';
    while (j < src.length) {
      const c = src[j];
      if (depth === 0 && c === '`') break;
      if (c === '$' && src[j + 1] === '{') { depth++; text += '${'; j += 2; continue; }
      if (depth > 0 && c === '}') { depth--; text += '}'; j++; continue; }
      if (depth > 0 && c === '{') { depth++; text += c; j++; continue; }
      text += c; j++;
    }
    out.push({ at: src.slice(0, at).split('\n').length, text });
    i = j + 1;
  }
  return out;
}
const isAppDataWrite = text => /\b(UPDATE\s+app_data|INSERT\s+INTO\s+app_data)\b/i.test(text);
const UNVERSIONED_MARK = '-- Not a versioned key';
function stampedAndVersioned(text) {
  const returnsVersion = new RegExp('RETURNING[\\s\\S]*' + JV.VERSION_SQL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(text);
  const stamped = text.includes(JV.STAMP_SQL);
  const created = /\bINSERT\s+INTO\s+app_data\b/i.test(text) && /VALUES\s*\([\s\S]*?clock_timestamp\(\)\s*\)\s*ON\s+CONFLICT/i.test(text)
    && /ON\s+CONFLICT\s*\(key\)\s+DO\s+NOTHING/i.test(text);
  const upserted = /ON\s+CONFLICT\s*\(key\)\s+DO\s+UPDATE/i.test(text);
  return !/\bNOW\(\)/i.test(text) && returnsVersion && (created || (stamped && (!/\bINSERT\b/i.test(text) || upserted)));
}
async function testStatic() {
  console.log('\n[T15] every statement that writes a job, schedule or bonus key is stamped and hands back its version');
  for (const file of ['api/data/[key].js', 'api/bid-items.js']) {
    const all = sqlTemplates(fs.readFileSync(path.join(ROOT, file), 'utf8')).filter(t => isAppDataWrite(t.text));
    const bad = all.filter(t => !t.text.includes(UNVERSIONED_MARK) && !stampedAndVersioned(t.text));
    const marked = all.filter(t => t.text.includes(UNVERSIONED_MARK));
    assert(`${file}: each of its ${all.length} writes of app_data is stamped (STAMP_SQL, or made at clock_timestamp() with ON CONFLICT DO NOTHING) and returns VERSION_SQL, or says it writes no versioned key (regression: before, the saves without a version wrote with NOW())`,
      all.length > 0 && !bad.length, bad.map(t => `line ${t.at}: ${t.text.replace(/\s+/g, ' ').slice(0, 200)}`).join(' || '));
    assert(`${file}:   none of the ${marked.length} marked "not a versioned key" carries the stamp (a mark on a versioned write would hide it)`,
      marked.every(t => !t.text.includes(JV.STAMP_SQL) && !/RETURNING[\s\S]*to_char\(updated_at/.test(t.text)), marked.map(t => t.at).join(','));
  }
  // The checker itself: it fails the statements a save without a version used to send.
  const old = [
    'INSERT INTO app_data (key, value, updated_at) VALUES (${scopedKey}, ${x}, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    'UPDATE app_data SET value = ${x}, updated_at = NOW() WHERE key = ${scopedKey} AND updated_at = ${t}',
    `UPDATE app_data SET value = \${x}, updated_at = ${JV.STAMP_SQL} WHERE key = \${scopedKey}`,
  ];
  assert('the check fails an upsert with NOW(), a compare-and-set with NOW(), and a stamped write that hands back no version (not vacuous)',
    old.every(t => !stampedAndVersioned(t)), old.filter(stampedAndVersioned).join(' || '));
  // And as run: every write of a versioned key this suite sent through the handlers.
  const versioned = allWrites.filter(w => w.values.some(x => typeof x === 'string' && x.startsWith(CO + ':') && JV.isVersionedKey(x.slice(CO.length + 1))
    && (new RegExp('key\\s*=\\s*\\$' + (w.values.indexOf(x) + 1) + '\\b').test(w.text) || /INSERT\s+INTO\s+app_data/i.test(w.text) && w.values.indexOf(x) === 0)));
  const loose = versioned.filter(w => !stampedAndVersioned(w.text));
  assert(`as run: the ${versioned.length} writes of a job, schedule or bonus key this suite's requests made were each stamped and versioned, none with NOW()`,
    versioned.length > 50 && !loose.length, loose.slice(0, 3).map(w => w.text.replace(/\s+/g, ' ').slice(0, 220)).join(' || '));
}

// ── Mathis's runCall hands its knobs to the handler ───────────────────────
async function testRunCall() {
  console.log('\n[runCall] a kind\'s knobs reach the handler as req.mathis, and a stored call carries none');
  const common = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/common.js'));
  const seen = [];
  const inv = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'));
  const was = inv.HANDLERS['data/[key]'];
  inv.HANDLERS['data/[key]'] = () => async (req, res) => { seen.push(Object.prototype.hasOwnProperty.call(req, 'mathis') ? req.mathis : 'none'); res.status(200).json({ ok: true }); };
  try {
    await common.runCall({ authorization: 'Bearer x' }, { handler: 'data/[key]', method: 'PATCH', query: { key: 'k' }, body: {} }, { mathis: { remove: ['a'] } });
    await common.runCall({ authorization: 'Bearer x' }, { handler: 'data/[key]', method: 'PATCH', query: { key: 'k' }, body: {}, mathis: { remove: ['b'] } });
  } finally { inv.HANDLERS['data/[key]'] = was; }
  assert('knobs built at run time reach the handler as req.mathis', same(seen[0], { remove: ['a'] }), JSON.stringify(seen));
  assert('a knob on the call itself (stored with the action) does not', seen[1] === 'none', JSON.stringify(seen));
}

(async () => {
  await other.connect();
  try {
    await setup();
    testMoneyCheck();
    await testToken();
    await testAtomic();
    await testBranches();
    await testPatch();
    await testBidLine();
    await testStamp();
    await testWipe();
    await testNoMoney();
    await testRestoreAndRename();
    await testBetween();
    await testArchive();
    await testRoundTrip();
    await testRenames();
    await testRefused();
    await testSales();
    await testCreateOnly();
    await testBaseRules();
    await testNoBase();
    await testWipeNoBase();
    await testBuildGate();
    await testStatic();
    await testRunCall();
  } catch (err) {
    failed++;
    console.error('  ✗ the suite stopped:', err && err.stack || err);
  } finally {
    before = null;
    try { await other.query('ROLLBACK'); } catch { /* none open */ }
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await other.end();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
