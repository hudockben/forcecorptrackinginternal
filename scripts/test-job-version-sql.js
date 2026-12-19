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
 * A save may now send `baseVersion`: the record's updated_at to the
 * microsecond, as fixed text, which a read hands out when it asks with
 * versions=1. It is written only over the record at that version, in the
 * write's own statement. Opt-in: no page or Mathis kind sends either yet, and
 * a request that sends neither runs as before (the existing suites pin that:
 * test-bid-items-endpoint, test-job-money-keep-sql, test-job-redaction-sql,
 * test-money-reads-refused-sql). Checked here, by the spec's numbers:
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
 *   T6  a partial update: stale, archived, missing, landed
 *   T7  a bid line: stale (a colleague's change to the line kept), a line
 *       deleted since (not put back), a new line, the index's stamp; below
 *       level 3, a save landing while the price check reads: Conflict
 *   T8  the stamp: past a stamp an hour ahead by one microsecond; never two
 *       writes on one version
 *   T9  a schedule's version is checked before its wipe check: a tab behind
 *       a colleague's template or added rows is told Conflict, not reload; a
 *       wipe on the current version is still refused, and lands with force
 *   T10 no money in any answer below level 3, the new answers included
 *   T13 the restore SQL and the rename pass move the version
 *   T14 a write between a page's read and its write: the page is told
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
 *       Conflict, then Refused; and without a version every answer is the
 *       one it was before versions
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
const { REFUSALS, SALES_KEPT_DETAIL } = require(path.join(ROOT, 'api/lib/job-money-keep.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const quiet = async fn => {
  const w = console.warn, e = console.error;
  console.warn = () => {}; console.error = () => {};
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

// What a caller below level 3 must not be sent: a price under any of its
// names, a weighing basis, a year's bid budget, a daily row's money, or any
// of the figures the record holds.
function moneyIn(body) {
  const text = JSON.stringify(body === undefined ? null : body);
  const found = [];
  for (const k of ['unit_cost', 'unitCost', 'bid_item_cost', 'bidItemCost', 'pctBasis', 'bid', 'rate', 'equip_unit_cost',
    'material_cost', 'total_cost', 'equip_total_override']) {
    if (text.includes(JSON.stringify(k) + ':')) found.push(k);
  }
  for (const m of MONEY) if (text.includes(m)) found.push(m);
  return found;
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
  assert('a save without a version is answered as before, exactly { ok: true } (guard)',
    r.statusCode === 200 && JSON.stringify(r.body) === JSON.stringify({ ok: true }), show(r));
  r = await put(U.T_L3, job.key, Object.assign({}, first, { notes: 'fifth' }), on('2026-12-19T17:04:44.113Z'));
  assert('a version that is not the fixed form (milliseconds only) is answered 400, nothing written',
    r.statusCode === 400 && (await blob(job.key)).notes === 'fourth', show(r));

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
    kept.notes === 'fourth' && !kept.bidItems && (await raw(cs)) === csBefore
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
  const mathisPatch = (key, fields) => quiet(() => invoke('data/[key]', {
    method: 'PATCH', query: { key }, body: { fields }, authorization: 'Bearer ' + U.T_L3.token, mathis: { note: 'a hand-made knob' } }));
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
  r = await patch(U.T_L2, job.key, { notes: 'a colleague\'s note' });
  assert('a page\'s partial update (no version) lands between', r.statusCode === 200, show(r));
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
  m = await mathisPatch(cs, { header: { pm: 'Bea' } });
  assert('Mathis\'s partial update of the schedule lands between', m.status === 200, JSON.stringify(m));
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
  assert('without a version, the archived record as it stands is still written, as before (guard: old pages\' rule)',
    r.statusCode === 200 && (await raw(job.key)) !== before0, show(r));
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
const contractIn = body => CONTRACT_FIGURES.filter(f => JSON.stringify(body === undefined ? null : body).includes(f));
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
    let r = await put(sales, job.key, Object.assign({}, own, { notes: 'sales, on its version' }), Object.assign(on(v0), { costFree: true }), V1);
    let v1 = await dbVersion(job.key);
    let after = await blob(job.key);
    assert(`${d} sales: its own copy saved on its current version: 200 { ok, version, weights }, nothing named kept`,
      r.statusCode === 200 && same(keysOf(r.body), ['ok', 'version', 'weights']) && r.body.version === v1 && v1 !== v0
      && !contractIn(r.body).length, show(r));
    assert(`${d} sales:   the contract, change orders, split by year, retention and invoices as stored; its note taken; the prices as stored; no mark stored`,
      hiddenAsStored(after, stored0) && after.notes === 'sales, on its version' && same(after.bidItems, stored0.bidItems)
      && !('contractHidden' in after), JSON.stringify(after));

    // Blank or 0 on its version (a page's copy of fresh, re-sent): kept as stored all the same.
    r = await put(sales, job.key, Object.assign({}, own, {
      'contract-amount': '', 'contract-value': '0', retention: '', invoices: [], invoiced: '0', 'contract-cos': [], 'contract-years': null, pinned: true,
    }), Object.assign(on(v1), { costFree: true }), V1);
    after = await blob(job.key);
    assert(`${d} sales: them blank or 0 on its version: 200, each as stored, its pin taken`,
      r.statusCode === 200 && r.body.version === await dbVersion(job.key) && hiddenAsStored(after, stored0) && after.pinned === true
      && !contractIn(r.body).length, `${show(r)} ${JSON.stringify(after)}`);

    // On an old version: Conflict, with no record and none of its money; nothing written.
    let before0 = await raw(job.key);
    r = await put(sales, job.key, Object.assign({}, own, { notes: 'sales, stale' }), Object.assign(on(v0), { costFree: true }), V1);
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
      const change = Object.assign({}, l2copy, { 'contract-amount': '300000.01', retention: '9', notes: 'moved down', dailyRows: [] });
      r = await put(U[down], job.key, change, Object.assign(on(v0), { costFree: true }), V1);
      v1 = await dbVersion(job.key);
      after = await blob(job.key);
      assert(`${d}: a level 2 tab moved down to sales, on its version, changes the contract and retention: 200 { ok, weights, kept, detail, version }`,
        r.statusCode === 200 && same(keysOf(r.body), ['detail', 'kept', 'ok', 'version', 'weights']) && r.body.version === v1, show(r));
      assert(`${d}:   kept names the two, with the line the pages show`, same(r.body.kept, ['contract-amount', 'retention'])
        && r.body.detail === SALES_KEPT_DETAIL, show(r));
      assert(`${d}:   both kept as stored, its note taken`, hiddenAsStored(after, was) && after.notes === 'moved down', JSON.stringify(after));
      // Without versions=1: kept, and no version.
      r = await put(U[down], job.key, Object.assign({}, change, { notes: 'moved down again' }), Object.assign(on(v1), { costFree: true }));
      assert(`${d}:   the same on its version without versions=1: 200 { ok, weights, kept, detail }, no version`,
        r.statusCode === 200 && same(keysOf(r.body), ['detail', 'kept', 'ok', 'weights']) && same(r.body.kept, ['contract-amount', 'retention'])
        && (await blob(job.key)).notes === 'moved down again', show(r));
      // On an old version: Conflict, nothing named, nothing written.
      before0 = await raw(job.key);
      r = await put(U[down], job.key, Object.assign({}, change, { notes: 'stale' }), Object.assign(on(v0), { costFree: true }), V1);
      assert(`${d}:   on an old version: Conflict alone (no kept, no record), nothing written`,
        conflictOnly(r) && (await raw(job.key)) === before0, show(r));
      // Without a version: as before versions, exactly.
      r = await put(U[down], job.key, Object.assign({}, change, { notes: 'no version' }), { costFree: true });
      assert(`${d}:   without a version: 200 { ok, weights, kept, detail }, as before (guard)`,
        r.statusCode === 200 && same(keysOf(r.body), ['detail', 'kept', 'ok', 'weights']) && r.body.detail === SALES_KEPT_DETAIL
        && hiddenAsStored(await blob(job.key), was) && (await blob(job.key)).notes === 'no version', show(r));
    } finally { await moveTo(U[down], PEOPLE[down]); }

    // A copy read by the sales level, saved on its version by a login that
    // may set the contract (a tab opened as sales, its login moved up): kept.
    job = await seed(d, CONTRACTED());
    const was3 = await blob(job.key);
    const sCopy = (await get(sales, job.key, V1)).body;
    r = await put(l3, job.key, Object.assign({}, sCopy.value, { notes: 'level 3, a sales copy' }), on(sCopy.version), V1);
    after = await blob(job.key);
    assert(`${d}: a sales copy saved on its version by level 3: 200 and its version, the contract and invoices as stored, no mark stored`,
      r.statusCode === 200 && r.body.version === await dbVersion(job.key) && hiddenAsStored(after, was3) && same(after.bidItems, was3.bidItems)
      && after.notes === 'level 3, a sales copy' && !('contractHidden' in after), `${show(r)} ${JSON.stringify(after)}`);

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
    assert(`${d} sales: its pin on the current version: 200 and its version (not vacuous)`,
      r.statusCode === 200 && r.body.version === await dbVersion(job.key) && (await blob(job.key)).pinned === true, show(r));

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

    // Without a version: as before versions, exactly.
    job = await seed(d, CONTRACTED());
    copy = (await get(sales, job.key)).body.value;
    r = await put(sales, job.key, Object.assign({}, copy, { notes: 'no version' }), { costFree: true });
    after = await blob(job.key);
    assert(`${d} sales: without a version: 200 { ok, weights } as before, the contract and invoices as stored (guard)`,
      r.statusCode === 200 && same(keysOf(r.body), ['ok', 'weights']) && hiddenAsStored(after, CONTRACTED()) && after.notes === 'no version', show(r));
  }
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
