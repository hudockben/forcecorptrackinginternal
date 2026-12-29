#!/usr/bin/env node
'use strict';
/**
 * A list changed one entry at a time, on the version it was read at, against
 * a real Postgres (api/lib/list-entries.js; the real api/data/[key].js,
 * api/supplier-contacts.js and the cron sweep, real sign-in tokens,
 * requireAuth reading each users row, the real normalized mirror).
 *
 * A division's lists, the CRM's records, the construction templates, the
 * Scale of Economy entries and units, and Lucius's fields and spots are each
 * one stored value the pages save whole: two people editing one list each
 * saved their own copy of all of it, and the later save took back what the
 * other had added, changed or removed. The server half of the fix: a POST
 * of one change per operation, applied to the list as stored, written only
 * over the version it read, with tombstones and a receipt in the same
 * statement. Opt-in: nothing calls it yet. Checked here:
 *
 *   T1  each operation on each shape (before: 405, there was no POST)
 *   T2  a save between the read and the write: read again and applied to
 *       the colleague's list; six of them: 503 Busy, nothing written, no
 *       receipt
 *   T3  expect: a field set only where it is as read; read and age; a
 *       request sent again answered from its receipt, its own read and the
 *       age now
 *   T4  duplicates: addressed by { key, nth, of }; a recount; the
 *       duplicate's tombstone named by a hash of it
 *   T5  tombstones: in the same statement as the list; lifted by an add and
 *       a restore; a change to a removed entry Deleted; to a renamed one
 *       followed, once; atomic; written again with the later time
 *   T6  a supplier's rename: the list, its contacts, Procurement rows and
 *       purchase orders in one request (before: two requests that could
 *       land apart); merge; po_error and a re-send that finishes; a change
 *       of case only; a change of spacing only; a CRM list's relabel
 *   T7  who may change what (LIST_LEVELS), and what below level 3 is sent
 *   T8  register machines; machines renamed from the register
 *   T9  the remove rule
 *   T10 an out-of-date page: 409 Reload, logged
 *   T11 the version and age on reads and on a whole save with a base, under
 *       a session time zone that is not UTC; without versions=1 as before
 *   T12 the contacts route answers as before
 *   T13 whole saves without a base: as before, every list key, every level
 *   T14 the normalized mirror follows
 *   T15 the readers of the lists read what the endpoint wrote
 *   T16 receipts: a replay after a colleague's change; two copies at once
 *       applied once; another user's; the sweep
 *   T17 a whole save with a base
 *   T18 skipped
 *   T19 entries stored as bare text
 *   T20 too large
 *   T21 a remove with expect
 *   T22 a miss with nothing moved: Refused at once
 *   T23 two renames of one supplier at once: its records end on the list's
 *       name; a rename sent again after a colleague added a supplier of the
 *       old name: theirs keeps its records; a unit set for a key not stored
 *       makes it; a rid used again for other operations: Refused; a
 *       connection lost once the write was sent: "may not have been
 *       saved"; __proto__ refused, and kept where stored; a random,
 *       growing wait after a miss
 *   N   the keys; readListBase; a PATCH with a base; an unknown key; a key
 *       that is no list; a stored value of the wrong shape; no-store; the
 *       other readers of record_tombstones read their own kinds only
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<a test db> node scripts/test-list-entries-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes two companies of its own.
 */

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const Module = require('module');
const { Pool, Client } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'list-entries-test-secret';
process.env.DATABASE_URL = URL;
process.env.CRON_SECRET = 'list-entries-cron';

const CO = 'LISTENTRY';
const CO2 = 'LISTENTRY2';
const S = (key, co = CO) => `${co}:${key}`;
// The handlers' connections run in a time zone that is not UTC: a version
// read or written must not depend on it.
const pool = new Pool({ connectionString: URL, max: 10, options: '-c TimeZone=America/New_York' });
// A colleague's write.
const other = new Client({ connectionString: URL });

// The driver the handlers get. `before` (when set) sees each statement
// first, and may stand in for it ({ rows } is then its answer).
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
// A module the change adds: missing on the code before it, so each check
// that needs it fails there rather than the whole run.
const opt = p => {
  try { return require(path.join(ROOT, p)); } catch (err) { if (err.code === 'MODULE_NOT_FOUND') return null; throw err; }
};

const jwt = require('jsonwebtoken');
const PR = require(path.join(ROOT, 'api/lib/page-rev.js'));
const JV = require(path.join(ROOT, 'api/lib/job-version.js'));
const H = require(path.join(ROOT, 'api/data/[key].js'));
const contactsRoute = require(path.join(ROOT, 'api/supplier-contacts.js'));
const sweepCron = require(path.join(ROOT, 'api/cron/mathis-actions-sweep.js'));
const { redactLists } = require(path.join(ROOT, 'api/lib/money-redact.js'));
const { readDivisionLists, listEquipmentRate } = require(path.join(ROOT, 'api/lib/division-lists.js'));
const { readEquipmentRoster } = require(path.join(ROOT, 'api/lib/equipment.js'));
const { readEmployeeRoster } = require(path.join(ROOT, 'api/lib/roster.js'));
const planning = require(path.join(ROOT, 'api/lib/mathis-data/planning.js'));
const LE = opt('api/lib/list-entries.js');
const SR = opt('api/lib/supplier-rename.js');
const hooks = LE ? LE.hooks : {};
const ENDPOINT_REV = 6;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const warned = [];
// Re-entrant: requests sent together each run inside it.
const CONSOLE = { warn: console.warn, error: console.error, log: console.log };
let quietDepth = 0;
const quiet = async fn => {
  if (quietDepth++ === 0) {
    console.warn = (...a) => { warned.push(a.map(String).join(' ')); }; console.error = () => {}; console.log = () => {};
  }
  try { return await fn(); } finally {
    if (--quietDepth === 0) Object.assign(console, CONSOLE);
  }
};
const canon = v => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const keysOf = o => Object.keys(o || {}).sort().join(',');

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
// A Mathis card's request is made in-process by the action layer, which
// marks it (api/lib/mathis-actions/invoke.js); only such a request may use a
// card's rid ("mathis.<id>"). `mathis` sends one so.
const MATHIS_CALL = Symbol.for('fct.mathis-call');
async function call(method, key, { user, body, query, rev, mathis } = {}) {
  const res = fakeRes();
  const headers = {};
  // A whole save or merge is sent as a current page sends it: build 8. G5
  // changed this from build 5 (MIN_PAGE_REV): from G5 a list is saved whole
  // only by a page of build 8 on (MIN_LIST_REV), so a whole save at build 5
  // is refused; the checks of what G5 refuses name their build (T13).
  const build = rev === undefined ? (method === 'POST' ? ENDPOINT_REV : (PR.MIN_LIST_REV || 8)) : rev;
  if (build !== null) headers['x-fct-page-rev'] = String(build);
  if (user) headers.authorization = 'Bearer ' + user.token;
  try {
    const req = { method, query: Object.assign({ key }, query || {}), body: body === undefined ? {} : body, headers };
    if (mathis) req[MATHIS_CALL] = true;
    await quiet(() => H(req, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}
let ridN = 0;
const newRid = () => `t${process.pid}.${++ridN}`;
const post = (user, key, ops, extra = {}, opts = {}) =>
  call('POST', key, { user, body: Object.assign({ rid: newRid(), ops }, extra), rev: opts.rev, query: opts.query });
const postBody = (user, key, body, opts = {}) => call('POST', key, { user, body, rev: opts.rev, mathis: opts.mathis });
const put = (user, key, body, opts = {}) => call('PUT', key, { user, body, rev: opts.rev, query: opts.query });
const patch = (user, key, body, opts = {}) => call('PATCH', key, { user, body, rev: opts.rev, query: opts.query });
const get = (user, key, query) => call('GET', key, { user, query });
const batch = (user, keys, query) => call('GET', '_batch', { user, query: Object.assign({ keys: keys.join(',') }, query || {}) });
const V1 = { versions: '1' };
const R0 = r => (r.body && Array.isArray(r.body.results) ? r.body.results[0] : undefined) || {};
const st = r => (r.body && Array.isArray(r.body.results) ? r.body.results.map(x => x.status).join(',') : `${r.statusCode}`);

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  T_ADMIN: { roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } },
  T_L3: { roles: { turf: 'level3' } }, T_L2: { roles: { turf: 'level2' } }, T_L1: { roles: { turf: 'level1' } },
  T_SALES: { roles: { turf: 'sales' } }, T_SALES2: { roles: { turf: 'sales' } },
  P_SALES: { roles: { paving: 'sales' } }, P_L2: { roles: { paving: 'level2' } }, P_L3: { roles: { paving: 'level3' } },
  K_L2: { roles: { kiewit: 'level2' } }, K_L3: { roles: { kiewit: 'level3' } }, K_ADMIN: { roles: { kiewit: 'admin' } },
  K_SALES: { roles: { kiewit: 'sales' } },
  M_L2: { roles: { mansio: 'level2' } }, M_SALES: { roles: { mansio: 'sales' } },
  // The account's role is admin, and it holds no role in Turf.
  ROLE_ADMIN: { roles: { paving: 'level1' }, role: 'admin' },
  PLAT: { roles: {}, platform: true },
  T_ADMIN2: { roles: { turf: 'admin' }, co: CO2 },
};
const U = {};
async function setup() {
  await teardown();
  for (const co of [CO, CO2]) {
    await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'List Entries Test', $2)`, [co, ['turf', 'paving', 'kiewit', 'mansio']]);
  }
  for (const [name, p] of Object.entries(PEOPLE)) {
    const co = p.co || CO;
    const legacy = p.role || (p.roles.turf && p.roles.turf !== 'sales' ? p.roles.turf : 'level1');
    const username = ('le_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, co, legacy, Boolean(p.platform), JSON.stringify(p.roles)]);
    const token = jwt.sign({ userId: row.id, username, companyCode: co, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, token, username };
  }
}
async function teardown() {
  for (const co of [CO, CO2]) {
    for (const t of ['supplier_contacts', 'procurement_items', 'purchase_orders', 'daily_tracking', 'employees', 'equipment_list',
      'equipment_aliases', 'scale_manual_entries', 'record_tombstones', 'mathis_action_items', 'mathis_actions']) {
      try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [co]); } catch { /* not in this schema */ }
    }
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [co + ':%']);
    await q(`DELETE FROM users WHERE company_code = $1`, [co]);
    await q(`DELETE FROM companies WHERE code = $1`, [co]);
  }
}

// ── Records ──────────────────────────────────────────────────────────────
const seedKey = (key, value, { ago = '1 minute', co = CO } = {}) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - $3::interval)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key, co), JSON.stringify(value), ago]);
const dropKey = key => q(`DELETE FROM app_data WHERE key = $1`, [S(key)]);
const blob = async key => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].value : undefined; };
const raw = async key => { const r = await q(`SELECT value::text AS v FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].v : undefined; };
const VERSION_TEXT = `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const dbVersion = async key => { const r = await q(`SELECT ${VERSION_TEXT} AS v FROM app_data WHERE key = $1`, [S(key)]); return r.length ? r[0].v : null; };
// The stored stamp in microseconds since the epoch, read with no text in between.
const dbMicros = async key => {
  const r = await q(`SELECT (EXTRACT(EPOCH FROM updated_at) * 1000000)::bigint AS us FROM app_data WHERE key = $1`, [S(key)]);
  return r.length ? BigInt(r[0].us) : null;
};
const micros = v => (typeof v === 'string' && JV.isVersion(v) ? BigInt(Date.parse(v.slice(0, 19) + 'Z')) * 1000n + BigInt(v.slice(20, 26)) : null);
const tombOf = async (scope, id) => (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'list_entry' AND scope = $2 AND record_id = $3`,
  [CO, scope, id]))[0];
const receiptOf = async rid => (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'list_req' AND record_id = $2`, [CO, rid]))[0];
const writes = () => statements.filter(s => /WITH w AS \(\s*(UPDATE app_data|INSERT INTO app_data)/.test(s.text)).length;
const LISTS = extra => Object.assign({ field_types: [], job_classes: [], infill_types: [], employees: [], equipment: [], suppliers: [], cost_codes: [] }, extra || {});
const hex32 = () => crypto.randomBytes(16).toString('hex');

// ── T1 ───────────────────────────────────────────────────────────────────
async function testEachOp() {
  console.log('\n[T1] each operation on each shape');
  await seedKey('fct_lists', LISTS({ field_types: ['Natural', 'Synthetic'] }));
  let r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'field_types', entry: 'Hybrid' }]);
  assert('a list of text: an entry added at the end (before: 405, there was no POST)', r.statusCode === 200 && r.body.ok === true
    && R0(r).status === 'ok' && R0(r).entry === 'Hybrid' && same((await blob('fct_lists')).field_types, ['Natural', 'Synthetic', 'Hybrid']), show(r));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'field_types', entry: 'Clay', after: null },
    { op: 'add', list: 'field_types', entry: 'Dirt', after: 'NATURAL' }]);
  assert('…first (after: null), and after an entry named in any case', st(r) === 'ok,ok'
    && same((await blob('fct_lists')).field_types, ['Clay', 'Natural', 'Dirt', 'Synthetic', 'Hybrid']), show(r));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'rename', list: 'field_types', match: 'hybrid', to: ' Hybrid Turf ' }]);
  const moved = await tombOf('fct_lists/field_types', 'hybrid');
  assert('…renamed in place, a moved tombstone to the new name', st(r) === 'ok' && R0(r).entry === 'Hybrid Turf'
    && (await blob('fct_lists')).field_types[4] === 'Hybrid Turf' && moved && moved.reason === 'moved' && moved.moved_to === 'hybrid turf'
    && moved.snapshot === 'Hybrid' && moved.division === 'turf' && moved.deleted_by === U.T_ADMIN.username && moved.via === 'page', show(r) + JSON.stringify(moved));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'remove', list: 'field_types', match: 'dirt' }]);
  const gone = await tombOf('fct_lists/field_types', 'dirt');
  assert('…removed, a deleted tombstone holding it as stored and the entry before it', st(r) === 'ok' && R0(r).entry === undefined
    && same((await blob('fct_lists')).field_types, ['Clay', 'Natural', 'Synthetic', 'Hybrid Turf'])
    && gone && gone.reason === 'deleted' && gone.snapshot === 'Dirt' && gone.parent_id === 'natural', show(r) + JSON.stringify(gone));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'restore', list: 'field_types', recordId: 'dirt' }]);
  assert('…restored where it was, its tombstone lifted', st(r) === 'ok' && R0(r).entry === 'Dirt'
    && same((await blob('fct_lists')).field_types, ['Clay', 'Natural', 'Dirt', 'Synthetic', 'Hybrid Turf'])
    && !(await tombOf('fct_lists/field_types', 'dirt')), show(r));

  await seedKey('fct_lists', LISTS({ employees: [{ name: 'Bob Smith', job_class: 'Laborer', prevailing_rate: 30, non_prevailing_rate: 20 }] }));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'employees', entry: { name: 'Al Jones', job_class: 'Operator', prevailing_rate: 40 } }]);
  assert('employees: a man added', st(r) === 'ok' && same(R0(r).entry, { name: 'Al Jones', job_class: 'Operator', prevailing_rate: 40 }), show(r));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'set', list: 'employees', match: 'al jones', fields: { prevailing_rate: '45.5' }, expect: { prevailing_rate: 40 } }]);
  assert('…a rate set (as a number) where it is as read', st(r) === 'ok' && (await blob('fct_lists')).employees[1].prevailing_rate === 45.5, show(r));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'rename', list: 'employees', match: 'Al Jones', to: 'Albert Jones' },
    { op: 'remove', list: 'employees', match: 'albert jones' }]);
  assert('…renamed, then removed in the same request', st(r) === 'ok,ok' && (await blob('fct_lists')).employees.length === 1
    && ((await tombOf('fct_lists/employees', 'al jones')) || {}).moved_to === 'albert jones' && ((await tombOf('fct_lists/employees', 'albert jones')) || {}).reason === 'deleted', show(r));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'restore', list: 'employees', recordId: 'albert jones' }]);
  assert('…restored with his rate', st(r) === 'ok' && same((await blob('fct_lists')).employees[1],
    { name: 'Albert Jones', job_class: 'Operator', prevailing_rate: 45.5 }), show(r));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'equipment', entry: { name: 'Skid Steer', unit_cost: 55 } },
    { op: 'set', list: 'equipment', match: 'skid steer', fields: { unit_cost: '60' }, expect: { unit_cost: 55 } }]);
  assert('equipment: a machine added and its rate set', st(r) === 'ok,ok' && same((await blob('fct_lists')).equipment, [{ name: 'Skid Steer', unit_cost: 60 }]), show(r));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'suppliers', entry: { name: 'Gamma', state: 'pa', phone: '555' } },
    { op: 'set', list: 'suppliers', match: 'GAMMA', fields: { state: 'nj', website: 'g.example' }, expect: { state: 'PA', website: '' } }]);
  assert('suppliers: added (state upper-cased) and set', st(r) === 'ok,ok'
    && same((await blob('fct_lists')).suppliers, [{ name: 'Gamma', state: 'NJ', phone: '555', website: 'g.example' }]), show(r));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'cost_codes', entry: { value: ' 02-200 ', description: 'Base' } },
    { op: 'set', list: 'cost_codes', match: '02-200', fields: { description: 'Base stone' }, expect: { description: 'Base' } },
    { op: 'rename', list: 'cost_codes', match: '02-200', to: '02-210' }]);
  assert('cost codes: added by value trimmed, described, renamed', st(r) === 'ok,ok,ok'
    && same((await blob('fct_lists')).cost_codes, [{ value: '02-210', description: 'Base stone' }]), show(r));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'remove', list: 'cost_codes', match: '02-210' }]);
  assert('…removed', st(r) === 'ok' && (await blob('fct_lists')).cost_codes.length === 0, show(r));

  await dropKey('fct_crm_people');
  r = await post(U.T_SALES, 'fct_crm_people', [{ op: 'add', list: '', entry: { id: 'p1', name: 'Pat', company: 'North High' } }]);
  assert('CRM people: a person added where there is no list yet (made; read and age null)', st(r) === 'ok' && r.body.read === null
    && r.body.age === null && r.body.version === await dbVersion('fct_crm_people') && same(await blob('fct_crm_people'), [{ id: 'p1', name: 'Pat', company: 'North High' }]), show(r));
  r = await post(U.T_SALES, 'fct_crm_people', [{ op: 'set', list: '', match: 'p1', fields: { title: 'AD' }, expect: { title: '' } },
    { op: 'add', list: '', entry: { id: 'p2', name: 'Quinn' } }, { op: 'remove', list: '', match: 'p2' }]);
  assert('…a field set, a person added and removed', st(r) === 'ok,ok,ok' && same(await blob('fct_crm_people'), [{ id: 'p1', name: 'Pat', company: 'North High', title: 'AD' }]), show(r));
  r = await post(U.T_SALES, 'fct_crm_people', [{ op: 'restore', list: '', recordId: 'p2' }]);
  assert('…and restored', st(r) === 'ok' && (await blob('fct_crm_people')).length === 2, show(r));
  r = await post(U.T_SALES, 'fct_crm_touches', [{ op: 'add', list: '', entry: { id: 't1', person_id: 'p1', note: 'Called' } }]);
  const r2 = await post(U.T_SALES, 'fct_crm_touches', [{ op: 'set', list: '', match: 't1', fields: { note: 'x' }, expect: { note: 'Called' } }]);
  const r3 = await post(U.T_SALES, 'fct_crm_status_log', [{ op: 'remove', list: '', match: 'x' }]);
  assert('CRM touches and the status log take additions only (400 otherwise)', st(r) === 'ok' && r2.statusCode === 400 && r3.statusCode === 400, show(r2) + show(r3));
  // Build 7 (PR 5 G3): the server trims the two logs as it writes, by the
  // pages' own rule (touches 730 days and 5,000; the status log 400 days and
  // 3,000), so a log a page only adds to never grows without end. Not a
  // remove anybody made: nothing is tombstoned.
  {
    const ago = d => new Date(Date.now() - d * 86400000).toISOString();
    await seedKey('fct_crm_touches', [{ id: 'old1', at: ago(800), note: 'two years back' }, { id: 'mid1', at: ago(30), note: 'last month' }]);
    await seedKey('fct_crm_status_log', [{ id: 'old2', at: ago(420) }, { id: 'mid2', at: ago(390) }]);
    r = await post(U.T_SALES, 'fct_crm_touches', [{ op: 'add', list: '', entry: { id: 'new1', at: ago(0), note: 'Called' } }]);
    const rl = await post(U.T_SALES, 'fct_crm_status_log', [{ op: 'add', list: '', entry: { id: 'new2', at: ago(0) } }]);
    assert('a touch and a status move added: entries past 730 and 400 days go as the server writes, the rest stay, nothing tombstoned',
      st(r) === 'ok' && st(rl) === 'ok'
      && (await blob('fct_crm_touches')).map(x => x.id).join() === 'mid1,new1' && (await blob('fct_crm_status_log')).map(x => x.id).join() === 'mid2,new2'
      && (await q(`SELECT 1 FROM record_tombstones WHERE company_code = $1 AND kind = 'list_entry' AND record_id IN ('old1', 'old2')`, [CO])).length === 0,
      show(r) + show(rl));
  }

  await seedKey('fct_soe_units', { 'Sod||A': 'SY' });
  r = await post(U.T_L3, 'fct_soe_units', [{ op: 'add', list: '', entry: { key: 'Sod||B', value: 'SF' } },
    { op: 'set', list: '', match: 'Sod||A', value: 'TON', expect: 'SY' }]);
  assert('units: a setting added and one set', st(r) === 'ok,ok' && same(await blob('fct_soe_units'), { 'Sod||A': 'TON', 'Sod||B': 'SF' }), show(r));
  r = await post(U.T_L3, 'fct_soe_units', [{ op: 'remove', list: '', match: 'Sod||B' }]);
  assert('…and one removed, tombstoned by its key', st(r) === 'ok' && same(await blob('fct_soe_units'), { 'Sod||A': 'TON' })
    && ((await tombOf('fct_soe_units/', 'Sod||B')) || {}).snapshot === 'SF', show(r));

  r = await post(U.T_SALES, 'fct_lucius_locations', [{ op: 'add', list: '', entry: { name: 'Shop', lat: 40.1, lng: -75.2, radiusMiles: 1 } },
    { op: 'set', list: '', match: 'SHOP', fields: { radiusMiles: 2 }, expect: { radiusMiles: 1 } },
    { op: 'rename', list: '', match: 'shop', to: 'Main Shop' }]);
  assert('Lucius spots: added, set, renamed', st(r) === 'ok,ok,ok'
    && same(await blob('fct_lucius_locations'), [{ name: 'Main Shop', lat: 40.1, lng: -75.2, radiusMiles: 2 }]), show(r));
  r = await post(U.T_SALES, 'fct_lucius_fields', [{ op: 'add', list: '', entry: { id: 'f1', name: 'Stadium' } },
    { op: 'set', list: '', match: 'f1', fields: { surface: 'turf' }, expect: {} }]);
  assert('Lucius fields: added and set', st(r) === 'ok,ok' && same(await blob('fct_lucius_fields'), [{ id: 'f1', name: 'Stadium', surface: 'turf' }]), show(r));
  r = await post(U.T_SALES, 'fct_conschedule_templates', [{ op: 'add', list: '', entry: { id: 'tp1', name: 'Std', rows: [{ t: 'Base' }] } },
    { op: 'set', list: '', match: 'tp1', fields: { name: 'Standard' }, expect: { name: 'Std' } }]);
  assert('templates: added and set', st(r) === 'ok,ok' && same(await blob('fct_conschedule_templates'), [{ id: 'tp1', name: 'Standard', rows: [{ t: 'Base' }] }]), show(r));
  r = await post(U.T_L3, 'fct_scale_manual', [{ op: 'add', list: '', entry: { id: 'sm1', label: 'Sod', run_qty: 100 } },
    { op: 'set', list: '', match: 'sm1', fields: { run_qty: 120 }, expect: { run_qty: 100 } }]);
  assert('scale entries: added and set', st(r) === 'ok,ok' && same(await blob('fct_scale_manual'), [{ id: 'sm1', label: 'Sod', run_qty: 120 }]), show(r));

  // The CRM's pick lists, filled the first time: by a login the CRM is sent
  // to (sales here). A login that is not sent them (level 1 and 2) seeds
  // nothing: answered ok, nothing written.
  await seedKey('fct_lists', LISTS({ crm_sources: [] }));
  const ver0 = await dbVersion('fct_lists');
  r = await post(U.T_L1, 'fct_lists', [{ op: 'seed', lists: { crm_sources: ['Injected'] } }]);
  assert('seed by level 1 (not sent the CRM\'s lists): answered ok, nothing written, no marker', st(r) === 'ok'
    && await dbVersion('fct_lists') === ver0 && same((await blob('fct_lists')).crm_sources, []) && !(await blob('fct_lists'))._crm_lists_seeded, show(r));
  r = await post(U.T_SALES, 'fct_lists', [{ op: 'seed', lists: { crm_sources: ['Web', 'Referral'], crm_loss_reasons: ['Price'] } }]);
  let v = await blob('fct_lists');
  assert('seed: each named list that is missing or empty filled, the others made empty, the marker set', st(r) === 'ok'
    && same(v.crm_sources, ['Web', 'Referral']) && same(v.crm_loss_reasons, ['Price']) && same(v.crm_org_types, []) && same(v.crm_lead_contacts, [])
    && v._crm_lists_seeded === true, JSON.stringify(v));
  const ver = await dbVersion('fct_lists');
  r = await post(U.T_SALES, 'fct_lists', [{ op: 'seed', lists: { crm_sources: ['Other'] } }]);
  assert('…once: seeded again, nothing changes and nothing is written', st(r) === 'ok' && await dbVersion('fct_lists') === ver
    && same((await blob('fct_lists')).crm_sources, ['Web', 'Referral']), show(r));
  await q(`UPDATE app_data SET value = value - 'crm_org_types' WHERE key = $1`, [S('fct_lists')]);
  r = await post(U.T_SALES, 'fct_lists', [{ op: 'seed', lists: { crm_org_types: ['School'] } }]);
  assert('…after the marker, a missing list is made empty, never filled', st(r) === 'ok' && same((await blob('fct_lists')).crm_org_types, []), show(r));
  r = await post(U.T_ADMIN, 'fct_paving_lists', [{ op: 'seed', lists: { crm_sources: ['Web'] } }]);
  assert('…Turf only (Paving: 400 Unknown list)', r.statusCode === 400 && r.body.error === 'Unknown list', show(r));
}

// ── T2 ───────────────────────────────────────────────────────────────────
async function testMiss() {
  console.log('\n[T2] a save between the read and the write');
  await seedKey('fct_paving_lists', LISTS({ field_types: ['A', 'B'] }));
  const bump = name => other.query(`UPDATE app_data SET value = jsonb_set(value, '{field_types}', (value->'field_types') || to_jsonb($2::text)),
    updated_at = clock_timestamp() WHERE key = $1`, [S('fct_paving_lists'), name]);
  hooks._beforeWrite = async ({ attempt }) => { if (attempt === 0) await bump('Colleague'); };
  let w0 = writes();
  let r = await post(U.T_ADMIN, 'fct_paving_lists', [{ op: 'add', list: 'field_types', entry: 'Mine' }]);
  assert('read again and applied to the colleague\'s list: both kept', st(r) === 'ok' && writes() - w0 === 2
    && same((await blob('fct_paving_lists')).field_types, ['A', 'B', 'Colleague', 'Mine']), show(r));
  let n = 0;
  hooks._beforeWrite = async () => { n++; await bump('C' + n); };
  const rid = newRid();
  w0 = writes();
  r = await postBody(U.T_ADMIN, 'fct_paving_lists', { rid, ops: [{ op: 'add', list: 'field_types', entry: 'Mine2' }] });
  hooks._beforeWrite = null;
  const fts = (await blob('fct_paving_lists')).field_types;
  assert('six in a row: 503 Busy after six attempts, nothing of it written, no receipt', r.statusCode === 503 && r.body.error === 'Busy'
    && r.body.detail === 'Others were saving this list at the same moment. Your change is kept on this page and will be tried again.'
    && writes() - w0 === 6 && !fts.includes('Mine2') && fts.length === 10 && !(await receiptOf(rid)), show(r));
}

// ── T3 ───────────────────────────────────────────────────────────────────
async function testExpectAge() {
  console.log('\n[T3] expect, read and age, a replay');
  await seedKey('fct_paving_crm_people', [{ id: 'p1', name: 'Pat', title: 'Coach' }], { ago: '4 seconds' });
  const v0 = await dbVersion('fct_paving_crm_people');
  let r = await post(U.P_SALES, 'fct_paving_crm_people', [{ op: 'set', list: '', match: 'p1', fields: { title: 'AD' }, expect: { title: 'Coach' } }]);
  assert('set where it is as read; read is the version read, version the one written, age 4000-5000 ms',
    st(r) === 'ok' && r.body.read === v0 && r.body.version === await dbVersion('fct_paving_crm_people') && r.body.version !== v0
    && r.body.age >= 4000 && r.body.age < 5000, show(r));
  const v1 = await dbVersion('fct_paving_crm_people');
  r = await post(U.P_SALES, 'fct_paving_crm_people', [{ op: 'set', list: '', match: 'p1', fields: { title: 'Principal' }, expect: { title: 'Coach' } }]);
  assert('a field changed since it was read: Conflict with the entry as stored, nothing written', st(r) === 'Conflict'
    && same(R0(r).entry, { id: 'p1', name: 'Pat', title: 'AD' }) && await dbVersion('fct_paving_crm_people') === v1, show(r));
  r = await post(U.P_SALES, 'fct_paving_crm_people', [{ op: 'set', list: '', match: 'p1', fields: { title: 'AD' }, expect: { title: 'Coach' } }]);
  assert('…already as sent: ok, and nothing written (version is the one read)', st(r) === 'ok' && r.body.version === v1 && r.body.read === v1
    && await dbVersion('fct_paving_crm_people') === v1, show(r));
  await q(`UPDATE app_data SET updated_at = clock_timestamp() + interval '1 hour' WHERE key = $1`, [S('fct_paving_crm_people')]);
  r = await post(U.P_SALES, 'fct_paving_crm_people', [{ op: 'set', list: '', match: 'p1', fields: { title: 'AD2' }, expect: { title: 'AD' } }]);
  assert('a list stamped an hour ahead: age negative, and the write lands past it', st(r) === 'ok' && r.body.age < 0
    && micros(r.body.version) > micros(r.body.read), show(r));
  const rid = newRid();
  r = await postBody(U.P_SALES, 'fct_paving_crm_people', { rid, ops: [{ op: 'add', list: '', entry: { id: 'p9', name: 'Nia' } }] });
  const first = r.body;
  await q(`UPDATE app_data SET updated_at = clock_timestamp() - interval '60 seconds' WHERE key = $1`, [S('fct_paving_crm_people')]);
  const w0 = writes();
  r = await postBody(U.P_SALES, 'fct_paving_crm_people', { rid, ops: [{ op: 'add', list: '', entry: { id: 'p9', name: 'Nia' } }] });
  assert('sent again: answered from its receipt (replayed), its own read, the version and age now, nothing applied again',
    r.statusCode === 200 && r.body.replayed === true && r.body.read === first.read && r.body.version === await dbVersion('fct_paving_crm_people')
    && r.body.age >= 60000 && r.body.age < 61000 && st(r) === 'ok' && same(R0(r).entry, { id: 'p9', name: 'Nia' }) && writes() === w0
    && (await blob('fct_paving_crm_people')).length === 2, show(r));
}

// ── T4 ───────────────────────────────────────────────────────────────────
async function testDuplicates() {
  console.log('\n[T4] duplicates');
  await seedKey('fct_kiewit_lists', LISTS({ field_types: ['Sod', 'sod', 'Turf'], employees: [{ name: 'Bob', prevailing_rate: 1 }, { name: 'bob', prevailing_rate: 2 }] }));
  const v0 = await dbVersion('fct_kiewit_lists');
  let r = await post(U.K_L3, 'fct_kiewit_lists', [{ op: 'remove', list: 'field_types', match: 'sod' }]);
  assert('an entry named by its key where two have it: Recount, with the count and both, nothing changed', st(r) === 'Recount'
    && R0(r).count === 2 && same(R0(r).duplicates, ['Sod', 'sod']) && await dbVersion('fct_kiewit_lists') === v0, show(r));
  r = await post(U.K_L3, 'fct_kiewit_lists', [{ op: 'remove', list: 'field_types', match: { key: 'sod', nth: 1, of: 3 } }]);
  assert('…addressed as one of three where two are stored: Recount', st(r) === 'Recount' && R0(r).count === 2, show(r));
  r = await post(U.K_L3, 'fct_kiewit_lists', [{ op: 'remove', list: 'field_types', match: { key: 'SOD', nth: 2, of: 2 } }]);
  const hash = crypto.createHash('sha1').update('"sod"').digest('hex').slice(0, 12);
  const t = await tombOf('fct_kiewit_lists/field_types', 'sod#' + hash);
  assert('…the second of two removed; its tombstone is the key and a hash of the entry', st(r) === 'ok'
    && same((await blob('fct_kiewit_lists')).field_types, ['Sod', 'Turf']) && t && t.snapshot === 'sod' && t.division === 'kiewit', show(r));
  r = await post(U.K_L3, 'fct_kiewit_lists', [{ op: 'set', list: 'employees', match: { key: 'bob', nth: 2, of: 2 }, fields: { prevailing_rate: 3 }, expect: { prevailing_rate: 2 } }]);
  assert('…a field set on the second of two, the first as it was', st(r) === 'ok' && same(R0(r).entry, { name: 'bob', prevailing_rate: 3 })
    && same((await blob('fct_kiewit_lists')).employees, [{ name: 'Bob', prevailing_rate: 1 }, { name: 'bob', prevailing_rate: 3 }]), show(r));
}

// ── T5 ───────────────────────────────────────────────────────────────────
async function testTombstones() {
  console.log('\n[T5] tombstones');
  await seedKey('fct_mansio_lists', LISTS({ employees: [{ name: 'Ann' }, { name: 'Ben' }, { name: 'Cal' }] }));
  const scope = 'fct_mansio_lists/employees';
  hooks._breakTombstone = true;
  const v0 = await dbVersion('fct_mansio_lists');
  const rid = newRid();
  let r = await postBody(U.T_ADMIN, 'fct_mansio_lists', { rid, ops: [{ op: 'remove', list: 'employees', match: 'ann' }] });
  hooks._breakTombstone = false;
  assert('a tombstone that cannot be written: nothing written (one statement), no receipt', r.statusCode === 503
    && await dbVersion('fct_mansio_lists') === v0 && (await blob('fct_mansio_lists')).employees.length === 3 && !(await tombOf(scope, 'ann')) && !(await receiptOf(rid)), show(r));
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'remove', list: 'employees', match: 'ann' }]);
  assert('removed: a tombstone', st(r) === 'ok' && ((await tombOf(scope, 'ann')) || {}).reason === 'deleted', show(r));
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'set', list: 'employees', match: 'Ann', fields: { job_class: 'X' }, expect: { job_class: '' } }]);
  const r2 = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'remove', list: 'employees', match: 'ann' }]);
  assert('a change to a removed entry: Deleted; its remove again: alreadyGone', st(r) === 'Deleted' && st(r2) === 'alreadyGone', show(r) + show(r2));
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'add', list: 'employees', entry: { name: 'Ann' }, after: null }]);
  assert('an add lifts the tombstone', st(r) === 'ok' && !(await tombOf(scope, 'ann')), show(r));
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'rename', list: 'employees', match: 'ben', to: 'Benjamin' }]);
  assert('a rename: a moved tombstone', st(r) === 'ok' && ((await tombOf(scope, 'ben')) || {}).moved_to === 'benjamin', show(r));
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'set', list: 'employees', match: 'ben', fields: { job_class: 'Foreman' }, expect: { job_class: '' } }]);
  assert('a change to the old name follows it (followed)', st(r) === 'ok' && R0(r).followed === 'benjamin'
    && same(R0(r).entry, { name: 'Benjamin', job_class: 'Foreman' }), show(r));
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'remove', list: 'employees', match: 'ben' }]);
  assert('a remove of the old name: Conflict, followed, nothing removed', st(r) === 'Conflict' && R0(r).followed === 'benjamin'
    && (await blob('fct_mansio_lists')).employees.length === 3, show(r));
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'rename', list: 'employees', match: 'ben', to: 'Benny' }]);
  const r3 = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'rename', list: 'employees', match: 'ben', to: 'BENJAMIN' }]);
  assert('a rename of the old name to another: Conflict; to the name it has: ok', st(r) === 'Conflict' && st(r3) === 'ok' && R0(r3).followed === 'benjamin', show(r) + show(r3));
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'set', list: 'employees', match: 'ben', fields: { job_class: 'Lead' }, expect: { job_class: 'Foreman' } }], { atomic: true });
  assert('atomic: a change that would follow is a Conflict, 409, nothing written', r.statusCode === 409 && r.body.error === 'Conflict'
    && r.body.results[0].status === 'Conflict' && r.body.results[0].followed === 'benjamin' && (await blob('fct_mansio_lists')).employees[1].job_class === 'Foreman', show(r));
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'remove', list: 'employees', match: 'cal' }]);
  const t1 = ((await tombOf(scope, 'cal')) || {}).deleted_at;
  await q(`UPDATE app_data SET value = jsonb_set(value, '{employees}', (value->'employees') || '[{"name":"Cal"}]'::jsonb) WHERE key = $1`, [S('fct_mansio_lists')]);
  await sleep(20);
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'remove', list: 'employees', match: 'cal' }]);
  const t2 = ((await tombOf(scope, 'cal')) || {}).deleted_at;
  assert('a tombstone written again carries the later time', st(r) === 'ok' && t2 > t1, `${t1} ${t2}`);
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'remove', list: 'employees', match: 'ann' }]);
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'restore', list: 'employees', recordId: 'ann' }]);
  assert('a restore lifts the tombstone, and puts the entry back first where it was first', st(r) === 'ok' && !(await tombOf(scope, 'ann'))
    && (await blob('fct_mansio_lists')).employees[0].name === 'Ann', show(r));
  const card = hex32();
  r = await postBody(U.T_ADMIN, 'fct_mansio_lists', { rid: `mathis.${card}`, ops: [{ op: 'remove', list: 'employees', match: 'ann' }] }, { mathis: true });
  assert('a Mathis card\'s request: its tombstone and receipt say via mathis', st(r) === 'ok' && ((await tombOf(scope, 'ann')) || {}).via === 'mathis'
    && ((await receiptOf(`mathis.${card}`)) || {}).via === 'mathis', show(r));
}

// ── T6 ───────────────────────────────────────────────────────────────────
let contactN = 0;
const contact = (supplier, name, email, division = 'turf') => q(
  `INSERT INTO supplier_contacts (id, company_code, division, supplier_name, name, email) VALUES ($1, $2, $3, $4, $5, $6)`,
  [`le-c${++contactN}`, CO, division, supplier, name, email]);
const liveContacts = (supplier, division = 'turf') => q(
  `SELECT name, email, supplier_name FROM supplier_contacts WHERE company_code = $1 AND division = $2 AND deleted_at IS NULL
    AND lower(supplier_name) = lower($3) ORDER BY email`, [CO, division, supplier]);
const PO = (id, supplier) => ({ id, po_number: id.toUpperCase(), title: 'Pipe', supplier, status: 'pending', date_created: '2026-12-01',
  project_id: 'p1', cost_code: 'Storm', sub_code: 'Pipe', notes: '', lines: [] });
async function testComposite() {
  console.log('\n[T6] a supplier\'s rename');
  await seedKey('fct_lists', LISTS({ suppliers: ['Acme', { name: 'Beta Supply', phone: '111', state: 'PA' }] }));
  await contact('Acme', 'Al', 'al@acme.example');
  await contact('acme', 'Amy', 'amy@acme.example');
  await q(`INSERT INTO procurement_items (id, company_code, division, project_id, vendor) VALUES ('le-p1', $1, 'turf', 'job-1', 'ACME')`, [CO]);
  await seedKey('fct_purchase_orders:turf', [PO('po1', 'Acme'), PO('po2', 'Delta')]);
  await q(`INSERT INTO purchase_orders (id, company_code, division, po_num, supplier, status) VALUES ('po1', $1, 'turf', 'PO1', 'Acme', 'pending')`, [CO]);
  let r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'rename', list: 'suppliers', match: 'acme', to: 'Acme Corp' }]);
  const pos = await blob('fct_purchase_orders:turf');
  assert('the list, its contacts, its Procurement rows and its orders move in one request (before: the list\'s save and the contacts route\'s rename, two requests that landed apart)',
    st(r) === 'ok' && same(R0(r).entry, { name: 'Acme Corp' }) && R0(r).list === 'ok' && R0(r).moved === 2 && R0(r).merged === 0 && R0(r).rows === 1
    && R0(r).pos === 1 && same(R0(r).po_ids, ['po1']) && !R0(r).po_error
    && same((await blob('fct_lists')).suppliers[0], { name: 'Acme Corp' }) && (await liveContacts('Acme Corp')).length === 2
    && (await q(`SELECT vendor FROM procurement_items WHERE id = 'le-p1'`))[0].vendor === 'Acme Corp'
    && pos[0].supplier === 'Acme Corp' && pos[1].supplier === 'Delta'
    && (await q(`SELECT supplier FROM purchase_orders WHERE id = 'po1'`))[0].supplier === 'Acme Corp', show(r));
  assert('…a moved tombstone to the new name', ((await tombOf('fct_lists/suppliers', 'acme')) || {}).moved_to === 'acme corp');

  await contact('Beta Supply', 'Al B', 'al@acme.example');
  await contact('Beta Supply', 'Bea', 'bea@beta.example');
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'rename', list: 'suppliers', match: 'acme corp', to: 'beta supply' }]);
  assert('onto another supplier: exists, without merge:true; nothing moved', st(r) === 'exists'
    && same(R0(r).entry, { name: 'Beta Supply', phone: '111', state: 'PA' }) && (await blob('fct_lists')).suppliers.length === 2
    && (await liveContacts('Acme Corp')).length === 2, show(r));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'rename', list: 'suppliers', match: 'acme corp', to: 'beta supply', merge: true }]);
  assert('…with merge:true: the renamed one goes, the other stays; one contact merged, one moved', st(r) === 'ok'
    && same(R0(r).entry, { name: 'Beta Supply', phone: '111', state: 'PA' }) && R0(r).moved === 1 && R0(r).merged === 1
    && same((await blob('fct_lists')).suppliers, [{ name: 'Beta Supply', phone: '111', state: 'PA' }])
    && (await liveContacts('Beta Supply')).length === 3 && ((await tombOf('fct_lists/suppliers', 'acme corp')) || {}).moved_to === 'beta supply', show(r));
  const m2 = await post(U.T_ADMIN, 'fct_lists', [{ op: 'rename', list: 'field_types', match: 'x', to: 'y', merge: true }]);
  assert('…merge is for suppliers only (400)', m2.statusCode === 400, show(m2));

  // The orders' list cannot be written: said (po_error), and finished by
  // sending the request again.
  await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'suppliers', entry: { name: 'Delta' } }]);
  before = (text, values) => (/UPDATE app_data/.test(text) && /updated_at = \$\d+::timestamptz/.test(text) && !/WITH w AS/.test(text)
    && values.includes(S('fct_purchase_orders:turf')) ? { rows: [] } : null);
  const rid = newRid();
  r = await postBody(U.T_ADMIN, 'fct_lists', { rid, ops: [{ op: 'rename', list: 'suppliers', match: 'delta', to: 'Delta Pipe' }] });
  before = null;
  assert('the orders\' list busy: po_error busy, the list renamed', st(r) === 'ok' && R0(r).po_error === 'busy' && R0(r).pos === 0
    && (await blob('fct_lists')).suppliers.some(s => s.name === 'Delta Pipe') && (await blob('fct_purchase_orders:turf'))[1].supplier === 'Delta', show(r));
  r = await postBody(U.T_ADMIN, 'fct_lists', { rid, ops: [{ op: 'rename', list: 'suppliers', match: 'delta', to: 'Delta Pipe' }] });
  assert('…sent again: replayed, and the orders follow; nothing moved twice', r.body.replayed === true && st(r) === 'ok' && R0(r).list === 'ok'
    && R0(r).pos === 1 && same(R0(r).po_ids, ['po2']) && (await blob('fct_purchase_orders:turf'))[1].supplier === 'Delta Pipe', show(r));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'rename', list: 'suppliers', match: 'delta', to: 'Delta Pipe' }]);
  assert('…a new request for the same rename follows the tombstone: list ok, nothing left to move', st(r) === 'ok' && R0(r).followed === 'delta pipe'
    && R0(r).list === 'ok' && R0(r).pos === 0 && R0(r).moved === 0, show(r));

  // A change of letter case only.
  await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'suppliers', entry: { name: 'acme' } }]);
  await contact('acme', 'Ann', 'a@x.example');
  await contact('acme', 'Bo', 'b@x.example');
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'rename', list: 'suppliers', match: 'acme', to: 'Acme', merge: true }]);
  assert('a change of case with merge:true: refused, the same supplier', st(r) === 'refused'
    && R0(r).detail === 'This is the same supplier: there is nothing to merge.', show(r));
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'rename', list: 'suppliers', match: 'acme', to: 'Acme' }]);
  const live = await liveContacts('acme');
  assert('a change of case: relabelled; every contact still live under the new label; no tombstone', st(r) === 'ok'
    && same(R0(r).entry, { name: 'Acme' }) && R0(r).moved === 2 && R0(r).merged === 0 && live.length === 2 && live.every(c => c.supplier_name === 'Acme')
    && !(await tombOf('fct_lists/suppliers', 'acme')), show(r) + JSON.stringify(live));
  if (SR) {
    await contact('acme', 'Ann', 'a@x.example', 'paving');
    await contact('acme', 'Bo', 'b@x.example', 'paving');
    const [g] = await SR.renameStatement(sqlTag, { company: CO, division: 'paving', who: 'guard' }, 'acme', 'Acme');
    assert('guard: the rename statement on a change of case would take every contact for its own duplicate ({moved 0, merged 2})',
      g.moved === 0 && g.merged === 2, JSON.stringify(g));
  } else assert('guard: the rename statement is in api/lib/supplier-rename.js', false, 'missing');

  // A change of spacing only, the same person saved under both spellings.
  await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'suppliers', entry: { name: 'Acme  Supply' } }]);
  await contact('Acme  Supply', 'Bob', 'bob@x.example');
  await contact('Acme  Supply', 'Carol', 'carol@x.example');
  await contact('Acme Supply', 'Bob', 'bob@x.example');
  r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'rename', list: 'suppliers', match: 'Acme Supply', to: 'Acme Supply' }]);
  assert('a change of spacing only: the list ok, the duplicate merged, the other moved, no error', st(r) === 'ok'
    && R0(r).entry.name === 'Acme Supply' && R0(r).merged === 1 && R0(r).moved === 1 && !R0(r).contacts_error
    && (await liveContacts('Acme Supply')).length === 2 && (await liveContacts('Acme  Supply')).length === 0, show(r));

  await seedKey('fct_lists', Object.assign(await blob('fct_lists'), { crm_sources: ['trade show', 'Web'] }));
  // Sent as build 7: G5 changed this from the endpoint's first build (6),
  // whose rename of a CRM pick list's value is refused, as that page saves
  // the CRM's records that use it whole (test-g5-gate-sql.js).
  r = await post(U.T_SALES, 'fct_lists', [{ op: 'rename', list: 'crm_sources', match: 'trade show', to: 'Trade Show' }], {}, { rev: 7 });
  assert('a CRM list\'s relabel: ok, no records moved', st(r) === 'ok' && R0(r).entry === 'Trade Show' && R0(r).moved === undefined
    && same((await blob('fct_lists')).crm_sources, ['Trade Show', 'Web']), show(r));
}

// ── T7 ───────────────────────────────────────────────────────────────────
let lvN = 0;
async function testLevels() {
  console.log('\n[T7] who may change what');
  for (const k of ['fct_paving_lists', 'fct_kiewit_lists', 'fct_mansio_lists']) if (!(await blob(k))) await seedKey(k, LISTS());
  await seedKey('fct_lists', Object.assign(LISTS({ suppliers: [{ name: 'Beta Supply', phone: '111', state: 'PA' }] }), { crm_sources: [] }));
  const add = (list, entry) => ({ op: 'add', list, entry });
  const uniq = () => `LV${++lvN}`;
  const rec = () => add('', { id: uniq(), name: 'x' });
  const cases = [
    // [who, key, op maker, status]
    ...['employees', 'equipment', 'cost_codes', 'field_types', 'project_field_types', 'scope_of_work', 'job_classes', 'infill_types'].flatMap(list => {
      const e = () => add(list, list === 'cost_codes' ? { value: uniq() } : (['employees', 'equipment'].includes(list) ? { name: uniq() } : uniq()));
      return [['T_L1', 'fct_lists', e, 403], ['T_L2', 'fct_lists', e, 403], ['T_SALES', 'fct_lists', e, 403],
        ['T_L3', 'fct_lists', e, 200], ['T_ADMIN', 'fct_lists', e, 200], ['PLAT', 'fct_lists', e, 200]];
    }),
    ['P_L2', 'fct_paving_lists', () => add('employees', { name: uniq() }), 403], ['P_SALES', 'fct_paving_lists', () => add('employees', { name: uniq() }), 403],
    ['P_L3', 'fct_paving_lists', () => add('employees', { name: uniq() }), 200],
    ['T_L2', 'fct_lists', () => add('suppliers', { name: uniq() }), 200], ['T_L1', 'fct_lists', () => add('suppliers', { name: uniq() }), 403],
    ['T_SALES', 'fct_lists', () => add('suppliers', { name: uniq() }), 403], ['P_L2', 'fct_paving_lists', () => add('suppliers', { name: uniq() }), 403],
    ['P_L3', 'fct_paving_lists', () => add('suppliers', { name: uniq() }), 200], ['K_L2', 'fct_kiewit_lists', () => add('suppliers', { name: uniq() }), 403],
    ['K_L3', 'fct_kiewit_lists', () => add('suppliers', { name: uniq() }), 200], ['M_L2', 'fct_mansio_lists', () => add('suppliers', { name: uniq() }), 403],
    ['T_L2', 'fct_lists', () => ({ op: 'set', list: 'suppliers', match: 'beta supply', fields: { phone: uniq() }, expect: {} }), 403],
    ['T_L3', 'fct_lists', () => ({ op: 'set', list: 'suppliers', match: 'beta supply', fields: { website: uniq() }, expect: { website: '' } }), 200],
    ['T_L2', 'fct_lists', () => ({ op: 'rename', list: 'suppliers', match: 'beta supply', to: uniq() }), 403],
    ['T_SALES', 'fct_lists', () => add('crm_sources', uniq()), 200], ['T_L2', 'fct_lists', () => add('crm_sources', uniq()), 403],
    ['T_L1', 'fct_lists', () => add('crm_sources', uniq()), 403], ['T_L3', 'fct_lists', () => add('crm_sources', uniq()), 200],
    ['T_L1', 'fct_lists', () => ({ op: 'seed', lists: { crm_sources: ['A'] } }), 200], ['T_SALES', 'fct_lists', () => ({ op: 'seed', lists: { crm_sources: ['A'] } }), 200],
    ['T_SALES', 'fct_crm_companies', rec, 200], ['T_L2', 'fct_crm_companies', rec, 403], ['T_L1', 'fct_crm_opportunities', rec, 403],
    ['T_L3', 'fct_crm_fields', rec, 200], ['T_ADMIN', 'fct_crm_touches', rec, 200],
    ['P_SALES', 'fct_paving_crm_opportunities', rec, 200], ['P_L2', 'fct_paving_crm_people', rec, 403], ['P_L3', 'fct_paving_crm_companies', rec, 200],
    ['T_SALES', 'fct_paving_crm_people', rec, 403],
    ['T_SALES', 'fct_conschedule_templates', rec, 200], ['T_L2', 'fct_conschedule_templates', rec, 403], ['T_L3', 'fct_conschedule_templates', rec, 200],
    ['K_L2', 'fct_kiewit_conschedule_templates', rec, 200], ['K_SALES', 'fct_kiewit_conschedule_templates', rec, 403],
    ['M_L2', 'fct_mansio_conschedule_templates', rec, 200], ['M_SALES', 'fct_mansio_conschedule_templates', rec, 403],
    ['T_L2', 'fct_scale_manual', rec, 403], ['T_L3', 'fct_scale_manual', rec, 200], ['K_L2', 'fct_kiewit_scale_manual', rec, 403],
    ['K_L3', 'fct_kiewit_scale_manual', rec, 200],
    ['T_L2', 'fct_soe_units', () => add('', { key: uniq(), value: 'SY' }), 403], ['T_L3', 'fct_soe_units', () => add('', { key: uniq(), value: 'SY' }), 200],
    ['P_SALES', 'fct_paving_soe_units', () => add('', { key: uniq(), value: 'SY' }), 403], ['P_L3', 'fct_paving_soe_units', () => add('', { key: uniq(), value: 'SY' }), 200],
    ['T_SALES', 'fct_lucius_locations', () => add('', { name: uniq(), lat: 1, lng: 2, radiusMiles: 1 }), 200],
    ['T_L2', 'fct_lucius_locations', () => add('', { name: uniq(), lat: 1, lng: 2, radiusMiles: 1 }), 403],
    ['T_L1', 'fct_lucius_fields', rec, 403], ['T_L3', 'fct_lucius_fields', rec, 200],
    ['K_SALES', 'fct_kiewit_lists', () => add('field_types', uniq()), 403], ['M_SALES', 'fct_mansio_lists', () => add('field_types', uniq()), 403],
    ['ROLE_ADMIN', 'fct_lists', () => add('field_types', uniq()), 403], ['ROLE_ADMIN', 'fct_paving_lists', () => add('field_types', uniq()), 403],
    // The retired Project Field Types list (kept for tabs opened before the
    // job card read Field Types): level 3, as every Manage Lists list.
    ['P_L2', 'fct_paving_lists', () => add('project_field_types', uniq()), 403], ['P_SALES', 'fct_paving_lists', () => add('project_field_types', uniq()), 403],
    ['P_L3', 'fct_paving_lists', () => add('project_field_types', uniq()), 200],
    ['P_L2', 'fct_paving_lists', () => ({ op: 'remove', list: 'project_field_types', match: 'lv1' }), 403],
    // …and the CRM's seed, which level 1 may send, cannot carry it.
    ['T_L1', 'fct_lists', () => ({ op: 'seed', lists: { project_field_types: ['Football'] } }), 400],
    // The job cards' Scope of Work (Turf and Paving): Manage Lists, level 3.
    ['P_L2', 'fct_paving_lists', () => add('scope_of_work', uniq()), 403], ['P_SALES', 'fct_paving_lists', () => add('scope_of_work', uniq()), 403],
    ['P_L3', 'fct_paving_lists', () => add('scope_of_work', uniq()), 200], ['T_L3', 'fct_lists', () => add('scope_of_work', uniq()), 200],
    ['T_L2', 'fct_lists', () => ({ op: 'remove', list: 'scope_of_work', match: 'lv1' }), 403],
    ['T_L1', 'fct_lists', () => ({ op: 'seed', lists: { scope_of_work: ['Full Conversion'] } }), 400],
  ];
  const wrong = [];
  for (const [who, key, make, want] of cases) {
    const r = await post(U[who], key, [make()]);
    const ok = want === 200 ? r.statusCode === 200 && st(r) === 'ok' : r.statusCode === want;
    if (!ok) wrong.push(`${who} ${key}: ${show(r)}`);
  }
  assert(`every row of LIST_LEVELS, by division and level (${cases.length} requests)`, !wrong.length, wrong.join(' | '));
  const noCrm = [];
  for (const [who, key] of [['K_L3', 'fct_kiewit_crm_people'], ['K_ADMIN', 'fct_kiewit_crm_companies'], ['T_ADMIN', 'fct_mansio_crm_opportunities'],
    ['PLAT', 'fct_kiewit_crm_people'], ['PLAT', 'fct_mansio_crm_people']]) {
    const r = await post(U[who], key, [rec()]);
    if (!(r.statusCode === 403 && /This division has no CRM/.test(r.body.detail))) noCrm.push(`${who} ${key}: ${show(r)}`);
  }
  assert('Kiewit and Mansio CRM keys: 403 This division has no CRM, at level 3, admin and platform admin', !noCrm.length, noCrm.join(' | '));
  const r1 = await post(U.ROLE_ADMIN, 'fct_paving_lists', [add('employees', { name: 'x' })]);
  assert('an account whose role is admin but which holds level 1 in Paving: refused there', r1.statusCode === 403, show(r1));
  const unknown = [];
  for (const who of ['T_L1', 'T_SALES', 'T_ADMIN', 'PLAT']) {
    const r = await post(U[who], 'fct_lists', [add('nope', 'x')]);
    if (!(r.statusCode === 400 && r.body.error === 'Unknown list')) unknown.push(`${who}: ${show(r)}`);
  }
  assert('an unknown list: 400 Unknown list at every level', !unknown.length, unknown.join(' | '));

  // Below level 3: a supplier is a name, rates are never sent.
  let r = await post(U.T_L2, 'fct_lists', [add('suppliers', { name: 'Zed Co', phone: '999', state: 'pa' })]);
  assert('level 2 adds a supplier with a phone: stored as its name alone', st(r) === 'ok' && same(R0(r).entry, { name: 'Zed Co' })
    && same((await blob('fct_lists')).suppliers.find(s => s.name === 'Zed Co'), { name: 'Zed Co' }), show(r));
  const v0 = await dbVersion('fct_lists');
  r = await post(U.T_L2, 'fct_lists', [add('suppliers', { name: 'beta supply', phone: '222' })]);
  assert('…a supplier already there: exists, shown as its name, nothing changed', st(r) === 'exists' && same(R0(r).entry, { name: 'Beta Supply' })
    && await dbVersion('fct_lists') === v0, show(r));
  r = await post(U.T_L2, 'fct_lists', [{ op: 'set', list: 'employees', match: 'x', fields: { prevailing_rate: 1 }, expect: {} }]);
  assert('…level 2 setting a man\'s rate: 403', r.statusCode === 403, show(r));
  if (LE) {
    const info = LE.keyInfo('fct_lists');
    const man = { name: 'Bob', job_class: 'Op', prevailing_rate: 40, non_prevailing_rate: 30, rate: 20 };
    const machine = { name: 'Dozer', unit_cost: 90, register: true };
    const sup = { name: 'Beta', phone: '1', address: 'x', state: 'PA', website: 'w' };
    const ok = ['employees', 'equipment', 'suppliers'].every((list, i) => {
      const e = [man, machine, sup][i];
      return same(LE.shownEntry(info, list, e, true), redactLists({ [list]: [e] })[list][0]) && same(LE.shownEntry(info, list, e, false), e);
    });
    assert('an entry below level 3 is what the whole record\'s redaction sends of it (no rates, a supplier\'s name alone)', ok
      && !('prevailing_rate' in LE.shownEntry(info, 'employees', man, true)) && !('unit_cost' in LE.shownEntry(info, 'equipment', machine, true)));
  } else assert('an entry below level 3 is what the whole record\'s redaction sends of it', false, 'api/lib/list-entries.js missing');
}

// ── T8 ───────────────────────────────────────────────────────────────────
async function testRegister() {
  console.log('\n[T8] register machines; machines renamed');
  await seedKey('fct_lists', LISTS({ equipment: [{ name: 'CAT 320', register: true, unit_cost: 100 }, { name: 'Old Dozer', unit_cost: 50 }] }));
  const v0 = await dbVersion('fct_lists');
  const outs = [];
  for (const op of [{ op: 'rename', list: 'equipment', match: 'cat 320', to: 'Cat 320 X' }, { op: 'remove', list: 'equipment', match: 'cat 320' }]) {
    outs.push(await post(U.T_ADMIN, 'fct_lists', [op]));
  }
  assert('a machine from the equipment register: rename and remove refused in words, nothing written',
    outs.every(r => st(r) === 'refused' && R0(r).detail === 'This machine comes from the equipment register. Rename or remove it on the Equipment Rename page; its rate can be changed on this division\'s equipment list.')
    && await dbVersion('fct_lists') === v0, outs.map(show).join(' | '));
  let rr = await post(U.T_ADMIN, 'fct_lists', [{ op: 'set', list: 'equipment', match: 'cat 320', fields: { unit_cost: 1 }, expect: { unit_cost: 100 } }]);
  assert('... its rate is the division\'s to set: saved, marked as the division\'s own', st(rr) === 'ok'
    && same((await blob('fct_lists')).equipment[0], { name: 'CAT 320', register: true, unit_cost: 1, own_rate: true }), show(rr));
  rr = await post(U.T_L2, 'fct_lists', [{ op: 'set', list: 'equipment', match: 'cat 320', fields: { unit_cost: 5 }, expect: { unit_cost: 1 } }]);
  assert('... not below level 3 (403)', rr.statusCode === 403 && (await blob('fct_lists')).equipment[0].unit_cost === 1, show(rr));
  await q(`INSERT INTO equipment_aliases (company_code, division, old_norm, old_name, new_name) VALUES ($1, 'turf', 'old dozer', 'Old Dozer', 'New Dozer')`, [CO]);
  const r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'equipment', entry: { name: 'Grader', unit_cost: 70 } }]);
  await q(`DELETE FROM equipment_aliases WHERE company_code = $1`, [CO]);
  assert('the list is written with the machines renamed from the register (as a whole save is)', st(r) === 'ok'
    && same((await blob('fct_lists')).equipment.map(e => e.name), ['CAT 320', 'New Dozer', 'Grader']), JSON.stringify(await blob('fct_lists')));
}

// ── T9 ───────────────────────────────────────────────────────────────────
async function testRemoveRule() {
  console.log('\n[T9] the remove rule');
  const recs = (n, p) => Array.from({ length: n }, (_, i) => ({ id: `${p}${i + 1}`, name: `${p} ${i + 1}` }));
  const removes = ids => ids.map(id => ({ op: 'remove', list: '', match: id }));
  const refusedLike = (r, R, T, noun, title) => r.statusCode === 409 && r.body.error === 'Reload'
    && r.body.detail === `Not saved: this would remove ${R} of the ${T} ${noun} in ${title}, leaving ${T - R}. Reload the page and check the list.`
    && same(r.body.wipe, { stored: T, kept: T - R, added: 0 });
  await seedKey('fct_paving_crm_people', recs(40, 'cp'));
  const v0 = await dbVersion('fct_paving_crm_people');
  warned.length = 0;
  let r = await post(U.P_SALES, 'fct_paving_crm_people', removes(recs(39, 'cp').map(x => x.id)));
  assert('39 of 40 CRM people: refused whole, logged, nothing written', refusedLike(r, 39, 40, 'people', 'CRM People')
    && warned.some(w => /\[wipe-guard\] refused/.test(w)) && await dbVersion('fct_paving_crm_people') === v0, show(r));
  r = await post(U.P_SALES, 'fct_paving_crm_people', removes(recs(39, 'cp').map(x => x.id)), { force: true });
  assert('…with force: lands', st(r).split(',').every(s => s === 'ok') && (await blob('fct_paving_crm_people')).length === 1, show(r).slice(0, 200));
  await seedKey('fct_conschedule_templates', recs(5, 'tp'));
  r = await post(U.T_L3, 'fct_conschedule_templates', removes(recs(5, 'tp').map(x => x.id)));
  assert('all 5 templates: refused', refusedLike(r, 5, 5, 'templates', 'Construction Templates'), show(r));
  await seedKey('fct_paving_scale_manual', recs(12, 'sm'));
  r = await post(U.P_L3, 'fct_paving_scale_manual', removes(recs(12, 'sm').map(x => x.id)));
  assert('all 12 scale entries: refused', refusedLike(r, 12, 12, 'entries', 'Scale of Economy'), show(r));
  await seedKey('fct_kiewit_conschedule_templates', recs(5, 'kt'));
  r = await post(U.K_L2, 'fct_kiewit_conschedule_templates', removes(['kt1', 'kt2', 'kt3', 'kt4']));
  assert('4 of 5 Kiewit templates: refused', refusedLike(r, 4, 5, 'templates', 'Construction Templates'), show(r));
  await seedKey('fct_lucius_fields', recs(4, 'lf'));
  r = await post(U.T_L3, 'fct_lucius_fields', removes(['lf1']));
  const r2 = await post(U.P_L3, 'fct_paving_lists', [{ op: 'remove', list: 'field_types', match: 'x1' }, { op: 'remove', list: 'field_types', match: 'x2' }]);
  await seedKey('fct_mansio_conschedule_templates', recs(10, 'mt'));
  const r3 = await post(U.M_L2, 'fct_mansio_conschedule_templates', removes(['mt1', 'mt2', 'mt3']));
  assert('1 of 4, 2 of 2, 3 of 10: land', st(r) === 'ok' && r3.statusCode === 200 && st(r3) === 'ok,ok,ok'
    && (await blob('fct_mansio_conschedule_templates')).length === 7, show(r) + show(r3));
  assert('…(2 of 2)', r2.statusCode === 200 && r2.body.ok === true, show(r2));
  await seedKey('fct_paving_lists', LISTS({ suppliers: ['A1', 'A2', 'A3', 'Keep'], field_types: ['x1', 'x2'] }));
  const merges = ['a1', 'a2', 'a3'].map(m => ({ op: 'rename', list: 'suppliers', match: m, to: 'Keep', merge: true }));
  r = await post(U.P_L3, 'fct_paving_lists', merges);
  const r4 = await post(U.P_L3, 'fct_paving_lists', [{ op: 'remove', list: 'field_types', match: 'x1' }, { op: 'remove', list: 'field_types', match: 'x2' }]);
  assert('a merge counts as a remove: three of four merged away refused', refusedLike(r, 3, 4, 'entries', 'Suppliers') && st(r4) === 'ok,ok', show(r));
}

// ── T10 ──────────────────────────────────────────────────────────────────
async function testOldPage() {
  console.log('\n[T10] an out-of-date page');
  warned.length = 0;
  const v0 = await dbVersion('fct_lists');
  const outs = [];
  for (const rev of [5, null]) outs.push(await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'field_types', entry: 'Old' }], {}, { rev }));
  assert('build 5, and no build: 409 Reload, logged, nothing written', outs.every(r => r.statusCode === 409 && same(r.body, PR.RELOAD))
    && warned.filter(w => /\[old-page\] refused/.test(w)).length === 2 && await dbVersion('fct_lists') === v0, outs.map(show).join(' | '));
}

// ── T11 ──────────────────────────────────────────────────────────────────
async function testReads() {
  console.log('\n[T11] versions on reads');
  const timezone = Object.values((await q('SHOW TimeZone'))[0])[0];
  assert('the handlers\' session runs in America/New_York', timezone === 'America/New_York', timezone);
  await seedKey('fct_crm_companies', [{ id: 'c1', name: 'North High' }]);
  await seedKey('fct_scale_manual', [{ id: 'sm1' }]);
  let r = await get(U.T_SALES, 'fct_crm_companies', V1);
  const us = await dbMicros('fct_crm_companies');
  assert('a single read with versions=1: its version (the stored stamp to the microsecond) and age', r.statusCode === 200
    && typeof r.body.version === 'string' && micros(r.body.version) === us && typeof r.body.age === 'number' && r.body.age >= 60000
    && same(r.body.value, [{ id: 'c1', name: 'North High' }]), show(r));
  r = await batch(U.T_L3, ['fct_crm_companies', 'fct_scale_manual', 'fct_lists'], V1);
  assert('a batch read with versions=1: each list key\'s version and age', r.statusCode === 200 && micros(r.body.versions.fct_crm_companies) === us
    && micros(r.body.versions.fct_scale_manual) === await dbMicros('fct_scale_manual') && micros(r.body.versions.fct_lists) === await dbMicros('fct_lists')
    && typeof r.body.ages.fct_scale_manual === 'number', show(r));
  const base = await dbVersion('fct_crm_companies');
  r = await put(U.T_SALES, 'fct_crm_companies', { value: [{ id: 'c1', name: 'North HS' }], baseVersion: base }, { query: V1 });
  assert('a whole save with a base and versions=1: the version written', r.statusCode === 200 && keysOf(r.body) === 'ok,version'
    && micros(r.body.version) === await dbMicros('fct_crm_companies'), show(r));
  r = await batch(U.T_L3, ['fct_crm_companies', 'fct_scale_manual']);
  const r2 = await get(U.T_SALES, 'fct_crm_companies');
  const r3 = await put(U.T_SALES, 'fct_crm_companies', { value: [{ id: 'c1', name: 'North' }], baseVersion: await dbVersion('fct_crm_companies') });
  assert('guard: without versions=1 the batch is {values}, the read has no version, a save with a base is {ok:true}', keysOf(r.body) === 'values'
    && !('version' in r2.body) && same(r3.body, { ok: true }), show(r) + show(r2) + show(r3));
}

// ── T12 ──────────────────────────────────────────────────────────────────
async function testContactsRoute() {
  console.log('\n[T12] the contacts route');
  await contact('Route Co', 'Ray', 'ray@route.example');
  const route = async body => {
    const res = fakeRes();
    // From build 8: G5 refuses the route a page before it (MIN_LIST_REV),
    // whose list half it refuses too (test-g5-gate-sql.js).
    await quiet(() => contactsRoute({ method: 'POST', query: { division: 'turf', action: 'rename' }, body, headers: { authorization: 'Bearer ' + U.T_ADMIN.token, 'x-fct-page-rev': '8' } }, res));
    return res;
  };
  let r = await route({ from: 'Route Co', to: 'ROUTE CO' });
  assert('a change of case through the route: re-labelled, merged none', r.statusCode === 200 && r.body.moved === 1 && r.body.merged === 0
    && (await liveContacts('route co'))[0].supplier_name === 'ROUTE CO', show(r));
  r = await route({ from: 'ROUTE CO', to: 'Route Company' });
  assert('a rename through the route: moved', r.statusCode === 200 && r.body.moved === 1 && (await liveContacts('Route Company')).length === 1, show(r));
  const src = fs.readFileSync(path.join(ROOT, 'api/supplier-contacts.js'), 'utf8');
  assert('the route runs the shared statements (api/lib/supplier-rename.js) and keeps none of its own',
    /require\('\.\/lib\/supplier-rename'\)/.test(src) && !/function renameStatement/.test(src) && !/function renamePOs/.test(src));
}

// ── T13 ──────────────────────────────────────────────────────────────────
const ALL_LIST_KEYS = [
  ['fct_lists', 'o'], ['fct_paving_lists', 'o'], ['fct_kiewit_lists', 'o'], ['fct_mansio_lists', 'o'],
  ...['people', 'companies', 'opportunities', 'fields', 'touches', 'status_log'].map(k => [`fct_crm_${k}`, 'a']),
  ...['paving', 'kiewit', 'mansio'].flatMap(d => ['people', 'companies', 'opportunities'].map(k => [`fct_${d}_crm_${k}`, 'a'])),
  ['fct_conschedule_templates', 'a'], ['fct_kiewit_conschedule_templates', 'a'], ['fct_mansio_conschedule_templates', 'a'],
  ['fct_scale_manual', 'a'], ['fct_paving_scale_manual', 'a'], ['fct_kiewit_scale_manual', 'a'], ['fct_mansio_scale_manual', 'a'],
  ['fct_soe_units', 'o'], ['fct_paving_soe_units', 'o'], ['fct_kiewit_soe_units', 'o'], ['fct_mansio_soe_units', 'o'],
  ['fct_lucius_fields', 'a'], ['fct_lucius_locations', 'a'],
];
async function testWholeSaves() {
  // G5 changed this check. It was G1's T13 guard, "whole saves without a
  // base, as before": every list key saved whole by admin at build 5,
  // stored as sent; level 2's lists kept by S7; baseUpdatedAt taken; no
  // level held. From G5 a whole save of a list is taken only from a page of
  // build 8 on (an older page's copy took back a colleague's changes), from
  // a caller allowed every list the key holds (LIST_LEVELS), and with no
  // base only where there is no list yet; S7 is gone. The units from a
  // build 5 to 7 tab are weighed instead (test-g5-gate-sql.js).
  console.log('\n[T13, as G5 changed it] whole saves without a base');
  const RELOAD = 'This page is out of date, so the change was not saved. Reload the page, then make the change again.';
  const reload = r => r.statusCode === 409 && r.body.error === 'Reload' && r.body.detail === RELOAD;
  const wrong = [];
  for (const [key, shape] of ALL_LIST_KEYS) {
    const value = shape === 'o' ? (/lists$/.test(key) ? LISTS({ field_types: ['W1'] }) : { 'A||B': 'SY' }) : [{ id: 'w1', name: 'W' }];
    await dropKey(key);
    const old = await put(U.T_ADMIN, key, { value }, { rev: PR.MIN_PAGE_REV });
    const oldStored = await blob(key);
    if (/_soe_units$/.test(key)) {
      // A build 5 tab's unit map, one unit from the stored (none): taken.
      const made = await put(U.T_ADMIN, key, { value });
      if (!(old.statusCode === 200 && same(old.body, { ok: true }) && same(oldStored, value)
        && made.statusCode === 409 && made.body.detail === LIST_CONFLICT)) wrong.push(`${key}: ${show(old)} ${show(made)}`);
      continue;
    }
    const made = await put(U.T_ADMIN, key, { value });
    const madeStored = await blob(key);
    const again = await put(U.T_ADMIN, key, { value: shape === 'o' ? Object.assign({}, value, { x: 1 }) : [] }, { query: V1 });
    if (/^fct_(kiewit|mansio)_crm_/.test(key)) {
      if (!(reload(old) && made.statusCode === 403 && made.body.detail === 'This division has no CRM.' && madeStored === undefined)) wrong.push(`${key}: ${show(old)} ${show(made)}`);
      continue;
    }
    if (!(reload(old) && oldStored === undefined && made.statusCode === 200 && same(made.body, { ok: true }) && same(madeStored, value)
      && again.statusCode === 409 && same(again.body, { error: 'Conflict', detail: LIST_CONFLICT }) && same(await blob(key), value))) {
      wrong.push(`${key}: ${show(old)} ${show(made)} ${show(again)}`);
    }
  }
  assert(`every list key saved whole by admin: at build 5 refused Reload, nothing stored; at build 8 made where there is none, and over one 409 Conflict, nothing written; a build 5 unit map of one unit taken; Kiewit and Mansio CRM 403 (${ALL_LIST_KEYS.length} keys)`,
    !wrong.length, wrong.join(' | '));
  await seedKey('fct_lists', LISTS({ employees: [{ name: 'E1', prevailing_rate: 9 }, { name: 'E2' }], suppliers: [{ name: 'S1', phone: '1' }] }));
  const was = await blob('fct_lists');
  let r = await put(U.T_L2, 'fct_lists', { value: LISTS({ employees: [{ name: 'E1' }], suppliers: [{ name: 'S1' }, { name: 'S2' }], field_types: ['F'] }) }, { rev: 7 });
  let r2 = await put(U.T_L2, 'fct_lists', { value: LISTS({ field_types: ['F'] }) });
  assert('level 2\'s whole save of the lists: from build 7 Reload, from build 8 403 in the whole words; nothing written (S7 is gone)', reload(r)
    && r2.statusCode === 403 && r2.body.detail === 'The lists can be replaced or cleared by level 3 and admin only, so this was not saved.'
    && same(await blob('fct_lists'), was), show(r) + show(r2));
  const at = (await q(`SELECT updated_at FROM app_data WHERE key = $1`, [S('fct_crm_people')]))[0].updated_at;
  r = await put(U.T_SALES, 'fct_crm_people', { value: [{ id: 'x' }], baseUpdatedAt: new Date(at).toISOString() }, { rev: 5 });
  r2 = await put(U.T_SALES, 'fct_crm_people', { value: [{ id: 'y' }], baseUpdatedAt: new Date(at).toISOString() });
  assert('baseUpdatedAt: from build 5 Reload; from build 8 400 (send baseVersion)', reload(r) && r2.statusCode === 400
    && r2.body.error === JV.SEND_BASE_VERSION, show(r) + show(r2));
  await seedKey('fct_crm_people', [{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  r = await put(U.T_SALES, 'fct_crm_people', { value: [], baseVersion: await dbVersion('fct_crm_people') });
  await seedKey('fct_paving_lists', LISTS({ employees: [{ name: 'a' }, { name: 'b' }] }));
  r2 = await put(U.T_ADMIN, 'fct_paving_lists', { value: LISTS(), baseVersion: await dbVersion('fct_paving_lists') });
  assert('the wipe guards as before, on a save on its base: an emptied list refused', r.statusCode === 409 && r.body.error === 'Refusing to wipe data'
    && r2.statusCode === 409 && r2.body.error === 'Refusing to wipe lists', show(r) + show(r2));
  r = await put(U.T_ADMIN, 'fct_soe_units', { value: { 'A||B': 'SY' } }, { rev: 4 });
  r2 = await put(U.T_L2, 'fct_scale_manual', { value: [] });
  const r3 = await put(U.T_ADMIN, 'fct_soe_units', { value: { 'A||B': 'SY' } }, { rev: 4, query: V1 });
  assert('the units from below build 5: 409 Reload; scale entries below level 3: 403', r.statusCode === 409 && r.body.error === 'Reload'
    && r3.statusCode === 409 && r2.statusCode === 403, show(r) + show(r2));
  const levels = [];
  // (Below sales, level 3 and admin, the CRM's and Lucius's whole saves are
  // checked in test-g5-gate-sql.js, T8.)
  for (const [who, key, want] of [['T_SALES', 'fct_crm_opportunities', 200], ['T_SALES', 'fct_lucius_locations', 200], ['T_L2', 'fct_conschedule_templates', 403],
    ['T_L1', 'fct_conschedule_templates', 403], ['P_SALES', 'fct_paving_crm_people', 200], ['K_L2', 'fct_kiewit_conschedule_templates', 200],
    ['T_L1', 'fct_kiewit_crm_people', 403]]) {
    await dropKey(key);
    const old = await put(U[who], key, { value: [{ id: 'lv' }] }, { rev: 7 });
    const r = await put(U[who], key, { value: [{ id: 'lv' }] });
    // A login with no access to the division is refused before any list rule (403 either way).
    const oldWant = key === 'fct_kiewit_crm_people' ? 403 : 409;
    if (r.statusCode !== want || old.statusCode !== oldWant) levels.push(`${who} ${key}: ${show(old)} ${show(r)}`);
  }
  assert('…held to the endpoint\'s levels from build 8 (LIST_LEVELS), and every level refused Reload from build 7', !levels.length, levels.join(' | '));
}

// ── T14, T15 ─────────────────────────────────────────────────────────────
async function testMirrorAndReaders() {
  console.log('\n[T14] the normalized mirror; [T15] the readers');
  await dropKey('fct_lists');
  await put(U.T_ADMIN, 'fct_lists', { value: LISTS({ employees: [{ name: 'Sync Sam', prevailing_rate: 30 }] }) });
  let r = await post(U.T_ADMIN, 'fct_lists', [{ op: 'set', list: 'employees', match: 'sync sam', fields: { prevailing_rate: 33 }, expect: { prevailing_rate: 30 } }]);
  const row = (await q(`SELECT pw_rate FROM employees WHERE company_code = $1 AND name = 'Sync Sam'`, [CO]))[0];
  assert('the employees table follows a rate set', st(r) === 'ok' && row && Number(row.pw_rate) === 33, show(r) + JSON.stringify(row));
  r = await post(U.T_L3, 'fct_scale_manual', [{ op: 'add', list: '', entry: { id: 'sm-sync', label: 'Synced', run_qty: 5 } }]);
  const sm = await q(`SELECT id FROM scale_manual_entries WHERE company_code = $1 AND id = 'sm-sync'`, [CO]);
  assert('the scale entries table follows an add', st(r) === 'ok' && sm.length === 1, show(r));

  await seedKey('fct_paving_lists', LISTS({ employees: ['Pave Pete'], equipment: [] }));
  r = await post(U.P_L3, 'fct_paving_lists', [{ op: 'add', list: 'equipment', entry: { name: 'Paver 1', unit_cost: 90 } },
    { op: 'add', list: 'employees', entry: { name: 'Pave Paula', job_class: 'Screed' } }]);
  const lists = await readDivisionLists(sqlTag, CO, 'paving');
  const roster = await readEquipmentRoster(sqlTag, CO);
  const men = await readEmployeeRoster(sqlTag, CO);
  assert('the division\'s lists, the rate a picked machine fills, the equipment roster and the employee roster read the entries added',
    st(r) === 'ok,ok' && listEquipmentRate(lists, 'Paver 1') === '90' && roster.some(e => e.name === 'Paver 1')
    && men.some(e => e.name === 'Pave Paula') && men.some(e => e.name === 'Pave Pete'), show(r));
  r = await post(U.T_SALES, 'fct_crm_people', [{ op: 'add', list: '', entry: { id: 'rd1', name: 'Reader Rae', company: 'East High' } }]);
  const ds = planning.datasets.find(d => d.key === 'crm_people');
  const out = await ds.load({ sql: sqlTag, companyCode: CO }, { divisions: ['turf'] });
  assert('the CRM\'s dataset reads a person added', st(r) === 'ok' && out.rows.some(x => x.name === 'Reader Rae' && x.company === 'East High'), show(r));
}

// ── T16 ──────────────────────────────────────────────────────────────────
async function testReceipts() {
  console.log('\n[T16] receipts');
  await seedKey('fct_kiewit_lists', LISTS({ field_types: ['Y'] }));
  const ridA = newRid();
  let r = await postBody(U.K_L3, 'fct_kiewit_lists', { rid: ridA, ops: [{ op: 'add', list: 'field_types', entry: 'X' }] });
  await post(U.T_ADMIN, 'fct_kiewit_lists', [{ op: 'remove', list: 'field_types', match: 'x' }]);
  r = await postBody(U.K_L3, 'fct_kiewit_lists', { rid: ridA, ops: [{ op: 'add', list: 'field_types', entry: 'X' }] });
  assert('an add sent again after a colleague removed it: replayed ok, and not put back', r.body.replayed === true && st(r) === 'ok'
    && R0(r).entry === undefined && same((await blob('fct_kiewit_lists')).field_types, ['Y']), show(r));
  const ridB = newRid();
  await postBody(U.K_L3, 'fct_kiewit_lists', { rid: ridB, ops: [{ op: 'remove', list: 'field_types', match: 'y' }] });
  await post(U.T_ADMIN, 'fct_kiewit_lists', [{ op: 'add', list: 'field_types', entry: 'Y' }]);
  r = await postBody(U.K_L3, 'fct_kiewit_lists', { rid: ridB, ops: [{ op: 'remove', list: 'field_types', match: 'y' }] });
  assert('…the mirror: a remove sent again after a colleague put it back: replayed, and it stays', r.body.replayed === true
    && same((await blob('fct_kiewit_lists')).field_types, ['Y']), show(r));
  const ridC = newRid();
  const w0 = writes();
  const [c1, c2] = await Promise.all([1, 2].map(() => postBody(U.K_L3, 'fct_kiewit_lists', { rid: ridC, ops: [{ op: 'add', list: 'field_types', entry: 'Z' }] })));
  assert('two copies of one request at once: applied once, both answered ok, one of them replayed', c1.statusCode === 200 && c2.statusCode === 200
    && same((await blob('fct_kiewit_lists')).field_types, ['Y', 'Z']) && [c1, c2].filter(x => x.body.replayed).length === 1
    && (await q(`SELECT count(*)::int AS n FROM record_tombstones WHERE company_code = $1 AND kind = 'list_req' AND record_id = $2`, [CO, ridC]))[0].n === 1
    && writes() - w0 <= 3, show(c1) + show(c2));
  const ridD = newRid();
  r = await postBody(U.K_L3, 'fct_kiewit_lists', { rid: ridD, ops: [{ op: 'add', list: 'field_types', entry: 'z' }] });
  assert('a request that changes nothing leaves no receipt', st(r) === 'exists' && !(await receiptOf(ridD)), show(r));
  r = await postBody(U.K_ADMIN, 'fct_kiewit_lists', { rid: ridC, ops: [{ op: 'add', list: 'field_types', entry: 'Z' }] });
  assert('another user\'s rid: 409 Refused', r.statusCode === 409 && r.body.error === 'Refused', show(r));
  const rec = await receiptOf(ridC);
  assert('the receipt: under the key, by its sender, applied, with its results and read', rec && rec.scope === 'fct_kiewit_lists'
    && rec.deleted_by === U.K_L3.username && rec.reason === 'applied' && Array.isArray(rec.snapshot.results) && 'read' in rec.snapshot && rec.division === 'kiewit',
    JSON.stringify(rec));

  // The sweep.
  const ins = (co, kind, rid, ago) => q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, reason, deleted_at)
    VALUES ($1, $2, 'fct_lists', $3, 'applied', NOW() - $4::interval)`, [co, kind, rid, ago]);
  const card = (co, id, status, finishedAgo) => q(`INSERT INTO mathis_actions (id, company_code, user_id, username, source_text, kind, verb, division,
    status, card, expires_at, finished_at) VALUES ($1, $2, 1, 'u', 's', 'list', 'edit', 'turf', $3, '{}'::jsonb, NOW(), NOW() - $4::interval)`,
    [id, co, status, finishedAgo]);
  const idI = hex32(), idE = hex32(), idDone = hex32(), idOld = hex32(), idOther = hex32();
  // The interrupted card stopped 5 days ago (its finished_at is when it was
  // interrupted) and the executing one has no finish: only the card's state
  // keeps their receipts, never the 2 days after a finish.
  await card(CO, idI, 'interrupted', '5 days');
  await card(CO, idE, 'executing', null);
  await card(CO, idDone, 'done', '1 day');
  await card(CO, idOld, 'done', '2 days 1 minute');
  await card(CO, idOther, 'interrupted', '5 days');
  await ins(CO, 'list_req', 'page.old', '2 days 1 minute');
  await ins(CO, 'list_req', 'page.new', '47 hours');
  await ins(CO, 'list_req', `mathis.${idI}`, '3 days');
  await ins(CO, 'list_req', `mathis.${idE}.back.1`, '3 days');
  await ins(CO, 'list_req', `mathis.${idDone}`, '3 days');
  await ins(CO, 'list_req', `mathis.${idOld}`, '4 days');
  await ins(CO2, 'list_req', `mathis.${idOther}`, '3 days');
  await ins(CO, 'list_req', 'mathis.nothex', '3 days');
  await ins(CO, 'list_entry', 'old/entry', '30 days 1 minute');
  await ins(CO, 'list_entry', 'new/entry', '29 days');
  await ins(CO, 'deleted', 'not-a-list', '400 days');
  const res = fakeRes();
  await quiet(() => sweepCron({ method: 'GET', headers: { authorization: 'Bearer list-entries-cron' } }, res));
  const left = new Set((await q(`SELECT company_code || '/' || record_id AS k FROM record_tombstones WHERE company_code = ANY($1)`, [[CO, CO2]])).map(x => x.k));
  const has = (co, id) => left.has(`${co}/${id}`);
  assert('the sweep: a page\'s receipt goes at 2 days and stays at 47 hours', res.statusCode === 200 && !has(CO, 'page.old') && has(CO, 'page.new'), show(res));
  assert('…a Mathis card\'s stays while the card is interrupted (5 days ago) or executing (3 days), its put-back too', has(CO, `mathis.${idI}`)
    && has(CO, `mathis.${idE}.back.1`));
  assert('…and goes 2 days after the card finished', has(CO, `mathis.${idDone}`) && !has(CO, `mathis.${idOld}`));
  assert('…the card is looked up in the receipt\'s own company; a rid that names no card is swept as a page\'s', !has(CO2, `mathis.${idOther}`) && !has(CO, 'mathis.nothex'));
  assert('…an entry\'s tombstone goes at 30 days; other kinds are not touched', !has(CO, 'old/entry') && has(CO, 'new/entry') && has(CO, 'not-a-list')
    && res.body.listEntriesSwept >= 1 && res.body.listReceiptsSwept >= 1, show(res));
  if (LE) {
    await ins(CO, 'list_req', 'page.old2', '3 days');
    await ins(CO, 'list_req', `mathis.${hex32()}`, '3 days');
    const noTable = async (strings, ...values) => {
      const text = strings.join('?');
      if (/mathis_actions/.test(text)) throw new Error('relation "mathis_actions" does not exist');
      return sqlTag(strings, ...values);
    };
    const out = await quiet(() => LE.sweepListRows(noTable));
    const after = (await q(`SELECT record_id FROM record_tombstones WHERE company_code = $1 AND kind = 'list_req'`, [CO])).map(x => x.record_id);
    assert('…with no table of Mathis\'s cards: every Mathis receipt kept, the rest swept', out.listReceiptsSwept === 1
      && !after.includes('page.old2') && after.filter(x => /^mathis\./.test(x)).length >= 4, JSON.stringify(out));
  } else assert('…with no table of Mathis\'s cards: every Mathis receipt kept, the rest swept', false, 'missing');
}

// ── T17 ──────────────────────────────────────────────────────────────────
const LIST_CONFLICT = 'This list was changed by someone else since this page read it, so this save was not written.';
async function testWholeOnBase() {
  console.log('\n[T17] a whole save with a base');
  await seedKey('fct_crm_opportunities', [{ id: 'o1' }, { id: 'o2' }, { id: 'o3' }]);
  const base = await dbVersion('fct_crm_opportunities');
  await q(`UPDATE app_data SET value = value || '[{"id":"o4"}]'::jsonb, updated_at = clock_timestamp() WHERE key = $1`, [S('fct_crm_opportunities')]);
  const v1 = await dbVersion('fct_crm_opportunities');
  let r = await put(U.T_SALES, 'fct_crm_opportunities', { value: [], baseVersion: base }, { query: { force: '1' } });
  assert('a stale base, even with force=1: 409 Conflict in the list\'s words, nothing written', r.statusCode === 409
    && same(r.body, { error: 'Conflict', detail: LIST_CONFLICT }) && await dbVersion('fct_crm_opportunities') === v1, show(r));
  r = await put(U.T_SALES, 'fct_crm_opportunities', { value: [{ id: 'o1' }], baseVersion: v1 }, { query: { force: '1' } });
  assert('the current base: lands', r.statusCode === 200 && same(await blob('fct_crm_opportunities'), [{ id: 'o1' }]), show(r));
  await dbVersion('fct_crm_status_log') && await dropKey('fct_crm_status_log');
  r = await put(U.T_SALES, 'fct_crm_status_log', { value: [{ id: 's' }], baseVersion: v1 });
  assert('a base over no list: Conflict, nothing made', r.statusCode === 409 && r.body.detail === LIST_CONFLICT && await blob('fct_crm_status_log') === undefined, show(r));
  r = await put(U.T_L2, 'fct_lists', { value: LISTS(), baseVersion: await dbVersion('fct_lists') });
  assert('level 2\'s whole save of the lists with a base: 403 whole', r.statusCode === 403
    && r.body.detail === 'The lists can be replaced or cleared by level 3 and admin only, so this was not saved.', show(r));
  await seedKey('fct_paving_crm_companies', [{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  r = await put(U.P_SALES, 'fct_paving_crm_companies', { value: [], baseVersion: await dbVersion('fct_paving_crm_companies') });
  assert('…on the current base, the wipe guards still weigh it', r.statusCode === 409 && (await blob('fct_paving_crm_companies')).length === 3, show(r));
}

// ── T18–T22 ──────────────────────────────────────────────────────────────
async function testSkippedBareTooLarge() {
  console.log('\n[T18] skipped; [T19] entries stored as text; [T20] too large');
  await seedKey('fct_mansio_lists', LISTS({ field_types: ['A'], employees: [{ name: 'Ann' }, { name: 'Ben' }] }));
  let r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'add', list: 'employees', entry: { name: 'ann' } },
    { op: 'set', list: 'employees', match: 'ann', fields: { job_class: 'X' }, expect: {} },
    { op: 'rename', list: 'employees', match: 'ben', to: 'Ann' }, { op: 'remove', list: 'employees', match: 'Ann' }]);
  assert('an operation on an entry an earlier one meant to make or reach, which did not: skipped', st(r) === 'exists,skipped,exists,skipped'
    && same((await blob('fct_mansio_lists')).employees, [{ name: 'Ann' }, { name: 'Ben' }]), show(r));

  await seedKey('fct_mansio_lists', LISTS({ employees: ['Bob', { name: 'Al', prevailing_rate: 30 }], suppliers: ['acme  co', 'Beta'], cost_codes: ['01-100', 200] }));
  const before19 = await raw('fct_mansio_lists');
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'set', list: 'employees', match: 'bob', fields: { prevailing_rate: 40 }, expect: { prevailing_rate: '' } },
    { op: 'set', list: 'suppliers', match: 'Acme Co', fields: { phone: '5' }, expect: { phone: '' } },
    { op: 'set', list: 'cost_codes', match: '01-100', fields: { description: 'Site' }, expect: { description: '' } }]);
  const v = await blob('fct_mansio_lists');
  assert('a man, a supplier and a cost code stored as text are read as the records they name, and written back as records',
    st(r) === 'ok,ok,ok' && same(v.employees, [{ name: 'Bob', prevailing_rate: 40 }, { name: 'Al', prevailing_rate: 30 }])
    && same(v.suppliers, [{ name: 'acme  co', phone: '5' }, 'Beta']) && same(v.cost_codes, [{ value: '01-100', description: 'Site' }, 200]), JSON.stringify(v) + before19);
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'add', list: 'cost_codes', entry: '200' }]);
  assert('…a cost code stored as a number is its text', st(r) === 'exists', show(r));

  const many = Array.from({ length: 2001 }, (_, i) => ({ op: 'add', list: 'field_types', entry: `F${i}` }));
  r = await post(U.T_ADMIN, 'fct_mansio_lists', many);
  const r2 = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'add', list: '', entry: { id: 'big', text: 'x'.repeat(1024 * 1024) } }]);
  assert('more than 2000 operations, or a body over 1 MB: 413 TooLarge', r.statusCode === 413 && r2.statusCode === 413
    && same(r.body, { error: 'TooLarge', detail: 'This change is too large to send in one request.' }), show(r) + ' ' + r2.statusCode);
}

async function testRemoveExpect() {
  console.log('\n[T21] a remove with expect');
  await seedKey('fct_crm_companies', [{ id: 'c1', name: 'North', phone: '1' }, { id: 'c2', name: 'South', phone: '2' }]);
  let r = await post(U.T_SALES, 'fct_crm_companies', [{ op: 'remove', list: '', match: 'c1', expect: { id: 'c1', name: 'North', phone: '9' } }]);
  assert('a field changed since it was read: Conflict, nothing removed', st(r) === 'Conflict' && (await blob('fct_crm_companies')).length === 2, show(r));
  r = await post(U.T_SALES, 'fct_crm_companies', [{ op: 'remove', list: '', match: 'c1', expect: { id: 'c1', name: 'North' } }]);
  assert('sales is sent every field of a CRM record, so every field is compared', st(r) === 'Conflict', show(r));
  r = await post(U.T_SALES, 'fct_crm_companies', [{ op: 'remove', list: '', match: 'c1', expect: { id: 'c1', name: 'North', phone: '1' } }]);
  assert('…as read: removed', st(r) === 'ok' && (await blob('fct_crm_companies')).length === 1, show(r));
  if (LE) {
    const stored = { employees: [{ name: 'Bob', prevailing_rate: 40, job_class: 'Op' }] };
    const op = [{ op: 'remove', list: 'employees', match: 'bob', expect: { name: 'Bob', job_class: 'Op' } }];
    const below = LE.applyOps(stored, op, { key: 'fct_lists', below3: true });
    const at3 = LE.applyOps(stored, op, { key: 'fct_lists', below3: false });
    assert('fields a caller is never sent are never compared (below level 3: the rates)', below.results[0].status === 'ok' && at3.results[0].status === 'Conflict',
      JSON.stringify([below.results, at3.results]));
  } else assert('fields a caller is never sent are never compared', false, 'missing');
}

async function testUnmovedMiss() {
  console.log('\n[T22] a miss with nothing moved');
  await seedKey('fct_lucius_locations', [{ name: 'Yard', lat: 1, lng: 1, radiusMiles: 1 }]);
  const rid = newRid();
  let n = 0;
  before = text => (/WITH w AS \(\s*UPDATE app_data/.test(text) ? (n++, { rows: [] }) : null);
  let r = await postBody(U.T_SALES, 'fct_lucius_locations', { rid, ops: [{ op: 'add', list: '', entry: { name: 'Gate', lat: 2, lng: 2, radiusMiles: 1 } }] });
  before = null;
  assert('the write missed and the list did not move: 409 Refused after one attempt, no receipt', r.statusCode === 409 && same(r.body, JV.REFUSED)
    && n === 1 && !(await receiptOf(rid)), show(r) + ' attempts ' + n);
  before = text => (/UPDATE app_data/.test(text) && /updated_at = \$\d+::timestamptz/.test(text) ? { rows: [] } : null);
  r = await put(U.T_SALES, 'fct_lucius_locations', { value: [], baseVersion: await dbVersion('fct_lucius_locations') }, { query: { force: '1' } });
  before = null;
  assert('…a whole save with a base the same way: Refused', r.statusCode === 409 && same(r.body, JV.REFUSED), show(r));
}

// ── T23 ──────────────────────────────────────────────────────────────────
const MAYBE_SAVED = 'The server could not finish this change, so it may not have been saved. Try again in a moment.';
const NOT_SAVED = 'The server could not save this change, so nothing was saved. Try again in a moment.';
async function testReviewFixes() {
  console.log('\n[T23] two quick renames; a replay after the old name came back; a new unit setting; a rid used again; a lost answer; __proto__; the wait after a miss');

  // Two renames of one supplier: the second's list write and its records'
  // move land between the first's list write and the first's records' move.
  await seedKey('fct_lists', LISTS({ suppliers: [{ name: 'Quill' }] }));
  await contact('Quill', 'Qa', 'qa@q.example');
  await contact('Quill', 'Qb', 'qb@q.example');
  await seedKey('fct_purchase_orders:turf', [PO('qpo1', 'Quill')]);
  let fired = false, inner = null;
  before = async (text, values) => {
    if (!fired && /WITH moving AS/.test(text) && values.includes('Quill') && values.includes('Rook')) {
      fired = true;
      const saved = before; before = null;
      inner = await post(U.T_ADMIN, 'fct_lists', [{ op: 'rename', list: 'suppliers', match: 'rook', to: 'Swan' }]);
      before = saved;
    }
    return null;
  };
  let r = await post(U.T_L3, 'fct_lists', [{ op: 'rename', list: 'suppliers', match: 'quill', to: 'Rook' }]);
  before = null;
  const byName = await q(`SELECT supplier_name, count(*)::int AS n FROM supplier_contacts WHERE company_code = $1 AND division = 'turf'
    AND deleted_at IS NULL AND lower(supplier_name) IN ('quill', 'rook', 'swan') GROUP BY 1 ORDER BY 1`, [CO]);
  assert('two renames of one supplier at once (Rook to Swan landing inside Quill to Rook): its list entry, contacts and order all end on Swan, '
    + 'the first answer saying where (before: contacts and order left on Rook, both answered ok)', fired && inner && st(inner) === 'ok'
    && st(r) === 'ok' && R0(r).now === 'Swan' && R0(r).moved === 2 && same(R0(r).po_ids, ['qpo1']) && !R0(r).po_error && !R0(r).contacts_error
    && same((await blob('fct_lists')).suppliers, [{ name: 'Swan' }]) && same(byName, [{ supplier_name: 'Swan', n: 2 }])
    && (await blob('fct_purchase_orders:turf'))[0].supplier === 'Swan', show(r) + ' inner ' + (inner && show(inner)) + JSON.stringify(byName));

  // A rename sent again (a lost answer) after a colleague added a different
  // supplier under the old name.
  await seedKey('fct_lists', LISTS({ suppliers: [{ name: 'Tern' }] }));
  await contact('Tern', 'Ta', 'ta@t.example');
  const ridT = newRid();
  const renameTern = [{ op: 'rename', list: 'suppliers', match: 'tern', to: 'Umber' }];
  r = await postBody(U.T_ADMIN, 'fct_lists', { rid: ridT, ops: renameTern });
  await post(U.T_L3, 'fct_lists', [{ op: 'add', list: 'suppliers', entry: { name: 'Tern', phone: '777' } }]);
  await contact('Tern', 'New', 'new@t2.example');
  await seedKey('fct_purchase_orders:turf', [PO('tpo7', 'Tern')]);
  r = await postBody(U.T_ADMIN, 'fct_lists', { rid: ridT, ops: renameTern });
  assert('a rename sent again after a colleague added a new supplier of the old name: replayed ok, and the new one keeps its contact '
    + 'and order (before: both moved onto the renamed one)', r.body.replayed === true && st(r) === 'ok' && R0(r).moved === 0 && R0(r).pos === 0
    && same((await liveContacts('Tern')).map(c => c.email), ['new@t2.example']) && same((await liveContacts('Umber')).map(c => c.email), ['ta@t.example'])
    && (await blob('fct_purchase_orders:turf'))[0].supplier === 'Tern'
    && same((await blob('fct_lists')).suppliers, [{ name: 'Umber' }, { name: 'Tern', phone: '777' }]), show(r));
  // …and one whose old name nobody took finishes, its tombstone swept or not.
  await seedKey('fct_lists', LISTS({ suppliers: [{ name: 'Vole' }] }));
  await seedKey('fct_purchase_orders:turf', [PO('vpo1', 'Vole')]);
  before = (text, values) => (/UPDATE app_data/.test(text) && /updated_at = \$\d+::timestamptz/.test(text) && !/WITH w AS/.test(text)
    && values.includes(S('fct_purchase_orders:turf')) ? { rows: [] } : null);
  const ridV = newRid();
  r = await postBody(U.T_ADMIN, 'fct_lists', { rid: ridV, ops: [{ op: 'rename', list: 'suppliers', match: 'vole', to: 'Wren' }] });
  before = null;
  const busyFirst = st(r) === 'ok' && R0(r).po_error === 'busy';
  await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND kind = 'list_entry' AND scope = 'fct_lists/suppliers' AND record_id = 'vole'`, [CO]);
  r = await postBody(U.T_ADMIN, 'fct_lists', { rid: ridV, ops: [{ op: 'rename', list: 'suppliers', match: 'vole', to: 'Wren' }] });
  assert('…a rename whose orders were busy, sent again after its tombstone was swept (the old name not listed): the orders follow', busyFirst
    && r.body.replayed === true && R0(r).pos === 1 && same(R0(r).po_ids, ['vpo1']) && (await blob('fct_purchase_orders:turf'))[0].supplier === 'Wren', show(r));

  // A unit setting for a key the page read as absent.
  await seedKey('fct_soe_units', { 'Sod||A': 'SY' });
  r = await post(U.T_L3, 'fct_soe_units', [{ op: 'set', list: '', match: 'Sod||B', value: 'SF' }]);
  assert('a unit set for a key not stored, sent with no expect (a new setting): made (before: 400 "set needs expect")', r.statusCode === 200
    && st(r) === 'ok' && R0(r).entry === 'SF' && same(await blob('fct_soe_units'), { 'Sod||A': 'SY', 'Sod||B': 'SF' }), show(r));
  r = await post(U.T_L3, 'fct_soe_units', [{ op: 'set', list: '', match: 'Sod||C', value: 'TON', expect: null },
    { op: 'set', list: '', match: 'Sod||D', value: 'LF', expect: '' }]);
  assert('…with expect null or "": made (before: answered Deleted, nothing written)', st(r) === 'ok,ok'
    && same(await blob('fct_soe_units'), { 'Sod||A': 'SY', 'Sod||B': 'SF', 'Sod||C': 'TON', 'Sod||D': 'LF' }), show(r));
  r = await post(U.T_L3, 'fct_soe_units', [{ op: 'set', list: '', match: 'Sod||A', value: 'CY' }]);
  assert('…a key someone set meanwhile, sent as new: Conflict with the stored value, nothing written', st(r) === 'Conflict' && R0(r).entry === 'SY'
    && (await blob('fct_soe_units'))['Sod||A'] === 'SY', show(r));
  await post(U.T_L3, 'fct_soe_units', [{ op: 'remove', list: '', match: 'Sod||C', expect: 'TON' }]);
  r = await post(U.T_L3, 'fct_soe_units', [{ op: 'set', list: '', match: 'Sod||C', value: 'SY', expect: 'TON' }]);
  assert('…an edit of a setting cleared meanwhile (expect the value it was read as): Deleted, not made again', st(r) === 'Deleted'
    && !('Sod||C' in await blob('fct_soe_units')), show(r));
  r = await post(U.T_L3, 'fct_soe_units', [{ op: 'set', list: '', match: 'Sod||C', value: 'SY' }]);
  assert('…a new setting of a cleared key, read as absent: made, its tombstone lifted', st(r) === 'ok'
    && (await blob('fct_soe_units'))['Sod||C'] === 'SY' && !(await tombOf('fct_soe_units/', 'Sod||C')), show(r));

  // A rid used again for other operations.
  await seedKey('fct_paving_lists', LISTS({ field_types: ['A'] }));
  const ridR = newRid();
  r = await postBody(U.P_L3, 'fct_paving_lists', { rid: ridR, ops: [{ op: 'add', list: 'field_types', entry: 'B' }] });
  const rec = await receiptOf(ridR);
  r = await postBody(U.P_L3, 'fct_paving_lists', { rid: ridR, ops: [{ op: 'add', list: 'field_types', entry: 'C' },
    { op: 'remove', list: 'field_types', match: 'a' }] });
  assert('a rid sent again with other operations: 409 Refused, none of them applied, logged (before: answered replayed ok from the '
    + 'first request\'s receipt)', r.statusCode === 409 && same(r.body, JV.REFUSED) && same((await blob('fct_paving_lists')).field_types, ['A', 'B'])
    && rec && /^[0-9a-f]{16}$/.test(String(rec.snapshot.ops)) && warned.some(w => w.includes(ridR) && /other operations/.test(w)), show(r));
  r = await postBody(U.P_L3, 'fct_paving_lists', { rid: ridR, ops: [{ op: 'add', list: 'field_types', entry: 'B' }] });
  assert('…the same operations again: replayed', r.body.replayed === true && st(r) === 'ok', show(r));
  const ridM = `mathis.${hex32()}`;
  await post(U.P_L3, 'fct_paving_lists', [{ op: 'add', list: 'field_types', entry: 'Clay' }]);
  r = await postBody(U.P_L3, 'fct_paving_lists', { rid: ridM, atomic: true, ops: [{ op: 'remove', list: 'field_types', match: 'clay', expect: 'Clay' }] }, { mathis: true });
  const ridMOk = st(r) === 'ok';
  r = await postBody(U.P_L3, 'fct_paving_lists', { rid: ridM, atomic: true, ops: [{ op: 'remove', list: 'field_types', match: 'clay', expect: 'CLAY' }] }, { mathis: true });
  assert('…the same operations read afresh (a Mathis card confirmed again, its remove\'s expect read again): replayed', ridMOk
    && r.body.replayed === true && st(r) === 'ok', show(r));

  // The connection lost as the write answered, and a failure before it.
  await seedKey('fct_kiewit_lists', LISTS({ field_types: ['A'] }));
  const ridL = newRid();
  before = async (text, values) => {
    if (/WITH w AS \(\s*UPDATE app_data/.test(text)) {
      before = null;
      await pool.query(text, values);
      throw new Error('Connection terminated unexpectedly');
    }
    return null;
  };
  r = await postBody(U.K_L3, 'fct_kiewit_lists', { rid: ridL, ops: [{ op: 'add', list: 'field_types', entry: 'B' }] });
  before = null;
  assert('the connection lost once the write was sent: 503 saying it may not have been saved (before: "nothing was saved"), and it was',
    r.statusCode === 503 && r.body.error === 'Unavailable' && r.body.detail === MAYBE_SAVED
    && same((await blob('fct_kiewit_lists')).field_types, ['A', 'B']), show(r));
  r = await postBody(U.K_L3, 'fct_kiewit_lists', { rid: ridL, ops: [{ op: 'add', list: 'field_types', entry: 'B' }] });
  assert('…sent again: replayed ok, applied once', r.body.replayed === true && st(r) === 'ok'
    && same((await blob('fct_kiewit_lists')).field_types, ['A', 'B']), show(r));
  before = text => { if (/FROM \(SELECT 1\) AS one/.test(text)) throw new Error('Connection terminated unexpectedly'); return null; };
  r = await post(U.K_L3, 'fct_kiewit_lists', [{ op: 'add', list: 'field_types', entry: 'C' }]);
  before = null;
  assert('…a failure before any write: 503 saying nothing was saved', r.statusCode === 503 && r.body.detail === NOT_SAVED
    && same((await blob('fct_kiewit_lists')).field_types, ['A', 'B']), show(r));

  // __proto__.
  await seedKey('fct_soe_units', { 'Sod||A': 'SY' });
  const v0 = await dbVersion('fct_soe_units');
  r = await post(U.T_L3, 'fct_soe_units', [{ op: 'add', list: '', entry: { key: '__proto__', value: { x: 1 } } }]);
  const r2 = await post(U.T_L3, 'fct_soe_units', [{ op: 'set', list: '', match: '__proto__', value: 'X' }]);
  const r3 = await post(U.T_SALES, 'fct_crm_people', [{ op: 'add', list: '', entry: JSON.parse('{"id": "pp1", "__proto__": {"a": 1}}') }]);
  assert('a map key or field named __proto__: 400, nothing written (before: answered ok, a new version and a receipt, and nothing stored)',
    r.statusCode === 400 && r2.statusCode === 400 && r3.statusCode === 400 && await dbVersion('fct_soe_units') === v0, show(r) + show(r2) + show(r3));
  await seedKey('fct_soe_units', JSON.parse('{"Sod||A": "SY", "__proto__": "Q"}'));
  r = await post(U.T_L3, 'fct_soe_units', [{ op: 'set', list: '', match: 'Sod||A', value: 'CY', expect: 'SY' }]);
  const text = await raw('fct_soe_units');
  assert('…a map stored with such a key (a whole save) keeps it when another key is set (before: dropped by the copy)', st(r) === 'ok'
    && /"__proto__": "Q"/.test(text) && /"Sod\|\|A": "CY"/.test(text), show(r) + text);

  // The wait after a miss.
  await seedKey('fct_mansio_lists', LISTS({ field_types: ['A'] }));
  const bump = name => other.query(`UPDATE app_data SET value = jsonb_set(value, '{field_types}', (value->'field_types') || to_jsonb($2::text)),
    updated_at = clock_timestamp() WHERE key = $1`, [S('fct_mansio_lists'), name]);
  const waits = [];
  hooks._retryWait = (ms, attempt) => { waits.push({ ms, attempt }); return Promise.resolve(); };
  hooks._beforeWrite = async ({ attempt }) => { if (attempt < 3) await bump('C' + attempt); };
  r = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'add', list: 'field_types', entry: 'Mine' }]);
  hooks._retryWait = null; hooks._beforeWrite = null;
  assert('after each miss, a wait of a random length up to 30, 60, 120 ms before the next attempt (before: none, so requests that missed '
    + 'together read and missed together again)', st(r) === 'ok' && same(waits.map(w => w.attempt), [1, 2, 3])
    && waits.every(w => Number.isInteger(w.ms) && w.ms >= 0 && w.ms < 15 * 2 ** w.attempt)
    && same((await blob('fct_mansio_lists')).field_types, ['A', 'C0', 'C1', 'C2', 'Mine']), show(r) + JSON.stringify(waits));
  const many = await Promise.all(Array.from({ length: 10 }, (_, i) => post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'add', list: 'field_types', entry: 'P' + i }])));
  const stored = (await blob('fct_mansio_lists')).field_types;
  const busy = many.filter(x => x.statusCode === 503 && x.body.error === 'Busy').length;
  console.log(`    (10 adds at once with the real wait: ${busy} answered Busy)`);
  assert('…10 adds at once: each answered ok is stored, none answered Busy is', many.every((x, i) => (x.statusCode === 200 && st(x) === 'ok'
    ? stored.includes('P' + i) : x.statusCode === 503 && !stored.includes('P' + i))), many.map(show).join(' | '));
}

// ── N ────────────────────────────────────────────────────────────────────
async function testNew() {
  console.log('\n[N] the keys, the base, PATCH, unknown keys, shapes, no-store, the other readers');
  const keysOk = ['fct_conschedule_templates', 'fct_kiewit_conschedule_templates', 'fct_mansio_conschedule_templates']
    .every(k => !JV.isVersionedKey(k) && JV.isScheduleKey(k) === false && LE && LE.isListKey(k));
  assert('the templates are list keys, not schedules (Turf, Kiewit, Mansio)', keysOk);
  const notList = ['fct_lucius_config', 'fct_crm_news', 'fct_conschedule_abc', 'fct_project_abc', 'fct_fin_settings', 'fct_cost_rows', 'fct_quarry_lists'];
  assert('…and these are not', LE && notList.every(k => !LE.isListKey(k)) && ALL_LIST_KEYS.every(([k]) => LE.isListKey(k)));
  let r = await put(U.T_SALES, 'fct_crm_people', { value: [], baseVersion: 'nope' });
  const r2 = await put(U.T_SALES, 'fct_crm_people', { value: [], baseVersion: await dbVersion('fct_crm_people'), baseUpdatedAt: new Date().toISOString() });
  assert('a base that is no version, or sent with baseUpdatedAt: 400', r.statusCode === 400 && r2.statusCode === 400 && /one base/i.test(r2.body.error || ''), show(r) + show(r2));

  await seedKey('fct_kiewit_lists', LISTS({ field_types: ['A', 'B'] }));
  const stale = await dbVersion('fct_kiewit_lists');
  await q(`UPDATE app_data SET updated_at = clock_timestamp() WHERE key = $1`, [S('fct_kiewit_lists')]);
  const v1 = await dbVersion('fct_kiewit_lists');
  r = await patch(U.K_L3, 'fct_kiewit_lists', { fields: { job_classes: ['X'] }, baseVersion: stale });
  assert('a partial update on a stale base: Conflict in the list\'s words, nothing written', r.statusCode === 409 && r.body.detail === LIST_CONFLICT
    && await dbVersion('fct_kiewit_lists') === v1, show(r));
  r = await patch(U.K_L3, 'fct_kiewit_lists', { fields: { job_classes: ['X'] }, baseVersion: v1 }, { query: V1 });
  assert('…on the current base: merged, its version answered with versions=1', r.statusCode === 200 && r.body.version === await dbVersion('fct_kiewit_lists')
    && same((await blob('fct_kiewit_lists')).job_classes, ['X']), show(r));
  // A Turf CRM key: G5 changed this from Kiewit's, whose merge is now
  // refused 403 "This division has no CRM" before its base is weighed.
  await seedKey('fct_crm_touches', [{ id: 'k1' }]);
  r = await patch(U.T_L3, 'fct_crm_touches', { fields: { a: 1 }, baseVersion: await dbVersion('fct_crm_touches') });
  assert('…into a list that is no object, at its current base: 404 Not found', r.statusCode === 404 && r.body.error === 'Not found', show(r));
  await dropKey('fct_kiewit_soe_units');
  r = await patch(U.K_L3, 'fct_kiewit_soe_units', { fields: { a: 1 }, baseVersion: v1 });
  assert('…into no list: 404 Not found', r.statusCode === 404, show(r));

  r = await post(U.T_ADMIN, 'fct_nope', [{ op: 'add', list: '', entry: 'x' }]);
  const r3 = await post(U.T_ADMIN, 'fct_cost_rows', [{ op: 'add', list: '', entry: 'x' }]);
  const r4 = await post(U.T_ADMIN, 'fct_purchase_orders', [{ op: 'add', list: '', entry: 'x' }]);
  assert('an unknown key: 400 Unknown key; a key that is no list: 404 Not a list', r.statusCode === 400 && /Unknown key/.test(r.body.error)
    && r3.statusCode === 404 && r3.body.error === 'Not a list' && r4.statusCode === 404, show(r) + show(r3));

  await seedKey('fct_crm_fields', {});
  await seedKey('fct_paving_lists', []);
  const vf = await dbVersion('fct_crm_fields'), vl = await dbVersion('fct_paving_lists');
  const ridS = newRid();
  r = await postBody(U.T_SALES, 'fct_crm_fields', { rid: ridS, ops: [{ op: 'add', list: '', entry: { id: 'f' } }] });
  const r5 = await post(U.P_L3, 'fct_paving_lists', [{ op: 'add', list: 'field_types', entry: 'F' }]);
  await seedKey('fct_mansio_lists', LISTS({ field_types: { a: 1 } }));
  const r6 = await post(U.T_ADMIN, 'fct_mansio_lists', [{ op: 'add', list: 'field_types', entry: 'F' }]);
  assert('a stored value of another shape (a CRM list stored as {}, a lists record as [], a list in it that is no list): Refused, nothing written, no receipt',
    [r, r5, r6].every(x => x.statusCode === 409 && same(x.body, JV.REFUSED)) && await dbVersion('fct_crm_fields') === vf
    && await dbVersion('fct_paving_lists') === vl && !(await receiptOf(ridS)), show(r) + show(r5) + show(r6));

  const answers = [
    await post(U.T_ADMIN, 'fct_cost_rows', [{ op: 'add', list: '', entry: 'x' }]),
    await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'field_types', entry: 'NS' }]),
    await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'nope', entry: 'x' }]),
    await post(U.T_L2, 'fct_lists', [{ op: 'add', list: 'employees', entry: { name: 'x' } }]),
    await post(U.T_ADMIN, 'fct_lists', [{ op: 'add', list: 'field_types', entry: 'x' }], {}, { rev: 5 }),
    await post(U.T_ADMIN, 'fct_lists', Array.from({ length: 2001 }, () => ({ op: 'add', list: 'field_types', entry: 'x' }))),
    r,
  ];
  assert('every answer of the endpoint is not kept by the browser (no-store)', answers.every(x => /no-store/.test(x.headers['cache-control'] || '')),
    answers.map(x => `${x.statusCode}:${x.headers['cache-control']}`).join(' '));

  // Every other reader of record_tombstones names the kinds it reads.
  const files = [];
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).forEach(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); } else if (/\.js$/.test(e.name)) files.push(p);
  });
  walk(path.join(ROOT, 'api'));
  const loose = [];
  for (const f of files) {
    if (/list-entries\.js$/.test(f)) continue;
    const src = fs.readFileSync(f, 'utf8');
    const re = /sql`([\s\S]*?)`/g;
    let m;
    while ((m = re.exec(src))) {
      const text = m[1];
      if (!/record_tombstones/.test(text) || !/\b(SELECT|DELETE|UPDATE)\b/i.test(text)) continue;
      if (/INSERT INTO record_tombstones/i.test(text) && !/\b(SELECT|DELETE|UPDATE)\b[\s\S]*record_tombstones/i.test(text.replace(/INSERT INTO record_tombstones[\s\S]*/i, ''))) continue;
      if (!/\bkind\s*(=|IN\b|<>)/i.test(text)) loose.push(path.relative(ROOT, f) + ': ' + text.slice(0, 120).replace(/\s+/g, ' '));
    }
  }
  assert('every other statement that reads or deletes record_tombstones names its kind, so it never reads list_entry or list_req',
    files.length > 50 && !loose.length, loose.join(' | '));
  if (LE) {
    const n0 = statements.length;
    delete require.cache[require.resolve(path.join(ROOT, 'api/lib/list-entries.js'))];
    delete require.cache[require.resolve(path.join(ROOT, 'api/lib/supplier-rename.js'))];
    require(path.join(ROOT, 'api/lib/list-entries.js'));
    require(path.join(ROOT, 'api/lib/supplier-rename.js'));
    assert('api/lib/list-entries.js and api/lib/supplier-rename.js run no statement when they are required', statements.length === n0);
  } else assert('api/lib/list-entries.js runs no statement when it is required', false, 'missing');
}

async function main() {
  await other.connect();
  await setup();
  try {
    // Each part on its own: one that stops does not stop the rest.
    for (const t of [testEachOp, testMiss, testExpectAge, testDuplicates, testTombstones, testComposite, testLevels, testRegister,
      testRemoveRule, testOldPage, testReads, testContactsRoute, testWholeSaves, testMirrorAndReaders, testReceipts, testWholeOnBase,
      testSkippedBareTooLarge, testRemoveExpect, testUnmovedMiss, testReviewFixes, testNew]) {
      try { await t(); } catch (err) {
        failed++;
        console.error(`  ✗ ${t.name} stopped:`, err && err.stack);
      } finally { hooks._beforeWrite = null; hooks._breakTombstone = false; hooks._retryWait = null; before = null; }
    }
  } finally {
    hooks._beforeWrite = null; hooks._breakTombstone = false; hooks._retryWait = null; before = null;
    await teardown();
    await other.end();
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main();
