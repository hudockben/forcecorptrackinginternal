#!/usr/bin/env node
'use strict';
/**
 * Quarry Sales Tracking lines changed one line at a time, or several all or
 * nothing (7B-1: api/lib/quarry-entries.js, blob-entries.js runOps and the
 * restore guard), through the real api/data/[key].js and
 * api/quarry-sales-submissions.js on a test database (PG_TEST_URL) with real
 * logins (requireAuth reads the users row).
 *
 * Run: PG_TEST_URL=postgres://…/q7_e1_test node scripts/test-quarry-entries-sql.js
 *
 * On the code before 7B-1 the POST is answered 404 "Not a list", the engine
 * puts back a scale-house sale its remover's login asks for, and the Quarry
 * page floors do not exist: those checks fail there. Every name below is made
 * up.
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');
const { Pool, types } = require('pg');
types.setTypeParser(1082, v => v);          // a DATE as the serverless driver hands it: 'YYYY-MM-DD'

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'quarry-entries-test-secret';
process.env.DATABASE_URL = URL;
const jwt = require('jsonwebtoken');

const CO = 'Q7BTEST';
const CO2 = 'Q7BTEST2';
const SK = 'fct_quarry_sales';
const S = (key, co = CO) => `${co}:${key}`;
const pool = new Pool({ connectionString: URL, max: 10 });

const statements = [];
const sqlTag = async (strings, ...values) => {
  let t;
  if (typeof strings === 'string') { t = strings; values = values[0] || []; }
  else t = strings.reduce((q, s, i) => q + s + (i < values.length ? '$' + (i + 1) : ''), '');
  statements.push({ text: t, values });
  return (await pool.query(t, values)).rows;
};
const ROOT = path.resolve(__dirname, '..');
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => sqlTag };
  return origLoad.apply(this, arguments);
};
// The module 7B-1 adds: missing before it, so each check that needs it fails there rather than the whole run.
const opt = p => {
  try { return require(path.join(ROOT, p)); } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(path.basename(p))) return null;
    throw err;
  }
};
const E = require(path.join(ROOT, 'api/lib/blob-entries.js'));
const IS = require(path.join(ROOT, 'api/lib/injected-stores.js'));
const PR = require(path.join(ROOT, 'api/lib/page-rev.js'));
const QE = opt('api/lib/quarry-entries.js');
const IDCHECK = opt('scripts/quarry-id-check.js');
const H = require(path.join(ROOT, 'api/data/[key].js'));
const SUB = require(path.join(ROOT, 'api/quarry-sales-submissions.js'));
const INVOKE = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'));
const { requireFn } = require(path.join(ROOT, 'scripts/lib/fn-source.js'));
const QUARRY_PAGE = fs.readFileSync(path.join(ROOT, 'quarry.html'), 'utf8');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 900) : ''}`); }
}
const show = r => (r ? `${r.statusCode} ${JSON.stringify(r.body)}` : String(r));
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const warned = [];
const CONSOLE = { warn: console.warn, error: console.error, log: console.log };
let quietDepth = 0;
const quiet = async fn => {
  if (quietDepth++ === 0) {
    console.warn = (...a) => { warned.push(a.map(String).join(' ')); };
    console.error = (...a) => { warned.push(a.map(String).join(' ')); };
    console.log = () => {};
  }
  try { return await fn(); } finally { if (--quietDepth === 0) Object.assign(console, CONSOLE); }
};
const STAMPS = ['_c', '_t', '_l', '_r', '_a', '_ab'];
const hasStamp = e => e && typeof e === 'object' && STAMPS.some(k => Object.prototype.hasOwnProperty.call(e, k));

// ── Calls ────────────────────────────────────────────────────────────────
function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
const MATHIS_CALL = Symbol.for('fct.mathis-call');
async function call(handler, method, query, { user, body, mathis, rev } = {}) {
  const res = fakeRes();
  const headers = {};
  if (user) headers.authorization = 'Bearer ' + user.token;
  // A page sends its build (the Quarry page's is 1 since 7B-2, Mathis's
  // invoke.js PAGE_REV); rev: null sends none, as a page from before 7B-2.
  const sent = rev === undefined ? (mathis ? INVOKE.PAGE_REV : 1) : rev;
  if (sent !== null) headers['x-fct-page-rev'] = String(sent);
  try {
    const req = { method, query, body: body === undefined ? {} : body, headers };
    if (mathis) req[MATHIS_CALL] = true;
    await quiet(() => handler(req, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message, stack: err.stack };
  }
  return res;
}
const post = (user, body, o = {}) => call(H, 'POST', { key: SK }, { user, body, mathis: o.mathis, rev: o.rev });
const put = (user, value, o = {}) => call(H, 'PUT', Object.assign({ key: SK }, o.query || {}), { user, body: { value }, rev: o.rev });
const patch = (user, fields) => call(H, 'PATCH', { key: SK }, { user, body: { fields } });
const get = (user) => call(H, 'GET', { key: SK }, { user });
const sub = (user, method, query, body) => call(SUB, method, query, { user, body });
let ridN = 0;
const newRid = () => `tqe${process.pid}.${++ridN}`;
const mathisRid = () => `mathis.${require('crypto').randomBytes(16).toString('hex')}`;

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  L1: { co: CO, roles: { quarry: 'level1' } },
  L2: { co: CO, roles: { quarry: 'level2' } },
  L3: { co: CO, roles: { quarry: 'level3' } },
  L3B: { co: CO, roles: { quarry: 'level3' } },
  ADMIN: { co: CO, roles: { quarry: 'admin' }, role: 'admin' },
  PLAT: { co: CO, roles: {}, platform: true },
  QS: { co: CO, roles: { quarry_sales: 'level1' } },           // the scale house: Quarry Sales only
  IC: { co: CO, roles: { intercompany: 'level2' } },
  PAVER: { co: CO, roles: { paving: 'level2' } },
  // Company two: a login with the same username as L3's.
  TWIN: { co: CO2, roles: { quarry: 'level3' }, username: 'q7e_l3' },
};
const U = {};

async function teardown() {
  for (const co of [CO, CO2]) {
    try { await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [co + ':%']); } catch { /* not in this schema */ }
    for (const t of ['record_tombstones', 'record_tombstone_rejects', 'quarry_sales_entries', 'quarry_sales_submissions']) {
      try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [co]); } catch { /* not in this schema */ }
    }
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [co + ':%']);
    await q(`DELETE FROM users WHERE company_code = $1`, [co]);
    await q(`DELETE FROM companies WHERE code = $1`, [co]);
  }
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Company One', $2)`, [CO, ['quarry', 'quarry_sales', 'intercompany', 'paving']]);
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Company Two', $2)`, [CO2, ['quarry']]);
  for (const [name, p] of Object.entries(PEOPLE)) {
    const username = p.username || ('q7e_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, p.co, p.role || 'level1', Boolean(p.platform), JSON.stringify(p.roles)]);
    const token = jwt.sign({ userId: row.id, username, companyCode: p.co, role: p.role || 'level1' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, token, username, co: p.co };
  }
}

// ── Records ──────────────────────────────────────────────────────────────
const blob = async (co = CO) => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [S(SK, co)]); return r.length ? r[0].value : undefined; };
const VERSION_TEXT = `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const ver = async (co = CO) => { const r = await q(`SELECT ${VERSION_TEXT} AS v FROM app_data WHERE key = $1`, [S(SK, co)]); return r.length ? r[0].v : null; };
const seed = (value, co = CO) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - interval '1 minute')
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(SK, co), JSON.stringify(value)]);
const fresh = async () => {
  for (const co of [CO, CO2]) {
    await q(`DELETE FROM app_data WHERE key = $1`, [S(SK, co)]);
    await q(`DELETE FROM record_tombstones WHERE company_code = $1`, [co]);
    await q(`DELETE FROM quarry_sales_entries WHERE company_code = $1`, [co]);
  }
};
const tombOf = async (id, co = CO) => (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'quarry_sale' AND scope = $2 AND record_id = $3`, [co, SK, id]))[0];
const notesOf = () => q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'quarry_sale_was' ORDER BY deleted_at`, [CO]);
const mirror = async (id, co = CO) => (await q(`SELECT * FROM quarry_sales_entries WHERE company_code = $1 AND id = $2`, [co, id]))[0];
const mirrorIds = async (co = CO) => (await q(`SELECT id FROM quarry_sales_entries WHERE company_code = $1 ORDER BY id`, [co])).map(r => r.id);
const lineOf = (v, id) => (Array.isArray(v) ? v.find(e => e && e.id === id) : undefined);
const idsOf = v => (Array.isArray(v) ? v.map(e => e && e.id) : []);
const isWrite = t => /WITH s AS \(/.test(t) && /blob_write_leases/.test(t) && /INSERT INTO app_data/.test(t);
const writes = () => statements.filter(s => isWrite(s.text)).length;
const num = v => (v === null || v === undefined ? null : Number(v));

const line = (id, extra = {}) => Object.assign({
  id, date: '2026-12-02', locationId: 'loc-1', locationName: 'Sample Pit One', employeeId: 'emp-1', employeeName: 'Test Foreman One',
  customerId: 'cus-1', customerName: 'Sample Customer A', productId: 'prd-1', productName: 'Sample Quarry Product',
  tons: 22, payment: 'Cash', pricePerTon: 18.5,
}, extra);
// A row as a page sends it: with an id only where `extra` names one.
const rowOf = (extra = {}) => { const l = line(null, extra); if (!Object.prototype.hasOwnProperty.call(extra, 'id')) delete l.id; return l; };

// A scale-house sale as the injector writes it (quarry-sales-submissions.js injectSalesRow).
const saleSub = (id, extra = {}) => Object.assign({
  id, work_date: '2026-12-03', location_id: 'loc-1', location_name: 'Sample Pit One', employee_id: 'emp-1', employee_name: 'Test Foreman One',
  customer_id: 'cus-2', customer_name: 'Sample Customer B', product_id: 'prd-1', product_name: 'Sample Quarry Product',
  tons: 12, price_per_ton: 20, payment: 'Credit',
}, extra);

async function group(name, fn) {
  console.log(`\n[${name}]`);
  try { await fn(); } catch (err) { assert(`${name}: ran through`, false, err && err.stack); }
  finally { E.hooks._beforeWrite = null; E.hooks._retryWait = null; }
}

// ── The floors (no database) ────────────────────────────────────────────
function testFloors() {
  const floors = PR.MIN_QUARRY_REV;
  assert('page-rev.js has the Quarry page floors: Sales Tracking takes build 1 on (7B-2), nothing else listed',
    floors && typeof floors === 'object' && JSON.stringify(floors) === JSON.stringify({ [SK]: 1 }) && typeof PR.minQuarryRevFor === 'function'
    && PR.minQuarryRevFor(SK) === 1 && PR.minQuarryRevFor('fct_quarry_daily') === 0, JSON.stringify(floors));
  const rev = Number(INVOKE.PAGE_REV);
  const all = [PR.MIN_PAGE_REV, PR.MIN_LIST_REV].concat(Object.values(floors || {}));
  assert('Mathis\'s page build is at or above every floor, the Quarry page\'s included, so a later raise never shuts it out',
    Number.isInteger(rev) && all.every(f => rev >= f) && /MIN_QUARRY_REV/.test(fs.readFileSync(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'), 'utf8')),
    `${INVOKE.PAGE_REV} vs ${JSON.stringify(all)}`);
  assert('the Mathis limit is ten lines (OQ1) and a page\'s is list-entries\' 2000 ops in a body of 1 MiB',
    QE && QE.MATHIS_MAX_LINES === 10 && QE.MAX_OPS === 2000 && QE.MAX_BODY_BYTES === 1024 * 1024, QE && JSON.stringify([QE.MATHIS_MAX_LINES, QE.MAX_OPS, QE.MAX_BODY_BYTES]));
  assert('Sales Tracking\'s store names the page\'s fields, extended in place', Array.isArray(IS.QUARRY_SALE.pageFields)
    && ['id', 'date', 'locationId', 'locationName', 'employeeId', 'employeeName', 'customerId', 'customerName', 'productId', 'productName', 'tons', 'payment', 'pricePerTon']
      .every(f => IS.QUARRY_SALE.pageFields.includes(f)), JSON.stringify(IS.QUARRY_SALE.pageFields));
}

// ── Add, set, remove, restore ───────────────────────────────────────────
async function testRoundTrip() {
  await fresh();
  const id = '1767225600000-abcde';
  let r = await post(U.L2, { op: 'add', row: Object.assign(rowOf({ tons: '22', id }), { _l: 'made-up', _t: 'made-up' }) });
  let v = await blob();
  const stored = lineOf(v, id);
  assert('an add lands: the line as the page keeps it (tons a number), answered { ok, op, id, row, version } without stamps',
    r.statusCode === 200 && r.body.ok === true && r.body.op === 'add' && r.body.id === id && r.body.row && r.body.row.tons === 22
    && !hasStamp(r.body.row) && typeof r.body.version === 'string', show(r));
  assert('…stored with the server\'s own stamps, never the ones the request carried',
    stored && stored._c === r.body.version && stored._t === r.body.version && stored._l === r.body.version && stored.tons === 22, JSON.stringify(v));
  let m = await mirror(id);
  assert('…and the mirror (quarry_sales_entries) has it, total worked out', m && num(m.tons) === 22 && num(m.price_per_ton) === 18.5
    && num(m.total) === 407 && m.date === '2026-12-02' && m.customer_name === 'Sample Customer A', JSON.stringify(m));
  r = await post(U.L2, { op: 'set', id, fields: { tons: 24 } });
  v = await blob();
  const notes = await notesOf();
  m = await mirror(id);
  assert('a set lands on that line only, with a history note of before and after',
    r.statusCode === 200 && lineOf(v, id).tons === 24 && lineOf(v, id)._t === r.body.version
    && notes.length === 1 && notes[0].record_id === id && JSON.stringify(notes[0].snapshot.before) === '{"tons":22}'
    && JSON.stringify(notes[0].snapshot.after) === '{"tons":24}', show(r) + JSON.stringify(notes));
  assert('…and the mirror follows (tons 24, total 444)', m && num(m.tons) === 24 && num(m.total) === 444, JSON.stringify(m));
  r = await post(U.L2, { op: 'add', row: rowOf({ customerName: 'Sample Customer B' }) });
  const made = r.body && r.body.id;
  assert('an add without an id gets one the server makes, in the page\'s shape', r.statusCode === 200 && /^\d+-s[0-9a-f]{8}$/.test(made || '')
    && lineOf(await blob(), made), show(r));
  r = await post(U.L2, { op: 'remove', id });
  v = await blob();
  const t = await tombOf(id);
  assert('a remove takes the line, with a quarry_sale tombstone (the line, the login, via op)',
    r.statusCode === 200 && r.body.op === 'remove' && r.body.row === null && !lineOf(v, id) && t && t.deleted_by === U.L2.username
    && t.via === 'op' && t.snapshot && t.snapshot.tons === 24, show(r) + JSON.stringify(t));
  assert('…and the mirror lets it go', !(await mirror(id)));
  const before = await ver();
  r = await post(U.L3, { op: 'restore', id });
  assert('a restore by another login than the one that removed it: refused, nothing written',
    r.statusCode === 409 && r.body.error === 'Refused' && /Only the person who removed/.test(r.body.detail) && (await ver()) === before, show(r));
  r = await post(U.L2, { op: 'restore', id });
  v = await blob();
  assert('a restore by the login that removed it, within the day: back, _r stamped, the tombstone lifted, the mirror has it again',
    r.statusCode === 200 && lineOf(v, id) && lineOf(v, id)._r === r.body.version && lineOf(v, id).tons === 24 && !(await tombOf(id))
    && (await mirror(id)), show(r));
  await post(U.L2, { op: 'remove', id });
  await q(`UPDATE record_tombstones SET deleted_at = clock_timestamp() - interval '25 hours' WHERE company_code = $1 AND kind = 'quarry_sale' AND record_id = $2`, [CO, id]);
  r = await post(U.L2, { op: 'restore', id });
  assert('…and not after 24 hours', r.statusCode === 409 && /Only the person who removed/.test(r.body.detail) && !lineOf(await blob(), id), show(r));
  const w0 = writes();
  const v0 = await ver();
  r = await post(U.L1, { op: 'which-removed', ids: [id, made, 'never-there'] });
  assert('which-removed names the removed line and not a live one, and writes nothing',
    r.statusCode === 200 && JSON.stringify(r.body.removed) === JSON.stringify([id]) && writes() === w0 && (await ver()) === v0, show(r));
  r = await post(U.L2, { op: 'add', row: rowOf({ id }) });
  assert('an add of a removed line\'s id is refused while its tombstone stands', r.statusCode === 409 && /was removed/.test(r.body.detail), show(r));
  r = await post(U.L2, { op: 'set', id: 'nobody', fields: { tons: 1 } });
  assert('a set of a line that is not there: Gone', r.statusCode === 409 && r.body.error === 'Gone', show(r));
}

// ── Rids and expect ─────────────────────────────────────────────────────
async function testRids() {
  await fresh();
  const rid = newRid();
  const body = { rid, op: 'add', row: rowOf({ id: 'rid-1' }) };
  const a = await post(U.L2, body);
  const b = await post(U.L2, body);
  assert('the same rid twice gives one line (the second answered from the receipt)',
    a.statusCode === 200 && b.statusCode === 200 && b.body.replayed === true && b.body.id === 'rid-1' && b.body.version === a.body.version
    && idsOf(await blob()).filter(x => x === 'rid-1').length === 1, show(a) + show(b));
  const c = await post(U.L2, { rid, op: 'add', row: rowOf({ id: 'rid-2' }) });
  assert('the same rid for another change: refused', c.statusCode === 409 && /already used/.test(c.body.detail) && !lineOf(await blob(), 'rid-2'), show(c));
  const d = await post(U.L3, body);
  assert('another login\'s rid: refused', d.statusCode === 409 && d.body.error === 'Refused', show(d));
  const v0 = await ver();
  const e = await post(U.L2, { rid: mathisRid(), op: 'add', row: rowOf({ id: 'rid-3' }) });
  assert('a Mathis card\'s rid sent by a page: refused, nothing written', e.statusCode === 400 && /mathis\./.test(e.body.detail) && (await ver()) === v0, show(e));
  const f = await post(U.L2, { op: 'set', id: 'rid-1', fields: { tons: 30 }, expect: line('rid-1') });
  assert('expect from a page: refused (a page names the fields it changes)', f.statusCode === 400 && /Mathis only/.test(f.body.detail), show(f));
  await post(U.L3B, { op: 'set', id: 'rid-1', fields: { tons: 31 } });
  const g = await post(U.L2, { rid: mathisRid(), op: 'set', id: 'rid-1', fields: { tons: 30 }, expect: line('rid-1') }, { mathis: true });
  assert('Mathis\'s expect no longer the line: Conflict, the line as stored sent without the server\'s stamps, nothing written',
    g.statusCode === 409 && g.body.error === 'Conflict' && g.body.row && g.body.row.tons === 31 && !hasStamp(g.body.row) && !('entry' in g.body)
    && lineOf(await blob(), 'rid-1').tons === 31, show(g));
  const h = await post(U.L2, { rid: mathisRid(), op: 'set', id: 'rid-1', fields: { tons: 30 }, expect: line('rid-1', { tons: 31 }) }, { mathis: true });
  assert('…and when it is the line: lands', h.statusCode === 200 && lineOf(await blob(), 'rid-1').tons === 30, show(h));
  const i = await post(U.L2, { op: 'set', id: 'rid-1', fields: { tons: 30 } });
  assert('a set that changes nothing writes nothing and says so', i.statusCode === 200 && i.body.version === h.body.version, show(i));
}

// ── Lines from the Quarry Sales form, payroll's prefixes, fields ────────
async function testServerLines() {
  await fresh();
  await seed([line('own-1')]);
  const row = await quiet(() => SUB._test.injectSalesRow(sqlTag, CO, saleSub(901)));
  const qid = row.id;
  let r = await post(U.L1, { op: 'set', id: qid, fields: { pricePerTon: 21.25 } });
  assert('a scale-house sale (qss-): Price / Ton lands at level 1', r.statusCode === 200 && lineOf(await blob(), qid).pricePerTon === 21.25, show(r));
  r = await post(U.L3, { op: 'set', id: qid, fields: { tons: 99 } });
  assert('…its tons: refused in the page\'s words', r.statusCode === 403 && r.body.detail === 'This sale came from the Quarry Sales form: only Price / Ton can be changed on it here.'
    && lineOf(await blob(), qid).tons === 12, show(r));
  r = await post(U.ADMIN, { op: 'remove', id: qid });
  assert('…its remove: refused, pointing to the ✕ that takes the submission with it', r.statusCode === 403 && /remove it with the ✕/.test(r.body.detail)
    && lineOf(await blob(), qid), show(r));
  r = await post(U.L3, { op: 'add', row: rowOf({ id: 'qss-999-row' }) });
  const r2 = await post(U.L3, { op: 'add', row: rowOf({ id: 'tsq-5-a' }) });
  const r3 = await post(U.L3, { op: 'add', id: 'tst-5-a', row: rowOf() });
  assert('an add with a qss-, tsq- or tst- id: refused', r.statusCode === 403 && r2.statusCode === 403 && r3.statusCode === 403
    && r2.body.detail === 'This row comes from Payroll: change it there.' && !lineOf(await blob(), 'qss-999-row'), show(r) + show(r2) + show(r3));
  r = await post(U.L2, { op: 'add', row: Object.assign(rowOf(), { colour: 'red' }) });
  const r4 = await post(U.L2, { op: 'set', id: 'own-1', fields: { total: 5 } });
  assert('an unknown field: refused, naming it', r.statusCode === 400 && /"colour"/.test(r.body.detail) && r4.statusCode === 400 && /"total"/.test(r4.body.detail), show(r) + show(r4));
  const bad = [
    [{ date: '2026-02-30' }, /real day/], [{ tons: -1 }, /0 or more/], [{ pricePerTon: 'abc' }, /0 or more/],
    [{ payment: 'Check' }, /Cash, Credit/], [{ customerName: 'x'.repeat(201) }, /200/], [{ customerId: 'y'.repeat(81) }, /80/],
  ];
  const outs = [];
  for (const [fields, re] of bad) { const o = await post(U.L2, { op: 'set', id: 'own-1', fields }); outs.push(o.statusCode === 400 && re.test(o.body.detail) ? 'ok' : show(o)); }
  assert('values the page\'s boxes cannot hold: refused in plain words (a false date, a negative, words for a number, a payment, long names)',
    outs.every(x => x === 'ok'), outs.join(' | '));
  r = await post(U.L2, { op: 'set', id: 'own-1', fields: { tons: '', pricePerTon: '17.5', date: '', payment: '' } });
  const l = lineOf(await blob(), 'own-1');
  assert('blanks are \'\', numbers typed as text stored as numbers', r.statusCode === 200 && l.tons === '' && l.pricePerTon === 17.5 && l.date === '' && l.payment === '', show(r) + JSON.stringify(l));
  r = await post(U.L2, { op: 'set', id: 'own-1', fields: { id: 'other' } });
  assert('a line\'s id cannot be changed', r.statusCode === 400 && /id cannot be changed/.test(r.body.detail), show(r));
  r = await post(U.L2, { op: 'restore', id: 'tsq-5-a' });
  assert('a restore of a payroll id: refused before anything is read', r.statusCode === 403 && r.body.detail === 'This row comes from Payroll: change it there.', show(r));
}

// ── A scale-house sale the office removed stays removed (C1, P1) ────────
async function testRemovedSale() {
  await fresh();
  await q(`DELETE FROM quarry_sales_submissions WHERE company_code = $1`, [CO]);
  let r = await sub(U.QS, 'POST', {}, { work_date: '2026-12-04', location_id: 'loc-1', location_name: 'Sample Pit One', employee_id: 'emp-1', employee_name: 'Test Foreman One',
    customer_id: 'cus-2', customer_name: 'Sample Customer B', product_id: 'prd-1', product_name: 'Sample Quarry Product', tons: '14', price_per_ton: '19', payment: 'Cash' });
  const subId = r.body && r.body.entry && r.body.entry.id;
  r = await sub(U.QS, 'POST', { action: 'submit', id: String(subId) }, {});
  const qid = `qss-${subId}-row`;
  assert('setup: the scale house submits a sale, which lands in Sales Tracking', r.statusCode === 200 && lineOf(await blob(), qid), show(r));
  r = await sub(U.L3, 'DELETE', { id: String(subId) });
  const t = await tombOf(qid);
  assert('setup: the office removes it through the submissions endpoint, which leaves a tombstone of the office login\'s',
    r.statusCode === 200 && !lineOf(await blob(), qid) && t && t.deleted_by === U.L3.username, show(r) + JSON.stringify(t));
  const v0 = await ver();
  r = await post(U.L3, { op: 'restore', id: qid });
  assert('the same office login POSTs a restore of it within the day: refused (403), nothing written',
    r.statusCode === 403 && /Quarry Sales form/.test(r.body.detail) && !lineOf(await blob(), qid) && (await ver()) === v0, show(r));
  const e = await quiet(() => E.runOp(sqlTag, S(SK), IS.QUARRY_SALE, { op: 'restore', id: qid }, { who: U.L3.username, userId: U.L3.id, tier: 'level3', rid: newRid() }));
  assert('…and the engine itself refuses it too (every store: an injected line comes back only through its injector)',
    e.status === 403 && e.body && e.body.error === 'Forbidden' && !lineOf(await blob(), qid) && (await ver()) === v0, JSON.stringify(e.body) + ' ' + e.status);
}

// ── Several lines, all or nothing ───────────────────────────────────────
async function testMulti() {
  await fresh();
  await seed([line('m-a'), line('m-b', { tons: 10 }), line('m-c', { tons: 11 })]);
  const v0 = await ver();
  const adds = n => Array.from({ length: n }, (_, i) => ({ op: 'add', row: rowOf({ id: `n-${i + 1}`, tons: i + 1 }) }));
  let r = await post(U.L2, { ops: adds(5).concat([{ op: 'add', row: rowOf({ id: 'qss-77-row' }) }]) });
  assert('five adds and one refused: refused as a whole, naming the op and its line, nothing written',
    r.statusCode === 403 && r.body.at === 5 && r.body.id === 'qss-77-row', show(r));
  assert('…no line of it stored, the version as it was', (await ver()) === v0 && !lineOf(await blob(), 'n-1'), String(await ver()));
  r = await post(U.L2, { ops: adds(2).concat([{ op: 'set', id: 'gone-line', fields: { tons: 1 } }]) });
  assert('an op the engine refuses part-way (a set of a line not there): nothing written, the op named',
    r.statusCode === 409 && r.body.error === 'Gone' && r.body.at === 2 && r.body.id === 'gone-line' && (await ver()) === v0 && !lineOf(await blob(), 'n-1'), show(r));
  const rid = newRid();
  const five = { rid, ops: adds(5) };
  const a = await post(U.L2, five);
  const b = await post(U.L2, five);
  const v = await blob();
  assert('five adds in one request: one write, answered { ok, results, version }; the same rid again is answered from the receipt, not added twice',
    a.statusCode === 200 && Array.isArray(a.body.results) && a.body.results.length === 5 && a.body.results.every(x => x.op === 'add' && x.row && !hasStamp(x.row))
    && b.statusCode === 200 && b.body.replayed === true && b.body.results.length === 5 && idsOf(v).filter(x => /^n-/.test(x)).length === 5
    && (await mirrorIds()).filter(x => /^n-/.test(x)).length === 5, show(a) + show(b));
  const read = await get(U.L2);
  const readAt = read.body.updated_at;
  await new Promise(res => setTimeout(res, 5));
  await post(U.L3B, { op: 'set', id: 'm-a', fields: { tons: 40 } });
  const v1 = await ver();
  r = await post(U.L2, { read: readAt, ops: [{ op: 'remove', id: 'm-a' }, { op: 'remove', id: 'm-b' }] });
  assert('read given, and one named line changed after it: Conflict naming it, nothing written',
    r.statusCode === 409 && r.body.error === 'Conflict' && JSON.stringify(r.body.ids) === '["m-a"]' && /1 line changed since/.test(r.body.detail)
    && (await ver()) === v1 && lineOf(await blob(), 'm-a') && lineOf(await blob(), 'm-b'), show(r));
  r = await post(U.L2, { read: (await get(U.L2)).body.updated_at, ops: [{ op: 'remove', id: 'm-b' }] });
  assert('…on a fresh read: lands', r.statusCode === 200 && !lineOf(await blob(), 'm-b'), show(r));
  r = await post(U.L2, { ops: [{ op: 'add', row: rowOf({ id: 'dup' }) }, { op: 'set', id: 'dup', fields: { tons: 2 } }] });
  assert('a line named by two ops of one request: refused', r.statusCode === 400 && /more than one op/.test(r.body.detail), show(r));

  // Every office line at once (Delete N Rows selecting all), the scale house's line kept.
  await quiet(() => SUB._test.injectSalesRow(sqlTag, CO, saleSub(902)));
  const office = idsOf(await blob()).filter(x => !/^qss-/.test(x));
  const v2 = await ver();
  r = await post(U.L2, { ops: office.map(id => ({ op: 'remove', id })) });
  assert('removing every office line without confirmAll: refused in plain words, nothing written',
    r.statusCode === 409 && r.body.detail === 'This deletes every line on Sales Tracking, so nothing was saved. Confirm that on the page, then send it again.'
    && (await ver()) === v2, show(r));
  const delRid = newRid();
  r = await post(U.L2, { rid: delRid, confirmAll: true, ops: office.map(id => ({ op: 'remove', id })) });
  const left = await blob();
  const tombs = await q(`SELECT record_id FROM record_tombstones WHERE company_code = $1 AND kind = 'quarry_sale' AND record_id = ANY($2)`, [CO, office]);
  assert('…with confirmAll: lands, a tombstone each, the scale house\'s line kept, the mirror rows gone',
    r.statusCode === 200 && idsOf(left).every(x => /^qss-/.test(x)) && idsOf(left).length === 1 && tombs.length === office.length
    && (await mirrorIds()).every(x => /^qss-/.test(x)), show(r) + JSON.stringify(left));
  r = await post(U.L2, { ops: office.map(id => ({ op: 'restore', id, of: delRid })) });
  assert('the page\'s 30-second Undo of that Delete N Rows: every line back in one step (restores naming the delete)',
    r.statusCode === 200 && (await blob()).filter(e => office.includes(e.id)).length === office.length
    && (await mirrorIds()).filter(x => office.includes(x)).length === office.length, show(r));
  r = await post(U.L2, { ops: [{ op: 'remove', id: office[0] }] });
  const r2 = await post(U.L2, { op: 'restore', id: office[0], of: delRid });
  assert('an Undo naming a delete whose tombstone another delete has since replaced: refused',
    r.statusCode === 200 && r2.statusCode === 409 && !lineOf(await blob(), office[0]), show(r2));
  const r3 = await post(U.L2, { op: 'restore', id: office[0], of: rid });
  assert('…and one naming a request that did not delete that line: refused', r3.statusCode === 409
    && r3.body.detail === 'That request did not delete this line, so it was not put back.' && !lineOf(await blob(), office[0]), show(r3));

  // The limits.
  r = await post(U.L2, { rid: mathisRid(), ops: adds(11).map((o, i) => ({ op: 'add', row: rowOf({ id: `mx-${i}` }) })) }, { mathis: true });
  assert('Mathis: eleven lines in one change refused (413), in plain words', r.statusCode === 413 && /up to 10 lines/.test(r.body.detail), show(r));
  r = await post(U.L2, { rid: mathisRid(), ops: adds(10).map((o, i) => ({ op: 'add', row: rowOf({ id: `mx-${i}` }) })) }, { mathis: true });
  assert('Mathis: ten lines in one change land together', r.statusCode === 200 && r.body.results.length === 10 && idsOf(await blob()).filter(x => /^mx-/.test(x)).length === 10, show(r));
  r = await post(U.L2, { ops: Array.from({ length: 50 }, (_, i) => ({ op: 'add', row: rowOf({ id: `pg-${i}` }) })) });
  assert('a page (Bulk Upload) is not held to ten: fifty lines land in one step', r.statusCode === 200 && r.body.results.length === 50, show(r).slice(0, 200));
  r = await post(U.L2, { ops: Array.from({ length: 2001 }, (_, i) => ({ op: 'remove', id: `x-${i}` })) });
  const big = await post(U.L2, { ops: [{ op: 'add', row: rowOf({ customerName: 'x'.repeat(150) }) }].concat(Array.from({ length: 1900 }, (_, i) => ({ op: 'add', row: rowOf({ id: `big-${i}`, productName: 'p'.repeat(190), customerName: 'c'.repeat(190), employeeName: 'e'.repeat(190) }) }))) });
  assert('a page: 2001 ops, or a body over 1 MiB, refused (413) before anything is read', r.statusCode === 413 && big.statusCode === 413, show(r) + show(big).slice(0, 200));
}

// ── Lines without an id of their own (C4, P10) ──────────────────────────
async function testHeal() {
  await fresh();
  const { id: _drop, ...noId } = line('none', { customerName: 'Sample Customer C' });
  await seed([noId, line('dup', { customerName: 'first' }), line('dup', { customerName: 'second' }), line('ok-1'), null]);
  warned.length = 0;
  const w0 = writes();
  let r = await get(U.L2);
  const v = await blob();
  const objs = v.filter(e => e && typeof e === 'object');
  const ids = objs.map(e => e.id);
  const first = objs.find(e => e.customerName === 'first'), second = objs.find(e => e.customerName === 'second');
  const third = objs.find(e => e.customerName === 'Sample Customer C');
  assert('a read finds a line with no id and two sharing one: one write gives each its own, the first keeps its id, nothing else changes',
    writes() - w0 === 1 && new Set(ids).size === 4 && ids.every(Boolean) && first.id === 'dup' && second.id !== 'dup' && third.id
    && v[4] === null && second.tons === 22 && third.customerName === 'Sample Customer C', JSON.stringify(v));
  assert('…logged with the counts', warned.some(w => /healed: gave 2 line\(s\) an id of their own \(1 had none, 1 shared one\)/.test(w)), warned.join(' | '));
  assert('…and the reader is sent the healed list, with its version', r.statusCode === 200 && r.body.value.filter(e => e && e.id).length === 4
    && r.body.value.find(e => e && e.customerName === 'second').id === second.id && r.body.updated_at === new Date(await ver()).toISOString(), show(r));
  assert('…the mirror has each line under its own id', (await mirror(second.id)) && (await mirror(third.id)) && (await mirror('dup')).customer_name === 'first',
    JSON.stringify(await mirrorIds()));
  r = await post(U.L2, { op: 'set', id: second.id, fields: { tons: 5 } });
  const r2 = await post(U.L2, { op: 'set', id: 'dup', fields: { tons: 6 } });
  const v2 = await blob();
  assert('then a set on each lands on the right line', r.statusCode === 200 && r2.statusCode === 200 && lineOf(v2, second.id).customerName === 'second'
    && lineOf(v2, second.id).tons === 5 && lineOf(v2, 'dup').customerName === 'first' && lineOf(v2, 'dup').tons === 6, JSON.stringify(v2));
  const w1 = writes();
  await get(U.L2);
  assert('a second read writes nothing', writes() === w1);
  // An op that finds such a line heals first, then lands.
  await seed([noId, line('ok-2')]);
  r = await post(U.L2, { op: 'set', id: 'ok-2', fields: { tons: 7 } });
  const v3 = await blob();
  assert('an op on a list with a line without an id: healed first, then the op lands', r.statusCode === 200 && v3.every(e => e.id) && lineOf(v3, 'ok-2').tons === 7, show(r) + JSON.stringify(v3));
  if (IDCHECK) {
    await seed([noId, line('d2'), line('d2'), 'junk']);
    const counts = await IDCHECK.countAll((t, vals) => q(t, vals), CO);
    const sales = counts.find(c => c.key === SK);
    assert('scripts/quarry-id-check.js (read only) counts them: 1 without an id, 1 sharing one, 1 not a line', sales && sales.noId === 1 && sales.shared === 1
      && sales.notALine === 1 && sales.lines === 3, JSON.stringify(counts));
  } else assert('scripts/quarry-id-check.js is there', false, 'missing (7B-1 adds it)');
}

// ── The mirror (C10, C19) ───────────────────────────────────────────────
async function testMirror() {
  await fresh();
  await post(U.L2, { op: 'add', row: rowOf({ id: 'last-1' }) });
  const r = await post(U.L2, { op: 'remove', id: 'last-1' });
  assert('removing the last line takes it out of the mirror too (C10)', r.statusCode === 200 && (await blob()).length === 0 && !(await mirror('last-1')), show(r));
  const rid = newRid();
  const a = await post(U.L2, { rid, op: 'add', row: rowOf({ id: 'drop-1', tons: 9 }) });
  await q(`DELETE FROM quarry_sales_entries WHERE company_code = $1 AND id = 'drop-1'`, [CO]);   // its mirror statement never ran (the answer was lost)
  const b = await post(U.L2, { rid, op: 'add', row: rowOf({ id: 'drop-1', tons: 9 }) });
  const m = await mirror('drop-1');
  assert('an answer lost after the write, the rid sent again: answered from the receipt, and the mirror row is there (C19)',
    a.statusCode === 200 && b.statusCode === 200 && b.body.replayed === true && m && num(m.tons) === 9, show(b) + JSON.stringify(m));
  // Another write lands between this write and its mirror statement: the
  // statement misses on the version, reads again, and writes the line as it is.
  await post(U.L2, { op: 'add', row: rowOf({ id: 'race-1', tons: 3 }) });
  const v0 = await ver();
  const written = await blob();
  let bumped = false;
  const runMirror = () => QE.mirrorLines(async (strings, ...values) => {
    const t = strings.reduce((acc, s, i) => acc + s + (i < values.length ? '$' + (i + 1) : ''), '');
    if (!bumped && /INSERT INTO quarry_sales_entries/.test(t)) {
      bumped = true;
      const at = written.findIndex(e => e && e.id === 'race-1');
      await q(`UPDATE app_data SET value = jsonb_set(value, $2::text[], '5'::jsonb), updated_at = clock_timestamp() WHERE key = $1`, [S(SK), [String(at), 'tons']]);
    }
    return sqlTag(strings, ...values);
  }, CO, SK, { ids: ['race-1'], removed: [], value: written, version: v0 });
  await quiet(runMirror);
  assert('a write between a write and its mirror statement: the statement reads again and mirrors the line as stored now',
    bumped && num((await mirror('race-1')).tons) === 5, JSON.stringify(await mirror('race-1')));
}

// ── Two companies, the same username (P11) ──────────────────────────────
async function testTwoCompanies() {
  await fresh();
  const rid = newRid();
  await post(U.L3, { rid, op: 'add', row: rowOf({ id: 'co1-1' }) });
  await post(U.L3, { op: 'remove', id: 'co1-1' });
  await post(U.L3, { op: 'add', row: rowOf({ id: 'co1-2' }) });
  await post(U.L3, { op: 'add', row: rowOf({ id: 'co1-3' }) });
  await post(U.L3, { op: 'remove', id: 'co1-3' });
  let r = await post(U.TWIN, { op: 'restore', id: 'co1-3' });
  assert('a restore in company two of a line company one removed (same username, within the day): Gone, nothing written in either',
    r.statusCode === 409 && r.body.error === 'Gone' && (await blob(CO2)) === undefined && !lineOf(await blob(), 'co1-3') && (await tombOf('co1-3')), show(r));
  r = await call(H, 'GET', { key: SK }, { user: U.TWIN });
  assert('setup: company two\'s login has company one\'s level 3 login\'s username', U.TWIN.username === U.L3.username);
  assert('company two\'s read sees none of company one\'s lines', r.statusCode === 200 && (r.body.value === null || idsOf(r.body.value).length === 0), show(r));
  r = await post(U.TWIN, { rid, op: 'add', row: rowOf({ id: 'co1-1' }) });
  assert('company one\'s rid, sent in company two: a change of company two\'s, not a replay of company one\'s (nor refused as taken)',
    r.statusCode === 200 && r.body.replayed !== true && lineOf(await blob(CO2), 'co1-1') && idsOf(await blob()).includes('co1-2'), show(r));
  await post(U.TWIN, { op: 'remove', id: 'co1-1' });
  r = await post(U.TWIN, { op: 'restore', id: 'co1-2' });
  assert('a restore in company two of a line only company one holds: Gone', r.statusCode === 409 && r.body.error === 'Gone', show(r));
  r = await post(U.L3, { op: 'restore', id: 'co1-1' });
  const one = await blob();
  assert('…and company one\'s own restore brings back company one\'s line (company two\'s tombstone of the same id is its own)',
    r.statusCode === 200 && lineOf(one, 'co1-1') && !lineOf(await blob(CO2), 'co1-1') && (await tombOf('co1-1', CO2)), show(r));
  r = await post(U.TWIN, { op: 'which-removed', ids: ['co1-1', 'co1-2'] });
  assert('which-removed in company two names its own removal only', r.statusCode === 200 && JSON.stringify(r.body.removed) === '["co1-1"]', show(r));
  const m2 = await mirrorIds(CO2);
  assert('each company\'s mirror holds its own lines', !m2.includes('co1-2') && (await mirrorIds()).includes('co1-2'), JSON.stringify(m2));
}

// ── Who may change a line ───────────────────────────────────────────────
async function testWho() {
  await fresh();
  const outs = [];
  for (const n of ['L1', 'L2', 'L3', 'ADMIN', 'PLAT']) {
    const r = await post(U[n], { op: 'add', row: rowOf({ id: `who-${n}`, pricePerTon: 30 }) });
    outs.push(r.statusCode === 200 ? 'ok' : `${n} ${show(r)}`);
  }
  assert('every Quarry level (1, 2, 3, admin) and platform admin adds a line, Price / Ton included', outs.every(x => x === 'ok'), outs.join(' | '));
  const no = [];
  for (const n of ['QS', 'IC', 'PAVER']) {
    const r = await post(U[n], { op: 'add', row: rowOf({ id: `who-${n}` }) });
    const w = await post(U[n], { op: 'which-removed', ids: ['who-L1'] });
    no.push(r.statusCode === 403 && w.statusCode === 403 ? 'ok' : `${n} ${show(r)} ${show(w)}`);
  }
  assert('a Quarry Sales-only login, an Intercompany login and a login without Quarry: 403, nothing written',
    no.every(x => x === 'ok') && !idsOf(await blob()).some(x => /who-(QS|IC|PAVER)/.test(x)), no.join(' | '));
}

// ── Old tabs and whole saves ────────────────────────────────────────────
async function testWholeSaves() {
  await fresh();
  await seed([line('w-1'), line('w-2')]);
  const v0 = await ver();
  const outs = [];
  for (const [label, value, o] of [
    ['build 1', [line('w-1')], { rev: 1 }],
    ['Mathis\'s build', [line('w-1')], { rev: INVOKE.PAGE_REV }],
    ['a delete', null, { rev: 1 }],
    ['?force=1 of an empty list', [], { rev: 1, query: { force: '1' } }],
  ]) {
    const r = await put(U.ADMIN, value, o);
    outs.push(r.statusCode === 409 && r.body.detail === 'This list is saved one line at a time now. Reload the page.' ? 'ok' : `${label}: ${show(r)}`);
  }
  assert('a whole save from a page of build 1 on (none sends one): 409 "saved one line at a time", a delete and ?force=1 alike, nothing written',
    outs.every(x => x === 'ok') && (await ver()) === v0, outs.join(' | '));
  const r = await put(U.L2, [line('w-1'), line('w-2', { tons: 5 }), line('w-3')], { rev: null });
  assert('a Quarry page from before 7B-2 (no build) is refused: 409 Reload with the out-of-date words, nothing written',
    r.statusCode === 409 && r.body.error === 'Reload' && r.body.detail === PR.RELOAD.detail && (await ver()) === v0
    && lineOf(await blob(), 'w-2').tons === 22 && !lineOf(await blob(), 'w-3'), show(r));
  const p = await patch(U.ADMIN, { x: 1 });
  assert('a partial update: refused', p.statusCode === 400, show(p));
}

// ── A scale-house submit lands during an op ─────────────────────────────
async function testSubmitDuringOp() {
  await fresh();
  await seed([line('s-1')]);
  let fired = false;
  E.hooks._retryWait = () => Promise.resolve();
  E.hooks._beforeWrite = async info => {
    if (fired || info.key !== SK) return;
    fired = true;
    await SUB._test.injectSalesRow(sqlTag, CO, saleSub(903));
  };
  const r = await post(U.L2, { op: 'set', id: 's-1', fields: { tons: 33 } });
  E.hooks._beforeWrite = null;
  const v = await blob();
  assert('a scale-house sale injected between an op\'s read and its write: both land (the op goes round a fresh read)',
    fired && r.statusCode === 200 && lineOf(v, 's-1').tons === 33 && lineOf(v, 'qss-903-row'), show(r) + JSON.stringify(v));

  // F1: a page op that lands after the sale's blob write and before its
  // mirror statements moves the blob on, so the version-guarded full sync
  // does nothing. No page saves the whole list since 7B-2 to fill the gap
  // later, so the sale's own row is mirrored on its own.
  let between = null;
  IS.hooks._afterBlob = async info => {
    if (between || info.key !== SK || info.via !== E.VIA.inject) return;
    between = await post(U.L2, { op: 'set', id: 's-1', fields: { tons: 34 } });
  };
  try { await quiet(() => SUB._test.injectSalesRow(sqlTag, CO, saleSub(904))); }
  finally { IS.hooks._afterBlob = null; }
  const v2 = await blob();
  const m = await mirror('qss-904-row');
  assert('a page op between a scale-house sale\'s blob write and its mirror: the sale is in the mirror anyway, as stored (F1)',
    between && between.statusCode === 200 && lineOf(v2, 'qss-904-row') && lineOf(v2, 's-1').tons === 34
      && m && num(m.tons) === 12 && m.customer_name === 'Sample Customer B' && num((await mirror('s-1')).tons) === 34,
    show(between) + JSON.stringify(m) + JSON.stringify(await mirrorIds()));
}

// ── What a reader is sent ───────────────────────────────────────────────
async function testReaders() {
  await fresh();
  await post(U.L2, { op: 'add', row: rowOf({ id: 'rd-1' }) });
  await post(U.L2, { op: 'set', id: 'rd-1', fields: { tons: 2 } });
  await post(U.L2, { op: 'remove', id: 'rd-1' });
  await post(U.L2, { op: 'restore', id: 'rd-1' });
  const r = await get(U.L1);
  const e = r.body && Array.isArray(r.body.value) && r.body.value[0];
  assert('a read keeps each line\'s _l (the version it was read at) and none of _c _t _r _a _ab',
    r.statusCode === 200 && e && typeof e._l === 'string' && ['_c', '_t', '_r', '_a', '_ab'].every(k => !(k in e)), show(r));
  const fn = requireFn(QUARRY_PAGE, 'normalizeSalesRow', 'quarry.html');
  // eslint-disable-next-line no-new-func
  const normalizeSalesRow = new Function(`${fn}; return normalizeSalesRow;`)();
  const n = normalizeSalesRow(e, { fromServer: true });
  const made = normalizeSalesRow({ tons: 1 });
  const bare = normalizeSalesRow({ tons: 1 }, { fromServer: true });
  assert('the Quarry page reads it: normalizeSalesRow keeps a read line\'s _l and id, mints an id only for a line made on the page',
    n._l === e._l && n.id === 'rd-1' && n.tons === 2 && made.id && !('_l' in made) && bare.id === '', JSON.stringify([n, made, bare]));
}

(async () => {
  try {
    await setup();
    if (!QE) assert('api/lib/quarry-entries.js is there', false, 'missing (7B-1 adds it)');
    console.log('\n[the floors]');
    try { testFloors(); } catch (err) { assert('the floors: ran through', false, err.stack); }
    await group('add, set, remove, restore', testRoundTrip);
    await group('rids and expect', testRids);
    await group('lines from elsewhere, and the fields', testServerLines);
    await group('a removed scale-house sale stays removed (C1, P1)', testRemovedSale);
    await group('several lines, all or nothing', testMulti);
    await group('lines without an id of their own (C4, P10)', testHeal);
    await group('the mirror (C10, C19)', testMirror);
    await group('two companies, the same username (P11)', testTwoCompanies);
    await group('who', testWho);
    await group('old tabs and whole saves', testWholeSaves);
    await group('a scale-house submit during an op', testSubmitDuringOp);
    await group('what a reader is sent', testReaders);
  } catch (err) {
    assert('the run finished', false, err && err.stack);
  } finally {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
