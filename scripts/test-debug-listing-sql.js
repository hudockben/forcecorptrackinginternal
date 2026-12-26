#!/usr/bin/env node
'use strict';
/**
 * GET /api/debug lists only the caller's own company, against a real
 * Postgres: the real api/debug.js, real sign-in tokens and the real
 * requireAuth reading each users row.
 *
 * The endpoint answers any signed-in login with the health checks and a
 * listing of the trucking and dust records (their names, lengths and save
 * times) and the trucking tables' row counts. That listing used to cover
 * every company's records, and the old ones stored with no company on them.
 * Checked here:
 *
 *   - a level 1 login of company A is listed A's records (each named
 *     "<A>:…") and A's counts, nothing of company B's, nor the old records
 *     with no company on them; B's login the same for B;
 *   - a company code holding "_" (a LIKE wildcard) is matched as text, so it
 *     never lists a company whose code differs in that place;
 *   - a platform admin is still listed every company's records, the old ones
 *     too, and the whole tables' counts;
 *   - the health checks are answered as before.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db> node scripts/test-debug-listing-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes companies of its own. Invented names only.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'debug-listing-test-secret';
process.env.DATABASE_URL = URL;

const pool = new Pool({ connectionString: URL, max: 4 });
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      let text = '';
      strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      return (await pool.query(text, values)).rows;
    } };
  }
  return origLoad.apply(this, arguments);
};

const ROOT = path.resolve(__dirname, '..');
const jwt = require('jsonwebtoken');
const debug = require(path.join(ROOT, 'api/debug.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const J = v => JSON.stringify(v);
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);

// Companies of this suite's own; DBG_C and DBGXC differ only where "_" stands.
const COS = ['DBGLISTA', 'DBGLISTB', 'DBG_C', 'DBGXC'];
// An old record with no company on it, named so no other suite owns it.
const OLD_KEY = 'fct_truck_division_lists_dbglist_old';

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(user) {
  const res = fakeRes();
  const w = console.warn, e = console.error;
  console.warn = () => {}; console.error = () => {};
  try { await debug({ method: 'GET', query: {}, headers: { authorization: 'Bearer ' + user.token } }, res); }
  finally { console.warn = w; console.error = e; }
  return res;
}

async function teardown() {
  for (const t of ['truck_division_entries', 'truck_division_units', 'dropdown_lists']) {
    await q(`DELETE FROM ${t} WHERE company_code = ANY($1)`, [COS]);
  }
  await q(`DELETE FROM app_data WHERE key = $1 OR split_part(key, ':', 1) = ANY($2)`, [OLD_KEY, COS]);
  await q(`DELETE FROM users WHERE company_code = ANY($1)`, [COS]);
  await q(`DELETE FROM companies WHERE code = ANY($1)`, [COS]);
}
const U = {};
async function person(name, co, platform) {
  const username = ('dbg_' + name).toLowerCase();
  const [row] = await q(`INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
    VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
    [username, co, platform ? 'admin' : 'level1', !!platform, platform ? null : J({ trucking: 'level1' })]);
  const token = jwt.sign({ userId: row.id, username, companyCode: co, role: 'level1' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  U[name] = { id: row.id, token };
}
async function setup() {
  await teardown();
  for (const co of COS) {
    await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, $2, $3)`, [co, 'Debug Listing ' + co, ['trucking', 'dust']]);
  }
  await person('A1', 'DBGLISTA');
  await person('B1', 'DBGLISTB');
  await person('C1', 'DBG_C');
  await person('PLAT', 'DBGLISTA', true);
  const blob = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())`, [key, J(value)]);
  // Company A: two hauls and its lists; B: three hauls, its lists and dust
  // settings; DBG_C and DBGXC one haul each; and an old record of no company.
  await blob('DBGLISTA:fct_truck_division', [{ id: 'a1' }, { id: 'a2' }]);
  await blob('DBGLISTA:fct_truck_division_lists', { drivers: ['Driver A'] });
  await blob('DBGLISTB:fct_truck_division', [{ id: 'b1' }, { id: 'b2' }, { id: 'b3' }]);
  await blob('DBGLISTB:fct_truck_division_lists', { drivers: ['Driver B'] });
  await blob('DBGLISTB:dust_settings', { margin: 1 });
  await blob('DBG_C:fct_truck_division', [{ id: 'c1' }]);
  await blob('DBGXC:fct_truck_division', [{ id: 'x1' }, { id: 'x2' }, { id: 'x3' }, { id: 'x4' }]);
  await blob(OLD_KEY, { drivers: ['Driver Old'] });
  const hauls = { DBGLISTA: 2, DBGLISTB: 3, DBG_C: 1, DBGXC: 4 };
  for (const [co, n] of Object.entries(hauls)) {
    for (let i = 0; i < n; i++) {
      await q(`INSERT INTO truck_division_entries (id, company_code, driver) VALUES ($1, $2, 'Driver')`, [`dbg-${co}-${i}`, co]);
    }
    await q(`INSERT INTO truck_division_units (company_code, name) VALUES ($1, 'Unit 1')`, [co]);
    for (let i = 0; i < n; i++) {
      await q(`INSERT INTO dropdown_lists (company_code, list_name, value) VALUES ($1, 'truck_drivers', $2)`, [co, `Driver ${i}`]);
    }
    await q(`INSERT INTO dropdown_lists (company_code, list_name, value) VALUES ($1, 'truck_customers', 'Customer 1')`, [co]);
  }
}
const keysOf = r => ((r.body && r.body.appDataKeys) || []).filter(x => x && x.key).map(x => x.key);
const countsOf = r => (((r.body && r.body.appDataKeys) || []).find(x => x && x._normalizedCounts) || {})._normalizedCounts || null;
// Only this suite's records, whatever else the database holds.
const ours = keys => keys.filter(k => k === OLD_KEY || COS.includes(k.split(':')[0]));

async function main() {
  await setup();

  console.log('\nA company\'s login is listed its own company\'s records and counts only');
  {
    const r = await call(U.A1);
    const keys = keysOf(r);
    assert('company A: 200, the health checks as before, account ok',
      r.statusCode === 200 && r.body.checks && r.body.checks.DATABASE_URL === true && r.body.dbCheck === 'ok' && r.body.account === 'ok', J(r.body));
    assert('  its own records, each named "DBGLISTA:…", and nothing else at all',
      J(keys) === J(['DBGLISTA:fct_truck_division', 'DBGLISTA:fct_truck_division_lists']), J(keys));
    const a = (r.body.appDataKeys || []).find(x => x.key === 'DBGLISTA:fct_truck_division') || {};
    assert('  each as before: its length and type', a.arrLen === 2 && a.valType === 'array' && !!a.updatedAt, J(a));
    assert('  none of company B\'s, nor the old record with no company on it',
      !keys.some(k => k.startsWith('DBGLISTB:')) && !keys.includes(OLD_KEY), J(keys));
    assert('  the counts are company A\'s (2 hauls, 1 unit, 2 drivers, 1 customer)',
      J(countsOf(r)) === J({ truck_division_entries: 2, truck_division_units: 1, truck_drivers: 2, truck_customers: 1 }), J(countsOf(r)));
  }
  {
    const r = await call(U.B1);
    const keys = keysOf(r);
    assert('company B: its own three records only, and its counts (3, 1, 3, 1)',
      r.statusCode === 200 && J(keys) === J(['DBGLISTB:dust_settings', 'DBGLISTB:fct_truck_division', 'DBGLISTB:fct_truck_division_lists'])
      && J(countsOf(r)) === J({ truck_division_entries: 3, truck_division_units: 1, truck_drivers: 3, truck_customers: 1 }),
      `${J(keys)} ${J(countsOf(r))}`);
  }
  {
    const r = await call(U.C1);
    const keys = keysOf(r);
    assert('a code holding "_" (DBG_C) is matched as text: its own record, not DBGXC\'s, and its own counts (1, 1, 1, 1)',
      r.statusCode === 200 && J(keys) === J(['DBG_C:fct_truck_division'])
      && J(countsOf(r)) === J({ truck_division_entries: 1, truck_division_units: 1, truck_drivers: 1, truck_customers: 1 }),
      `${J(keys)} ${J(countsOf(r))}`);
  }

  console.log('\nA platform admin is still listed every company\'s');
  {
    const r = await call(U.PLAT);
    const keys = ours(keysOf(r));
    const want = ['DBGLISTA:fct_truck_division', 'DBGLISTA:fct_truck_division_lists', 'DBGLISTB:dust_settings',
      'DBGLISTB:fct_truck_division', 'DBGLISTB:fct_truck_division_lists', 'DBGXC:fct_truck_division', 'DBG_C:fct_truck_division', OLD_KEY];
    assert('every company\'s records, and the old record with no company on it',
      r.statusCode === 200 && want.every(k => keys.includes(k)) && keys.length === want.length, J(keys));
    const [whole] = await q(`SELECT (SELECT COUNT(*) FROM truck_division_entries)::int AS e, (SELECT COUNT(*) FROM truck_division_units)::int AS u,
      (SELECT COUNT(*) FROM dropdown_lists WHERE list_name = 'truck_drivers')::int AS d, (SELECT COUNT(*) FROM dropdown_lists WHERE list_name = 'truck_customers')::int AS c`);
    assert('  and the whole tables\' counts',
      J(countsOf(r)) === J({ truck_division_entries: whole.e, truck_division_units: whole.u, truck_drivers: whole.d, truck_customers: whole.c }),
      `${J(countsOf(r))} ${J(whole)}`);
  }
}

main()
  .catch(err => { failed++; console.error('crashed:', err && err.stack || err); })
  .finally(async () => {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
