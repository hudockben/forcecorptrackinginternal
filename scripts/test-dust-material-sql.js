#!/usr/bin/env node
'use strict';
/**
 * The Material column of Dust Control Tracking, stored: /api/dust-rows run for
 * real against PostgreSQL. A pick is saved, sent back and logged; a tab opened
 * before the column (its rows carry no `material`) does not blank one; a
 * payroll row takes the pick and nothing else from the tab.
 *
 * Invented data only: company code DMATL.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-dust-material-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 */
const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }
process.env.JWT_SECRET = process.env.JWT_SECRET || 'dust-material-test-secret';

const CO = 'DMATL';
const pool = new Pool({ connectionString: URL, max: 5 });
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => (strings, ...values) =>
      q(strings.reduce((t, s, i) => t + s + (i < values.length ? '$' + (i + 1) : ''), ''), values) };
  }
  return origLoad.apply(this, arguments);
};
const jwt  = require('jsonwebtoken');
const ROOT = path.resolve(__dirname, '..');
const handler = require(path.join(ROOT, 'api/dust-rows.js'));
const { MIN_PAGE_REV } = require(path.join(ROOT, 'api/lib/page-rev.js'));

let passed = 0, failed = 0;
function eq(label, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}\n      got  ${g}\n      want ${w}`); }
}

let token = '';
async function call(method, body) {
  const res = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  await handler({ method, query: {}, body: body || {}, headers: { authorization: 'Bearer ' + token, 'x-fct-page-rev': String(MIN_PAGE_REV) } }, res);
  if (res.statusCode !== 200) throw new Error(`${method}: ${res.statusCode} ${JSON.stringify(res.body)}`);
  return res.body;
}
const save   = rows => call('PUT', { dustRows: rows, deletedIds: [] });
const read   = async () => Object.fromEntries((await call('GET')).dustRows.map(r => [r.id, r]));
const stored = async id => (await q('SELECT * FROM dust_control_entries WHERE company_code = $1 AND id = $2', [CO, id]))[0];
const ROW = o => Object.assign({ date: '2026-12-01', start_time: '07:00', end_time: '11:00', company: 'Example Customer', company_man: '', location: '',
  state: '', vehicle1: 'Truck', v1_unit: '1', v1_rate: '100', vehicle2: '', v2_unit: '', v2_rate: '', gallons_ub: '100', inv_number: '', inv_sent: '',
  inv_received: '', inv_status: '', cm_approval: '', inv_location: '' }, o);

async function teardown() {
  for (const t of ['dust_control_audit_log', 'dust_control_entries', 'record_tombstones', 'timesheet_entries', 'users']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* not there yet */ }
  }
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

(async () => {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Dust Material Test', $2)`, [CO, ['dust', 'payroll']]);
  const [u] = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ('dmatl_user', $1, 'x', 'level1', '{"dust":"admin"}') RETURNING id`, [CO]);
  token = jwt.sign({ userId: u.id, username: 'dmatl_user', companyCode: CO, role: 'level1' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  // The server adds the column itself on a database the deploy's schema run missed.
  await q('ALTER TABLE dust_control_entries DROP COLUMN IF EXISTS material');

  await save([ROW({ id: 'a', material: 'Calcium' }), ROW({ id: 'b', date: '2026-12-02', material: '' })]);
  let now = await read();
  eq('a pick is saved and sent back; none is blank', [now.a.material, now.b.material], ['Calcium', '']);

  await save([ROW({ id: 'a', gallons_ub: '250' }), ROW({ id: 'b', date: '2026-12-02' })]);
  now = await read();
  eq('a tab from before the column keeps the pick, and its own edit', [now.a.material, Number(now.a.gallons_ub)], ['Calcium', 250]);
  const log = async () => (await q(`SELECT changes FROM dust_control_audit_log WHERE company_code = $1 AND row_id = 'a' AND action = 'UPDATE' ORDER BY id`, [CO])).map(r => Object.keys(r.changes));
  eq('  and logs only the edit', await log(), [['gallons_ub']]);

  await save([ROW({ id: 'a', gallons_ub: '250', material: 'Magic Salt' })]);
  eq('a changed pick is logged', [(await stored('a')).material, (await log()).pop()], ['Magic Salt', ['material']]);
  await save([ROW({ id: 'a', gallons_ub: '250', material: '' })]);
  eq('a pick can be cleared', (await stored('a')).material, null);

  // Payroll's row.
  const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status, division, job_id)
    VALUES ($1, $2, 'dmatl_user', 'daily', '2026-12-03', 'approved', 'dust', 'job-1') RETURNING id`, [CO, u.id]);
  const id = `tsd-${e.id}-row`;
  await q(`INSERT INTO dust_control_entries (id, company_code, date, company, vehicle1, v1_rate, gallons_ub) VALUES ($1, $2, '2026-12-03', 'Example Customer', 'Truck', 100, 40)`, [id, CO]);
  eq('payroll\'s row is on the tab, with none picked', (await read())[id]?.material, '');
  await save([ROW({ id, date: '2026-12-03', gallons_ub: '999', material: 'Calcium' })]);
  let r = await stored(id);
  eq('payroll\'s row takes the pick and not the gallons', [r.material, Number(r.gallons_ub)], ['Calcium', 40]);
  await save([ROW({ id, date: '2026-12-03', inv_number: 'INV-1' })]);
  r = await stored(id);
  eq('  and an older tab\'s save leaves it', [r.material, r.inv_number], ['Calcium', 'INV-1']);

  await teardown();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
