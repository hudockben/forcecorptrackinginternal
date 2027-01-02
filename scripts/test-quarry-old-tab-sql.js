#!/usr/bin/env node
'use strict';
/**
 * A Quarry tab opened before the one-line Sales page (7B-2) cannot put its
 * copy of Sales Tracking back over the changes made since, through the real
 * api/data/[key].js and api/quarry-sales-submissions.js on a test database
 * (PG_TEST_URL) with real logins (requireAuth reads the users row).
 *
 * Until 7B-2 every keystroke on the Sales tab saved the whole list the tab
 * had read. A tab left open since Friday saved Friday's list over every line
 * changed since. The Quarry page of build 1 sends X-FCT-Page-Rev: 1 and saves
 * one line at a time; the server takes Sales Tracking changes only from a
 * page of build 1 on (api/lib/page-rev.js MIN_QUARRY_REV). Checked:
 *   - an old tab's whole save, its delete and its ?force=1 are refused 409
 *     with the exact words the page shows, logged, and nothing stored moves;
 *   - an old tab's one-line op is refused the same way;
 *   - a page of build 1 changes a line; its (never sent) whole save gets the
 *     one-line answer, not the reload one; a later build is taken;
 *   - the old tab's other quarry tabs (Daily, Crushing, the lists) still save
 *     as before, and the office's correction of a submitted sale (PR 686)
 *     still lands: neither can put an old Sales list back;
 *   - a read names the build the server takes (X-FCT-Min-Quarry-Rev) and,
 *     asked, the version read to the microsecond;
 *   - quarry.html is build 1 and names it on every Quarry request.
 *
 * Run: PG_TEST_URL=postgres://…/q7_x_test node scripts/test-quarry-old-tab-sql.js
 *      (auth-schema.sql, then neon-schema.sql).
 *
 * On 0a984e9b (before 7B-2) the old tab's save lands, the op is answered 404,
 * the read carries no floor and the page names no build: those checks fail
 * there. Every name below is made up.
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');
const { Pool, types } = require('pg');
types.setTypeParser(1082, v => v);

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'quarry-old-tab-test-secret';
process.env.DATABASE_URL = URL;
const jwt = require('jsonwebtoken');

const ROOT = path.resolve(__dirname, '..');
const CO = 'Q7OLDTAB';
const SK = 'fct_quarry_sales';
const S = key => `${CO}:${key}`;
const RELOAD_WORDS = 'This page is out of date, so the change was not saved. Reload the page, then make the change again.';
const pool = new Pool({ connectionString: URL, max: 8 });
const sqlTag = async (strings, ...values) => {
  let t;
  if (typeof strings === 'string') { t = strings; values = values[0] || []; }
  else t = strings.reduce((q, s, i) => q + s + (i < values.length ? '$' + (i + 1) : ''), '');
  return (await pool.query(t, values)).rows;
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => sqlTag };
  return origLoad.apply(this, arguments);
};
const H = require(path.join(ROOT, 'api/data/[key].js'));
const SUB = require(path.join(ROOT, 'api/quarry-sales-submissions.js'));
let INVOKE = null;
try { INVOKE = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js')); } catch { /* checked below */ }
const PAGE = fs.readFileSync(path.join(ROOT, 'quarry.html'), 'utf8');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
// Key order aside: Postgres keeps a jsonb object's keys in its own order.
const canon = v => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const logged = [];
const CONSOLE = { warn: console.warn, error: console.error, log: console.log };
async function quiet(fn) {
  console.warn = (...a) => { logged.push(a.map(String).join(' ')); };
  console.error = (...a) => { logged.push(a.map(String).join(' ')); };
  console.log = () => {};
  try { return await fn(); } finally { Object.assign(console, CONSOLE); }
}

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
// rev: the build the page names (X-FCT-Page-Rev); undefined sends none, as a
// Quarry page from before 7B-2.
async function call(handler, method, query, { user, body, rev } = {}) {
  const res = fakeRes();
  const headers = { 'user-agent': 'OldTabTestBrowser/1.0' };
  if (user) headers.authorization = 'Bearer ' + user.token;
  if (rev !== undefined) headers['x-fct-page-rev'] = String(rev);
  try {
    await quiet(() => handler({ method, query, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}
const put = (user, key, value, o = {}) => call(H, 'PUT', Object.assign({ key }, o.query || {}), { user, body: { value }, rev: o.rev });
const post = (user, body, o = {}) => call(H, 'POST', { key: SK }, { user, body, rev: o.rev });
const get = (user, key, query = {}) => call(H, 'GET', Object.assign({ key }, query), { user });

const U = {};
async function teardown() {
  try { await q(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [CO + ':%']); } catch { /* not in this schema */ }
  for (const t of ['record_tombstones', 'quarry_sales_entries', 'quarry_sales_submissions', 'quarry_daily_entries', 'quarry_crushing_entries']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* not in this schema */ }
  }
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Company Old Tab', $2)`, [CO, ['quarry', 'quarry_sales']]);
  for (const [name, roles, role] of [['L2', { quarry: 'level2' }, 'level1'], ['ADMIN', { quarry: 'admin' }, 'admin'], ['FIELD', { quarry_sales: 'level1' }, 'level1']]) {
    const username = ('q7o_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, false, $4::jsonb) RETURNING id`, [username, CO, role, JSON.stringify(roles)]);
    U[name] = { id: row.id, username, token: jwt.sign({ userId: row.id, username, companyCode: CO, role }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}

const line = (id, extra = {}) => Object.assign({
  id, date: '2026-12-02', locationId: 'loc-1', locationName: 'Sample Pit One', employeeId: 'emp-1', employeeName: 'Test Foreman One',
  customerId: 'cus-1', customerName: 'Sample Customer A', productId: 'prd-1', productName: 'Sample Quarry Product',
  tons: 22, payment: 'Cash', pricePerTon: 18.5,
}, extra);
const STAMPS = ['_c', '_t', '_l', '_r', '_a', '_ab'];
const strip = v => (Array.isArray(v) ? v.map(e => { const o = Object.assign({}, e); STAMPS.forEach(k => delete o[k]); return o; }) : v);
const VERSION_TEXT = `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const stored = async key => { const r = await q(`SELECT value, ${VERSION_TEXT} AS v FROM app_data WHERE key = $1`, [S(key)]); return r[0] || { value: undefined, v: null }; };
const seed = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - interval '1 minute')
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value)]);
const isReload = r => r.statusCode === 409 && r.body && r.body.error === 'Reload' && r.body.detail === RELOAD_WORDS;

async function group(name, fn) {
  console.log(`\n[${name}]`);
  try { await fn(); } catch (err) { assert(`${name}: ran through`, false, err && err.stack); }
}

// ── An old tab's saves of Sales Tracking ────────────────────────────────
async function testOldTabSales() {
  // What the old tab read on Friday, and the list as it is now: a line
  // changed since (tons 30), a line added since (a colleague's).
  const friday = [line('ot-1'), line('ot-2', { tons: 5 })];
  const now = [line('ot-1', { tons: 30 }), line('ot-2', { tons: 5 }), line('ot-3', { customerName: 'Sample Customer B' })];
  await seed(SK, now);
  const held = await stored(SK);
  logged.length = 0;
  const r = await put(U.L2, SK, friday.map(x => (x.id === 'ot-2' ? Object.assign({}, x, { tons: 6 }) : x)));
  assert('an old tab (no build) saving its whole Sales list: 409 Reload with the words the page shows', isReload(r), show(r));
  const after = await stored(SK);
  assert('…nothing stored moved: the line changed since and the line added since are both still there',
    same(after.value, held.value) && after.v === held.v, JSON.stringify(after));
  assert('…and it is logged: what was refused, who, the build and the browser',
    logged.some(l => /^\[old-page\] refused a save of Sales Tracking — user q7o_l2 \(Q7OLDTAB\), page build 0, browser OldTabTestBrowser\/1\.0$/.test(l)), JSON.stringify(logged));

  const del = await put(U.ADMIN, SK, null);
  const force = await put(U.ADMIN, SK, [], { query: { force: '1' } });
  assert('its delete of the whole list and an admin\'s ?force=1: refused the same way (a reload is the only fix)',
    isReload(del) && isReload(force) && same((await stored(SK)).value, held.value), `${show(del)} | ${show(force)}`);

  logged.length = 0;
  const op = await post(U.L2, { rid: 'oldtab.1', op: 'set', id: 'ot-1', fields: { tons: 1 } });
  assert('an old tab\'s one-line change (no build): refused the same way, nothing written',
    isReload(op) && same((await stored(SK)).value, held.value), show(op));
  assert('…logged as a change of Sales Tracking', logged.some(l => /^\[old-page\] refused a change of Sales Tracking — user q7o_l2/.test(l)), JSON.stringify(logged));
}

// ── A page of build 1, and later builds ─────────────────────────────────
async function testCurrentPage() {
  await seed(SK, [line('cp-1'), line('cp-2')]);
  const r = await post(U.L2, { rid: 'cur.1', op: 'set', id: 'cp-1', fields: { tons: 44 } }, { rev: 1 });
  const v = (await stored(SK)).value;
  assert('a page of build 1 changes one line, and only that line', r.statusCode === 200 && r.body.ok === true
    && v.find(x => x.id === 'cp-1').tons === 44 && v.find(x => x.id === 'cp-2').tons === 22, show(r));
  const held = await stored(SK);
  const w = await put(U.L2, SK, [line('cp-1')], { rev: 1 });
  assert('its whole save (which it never sends) gets the one-line answer, not the out-of-date one, and writes nothing',
    w.statusCode === 409 && w.body.error === 'Reload' && w.body.detail === 'This list is saved one line at a time now. Reload the page.'
      && (await stored(SK)).v === held.v, show(w));
  const later = INVOKE && INVOKE.PAGE_REV;
  const m = await post(U.L2, { rid: 'cur.2', op: 'set', id: 'cp-2', fields: { tons: 7 } }, { rev: later });
  assert('a later build (Mathis\'s, invoke.js PAGE_REV) is taken', Number(later) >= 1 && m.statusCode === 200
    && (await stored(SK)).value.find(x => x.id === 'cp-2').tons === 7, `${later} ${show(m)}`);
}

// ── What the old tab can still do ───────────────────────────────────────
async function testOldTabElsewhere() {
  const out = [];
  for (const [key, before, sent] of [
    ['fct_quarry_daily', [{ id: 'd-1', date: '2026-12-01', hours: 8 }], [{ id: 'd-1', date: '2026-12-01', hours: 9 }]],
    ['fct_quarry_crushing', [{ id: 'c-1', date: '2026-12-01', hours: 6 }], [{ id: 'c-1', date: '2026-12-01', hours: 7 }]],
    ['fct_quarry_lists', { customer: [{ id: 'cus-1', name: 'Sample Customer A' }], product: [], location: [], employees: [], equipment: [], tasks: [] },
      { customer: [{ id: 'cus-1', name: 'Sample Customer A' }, { id: 'cus-2', name: 'Sample Customer B' }], product: [], location: [], employees: [], equipment: [], tasks: [] }],
  ]) {
    await seed(key, before);
    const r = await put(U.L2, key, sent);
    const now = strip((await stored(key)).value);
    out.push(r.statusCode === 200 && same(now, sent) ? 'ok' : `${key}: ${show(r)} ${JSON.stringify(now)}`);
  }
  assert('an old tab still saves Daily, Crushing and the lists as before (no build asked there yet)', out.every(x => x === 'ok'), out.join(' | '));

  // The office corrects a submitted sale (PR 686): one sale, not the list.
  await seed(SK, [line('oe-1')]);
  const [s] = await q(`INSERT INTO quarry_sales_submissions (company_code, user_id, username, status, work_date, location_id, location_name,
             employee_id, employee_name, customer_id, customer_name, product_id, product_name, tons, payment, price_per_ton, amount_charged)
           VALUES ($1, $2, 'q7o_field', 'submitted', '2026-12-03', 'loc-1', 'Sample Pit One', 'emp-1', 'Test Foreman One',
             'cus-1', 'Sample Customer A', 'prd-1', 'Sample Quarry Product', 12, 'Cash', 20, 240) RETURNING id`, [CO, U.FIELD.id]);
  await quiet(() => SUB._test.injectSalesRow(sqlTag, CO, {
    id: s.id, work_date: '2026-12-03', location_id: 'loc-1', location_name: 'Sample Pit One', employee_id: 'emp-1', employee_name: 'Test Foreman One',
    customer_id: 'cus-1', customer_name: 'Sample Customer A', product_id: 'prd-1', product_name: 'Sample Quarry Product', tons: 12, price_per_ton: 20, payment: 'Cash',
  }));
  const c = await call(SUB, 'POST', { action: 'correct', id: String(s.id) }, { user: U.L2, body: { set: { tons: 14 } } });
  const row = (await stored(SK)).value.find(x => x.id === `qss-${s.id}-row`);
  assert('the office\'s correction of a submitted sale still lands from any build (it changes one sale, never the list)',
    c.statusCode === 200 && row && row.tons === 14 && (await stored(SK)).value.some(x => x.id === 'oe-1'), `${show(c)} ${JSON.stringify(row)}`);
}

// ── What a read says ────────────────────────────────────────────────────
async function testReads() {
  await seed(SK, [line('rd-1')]);
  const r = await get(U.L2, SK, { versions: '1' });
  const at = (await stored(SK)).v;
  assert('a read of Sales Tracking names the build the server takes (X-FCT-Min-Quarry-Rev: 1)',
    r.statusCode === 200 && r.headers['x-fct-min-quarry-rev'] === '1', JSON.stringify(r.headers));
  assert('…and, asked (?versions=1), the version it read, to the microsecond',
    typeof r.body.version === 'string' && /\.\d{6}Z$/.test(r.body.version) && r.body.version === at, `${r.body.version} vs ${at}`);
  const d = await get(U.L2, 'fct_quarry_daily');
  const other = await get(U.L2, 'fct_presence');
  assert('the Quarry page\'s other reads carry the header too (an old tab learns it from any of them); other keys do not',
    d.headers['x-fct-min-quarry-rev'] === '1' && other.headers['x-fct-min-quarry-rev'] === undefined,
    `${JSON.stringify(d.headers)} | ${JSON.stringify(other.headers)}`);
  const expose = String(d.headers['access-control-expose-headers'] || '');
  assert('…and it is exposed to the page', /X-FCT-Min-Quarry-Rev/.test(expose), expose);
}

// ── The page ────────────────────────────────────────────────────────────
function testPage() {
  const rev = (PAGE.match(/const QUARRY_PAGE_REV = '(\d+)'/) || [])[1];
  assert('quarry.html is build 1', rev === '1', rev);
  const plain = (PAGE.match(/await fetch\(`\/api\/data\/\$\{QUARRY_[A-Z_]+_KEY\}/g) || []).concat(PAGE.match(/await fetch\('\/api\/quarry-sales-submissions/g) || []);
  const named = (PAGE.match(/qFetch\(`\/api\/data\/\$\{QUARRY_[A-Z_]+_KEY\}/g) || []).length;
  assert('…and names it on every Quarry request (qFetch), none sent without it', plain.length === 0 && named >= 20, `${plain.length} plain, ${named} named`);
  assert('…and never saves Sales Tracking whole (no PUT of it left on the page)',
    !/function putSales\b/.test(PAGE) && !/scheduleSalesSave\(/.test(PAGE), 'putSales / scheduleSalesSave still there');
}

(async () => {
  try {
    await setup();
    console.log('\n[the page]');
    try { testPage(); } catch (err) { assert('the page: ran through', false, err.stack); }
    await group('an old tab saves Sales Tracking', testOldTabSales);
    await group('a page of build 1, and later builds', testCurrentPage);
    await group('what an old tab can still do', testOldTabElsewhere);
    await group('what a read says', testReads);
  } catch (err) {
    assert('the run finished', false, err && err.stack);
  } finally {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
