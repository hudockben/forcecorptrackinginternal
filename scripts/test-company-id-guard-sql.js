#!/usr/bin/env node
'use strict';
/**
 * One company's save must never write over another company's row.
 *
 * Run: node scripts/test-company-id-guard-sql.js
 *      (PG_TEST_URL overrides postgres://fct_test_user:test@localhost/fct_test;
 *       JWT_SECRET defaults to test-secret)
 *
 * Several tables are keyed on the record id alone, across every company
 * (dust_control_entries, projects, bid_items, purchase_orders,
 * scale_manual_entries, trucking_entries, intercompany_companies,
 * intercompany_billing_entries), while every save is one company's. Their
 * upserts ended `ON CONFLICT (id) DO UPDATE SET ...` with nothing about the
 * company, so a save from company A naming an id company B's row held wrote
 * A's values into B's row and left B's company code on it: B's pages showed
 * A's figures, B's audit log said nothing, and where the table was the only
 * copy (Dust Control Tracking, the scale entries) A's own entry was lost.
 *
 * Two companies per site, through the real handlers, the real requireAuth
 * (signed tokens, users and companies rows) and a real PostgreSQL. Each case
 * checks that B's row is left as it was, what A's save answers and keeps,
 * that B's own save of the same row still lands, and that the audit and log
 * lines name the company that made the change.
 *
 * DESTRUCTIVE for the SAMPLEA, SAMPLEB and SAMPLEC companies' rows only.
 * Refuses a database whose name does not look like a test database.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const ROOT = path.resolve(__dirname, '..');
const A = 'SAMPLEA', B = 'SAMPLEB', C = 'SAMPLEC';

const pool = new Pool({ connectionString: URL, max: 6 });
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const one = (text, values) => q(text, values).then(r => r[0] || null);

// neon-serverless' tagged template, backed by pg. `hooks.before(text,
// values)` runs ahead of each statement a handler sends and may await: the
// race cases put another company's row in at that moment.
const hooks = { before: null, after: null };
function makeSql() {
  const f = async (strings, ...values) => {
    let text = '';
    strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
    if (hooks.before) await hooks.before(text, values);
    const rows = await pool.query(text, values).then(r => r.rows);
    if (hooks.after) await hooks.after(text, values, rows);
    return rows;
  };
  f.query = (text, params) => pool.query(text, params || []).then(r => r.rows);
  return f;
}
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql() };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
const H = name => require(path.join(ROOT, 'api', name));
// A fresh copy of the dust tab's handler: its once-per-cold-start state
// (column checks, the Intercompany recovery) starts over, as on a new instance.
function freshDust() {
  delete require.cache[require.resolve(path.join(ROOT, 'api', 'dust-rows.js'))];
  return H('dust-rows.js');
}

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); }
}

const users = {};
async function mkCompany(code) {
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3) ON CONFLICT (code) DO NOTHING`,
    [code, 'Sample ' + code, ['dust', 'payroll', 'timesheet', 'trucking', 'intercompany', 'turf', 'paving', 'purchase_orders', 'scale']]);
}
async function mkUser(code, username, roles, role = 'admin') {
  const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', $3, $4::jsonb)
                         ON CONFLICT (username, company_code) DO UPDATE SET division_roles = EXCLUDED.division_roles, role = EXCLUDED.role RETURNING id`,
                        [username, code, role, JSON.stringify(roles)]);
  const token = jwt.sign({ userId: row.id, username, companyCode: code, role }, process.env.JWT_SECRET, { expiresIn: '1h' });
  users[username] = { id: row.id, token, username, code };
  return users[username];
}

// The handler's answer, and every console line it wrote while it ran.
async function call(handler, method, user, { query = {}, body, headers = {} } = {}) {
  const res = {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, getHeader(k) { return this.headers[String(k).toLowerCase()]; },
    status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
  const h = Object.assign({ 'x-fct-page-rev': '999' }, headers);
  if (user) h.authorization = 'Bearer ' + user.token;
  const saved = [console.warn, console.error, console.log];
  const logs = [];
  console.warn = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  console.log = (...a) => logs.push(a.join(' '));
  try { await handler({ method, query, body: body === undefined ? {} : body, headers: h, url: '/' }, res); }
  catch (err) { res.statusCode = 'threw'; res.body = { error: err.message }; }
  finally { [console.warn, console.error, console.log] = saved; }
  res.logs = logs;
  return res;
}
const said = (res, ...parts) => res.logs.some(l => parts.every(p => l.includes(p)));

const TABLES = [
  'dust_control_audit_log', 'dust_control_entries', 'record_tombstones', 'intercompany_billing_entries',
  'intercompany_companies', 'dust_companies', 'dust_equipment', 'dust_settings', 'dropdown_lists',
  'truck_division_entries', 'timesheet_audit_log', 'timesheet_entries', 'bid_items', 'projects',
  'po_deliveries', 'purchase_orders', 'scale_manual_entries', 'trucking_entries', 'daily_tracking', 'audit_log',
];
async function clean() {
  for (const co of [A, B, C]) {
    for (const t of TABLES) {
      try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [co]); } catch (e) { /* no such table or column here */ }
    }
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [co + ':%']);
  }
}

const ROW = o => Object.assign({
  date: '2026-12-01', start_time: '07:00', end_time: '11:00', company: 'B Customer', company_man: 'B Man', location: 'B Pad',
  state: 'PA', vehicle1: 'B Truck', v1_unit: '1', v1_rate: '100', vehicle2: '', v2_unit: '', v2_rate: '', gallons_ub: '100',
  inv_number: 'B-INV-1', inv_sent: '', inv_received: '', inv_status: '', cm_approval: '', inv_location: '', material: '',
}, o);
const dustRowOf = id => one(`SELECT company_code, company, gallons_ub::float8 AS gallons_ub, inv_number FROM dust_control_entries WHERE id = $1`, [id]);

// ── Dust Control Tracking: PUT /api/dust-rows ───────────────────────────────
async function dustPut() {
  console.log('\n[dust-rows PUT: a row sent with an id another company holds]');
  const a = users.a_admin, b = users.b_admin;
  let dust = freshDust();
  let r = await call(dust, 'PUT', b, { body: { dustRows: [ROW({ id: 'zg-row-1' })], deletedIds: [] } });
  assert('B saves its row', r.statusCode === 200, r.body);

  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-row-1', company: 'A WROTE THIS', gallons_ub: '1', inv_number: 'A-INV', company_man: '', location: '' })], deletedIds: [] } });
  assert('A\'s save is answered as saved', r.statusCode === 200, { s: r.statusCode, b: r.body });
  const bRow = await dustRowOf('zg-row-1');
  assert('B\'s row keeps B\'s figures', bRow && bRow.company_code === B && bRow.company === 'B Customer' && bRow.gallons_ub === 100 && bRow.inv_number === 'B-INV-1', bRow);
  const newId = 'zg-row-1~' + A;
  assert('the answer names the id A\'s row is stored under', r.body && r.body.rekeyed && r.body.rekeyed['zg-row-1'] === newId, r.body);
  const aRow = await dustRowOf(newId);
  assert('A\'s entry is stored, under A', aRow && aRow.company_code === A && aRow.company === 'A WROTE THIS' && aRow.inv_number === 'A-INV', aRow);
  assert('a log line names A and the id', said(r, A, 'zg-row-1'), r.logs);

  const aGet = await call(dust, 'GET', a);
  const aSees = (aGet.body && aGet.body.dustRows || []).find(x => x.id === newId);
  assert('A\'s next read hands its entry back (an old page takes the new id from it)', aSees && aSees.company === 'A WROTE THIS', aGet.body);
  const bGet = await call(dust, 'GET', b);
  const bSees = (bGet.body && bGet.body.dustRows || []).find(x => x.id === 'zg-row-1');
  assert('B\'s read shows B\'s figures', bSees && bSees.company === 'B Customer' && bSees.inv_number === 'B-INV-1', bSees);
  assert('…and none of A\'s rows', !(bGet.body.dustRows || []).some(x => x.id === newId || x.company === 'A WROTE THIS'));

  const auditA = await q(`SELECT row_id, action FROM dust_control_audit_log WHERE company_code = $1 ORDER BY id`, [A]);
  const auditB = await q(`SELECT row_id, action FROM dust_control_audit_log WHERE company_code = $1 ORDER BY id`, [B]);
  assert('A\'s audit records the insert of A\'s own row', auditA.length === 1 && auditA[0].row_id === newId && auditA[0].action === 'INSERT', auditA);
  assert('B\'s audit holds only B\'s own insert', auditB.length === 1 && auditB[0].row_id === 'zg-row-1' && auditB[0].action === 'INSERT', auditB);

  // A page that never read the answer sends the old id again, with an edit.
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-row-1', company: 'A WROTE THIS', gallons_ub: '5', inv_number: 'A-INV', company_man: '', location: '' })], deletedIds: [] } });
  const aRows = await q(`SELECT id, gallons_ub::float8 AS g FROM dust_control_entries WHERE company_code = $1 AND id LIKE 'zg-row-1%'`, [A]);
  assert('an old page\'s resend updates that one row (no copy)', r.statusCode === 200 && aRows.length === 1 && aRows[0].id === newId && aRows[0].g === 5, { s: r.statusCode, aRows });
  assert('B\'s row is still B\'s', (await dustRowOf('zg-row-1')).gallons_ub === 100);
  const auditA2 = await q(`SELECT row_id, action FROM dust_control_audit_log WHERE company_code = $1 ORDER BY id`, [A]);
  assert('…and A\'s audit records it as an update of A\'s row', auditA2.length === 2 && auditA2[1].row_id === newId && auditA2[1].action === 'UPDATE', auditA2);

  // Same company: an ordinary edit of A's own row.
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-a-own', company: 'A Own' })], deletedIds: [] } });
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-a-own', company: 'A Own', gallons_ub: '7' })], deletedIds: [] } });
  const own = await dustRowOf('zg-a-own');
  assert('A\'s edit of its own row lands in place, with no swap named', r.statusCode === 200 && own && own.company_code === A && own.gallons_ub === 7 && !(r.body && r.body.rekeyed), { r: r.body, own });

  // The old page deletes the entry by the old id.
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-a-own', company: 'A Own', gallons_ub: '7' })], deletedIds: ['zg-row-1'] } });
  assert('an old page\'s delete of the old id removes A\'s row', r.statusCode === 200 && !(await dustRowOf(newId)), r.body);
  assert('…and leaves B\'s row in place', !!(await dustRowOf('zg-row-1')));

  // A legacy full-sync page (no deletedIds) resending the old id.
  await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-row-1', company: 'A Again' })], deletedIds: [] } });
  const auditBefore = (await q(`SELECT 1 FROM dust_control_audit_log WHERE company_code = $1 AND row_id = $2`, [A, newId])).length;
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-a-own', company: 'A Own' }), ROW({ id: 'zg-row-1', company: 'A Again', gallons_ub: '9' })] } });
  const again = await dustRowOf(newId);
  const auditAfter = (await q(`SELECT action FROM dust_control_audit_log WHERE company_code = $1 AND row_id = $2 ORDER BY id`, [A, newId])).slice(auditBefore).map(x => x.action);
  assert('a legacy full-sync resend updates A\'s row in place (no delete and re-insert)', r.statusCode === 200 && again && again.gallons_ub === 9 && auditAfter.join(',') === 'UPDATE', { s: r.statusCode, again, auditAfter });
  assert('…and B\'s row is untouched', (await dustRowOf('zg-row-1')).company === 'B Customer');

  // An id whose company id another company holds as well: stored under the
  // next company id no row holds, answered as saved. Refused (409), every
  // dust.html build showed a red dot at most and lost the entry at its next
  // read, and one carrying a delete kept the delete queued and stopped
  // polling until a reload.
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company) VALUES ('zg-row-2', $1, '2026-12-01', 'B Two')`, [B]);
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company) VALUES ('zg-row-2~SAMPLEA', $1, '2026-12-01', 'C Took It')`, [C]);
  await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-a-gone', company: 'A Gone' })], deletedIds: [] } });
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-a-own', company: 'A Own', gallons_ub: '8' }), ROW({ id: 'zg-row-2', company: 'A Next' })], deletedIds: ['zg-a-gone'] } });
  const next = 'zg-row-2~SAMPLEA~2';
  assert('a row whose id and company id other companies hold is answered as saved (200), naming where it went',
    r.statusCode === 200 && r.body && r.body.ok === true && r.body.rekeyed && r.body.rekeyed['zg-row-2'] === next, { s: r.statusCode, b: r.body });
  const nRow = await dustRowOf(next);
  assert('…stored there, under A', nRow && nRow.company_code === A && nRow.company === 'A Next', nRow);
  assert('…the delete of that same save is done (the page clears it on a 200)', !(await dustRowOf('zg-a-gone')));
  assert('…the other rows of that save land', (await dustRowOf('zg-a-own')).gallons_ub === 8);
  assert('…and the other companies\' rows are as they were', (await dustRowOf('zg-row-2')).company === 'B Two' && (await dustRowOf('zg-row-2~SAMPLEA')).company === 'C Took It'
    && (await dustRowOf('zg-row-2~SAMPLEA')).company_code === C);
  assert('…and a log line names A and the row', said(r, A, 'zg-row-2'), r.logs);
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-row-2', company: 'A Next', gallons_ub: '6' })], deletedIds: [] } });
  const nRows = await q(`SELECT id, gallons_ub::float8 AS g FROM dust_control_entries WHERE company_code = $1 AND id LIKE 'zg-row-2%'`, [A]);
  assert('an old page\'s resend of the id updates that row (no copy)', r.statusCode === 200 && nRows.length === 1 && nRows[0].id === next && nRows[0].g === 6, { s: r.statusCode, nRows });
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-a-own', company: 'A Own', gallons_ub: '8' })], deletedIds: ['zg-row-2'] } });
  assert('…and its delete of the id removes it, and nothing of the others\'', r.statusCode === 200 && !(await dustRowOf(next)) && !!(await dustRowOf('zg-row-2')) && !!(await dustRowOf('zg-row-2~SAMPLEA')), r.body);
  await q(`DELETE FROM dust_control_entries WHERE id LIKE 'zg-row-2%'`);

  // The other company deletes its row while A's page still holds the old id.
  console.log('\n[dust-rows PUT: the other company\'s row goes while A\'s page still holds the old id]');
  await call(dust, 'PUT', b, { body: { dustRows: [ROW({ id: 'zg-ga-1', company: 'B Has It' })], deletedIds: [] } });
  await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-ga-1', company: 'A Mine', gallons_ub: '1' })], deletedIds: [] } });
  await call(dust, 'PUT', b, { body: { dustRows: [ROW({ id: 'zg-b-other', company: 'B Other' })], deletedIds: ['zg-ga-1'] } });
  assert('(B\'s row is gone)', !(await dustRowOf('zg-ga-1')));
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-ga-1', company: 'A Mine', gallons_ub: '2' })], deletedIds: [] } });
  const ga = await q(`SELECT id, gallons_ub::float8 AS g FROM dust_control_entries WHERE company_code = $1 AND id LIKE 'zg-ga-1%'`, [A]);
  assert('A\'s resend of the old id updates the row A holds, not a second copy under the freed id',
    r.statusCode === 200 && ga.length === 1 && ga[0].id === 'zg-ga-1~' + A && ga[0].g === 2 && r.body.rekeyed && r.body.rekeyed['zg-ga-1'] === 'zg-ga-1~' + A, { s: r.statusCode, b: r.body, ga });
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-a-own', company: 'A Own', gallons_ub: '8' })], deletedIds: ['zg-ga-1'] } });
  assert('…and its delete of the old id removes it', r.statusCode === 200 && !(await dustRowOf('zg-ga-1~' + A)), r.body);
}

// ── Dust Control Tracking: another company's row landing mid-save ──────────
// Before each upsert of the named id, another company's row is put in under
// that id: what resolveRowIds read is out of date by the time of the write.
function landBefore(match, code, label) {
  const seen = [];
  hooks.before = async (text, values) => {
    if (!(text.includes('INSERT INTO dust_control_entries') && text.includes('ON CONFLICT (id) DO UPDATE'))) return;
    const id = String(values[0]);
    if (!match(id) || seen.includes(id)) return;
    seen.push(id);
    await q(`INSERT INTO dust_control_entries (id, company_code, date, company, gallons_ub) VALUES ($1, $2, '2026-12-01', $3, 7) ON CONFLICT (id) DO NOTHING`, [id, code, label]);
  };
  return seen;
}
async function dustRace() {
  console.log('\n[dust-rows PUT: another company\'s row takes the id between the id check and the write]');
  const a = users.a_admin;
  const dust = freshDust();
  landBefore(id => id === 'zg-race-1', B, 'B Raced');
  let r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-race-1', company: 'A RACE', gallons_ub: '1', inv_number: 'A-R' })], deletedIds: [] } });
  hooks.before = null;
  const b = await dustRowOf('zg-race-1');
  assert('B\'s row keeps B\'s figures', b && b.company_code === B && b.company === 'B Raced' && b.gallons_ub === 7, b);
  const aRow = await dustRowOf('zg-race-1~' + A);
  assert('A\'s entry is written under A\'s company id all the same, answered as saved and named',
    r.statusCode === 200 && aRow && aRow.company_code === A && aRow.company === 'A RACE' && r.body.rekeyed && r.body.rekeyed['zg-race-1'] === 'zg-race-1~' + A, { s: r.statusCode, b: r.body, aRow });
  const auditA = await q(`SELECT row_id, action FROM dust_control_audit_log WHERE company_code = $1 AND row_id LIKE 'zg-race-1%'`, [A]);
  assert('A\'s audit holds one insert, of A\'s own row', auditA.length === 1 && auditA[0].row_id === 'zg-race-1~' + A && auditA[0].action === 'INSERT', auditA);

  // The company id is taken in between too.
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company) VALUES ('zg-race-2', $1, '2026-12-01', 'B Two')`, [B]);
  landBefore(id => id === 'zg-race-2~' + A, C, 'C Raced');
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-race-2', company: 'A RACE 2' })], deletedIds: [] } });
  hooks.before = null;
  const a2 = await dustRowOf('zg-race-2~' + A + '~2');
  assert('one whose company id is taken in between goes to the next one, answered as saved',
    r.statusCode === 200 && a2 && a2.company_code === A && a2.company === 'A RACE 2' && r.body.rekeyed['zg-race-2'] === 'zg-race-2~' + A + '~2', { s: r.statusCode, b: r.body, a2 });
  assert('…and the rows that took the ids are as they were', (await dustRowOf('zg-race-2')).company === 'B Two' && (await dustRowOf('zg-race-2~' + A)).company === 'C Raced');

  // Every id tried is taken just before its write: Try again (503), which
  // every page sends again, never a refusal it would lose the entry on.
  const tried = landBefore(id => id.startsWith('zg-race-3'), C, 'C Every Time');
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-a-calm', company: 'A Calm' }), ROW({ id: 'zg-race-3', company: 'A RACE 3' })], deletedIds: [] } });
  hooks.before = null;
  assert('a row every id tried for is taken from is answered Try again (503)', r.statusCode === 503 && tried.length === 4, { s: r.statusCode, b: r.body, tried });
  assert('…the other companies\' rows are as they were, and A has none under them',
    (await q(`SELECT company_code FROM dust_control_entries WHERE id LIKE 'zg-race-3%'`)).every(x => x.company_code === C));
  assert('…the rest of the save stands', !!(await dustRowOf('zg-a-calm')));
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-a-calm', company: 'A Calm' }), ROW({ id: 'zg-race-3', company: 'A RACE 3' })], deletedIds: [] } });
  const a3 = await q(`SELECT id, company FROM dust_control_entries WHERE company_code = $1 AND id LIKE 'zg-race-3%'`, [A]);
  assert('…and the page\'s resend lands it under the next free id', r.statusCode === 200 && a3.length === 1 && a3[0].id === 'zg-race-3~' + A + '~3' && a3[0].company === 'A RACE 3', { s: r.statusCode, b: r.body, a3 });

  // The id, the company id and ~2 are taken in turn just before each write:
  // the last try is a company id with a random number, answered as saved,
  // and a resend of the old id finds it (no copy).
  const taken4 = ['zg-race-4', 'zg-race-4~' + A, 'zg-race-4~' + A + '~2'];
  const tried4 = landBefore(id => taken4.includes(id), C, 'C Three Times');
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-race-4', company: 'A RACE 4', gallons_ub: '4' })], deletedIds: [] } });
  hooks.before = null;
  const to4 = r.body && r.body.rekeyed && r.body.rekeyed['zg-race-4'];
  const a4 = to4 ? await dustRowOf(to4) : null;
  assert('a row whose three ids are taken in turn is stored under a company id with a random number, answered as saved',
    r.statusCode === 200 && tried4.length === 3 && /^zg-race-4~SAMPLEA~[1-9]\d{8}$/.test(String(to4)) && a4 && a4.company_code === A && a4.company === 'A RACE 4', { s: r.statusCode, b: r.body, tried4, a4 });
  r = await call(dust, 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-race-4', company: 'A RACE 4', gallons_ub: '5' })], deletedIds: [] } });
  const a4s = await q(`SELECT id, gallons_ub::float8 AS g FROM dust_control_entries WHERE company_code = $1 AND id LIKE 'zg-race-4%'`, [A]);
  assert('…and a resend of the old id updates that row', r.statusCode === 200 && a4s.length === 1 && a4s[0].id === to4 && a4s[0].g === 5, { s: r.statusCode, a4s });
  await q(`DELETE FROM dust_control_entries WHERE id LIKE 'zg-race-%' OR id = 'zg-a-calm'`);
}

// ── Dust Control Tracking: the legacy blob import on GET ───────────────────
async function dustBlobImport() {
  console.log('\n[dust-rows GET: the dust_rows blob import]');
  const c = users.c_admin;
  const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division, job_id)
                       VALUES ($1, $2, 'b_worker', 'daily', '2026-12-03', 'approved', 'dust', 'zg-co-x') RETURNING id`, [B, users.b_worker.id]);
  const bid = `tsd-${e.id}-row`;
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company, vehicle1, v1_rate, gallons_ub, inv_number)
           VALUES ($1, $2, '2026-12-03', 'B Customer', 'B Truck', 100, 40, 'B-INV-9')`, [bid, B]);
  const squat = `tsd-${Number(e.id) + 1}-row`;
  let r = await call(H('data/[key].js'), 'PUT', c, { query: { key: 'dust_rows' }, body: { value: [
    ROW({ id: bid, company: 'C VIA BLOB', gallons_ub: '2', inv_number: 'C-BLOB', company_man: '', location: '' }),
    ROW({ id: squat, company: 'C SQUAT', gallons_ub: '3', inv_number: '', company_man: '', location: '' }),
    ROW({ id: 'zg-c-man-1', company: 'C Manual', inv_number: 'C-1' }),
  ] } });
  assert('C stores its dust_rows blob', r.statusCode === 200, r.body);
  const dust = freshDust();
  r = await call(dust, 'GET', c);
  assert('C\'s read answers', r.statusCode === 200, r.body);
  const bRow = await dustRowOf(bid);
  assert('B\'s payroll row keeps B\'s figures', bRow && bRow.company_code === B && bRow.company === 'B Customer' && bRow.inv_number === 'B-INV-9' && bRow.gallons_ub === 40, bRow);
  const planted = await q(`SELECT company_code FROM dust_control_entries WHERE id = $1`, [squat]);
  assert('no row is planted under a later entry\'s payroll id', planted.length === 0, planted);
  const tomb = await q(`SELECT company_code FROM record_tombstones WHERE record_id = $1`, [squat]);
  assert('…so C\'s read has nothing of it to sweep or tombstone', tomb.length === 0, tomb);
  const cRows = (r.body && r.body.dustRows) || [];
  assert('C\'s ordinary rows are imported and handed back', cRows.some(x => x.id === 'zg-c-man-1' && x.company === 'C Manual'), cRows.map(x => x.id));
  assert('…with neither payroll id among them', !cRows.some(x => x.id === bid || x.id === squat));
  assert('the blob is gone once imported', (await q(`SELECT 1 FROM app_data WHERE key = $1`, [C + ':dust_rows'])).length === 0);
}

// ── The blob import: a row whose id another company's row holds ───────────
async function dustBlobHeld() {
  console.log('\n[dust-rows GET: the dust_rows blob import, a row whose id another company holds]');
  const c = users.c_admin;
  const data = H('data/[key].js');
  await q(`DELETE FROM dust_control_entries WHERE company_code = $1`, [C]);
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company, gallons_ub) VALUES ('zg-blob-x', $1, '2026-12-01', 'B Owns', 9)`, [B]);
  let r = await call(data, 'PUT', c, { query: { key: 'dust_rows' }, body: { value: [
    ROW({ id: 'zg-blob-x', company: 'C Blob', gallons_ub: '3' }), ROW({ id: 'zg-blob-own', company: 'C Own' })] } });
  assert('C stores its dust_rows blob', r.statusCode === 200, r.body);
  r = await call(freshDust(), 'GET', c);
  const b = await dustRowOf('zg-blob-x');
  assert('B\'s row keeps B\'s figures', b && b.company_code === B && b.company === 'B Owns' && b.gallons_ub === 9, b);
  const cRows = (r.body && r.body.dustRows) || [];
  assert('C\'s entry is imported under C\'s company id, not lost', cRows.some(x => x.id === 'zg-blob-x~' + C && x.company === 'C Blob') && cRows.some(x => x.id === 'zg-blob-own'),
    cRows.map(x => x.id + ':' + x.company));
  assert('…written there first time: no write was tried under B\'s id', said(r, C, 'blob import stored', 'zg-blob-x') && !said(r, 'left row zg-blob-x out'), r.logs);
  assert('…and the blob is gone once all of it is in', (await q(`SELECT 1 FROM app_data WHERE key = $1`, [C + ':dust_rows'])).length === 0);

  // Every id tried for one row is taken just before its write: the blob,
  // which still holds that row, is kept.
  await q(`DELETE FROM dust_control_entries WHERE company_code = $1`, [C]);
  r = await call(data, 'PUT', c, { query: { key: 'dust_rows' }, body: { value: [
    ROW({ id: 'zg-blob-blk', company: 'C Blocked' }), ROW({ id: 'zg-blob-own2', company: 'C Own 2' })] } });
  landBefore(id => id.startsWith('zg-blob-blk'), B, 'B Every Time');
  r = await call(freshDust(), 'GET', c);
  hooks.before = null;
  assert('a blob row no id could be written under leaves the blob in place',
    (await q(`SELECT 1 FROM app_data WHERE key = $1`, [C + ':dust_rows'])).length === 1 && !!(await dustRowOf('zg-blob-own2')), r.body);
  await q(`DELETE FROM dust_control_entries WHERE id LIKE 'zg-blob-%'`);
  await q(`DELETE FROM app_data WHERE key = $1`, [C + ':dust_rows']);
}

// ── Payroll's approve: the dust leg ────────────────────────────────────────
async function approveLeg() {
  console.log('\n[timesheet approve: the dust leg\'s row id held by another company]');
  const ts = H('timesheet-entries.js');
  await q(`INSERT INTO dust_companies (id, company_code, name, v1_rate, v2_rate, sort_order) VALUES ('zg-co-a', $1, 'B Customer A', 137.15, 53.45, 0) ON CONFLICT (id) DO NOTHING`, [B]);
  await q(`INSERT INTO dust_equipment (id, company_code, name, unit_number, vehicle_rate, sort_order) VALUES ('zg-e1', $1, 'B Water Truck', 'U-A', 101.11, 0) ON CONFLICT (id) DO NOTHING`, [B]);
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [B + ':fct_truck_division_lists', JSON.stringify({ drivers: ['B Driver'], customers: ['B Customer A'], units: [], rates: { 'B Customer A': '133.33' } })]);
  const mkEntry = async day => (await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division,
      job_id, job_label, computed_hours, start_time, end_time, submitted_at, truck_unit)
    VALUES ($1, $2, 'b_worker', 'daily', $3, 'submitted', 'dust', 'zg-co-a', 'B Customer A', 10, '06:00', '16:00', NOW(), 'B Water Truck') RETURNING id`,
    [B, users.b_worker.id, day]))[0].id;
  const body = { trucking: { division: '', unit: 'B Water Truck', rows: [{ start_time: '06:00', end_time: '16:00' }] },
    dust: { rows: [{ dest: 'dust', company_man: '', location: '', state: '', start_time: '06:00', end_time: '16:00', gallons_ub: 4000, vehicle1: 'B Water Truck', vehicle2: '' }] } };

  // Control: no other company holds the id.
  const m = String(await mkEntry('2026-12-06'));
  let r = await call(ts, 'POST', users.b_pr3, { query: { action: 'approve', id: m }, body });
  const mRow = await dustRowOf(`tsd-${m}-row`);
  assert('B\'s approve posts B\'s dust row (control)', r.statusCode === 200 && mRow && mRow.company_code === B && mRow.company === 'B Customer A', { s: r.statusCode, b: r.body, mRow });

  const n = String(await mkEntry('2026-12-05'));
  const rid = `tsd-${n}-row`;
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company) VALUES ($1, $2, '2026-12-05', 'C SQUAT')`, [rid, C]);
  r = await call(ts, 'POST', users.b_pr3, { query: { action: 'approve', id: n }, body });
  assert('the approve fails loudly instead of reporting the haul posted', r.statusCode === 500 && /rolled back/i.test(String(r.body && r.body.error)) && /another company/i.test(String(r.body && r.body.detail)), { s: r.statusCode, b: r.body });
  const cRow = await dustRowOf(rid);
  assert('C\'s row is left as it was', cRow && cRow.company_code === C && cRow.company === 'C SQUAT' && cRow.gallons_ub == null, cRow);
  const st = await one(`SELECT status FROM timesheet_entries WHERE id = $1`, [n]);
  assert('the entry is back to pending for payroll to retry', st && st.status === 'submitted', st);
  const audits = await q(`SELECT company_code, action FROM dust_control_audit_log WHERE row_id = $1`, [rid]);
  assert('no audit line claims the row for either company', audits.length === 0, audits);

  // Once C's row is gone (C's own read sweeps it), the retry posts.
  await q(`DELETE FROM dust_control_entries WHERE id = $1 AND company_code = $2`, [rid, C]);
  r = await call(ts, 'POST', users.b_pr3, { query: { action: 'approve', id: n }, body });
  const nRow = await dustRowOf(rid);
  assert('the retry posts B\'s row under B', r.statusCode === 200 && nRow && nRow.company_code === B && nRow.company === 'B Customer A', { s: r.statusCode, b: r.body, nRow });

  // The check finds nothing; C's row lands just before the write. The
  // statement's own WHERE leaves it alone.
  const p = String(await mkEntry('2026-12-04'));
  const pid = `tsd-${p}-row`;
  hooks.before = async (text, values) => {
    if (text.includes('WITH lift') && text.includes('INSERT INTO dust_control_entries') && values.includes(pid)) {
      hooks.before = null;
      await q(`INSERT INTO dust_control_entries (id, company_code, date, company) VALUES ($1, $2, '2026-12-04', 'C LATE')`, [pid, C]);
    }
  };
  r = await call(ts, 'POST', users.b_pr3, { query: { action: 'approve', id: p }, body });
  hooks.before = null;
  const pRow = await dustRowOf(pid);
  assert('a row landing after the check is left as it was, and the approve fails loudly',
    r.statusCode === 500 && /rolled back/i.test(String(r.body && r.body.error)) && pRow && pRow.company_code === C && pRow.company === 'C LATE' && pRow.gallons_ub == null, { s: r.statusCode, b: r.body, pRow });
  assert('…and the entry is back to pending', (await one(`SELECT status FROM timesheet_entries WHERE id = $1`, [p])).status === 'submitted');

  // B un-approved this haul once (its tombstone is there); C's row holds the
  // id now. The approve that fails lifts nothing: the check comes before the
  // statement that would lift it.
  const t = String(await mkEntry('2026-12-02'));
  const tid = `tsd-${t}-row`;
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id) VALUES ($1, 'dust_row', 'dust_control_entries', $2)`, [B, tid]);
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company) VALUES ($1, $2, '2026-12-02', 'C SQUAT 2')`, [tid, C]);
  r = await call(ts, 'POST', users.b_pr3, { query: { action: 'approve', id: t }, body });
  const tomb = await q(`SELECT 1 FROM record_tombstones WHERE company_code = $1 AND kind = 'dust_row' AND record_id = $2`, [B, tid]);
  assert('a failed approve leaves B\'s tombstone of the row in place', r.statusCode === 500 && tomb.length === 1, { s: r.statusCode, b: r.body, tomb });
}

// ── Dust Control Tracking: rebuilding rows from Intercompany billing ───────
async function icRecovery() {
  console.log('\n[dust-rows GET: rows rebuilt from Intercompany billing]');
  const IB = (id, sourceId, name, date = '2026-11-02', start = '08:00') => ({ id, source: 'dust', source_id: sourceId, company_name: name, actual_date: date, actual_start: start, gallons_ub: 55 });
  const ibB = e => q(`INSERT INTO intercompany_billing_entries (id, company_code, source, source_id, company_name, actual_date, actual_start, gallons_ub)
           VALUES ($1, $2, 'dust', $3, $4, $5, $6, 55)`, [e.id, B, e.source_id, e.company_name, e.actual_date, e.actual_start]);
  const blobB = list => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [B + ':fct_intercompany_billing_entries', JSON.stringify(list)]);
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company) VALUES ('zg-lost-1', $1, '2026-11-01', 'A row')`, [A]);
  const e1 = IB('zg-ib-b-1', 'zg-lost-1', 'B Lost Customer');
  await blobB([e1]);
  await ibB(e1);
  let r = await call(freshDust(), 'GET', users.b_admin);
  const rec = ((r.body && r.body.dustRows) || []).find(x => x.company === 'B Lost Customer');
  assert('another company\'s row with the same id no longer hides B\'s lost row', !!rec, (r.body.dustRows || []).map(x => x.id));
  assert('…which is rebuilt under B\'s company id', rec && rec.id === 'zg-lost-1~' + B, rec && rec.id);
  const aRow = await dustRowOf('zg-lost-1');
  assert('A\'s row is untouched', aRow && aRow.company_code === A && aRow.company === 'A row', aRow);
  const blobNow = (await one(`SELECT value FROM app_data WHERE key = $1`, [B + ':fct_intercompany_billing_entries'])).value;
  const mirrorNow = await one(`SELECT source_id FROM intercompany_billing_entries WHERE id = 'zg-ib-b-1'`);
  assert('…and its Intercompany entry names the id it was rebuilt under (list and mirror)',
    blobNow.length === 1 && blobNow[0].source_id === 'zg-lost-1~' + B && mirrorNow && mirrorNow.source_id === 'zg-lost-1~' + B, { blobNow, mirrorNow });
  r = await call(freshDust(), 'GET', users.b_admin);
  const copies = await q(`SELECT id FROM dust_control_entries WHERE company_code = $1 AND company = 'B Lost Customer'`, [B]);
  assert('a later cold start does not rebuild it again', copies.length === 1, copies);
  await q(`DELETE FROM app_data WHERE key = $1`, [B + ':fct_intercompany_billing_entries']);

  // Once per cold start, for the first company to read. A row B deleted on
  // the tab keeps its Intercompany entry, and nothing tells it from a lost
  // one: per company, it came back on every cold start.
  let d = freshDust();
  await call(d, 'PUT', users.b_admin, { body: { dustRows: [ROW({ id: 'zg-del-1', company: 'B Del', date: '2026-11-07', start_time: '08:00' })], deletedIds: [] } });
  await ibB(IB('zg-ib-del', 'zg-del-1', 'B Del', '2026-11-07', '08:00'));
  await call(d, 'PUT', users.b_admin, { body: { dustRows: [ROW({ id: 'zg-keep', company: 'B Keep' })], deletedIds: ['zg-del-1'] } });
  assert('(B deleted its billed row)', !(await dustRowOf('zg-del-1')));
  d = freshDust();
  await call(d, 'GET', users.a_admin);
  r = await call(d, 'GET', users.b_admin);
  const back = await q(`SELECT id FROM dust_control_entries WHERE company_code = $1 AND id LIKE 'zg-del-1%'`, [B]);
  assert('a row B deleted stays deleted on a cold start where A read first', back.length === 0, back);
  await q(`DELETE FROM intercompany_billing_entries WHERE id = 'zg-ib-del'`);

  // Same company: B's own row under the id stands; nothing is added.
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company, start_time) VALUES ('zg-lost-2', $1, '2026-10-01', 'B Present', '09:00')`, [B]);
  await ibB(IB('zg-ib-b-2', 'zg-lost-2', 'B Other Name'));
  await call(freshDust(), 'GET', users.b_admin);
  const two = await q(`SELECT id, company FROM dust_control_entries WHERE id LIKE 'zg-lost-2%'`);
  assert('B\'s own row under the id is left alone (no copy)', two.length === 1 && two[0].company === 'B Present', two);

  // Two of B's entries name one lost row: it comes back once.
  await ibB(IB('zg-ib-3a', 'zg-lost-3', 'B Dup', '2026-11-03'));
  await ibB(IB('zg-ib-3b', 'zg-lost-3', 'B Dup', '2026-11-03'));
  await call(freshDust(), 'GET', users.b_admin);
  const three = await q(`SELECT id FROM dust_control_entries WHERE company_code = $1 AND id LIKE 'zg-lost-3%'`, [B]);
  assert('a lost row two entries name is rebuilt once', three.length === 1 && three[0].id === 'zg-lost-3', three);

  // B's row for the id is further down its chain (the id and the company id
  // were both other companies' when it was stored): it is the row, back
  // already; nothing is rebuilt and nothing is said to be lost.
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company) VALUES ('zg-lost-5', $1, '2026-11-01', 'A Five')`, [A]);
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company) VALUES ('zg-lost-5~SAMPLEB', $1, '2026-11-01', 'C Five')`, [C]);
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company) VALUES ('zg-lost-5~SAMPLEB~2', $1, '2026-10-05', 'B Deep')`, [B]);
  await ibB(IB('zg-ib-5', 'zg-lost-5', 'B Five', '2026-11-05'));
  r = await call(freshDust(), 'GET', users.b_admin);
  const five = await q(`SELECT id FROM dust_control_entries WHERE company_code = $1 AND id LIKE 'zg-lost-5%'`, [B]);
  assert('a row of B\'s further down its chain is found: no copy, and not reported lost',
    five.length === 1 && five[0].id === 'zg-lost-5~SAMPLEB~2' && !said(r, 'unrecovered') && !said(r, 'recovered'), { five, logs: r.logs });

  // Two cold instances recover B at the same moment (several dust tabs
  // polling after a deploy): the row comes back once.
  await ibB(IB('zg-ib-4', 'zg-lost-4', 'B Race', '2026-11-04'));
  let selects = 0;
  hooks.after = async text => { if (text.includes('FROM intercompany_billing_entries ib')) selects++; };
  hooks.before = async text => {
    if (text.includes('INSERT INTO dust_control_entries') && text.includes('DO NOTHING')) {
      for (let i = 0; i < 300 && selects < 2; i++) await new Promise(res => setTimeout(res, 10));
    }
  };
  // Two calls at once swap the console in and out of each other's capture:
  // it is put back as it was once both are done.
  const consoleWas = [console.warn, console.error, console.log];
  try { await Promise.all([call(freshDust(), 'GET', users.b_admin), call(freshDust(), 'GET', users.b_admin)]); }
  finally { [console.warn, console.error, console.log] = consoleWas; }
  hooks.before = hooks.after = null;
  const four = await q(`SELECT id FROM dust_control_entries WHERE company_code = $1 AND id LIKE 'zg-lost-4%'`, [B]);
  assert('two instances recovering one row at once bring it back once', selects === 2 && four.length === 1 && four[0].id === 'zg-lost-4', { selects, four });
}

// ── Intercompany entries follow a row to its own id ────────────────────────
async function icFollowsRow() {
  console.log('\n[a row stored under A\'s own id: its Intercompany entries go with it]');
  const data = H('data/[key].js');
  const a = users.a_admin;
  const KEY = 'fct_intercompany_billing_entries', REMOVED = 'fct_intercompany_removed_entries';
  const put = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [A + ':' + key, JSON.stringify(value)]);
  const read = async key => ((await one(`SELECT value FROM app_data WHERE key = $1`, [A + ':' + key])) || {}).value;
  const E = (id, sourceId, extra) => Object.assign({ id, source: 'dust', source_id: sourceId, company_name: 'A Cust', actual_date: '2026-12-01', actual_start: '07:00', total: 50 }, extra || {});
  for (const id of ['zg-icr-1', 'zg-icr-2', 'zg-icr-3']) {
    await q(`INSERT INTO dust_control_entries (id, company_code, date, company) VALUES ($1, $2, '2026-12-01', 'B Holds')`, [id, B]);
  }
  // The page billed zg-icr-1 before (its entry and its mirror row), and
  // Intercompany removed zg-icr-2's.
  let r = await call(data, 'PUT', a, { query: { key: KEY }, body: { value: [E('zg-icr-e1', 'zg-icr-1'), { id: 'zg-other', source: 'trucking', source_id: 'zg-icr-1', total: 1 }] } });
  assert('(A\'s billing list is stored, and mirrored)', r.statusCode === 200 && !!(await one(`SELECT 1 FROM intercompany_billing_entries WHERE id = 'zg-icr-e1'`)), r.body);
  await put(REMOVED, [{ source: 'dust', source_id: 'zg-icr-2', removed_at: '2026-12-02' }]);
  r = await call(freshDust(), 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-icr-1', company: 'A Cust' }), ROW({ id: 'zg-icr-2', company: 'A Cust' })], deletedIds: [] } });
  assert('(both rows go under A\'s company ids)', r.statusCode === 200 && r.body.rekeyed && r.body.rekeyed['zg-icr-1'] === 'zg-icr-1~' + A && r.body.rekeyed['zg-icr-2'] === 'zg-icr-2~' + A, r.body);
  const list = await read(KEY);
  const mirror = await one(`SELECT source_id FROM intercompany_billing_entries WHERE id = 'zg-icr-e1'`);
  assert('the row\'s billing entry names the id it is stored under (list and mirror)',
    (list.find(x => x.id === 'zg-icr-e1') || {}).source_id === 'zg-icr-1~' + A && mirror && mirror.source_id === 'zg-icr-1~' + A, { list, mirror });
  assert('…an entry of another source with that source id is left alone', (list.find(x => x.id === 'zg-other') || {}).source_id === 'zg-icr-1', list);
  const removed = await read(REMOVED);
  assert('…and Intercompany\'s removal of the other row names its new id', removed.length === 1 && removed[0].source_id === 'zg-icr-2~' + A, removed);

  // A page still holding the old ids syncs its billing: an entry naming a
  // row's old id names the id it is stored under; a second entry for a row
  // that has one already is left out.
  r = await call(freshDust(), 'PUT', a, { body: { dustRows: [ROW({ id: 'zg-icr-3', company: 'A Cust' })], deletedIds: [] } });
  const sent = [E('zg-icr-e1', 'zg-icr-1', { inv_number: 'A-INV-60' }), E('zg-icr-new3', 'zg-icr-3'), E('zg-icr-dup1', 'zg-icr-1', { actual_start: '09:00' }),
    { id: 'zg-other', source: 'trucking', source_id: 'zg-icr-1', total: 1 }];
  r = await call(data, 'PUT', a, { query: { key: KEY }, body: { value: sent } });
  const after = await read(KEY);
  const byId = id => after.find(x => x.id === id) || {};
  assert('an old page\'s billing sync is stored with its entries on the rows\' new ids',
    r.statusCode === 200 && byId('zg-icr-e1').source_id === 'zg-icr-1~' + A && byId('zg-icr-e1').inv_number === 'A-INV-60' && byId('zg-icr-new3').source_id === 'zg-icr-3~' + A, { s: r.statusCode, b: r.body, after });
  assert('…without a second entry for a row that has one', !after.some(x => x.id === 'zg-icr-dup1') && after.filter(x => x.source === 'dust' && x.source_id === 'zg-icr-1~' + A).length === 1, after);
  const m3 = await one(`SELECT source_id FROM intercompany_billing_entries WHERE id = 'zg-icr-new3'`);
  assert('…and the mirror has the new entry on the new id', m3 && m3.source_id === 'zg-icr-3~' + A, m3);

  // Intercompany removed zg-icr-2's billing, and the removal followed the
  // row to its new id: a page still holding the old id finds no removal
  // under it and bills the row again. That entry is left out.
  r = await call(data, 'PUT', a, { query: { key: KEY }, body: { value: after.concat([E('zg-icr-new2', 'zg-icr-2')]) } });
  const after2 = await read(KEY);
  assert('an old page\'s new entry for a row whose billing Intercompany removed is left out', r.statusCode === 200 && !after2.some(x => x.id === 'zg-icr-new2')
    && !after2.some(x => x.source === 'dust' && String(x.source_id).startsWith('zg-icr-2')) && said(r, A, 'zg-icr-new2'), { s: r.statusCode, after2, logs: r.logs });

  // Below level 3 the server reprices a row's entry on its save: an entry
  // billed under the old id is reached once it follows the row.
  const L2 = await mkUser(A, 'zg_a_l2', { dust: 'level2' }, 'level1');
  const cfg = await call(H('dust-config.js'), 'PUT', a, { body: { settings: { ub_rate: 0.25 }, lists: {
    equipment: [{ id: 'zg-deq-1', name: 'A Truck', unit_number: '1', vehicle_rate: 100 }], employees: [],
    companies: [{ id: 'zg-dco-a', name: 'A Cust', tier: '', v1_rate: 100, v2_rate: 50, ub_rate: 0.5, men: [], locations: [] }],
    materials: [], states: [], mu: [], employee_rates: {}, cost_codes: [] } } });
  assert('(A\'s dust lists are stored)', cfg.statusCode === 200, cfg.body);
  await put('fct_intercompany_companies', [{ id: 'zg-ic-a', name: 'A Cust', divisions: ['dust'] }]);
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company) VALUES ('zg-icr-4', $1, '2026-12-01', 'B Holds')`, [B]);
  const billed = E('zg-icr-e4', 'zg-icr-4', { company_id: 'zg-ic-a', actual_end: '17:00', total_hours: 10, vehicle1: 'A Truck', v1_unit: '1', v1_rate: '100', v1_total: 1000,
    vehicle2: '', v2_unit: '', v2_rate: '', v2_total: 0, gallons_ub: '100', ub_total: 50, total: 1050 });
  await put(KEY, [billed]);
  r = await call(freshDust(), 'PUT', L2, { body: { dustRows: [ROW({ id: 'zg-icr-4', company: 'A Cust', start_time: '07:00', end_time: '15:00', vehicle1: 'A Truck', v1_unit: '1', v1_rate: '', vehicle2: '', v2_unit: '', v2_rate: '', gallons_ub: '100' })], deletedIds: [], moneyHidden: true } });
  const e4 = (await read(KEY)).find(x => x.id === 'zg-icr-e4') || {};
  assert('a level 2 save of the row reprices its entry, now on the row\'s id (8 h)', r.statusCode === 200 && e4.source_id === 'zg-icr-4~' + A && e4.total_hours === 8, { s: r.statusCode, b: r.body, e4 });
}

// ── Intercompany billing entries mirror ────────────────────────────────────
async function icBilling() {
  console.log('\n[PUT /api/data/fct_intercompany_billing_entries]');
  const data = H('data/[key].js');
  const a = users.a_admin, b = users.b_admin;
  const KEY = 'fct_intercompany_billing_entries';
  let r = await call(data, 'PUT', b, { query: { key: KEY }, body: { value: [{ id: 'zg-ib1', source: 'dust', source_id: 'zg-bdust1', company_name: 'B Billed', actual_date: '2026-12-02', actual_start: '08:00', gallons_ub: 10 }] } });
  assert('B stores its billing entry', r.statusCode === 200, r.body);
  r = await call(data, 'PUT', a, { query: { key: KEY }, body: { value: [{ id: 'zg-ib1', source: 'dust', source_id: 'zg-aplanted', company_name: 'A PLANTED CUSTOMER', actual_date: '2026-12-03', actual_start: '09:00', gallons_ub: 999 }] } });
  assert('A\'s save stands', r.statusCode === 200, r.body);
  const row = await one(`SELECT company_code, source_id, company_name, gallons_ub::float8 AS g FROM intercompany_billing_entries WHERE id = 'zg-ib1'`);
  assert('B\'s mirror row keeps B\'s entry', row && row.company_code === B && row.source_id === 'zg-bdust1' && row.company_name === 'B Billed' && row.g === 10, row);
  assert('a log line names A and the entry', said(r, A, 'zg-ib1'), r.logs);
  const aGet = await call(data, 'GET', a, { query: { key: KEY } });
  assert('A\'s own list still holds A\'s entry', Array.isArray(aGet.body && aGet.body.value) && aGet.body.value.some(x => x.id === 'zg-ib1' && x.company_name === 'A PLANTED CUSTOMER'), aGet.body);
  const dg = await call(freshDust(), 'GET', b);
  assert('B\'s Dust Control Tracking gets no row of A\'s choosing', !((dg.body && dg.body.dustRows) || []).some(x => x.id === 'zg-aplanted' || x.company === 'A PLANTED CUSTOMER'), (dg.body.dustRows || []).map(x => x.company));
  r = await call(data, 'PUT', b, { query: { key: KEY }, body: { value: [{ id: 'zg-ib1', source: 'dust', source_id: 'zg-bdust1', company_name: 'B Billed 2', actual_date: '2026-12-02', actual_start: '08:00', gallons_ub: 11 }] } });
  const row2 = await one(`SELECT company_name FROM intercompany_billing_entries WHERE id = 'zg-ib1'`);
  assert('B\'s own edit still reaches its mirror row', r.statusCode === 200 && row2 && row2.company_name === 'B Billed 2', row2);
}

// ── Jobs and bid lines mirror ──────────────────────────────────────────────
const VER = `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
async function projectsAndLines() {
  console.log('\n[PUT /api/data/fct_project_* (syncProjects) and GET /api/projects]');
  const data = H('data/[key].js');
  const a = users.a_admin, b = users.b_admin;
  const bJob = (name, line) => ({ id: 'zgbjob1', 'project-name': name, 'job-number': 'B-100', bidItems: [{ id: 'zgbbid1', cost_code: '100', description: line, quantity: '10', unit: 'SF', unit_cost: '5' }] });
  let r = await call(data, 'PUT', b, { query: { key: 'fct_project_zgbjob1' }, body: { value: bJob('B Job', 'B line') } });
  assert('B saves its job', r.statusCode === 200, r.body);
  const aJob = { id: 'zgbjob1', 'project-name': 'A WROTE', 'job-number': 'A-1', bidItems: [
    { id: 'zgbbid1', cost_code: '999', description: 'A WROTE LINE', quantity: '1', unit: 'EA', unit_cost: '1' },
    { id: 'zgaplant1', cost_code: '777', description: 'A PLANTED LINE', quantity: '1', unit: 'EA', unit_cost: '1' }] };
  r = await call(data, 'PUT', a, { query: { key: 'fct_project_zgajobx' }, body: { value: aJob } });
  assert('A\'s save of its own record stands', r.statusCode === 200, r.body);
  const p = await one(`SELECT company_code, name, job_number FROM projects WHERE id = 'zgbjob1'`);
  assert('B\'s job keeps B\'s name and number', p && p.company_code === B && p.name === 'B Job' && p.job_number === 'B-100', p);
  const l = await one(`SELECT company_code, project_id, description, unit_cost::float8 AS uc FROM bid_items WHERE id = 'zgbbid1'`);
  assert('B\'s bid line keeps B\'s figures', l && l.company_code === B && l.description === 'B line' && l.uc === 5, l);
  const plant = await q(`SELECT company_code, project_id FROM bid_items WHERE id = 'zgaplant1'`);
  assert('no line of A\'s goes under B\'s job', plant.length === 0, plant);
  assert('a log line names A and the job', said(r, A, 'zgbjob1'), r.logs);
  let g = await call(H('projects.js'), 'GET', b);
  let bp = ((g.body && g.body.projects) || []).find(x => x.id === 'zgbjob1');
  assert('B\'s jobs list shows B\'s job and line only', bp && bp['project-name'] === 'B Job' && bp.bidItems.map(x => x.description).join('|') === 'B line', bp);

  const bVer = (await one(`SELECT ${VER} AS v FROM app_data WHERE key = $1`, [B + ':fct_project_zgbjob1'])).v;
  r = await call(data, 'PUT', b, { query: { key: 'fct_project_zgbjob1' }, body: { value: bJob('B Job 2', 'B line 2'), baseVersion: bVer } });
  const p2 = await one(`SELECT name FROM projects WHERE id = 'zgbjob1'`);
  const l2 = await one(`SELECT description FROM bid_items WHERE id = 'zgbbid1'`);
  assert('B\'s own save still reaches its job and line', r.statusCode === 200 && p2.name === 'B Job 2' && l2.description === 'B line 2', { p2, l2 });

  // A line another company's write left under B's job (before this fix).
  await q(`INSERT INTO bid_items (id, project_id, company_code, cost_code, description, quantity, unit_cost) VALUES ('zgaleft1', 'zgbjob1', $1, '1', 'A LEFTOVER', 1, 1)`, [A]);
  g = await call(H('projects.js'), 'GET', b);
  bp = ((g.body && g.body.projects) || []).find(x => x.id === 'zgbjob1');
  assert('B\'s jobs list reads B\'s lines only', bp && !bp.bidItems.some(x => x.description === 'A LEFTOVER') && bp.bidItems.some(x => x.description === 'B line 2'), bp && bp.bidItems);
  await q(`DELETE FROM bid_items WHERE id = 'zgaleft1'`);

  console.log('\n[PUT /api/bid-items (the bid line mirror)]');
  r = await call(data, 'PUT', a, { query: { key: 'fct_project_zgajob2' }, body: { value: { id: 'zgajob2', 'project-name': 'A Job 2', bidItems: [] } } });
  let ver = (await one(`SELECT ${VER} AS v FROM app_data WHERE key = $1`, [A + ':fct_project_zgajob2'])).v;
  r = await call(H('bid-items.js'), 'PUT', a, { query: { id: 'zgbbid1', projectId: 'zgajob2', projectKey: 'fct_project_zgajob2' },
    body: { bidItem: { id: 'zgbbid1', cost_code: '555', description: 'A VIA BID-ITEMS', quantity: '2', unit: 'EA', unit_cost: '9' }, baseVersion: ver, add: true } });
  assert('A\'s line add is answered', r.statusCode === 200, { s: r.statusCode, b: r.body });
  const bi = await one(`SELECT company_code, project_id, description, cost_code, unit_cost::float8 AS uc FROM bid_items WHERE id = 'zgbbid1'`);
  assert('B\'s line keeps B\'s figures', bi && bi.company_code === B && bi.project_id === 'zgbjob1' && bi.description === 'B line 2' && bi.cost_code === '100', bi);
  const aRec = await one(`SELECT value FROM app_data WHERE key = $1`, [A + ':fct_project_zgajob2']);
  assert('A\'s job record holds A\'s line', aRec && (aRec.value.bidItems || []).some(x => x.id === 'zgbbid1' && x.description === 'A VIA BID-ITEMS'), aRec && aRec.value);
  assert('a log line names A and the line', said(r, A, 'zgbbid1'), r.logs);
  ver = (await one(`SELECT ${VER} AS v FROM app_data WHERE key = $1`, [A + ':fct_project_zgajob2'])).v;
  r = await call(H('bid-items.js'), 'PUT', a, { query: { id: 'zgaline2', projectId: 'zgajob2', projectKey: 'fct_project_zgajob2' },
    body: { bidItem: { id: 'zgaline2', cost_code: '200', description: 'A Line 2', quantity: '3', unit: 'EA', unit_cost: '4' }, baseVersion: ver, add: true } });
  const own = await one(`SELECT company_code, project_id, description FROM bid_items WHERE id = 'zgaline2'`);
  assert('A\'s own new line reaches the mirror', r.statusCode === 200 && own && own.company_code === A && own.project_id === 'zgajob2', { s: r.statusCode, own });

  console.log('\n[PUT /api/data/fct_project_* (syncProjects): A\'s own job carrying a line id B\'s line holds]');
  r = await call(data, 'PUT', b, { query: { key: 'fct_project_zgbjob4' }, body: { value: { id: 'zgbjob4', 'project-name': 'B Job 4', bidItems: [{ id: 'zgbline4', cost_code: '100', description: 'B line 4', quantity: '10', unit: 'SF', unit_cost: '5' }] } } });
  r = await call(data, 'PUT', a, { query: { key: 'fct_project_zgajob4' }, body: { value: { id: 'zgajob4', 'project-name': 'A Job 4', bidItems: [{ id: 'zgbline4', cost_code: '999', description: 'A WROTE 4', quantity: '1', unit: 'EA', unit_cost: '1' }] } } });
  const l4 = await one(`SELECT company_code, project_id, description, unit_cost::float8 AS uc FROM bid_items WHERE id = 'zgbline4'`);
  assert('B\'s line keeps B\'s job and figures', r.statusCode === 200 && l4 && l4.company_code === B && l4.project_id === 'zgbjob4' && l4.description === 'B line 4' && l4.uc === 5, { s: r.statusCode, l4 });
  assert('…the job of A\'s is mirrored, and a log line names A and the line', !!(await one(`SELECT 1 FROM projects WHERE id = 'zgajob4' AND company_code = $1`, [A])) && said(r, A, 'zgbline4'), r.logs);
  g = await call(H('projects.js'), 'GET', b);
  bp = ((g.body && g.body.projects) || []).find(x => x.id === 'zgbjob4');
  assert('…and B\'s jobs list shows B\'s line', bp && (bp.bidItems || []).map(x => x.description).join('|') === 'B line 4', bp && bp.bidItems);
}

// ── Purchase orders mirror ─────────────────────────────────────────────────
async function purchaseOrders() {
  console.log('\n[PUT/POST /api/purchase-orders (the order mirror) and the fallback read]');
  const po = H('purchase-orders.js');
  const a = users.a_admin, b = users.b_admin;
  const mk = (who, name, cost) => ({ id: 'zgbpo1', po_number: 'PO-ZG1', date_created: '2026-12-01', project_id: '', cost_code: '', title: name, supplier: name, status: 'pending', notes: '',
    lines: [{ id: 'zgline-' + who, description: name + ' line', qty: '1', unit: 'EA', unit_cost: String(cost), date: '2026-12-02' }] });
  let r = await call(po, 'PUT', b, { query: { division: 'turf' }, body: { purchaseOrders: [mk('b', 'B Supplier', 10)], editedLineFields: {} } });
  assert('B saves its order', r.statusCode === 200, r.body);
  r = await call(po, 'PUT', a, { query: { division: 'turf' }, body: { purchaseOrders: [mk('a', 'A WROTE', 1)], editedLineFields: {} } });
  assert('A\'s full-list save stands', r.statusCode === 200, r.body);
  const row = await one(`SELECT company_code, supplier, title, division FROM purchase_orders WHERE id = 'zgbpo1'`);
  assert('B\'s order row keeps B\'s supplier and title', row && row.company_code === B && row.supplier === 'B Supplier' && row.title === 'B Supplier' && row.division === 'turf', row);
  const aDel = await q(`SELECT line_id FROM po_deliveries WHERE po_id = 'zgbpo1' AND company_code = $1`, [A]);
  assert('no delivery of A\'s goes under B\'s order', aDel.length === 0, aDel);
  assert('a log line names A and the order', said(r, A, 'zgbpo1'), r.logs);
  const aGet = await call(po, 'GET', a, { query: { division: 'turf' } });
  assert('A\'s list still holds A\'s order', ((aGet.body && aGet.body.purchaseOrders) || []).some(x => x.id === 'zgbpo1' && x.supplier === 'A WROTE'), aGet.body);

  r = await call(po, 'POST', a, { query: { division: 'turf' }, body: { purchaseOrder: mk('a2', 'A VIA POST', 2) } });
  const row2 = await one(`SELECT company_code, supplier FROM purchase_orders WHERE id = 'zgbpo1'`);
  const aDel2 = await q(`SELECT line_id FROM po_deliveries WHERE po_id = 'zgbpo1' AND company_code = $1`, [A]);
  assert('A\'s single-order save leaves B\'s row and puts no delivery under it', row2.supplier === 'B Supplier' && aDel2.length === 0, { s: r.statusCode, row2, aDel2 });

  r = await call(po, 'PUT', b, { query: { division: 'turf' }, body: { purchaseOrders: [mk('b', 'B Supplier 2', 10)], editedLineFields: {} } });
  const row3 = await one(`SELECT supplier FROM purchase_orders WHERE id = 'zgbpo1'`);
  assert('B\'s own save still reaches its order row', r.statusCode === 200 && row3.supplier === 'B Supplier 2', { s: r.statusCode, b: r.body, row3 });

  // Another company's delivery rows under B's order id (left by an older
  // write): B's read from the table lists none of them.
  await q(`INSERT INTO po_deliveries (po_id, company_code, line_id, units_delivered, unit_cost, delivery_cost) VALUES ('zgbpo1', $1, 'zg-a-left', 1, 1, 1)`, [A]);
  await q(`DELETE FROM app_data WHERE key = $1`, [B + ':fct_purchase_orders:turf']);
  const g = await call(po, 'GET', b, { query: { division: 'turf' } });
  const o = ((g.body && g.body.purchaseOrders) || []).find(x => x.id === 'zgbpo1');
  assert('B\'s fallback read lists B\'s order with B\'s lines only', o && (o.lines || []).length > 0 && !(o.lines || []).some(x => x.id === 'zg-a-left'), o);

  // The old undivided order list is no longer rebuilt, at sign-in or on an
  // admin's resync (POST /api/admin/sync-db): A's old list naming B's order
  // id leaves B's row alone.
  console.log('\n[POST /api/admin/sync-db: A\'s old order list naming B\'s order id]');
  r = await call(po, 'PUT', b, { query: { division: 'turf' }, body: { purchaseOrders: [Object.assign(mk('b5', 'B Supplier 5', 10), { id: 'zgbpo5', po_number: 'PO-ZG5' })], editedLineFields: {} } });
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [A + ':fct_purchase_orders', JSON.stringify([Object.assign(mk('a5', 'A WROTE 5', 1), { id: 'zgbpo5', po_number: 'PO-ZG5', deliveries: [{ date: '2026-12-03', units: 1, unit_cost: 1 }] })])]);
  r = await call(H('admin/sync-db.js'), 'POST', a, { body: {} });
  const row5 = await one(`SELECT company_code, supplier FROM purchase_orders WHERE id = 'zgbpo5'`);
  assert('B\'s order keeps B\'s supplier', r.statusCode === 200 && row5 && row5.company_code === B && row5.supplier === 'B Supplier 5', { s: r.statusCode, b: r.body, row5 });
  const aDel5 = await q(`SELECT 1 FROM po_deliveries WHERE po_id = 'zgbpo5' AND company_code = $1`, [A]);
  assert('…and no delivery of A\'s goes under it', aDel5.length === 0, aDel5);
  assert('…and the sync says orders are not rebuilt there', ((r.body && r.body.notes) || []).some(n => /^Purchase orders: not rebuilt here/.test(n)), r.body);
}

// ── Scale of Economy manual entries ────────────────────────────────────────
async function scale() {
  console.log('\n[PUT /api/scale-manual and PUT /api/data/fct_scale_manual]');
  const sm = H('scale-manual.js');
  const data = H('data/[key].js');
  const a = users.a_admin, b = users.b_admin;
  const scaleOf = id => one(`SELECT company_code, label, cost_code, run_qty::float8 AS q FROM scale_manual_entries WHERE id = $1`, [id]);
  let r = await call(sm, 'PUT', b, { body: { scaleManualEntries: [{ id: 'zgbscale1', label: 'B label', cost_code: '100', run_qty: 10 }] } });
  assert('B saves its entry', r.statusCode === 200, r.body);
  r = await call(sm, 'PUT', a, { body: { scaleManualEntries: [{ id: 'zgascale0', label: 'A own', cost_code: '1', run_qty: 1 }, { id: 'zgbscale1', label: 'A WROTE', cost_code: '999', run_qty: 1 }] } });
  assert('A\'s save naming B\'s id is refused as not saved, naming it', r.statusCode === 409 && /not saved/i.test(String(r.body && r.body.error)) && (r.body.conflictingIds || []).includes('zgbscale1'), { s: r.statusCode, b: r.body });
  const bs = await scaleOf('zgbscale1');
  assert('B\'s entry keeps B\'s figures', bs && bs.company_code === B && bs.label === 'B label' && bs.cost_code === '100' && bs.q === 10, bs);
  assert('nothing of the refused save is written', !(await scaleOf('zgascale0')));
  const bGet = await call(sm, 'GET', b);
  assert('B\'s read shows B\'s entry', ((bGet.body && bGet.body.scaleManualEntries) || []).some(x => x.id === 'zgbscale1' && x.label === 'B label'), bGet.body);
  r = await call(sm, 'PUT', a, { body: { scaleManualEntries: [{ id: 'zgascale0', label: 'A own', cost_code: '1', run_qty: 1 }] } });
  assert('A\'s save of its own entry lands', r.statusCode === 200 && (await scaleOf('zgascale0')).company_code === A, r.body);
  r = await call(sm, 'PUT', b, { body: { scaleManualEntries: [{ id: 'zgbscale1', label: 'B label 2', cost_code: '100', run_qty: 11 }] } });
  assert('B\'s edit of its own entry lands', r.statusCode === 200 && (await scaleOf('zgbscale1')).label === 'B label 2', r.body);

  r = await call(data, 'PUT', a, { query: { key: 'fct_scale_manual' }, body: { value: [{ id: 'zgbscale1', label: 'A VIA DATA', cost_code: '888', run_qty: 2 }] } });
  assert('A\'s record save stands', r.statusCode === 200, r.body);
  const bs2 = await scaleOf('zgbscale1');
  assert('B\'s entry keeps B\'s figures against the record mirror', bs2 && bs2.company_code === B && bs2.label === 'B label 2' && bs2.cost_code === '100', bs2);
  assert('a log line names A and the entry', said(r, A, 'zgbscale1'), r.logs);
  const aRec = await one(`SELECT value FROM app_data WHERE key = $1`, [A + ':fct_scale_manual']);
  assert('A\'s record keeps A\'s entry', aRec && aRec.value.some(x => x.id === 'zgbscale1' && x.label === 'A VIA DATA'), aRec && aRec.value);
  r = await call(data, 'PUT', b, { query: { key: 'fct_scale_manual' }, body: { value: [{ id: 'zgbscale1', label: 'B VIA DATA', cost_code: '100', run_qty: 12 }] } });
  assert('B\'s own record save still reaches its mirror row', r.statusCode === 200 && (await scaleOf('zgbscale1')).label === 'B VIA DATA', r.body);

  // The check before the write finds nothing; B's entry lands just before
  // A's write of that id. The upsert's own WHERE leaves it alone.
  hooks.before = async (text, values) => {
    if (text.includes('INSERT INTO scale_manual_entries') && values[0] === 'zgrscale1') {
      hooks.before = null;
      await q(`INSERT INTO scale_manual_entries (id, company_code, label, cost_code, run_qty) VALUES ('zgrscale1', $1, 'B LATE', '100', 4)`, [B]);
    }
  };
  r = await call(sm, 'PUT', a, { body: { scaleManualEntries: [{ id: 'zgascale0', label: 'A own', cost_code: '1', run_qty: 1 }, { id: 'zgrscale1', label: 'A RACE', cost_code: '999', run_qty: 1 }] } });
  hooks.before = null;
  const late = await scaleOf('zgrscale1');
  assert('an entry landing after the check keeps its company\'s figures, and the save says what was not saved',
    r.statusCode === 409 && (r.body.notSaved || []).includes('zgrscale1') && late && late.company_code === B && late.label === 'B LATE' && late.q === 4, { s: r.statusCode, b: r.body, late });
}

// ── Intercompany partners mirror ───────────────────────────────────────────
async function icCompanies() {
  console.log('\n[PUT /api/data/fct_intercompany_companies]');
  const data = H('data/[key].js');
  const KEY = 'fct_intercompany_companies';
  let r = await call(data, 'PUT', users.b_admin, { query: { key: KEY }, body: { value: [{ id: 'zgbic1', name: 'B Partner', divisions: ['dust'] }] } });
  assert('B stores its partner', r.statusCode === 200, r.body);
  r = await call(data, 'PUT', users.a_admin, { query: { key: KEY }, body: { value: [{ id: 'zgbic1', name: 'A WROTE PARTNER', divisions: [] }] } });
  assert('A\'s save stands', r.statusCode === 200, r.body);
  const row = await one(`SELECT company_code, name FROM intercompany_companies WHERE id = 'zgbic1'`);
  assert('B\'s partner keeps B\'s name', row && row.company_code === B && row.name === 'B Partner', row);
  assert('a log line names A and the partner', said(r, A, 'zgbic1'), r.logs);
  r = await call(data, 'PUT', users.b_admin, { query: { key: KEY }, body: { value: [{ id: 'zgbic1', name: 'B Partner 2', divisions: ['dust'] }] } });
  const row2 = await one(`SELECT name FROM intercompany_companies WHERE id = 'zgbic1'`);
  assert('B\'s own rename still reaches its mirror row', r.statusCode === 200 && row2.name === 'B Partner 2', row2);
}

// ── Trucking tickets mirror, through the old undivided key ─────────────────
// The old single ticket list is no longer saved at all (api/data/[key].js
// NOT_WRITTEN_HERE), so A's save naming B's ticket id is refused and B's row
// keeps B's figures.
async function truckingOldKey() {
  console.log('\n[PUT /api/data/fct_trucking (refused)]');
  const data = H('data/[key].js');
  const tr = H('trucking.js');
  let r = await call(tr, 'PUT', users.b_admin, { query: { division: 'turf' }, body: { truckingEntries: [{ id: 'zgbtk1', date: '2026-12-01', tr_number: 'B-TK1', driver: 'B Driver', truck_type: 'B Truck', loads: 5, rate: 90 }] } });
  assert('B saves its ticket', r.statusCode === 200, r.body);
  r = await call(data, 'PUT', users.a_admin, { query: { key: 'fct_trucking' }, body: { value: [{ id: 'zgbtk1', date: '2026-12-01', tr_number: 'A-TK', driver: 'A WROTE', truck_type: 'A Truck', loads: 1, rate: 1 }] } });
  assert('A\'s save of the old ticket list is refused', r.statusCode === 403 && /old ticket list cannot be saved/i.test(String(r.body && r.body.error)), { s: r.statusCode, b: r.body });
  const row = await one(`SELECT company_code, tr_number, driver, rate::float8 AS rate FROM trucking_entries WHERE id = 'zgbtk1'`);
  assert('B\'s ticket keeps B\'s figures', row && row.company_code === B && row.tr_number === 'B-TK1' && row.driver === 'B Driver' && row.rate === 90, row);
  r = await call(data, 'PUT', users.b_admin, { query: { key: 'fct_trucking' }, body: { value: [{ id: 'zgbtk1', date: '2026-12-01', tr_number: 'B-TK1', driver: 'B Driver 2', truck_type: 'B Truck', loads: 5, rate: 90 }] } });
  const row2 = await one(`SELECT driver FROM trucking_entries WHERE id = 'zgbtk1'`);
  assert('B\'s own save of the old key is refused too and changes nothing', r.statusCode === 403 && row2.driver === 'B Driver', { s: r.statusCode, row2 });
}

(async () => {
  await clean();
  for (const co of [A, B, C]) await mkCompany(co);
  const all = { dust: 'admin', turf: 'admin', trucking: 'admin', intercompany: 'admin', purchase_orders: 'admin', paving: 'admin', scale: 'admin' };
  await mkUser(A, 'zg_a_admin', all).then(u => { users.a_admin = u; });
  await mkUser(B, 'zg_b_admin', all).then(u => { users.b_admin = u; });
  await mkUser(C, 'zg_c_admin', { dust: 'admin' }).then(u => { users.c_admin = u; });
  await mkUser(B, 'zg_b_pr3', { payroll: 'level3' }, 'level1').then(u => { users.b_pr3 = u; });
  await mkUser(B, 'zg_b_worker', { timesheet: 'level1' }, 'level1').then(u => { users.b_worker = u; });
  const steps = [dustPut, dustRace, dustBlobHeld, dustBlobImport, approveLeg, icRecovery, icFollowsRow, icBilling, projectsAndLines, purchaseOrders, scale, icCompanies, truckingOldKey];
  for (const step of steps) {
    try { await step(); }
    catch (err) { failed++; console.error(`  ✗ ${step.name} threw: ${err.stack}`); }
    hooks.before = hooks.after = null;
  }
  await clean();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
