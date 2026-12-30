#!/usr/bin/env node
'use strict';
/**
 * The Scheduler's and the Executive Division's server answers only a login
 * their pages let in (NEW-5), against a real Postgres: the real handlers, real
 * sign-in tokens and the real requireAuth reading each users row.
 *
 * scheduler.html and executive.html let in a platform admin, or a login whose
 * role map names the division (anything but no_access). An older account with
 * no role map holds both through the company's allowed_divisions (or its own
 * users.divisions): hasDivisionAccess let it in on the server, so it read the
 * board, the Executive report and the Scheduler's keys that its page turns it
 * away from. The one rule now is auth.js mapOnlyHeld, asked by:
 *
 *   GET  /api/scheduler/board                  an older account: 403
 *   POST /api/scheduler/trucking, whole save   an older account: 403, nothing
 *                                              written (a one-haul op keeps
 *                                              its own levels, unchanged)
 *   GET  /api/executive/report                 an older account: 403
 *   GET  /api/labor-analytics                  an older account: 403 (only
 *                                              executive.html calls it)
 *   GET  /api/equipment-utilization            division=all: an older account
 *                                              403, a company admin still let
 *                                              in (equipment-rename.html); a
 *                                              division's own view: costs by
 *                                              the login's level there, as
 *                                              the division's pages read it
 *                                              (levelFor), a company admin,
 *                                              or an Executive entry; an
 *                                              older account's level 3 counts,
 *                                              the company's Executive entry
 *                                              does not
 *   GET, PUT, DELETE and _batch on the         an older account: refused,
 *   Scheduler's keys (fct_scheduler*)          nothing written; its Turf keys
 *                                              as before (control)
 *   POST /api/email/send-report, a Scheduler   an older account: 403; Auto
 *   or Executive report; Auto Reports'         Reports offers an older admin
 *   divisions (report-catalog mayUseDivision)  neither (a schedule run as it
 *                                              opens a page that sends it
 *                                              back)
 *   POST /api/ai/scheduler-insights            (guard) an older account: 403
 *   Mathis's help (mathis-help.js needMet)     (guard) the same rule, from the
 *                                              same helper
 *
 * A platform admin and an explicit Scheduler or Executive entry are let in
 * on each; a no_access entry is not.
 *
 * Fails on 70005166: every older account was let in (200), and a PUT of a
 * Scheduler key was written.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-role-map-pages-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own. No model is called.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'role-map-pages-test-secret';
process.env.DATABASE_URL = URL;
delete process.env.ANTHROPIC_API_KEY;   // the insights endpoint answers 503 before any model call

const CO = 'ROLEMAP';
const pool = new Pool({ connectionString: URL, max: 8 });

Module._load = (orig => function (request) {
  if (request === '@neondatabase/serverless') {
    const sqlTag = (strings, ...values) => {
      // sql(text, values), as some readers call it, as well as the tag.
      if (typeof strings === 'string') return pool.query(strings, values[0] || []).then(r => r.rows);
      let text = '';
      strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      return pool.query(text, values).then(r => r.rows);
    };
    sqlTag.query = (text, values) => pool.query(text, values).then(r => r.rows);
    sqlTag.transaction = async list => Promise.all((typeof list === 'function' ? list(sqlTag) : list));
    return { neon: () => sqlTag, Pool };
  }
  return orig.apply(this, arguments);
})(Module._load);

const ROOT = path.resolve(__dirname, '..');
const jwt = require('jsonwebtoken');
const auth = require(path.join(ROOT, 'api/lib/auth.js'));
const H = {
  board:     require(path.join(ROOT, 'api/scheduler/board.js')),
  trucking:  require(path.join(ROOT, 'api/scheduler/trucking.js')),
  report:    require(path.join(ROOT, 'api/executive/report.js')),
  labor:     require(path.join(ROOT, 'api/labor-analytics.js')),
  equipment: require(path.join(ROOT, 'api/equipment-utilization.js')),
  data:      require(path.join(ROOT, 'api/data/[key].js')),
  insights:  require(path.join(ROOT, 'api/ai/scheduler-insights.js')),
  send:      require(path.join(ROOT, 'api/email/send-report.js')),
  schedules: require(path.join(ROOT, 'api/email/report-schedules.js')),
};
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 500) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body).slice(0, 300)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const J = v => JSON.stringify(v);
const quiet = async fn => {
  const w = console.warn, e = console.error, l = console.log;
  console.warn = () => {}; console.error = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; console.log = l; }
};

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(handler, method, query, body, user) {
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': PAGE_REV, authorization: 'Bearer ' + user.token };
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) { res.statusCode = 599; res.body = { threw: err.message }; }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
// The company holds Turf, Paving, the Executive Division and the Scheduler,
// as an older company's allowed_divisions does.
const COMPANY_DIVS = ['turf', 'paving', 'executive', 'scheduler'];
const PEOPLE = {
  OLD_L1:    { role: 'level1', roles: null },                                          // older account: no role map
  OLD_L2:    { role: 'level2', roles: null },
  OLD_L3:    { role: 'level3', roles: null },
  OLD_OWN_T: { role: 'level3', roles: null, divisions: ['turf'] },                   // its own list: Turf alone, no Executive
  M_MIX:     { role: 'level2', roles: { turf: 'level2', paving: 'level3' } },        // a role map: level 2 in Turf, level 3 in Paving
  OLD_OWN:   { role: 'level3', roles: null, divisions: ['turf', 'executive', 'scheduler'] },   // its own users.divisions
  OLD_ADMIN: { role: 'admin',  roles: null },                                          // an older company admin
  PLAT:      { role: 'level1', roles: null, plat: true },
  S_L1:      { role: 'level1', roles: { scheduler: 'level1' } },
  S_L3:      { role: 'level3', roles: { scheduler: 'level3' } },
  E_L1:      { role: 'level1', roles: { executive: 'level1', turf: 'level1' } },
  NO_ACC:    { role: 'level3', roles: { turf: 'level3', scheduler: 'no_access', executive: 'no_access' } },
};
const OLD = ['OLD_L1', 'OLD_L3', 'OLD_OWN', 'OLD_ADMIN'];
const U = {};

async function teardown() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Company A', $2)`, [CO, COMPANY_DIVS]);
  for (const [name, spec] of Object.entries(PEOPLE)) {
    const username = ('rolemap_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles, divisions)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb, $6) RETURNING id`,
      [username, CO, spec.role, Boolean(spec.plat), spec.roles ? J(spec.roles) : null, spec.divisions || null]);
    // A token claims whatever it was signed with; requireAuth re-reads the row.
    U[name] = { id: row.id, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin', isPlatformAdmin: true }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}
const appData = () => q(`SELECT key, value::text AS v FROM app_data WHERE key LIKE $1 ORDER BY key`, [CO + ':%']);
const put = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, J(value)]);
const payloadOf = who => quiet(() => auth.requireAuth({ headers: { authorization: 'Bearer ' + U[who].token }, query: {} }, fakeRes()));

async function testAccessRead() {
  console.log('\n[(setup) what each older account holds, as accessFromRow reads it]');
  for (const who of OLD) {
    const p = await payloadOf(who);
    assert(`(setup) ${who}: no role map, the Scheduler and the Executive Division in its division list (what let it in before)`,
      p && p.divisionRoles == null && p.allowedDivisions.includes('scheduler') && p.allowedDivisions.includes('executive')
      && auth.hasDivisionAccess(p, 'scheduler') && auth.hasDivisionAccess(p, 'executive'), J(p));
  }
}

function testHelper() {
  console.log('\n[auth.js mapOnlyHeld: the one rule]');
  assert('mapOnlyHeld is exported, with the two divisions it holds to the role map', typeof auth.mapOnlyHeld === 'function'
    && J(auth.MAP_ONLY_DIVISIONS) === J(['scheduler', 'executive']), typeof auth.mapOnlyHeld);
  if (typeof auth.mapOnlyHeld !== 'function') return;
  const older = { role: 'level3', divisionRoles: null, allowedDivisions: ['turf', 'scheduler', 'executive'] };
  for (const d of ['scheduler', 'executive']) {
    assert(`${d}: an older account's division list alone: not held`, auth.mapOnlyHeld(older, d) === false);
    assert(`${d}: a platform admin: held`, auth.mapOnlyHeld({ isPlatformAdmin: true, divisionRoles: null, allowedDivisions: [] }, d) === true);
    for (const lvl of ['level1', 'level2', 'level3', 'admin']) {
      assert(`${d}: an entry of ${lvl}: held`, auth.mapOnlyHeld({ divisionRoles: { [d]: lvl }, allowedDivisions: [d] }, d) === true);
    }
    assert(`${d}: no_access: not held`, auth.mapOnlyHeld({ divisionRoles: { [d]: 'no_access' }, allowedDivisions: [] }, d) === false);
    assert(`${d}: a role map without it: not held`, auth.mapOnlyHeld({ divisionRoles: { turf: 'admin' }, allowedDivisions: ['turf'] }, d) === false);
    assert(`${d}: no payload: not held`, auth.mapOnlyHeld(null, d) === false && auth.mapOnlyHeld(undefined, d) === false);
  }
  for (const p of [older, { divisionRoles: { turf: 'level1' }, allowedDivisions: ['turf'] }, { divisionRoles: null, allowedDivisions: [] }, null]) {
    for (const d of ['turf', 'paving', 'trucking']) {
      assert(`${d}, ${J(p)}: the same as hasDivisionAccess`, auth.mapOnlyHeld(p, d) === auth.hasDivisionAccess(p, d));
    }
  }
}

async function testScheduler() {
  console.log('\n[the Scheduler: GET /api/scheduler/board and the whole save of POST /api/scheduler/trucking]');
  for (const who of OLD.concat(['NO_ACC'])) {
    const r = await call(H.board, 'GET', {}, undefined, U[who]);
    assert(`${who}: the board is refused (403), nothing of it sent (regression: before, 200 with the board)`,
      r.statusCode === 403 && r.body && r.body.error === 'Scheduler access required' && !('jobs' in r.body), show(r));
  }
  for (const who of ['PLAT', 'S_L1', 'S_L3']) {
    const r = await call(H.board, 'GET', {}, undefined, U[who]);
    assert(`${who}: the board is sent (200)`, r.statusCode === 200 && r.body && Array.isArray(r.body.jobs), show(r));
  }
  const save = {
    key: 'fct_trucking_schedule', base: {},
    rows: { '2027-04-12': [{ id: 'rm-haul-1', job: 'Sample Field Job A', truck: 'T-1', driver: 'Test Foreman One', material: 'Stone' }] },
  };
  for (const who of OLD.concat(['NO_ACC'])) {
    const before = await appData();
    const r = await call(H.trucking, 'POST', {}, save, U[who]);
    assert(`${who}: a whole save is refused (403) (regression: before, let through)`,
      r.statusCode === 403 && r.body && r.body.error === 'Scheduler access required', show(r));
    assert(`${who}:   and nothing written`, J(await appData()) === J(before), J(await appData()).slice(0, 300));
  }
  for (const who of ['PLAT', 'S_L3']) {
    const r = await call(H.trucking, 'POST', {}, Object.assign({}, save, { rows: {} }), U[who]);
    assert(`${who}: a whole save is let through the check (not 401 or 403)`, r.statusCode !== 401 && r.statusCode !== 403, show(r));
  }
  console.log('\n[(guard) POST /api/ai/scheduler-insights, the same rule]');
  for (const who of OLD.concat(['NO_ACC'])) {
    const r = await call(H.insights, 'POST', {}, { today: '2027-04-12' }, U[who]);
    assert(`(guard) ${who}: refused (403), no model asked`, r.statusCode === 403 && r.body && r.body.error === 'Scheduler access required', show(r));
  }
  for (const who of ['PLAT', 'S_L1']) {
    const r = await call(H.insights, 'POST', {}, { today: '2027-04-12' }, U[who]);
    assert(`(guard) ${who}: let through the check (503 here: no model configured)`, r.statusCode === 503, show(r));
  }
}

async function testExecutive() {
  console.log('\n[the Executive Division: GET /api/executive/report and /api/labor-analytics]');
  for (const who of OLD.concat(['NO_ACC'])) {
    const r = await call(H.report, 'GET', {}, undefined, U[who]);
    assert(`${who}: the Executive report is refused (403) (regression: before, 200)`,
      r.statusCode === 403 && r.body && r.body.error === 'You do not have access to the Executive Division' && !('divisions' in r.body), show(r));
    const l = await call(H.labor, 'GET', {}, undefined, U[who]);
    assert(`${who}: labor analytics refused (403) (regression: before, let through)`,
      l.statusCode === 403 && l.body && l.body.ok === false && l.body.error === 'You do not have access to the Executive Division', show(l));
  }
  for (const who of ['PLAT', 'E_L1']) {
    const r = await call(H.report, 'GET', {}, undefined, U[who]);
    assert(`${who}: the Executive report is sent (200)`, r.statusCode === 200 && r.body && 'divisions' in r.body, show(r));
    const l = await call(H.labor, 'GET', {}, undefined, U[who]);
    assert(`${who}: labor analytics let through the check (not 401 or 403)`, l.statusCode !== 401 && l.statusCode !== 403, show(l));
  }
}

async function testEquipment() {
  console.log('\n[GET /api/equipment-utilization: the company view and the costs in a division\'s view]');
  for (const who of ['OLD_L1', 'OLD_L3', 'OLD_OWN', 'NO_ACC']) {
    const r = await call(H.equipment, 'GET', { division: 'all' }, undefined, U[who]);
    assert(`${who}: the company view is refused (403) (regression: before, let through as Executive)`, r.statusCode === 403
      && r.body && r.body.error === 'You do not have access to the Executive Division', show(r));
  }
  for (const who of ['OLD_ADMIN', 'PLAT', 'E_L1']) {
    const r = await call(H.equipment, 'GET', { division: 'all' }, undefined, U[who]);
    assert(`${who}: the company view is sent (200)${who === 'OLD_ADMIN' ? ' (control: a company admin, as equipment-rename.html)' : ''}, with costs`,
      r.statusCode === 200 && r.body && r.body.ok === true && r.body.costs === true, show(r));
  }
  // A division's own view goes by the login's level there, as the division's
  // pages read it (levelFor): an older account with no role map is its
  // account-wide role, never the company's Executive entry.
  for (const [who, division, costs, why] of [
    ['OLD_L3', 'turf', true, 'an older level 3: its level in Turf, as Turf\'s pages read it: costs (regression: none once the Executive entry stopped counting)'],
    ['OLD_OWN', 'turf', true, 'an older level 3, its own list naming Executive: costs by its level in Turf, not by Executive'],
    ['OLD_OWN_T', 'turf', true, 'an older level 3, its own list Turf alone: costs (regression: before, none, its level never read)'],
    ['OLD_L2', 'turf', false, 'an older level 2: no costs (regression: before, costs through Executive)'],
    ['OLD_L1', 'turf', false, 'an older level 1: no costs (regression: before, costs through Executive)'],
    ['M_MIX', 'turf', false, 'a role map, level 2 in Turf: no costs (control)'],
    ['M_MIX', 'paving', true, 'the same login, level 3 in Paving: costs there (control)'],
    ['OLD_ADMIN', 'turf', true, 'an older company admin: costs, as before (control)'],
    ['E_L1', 'turf', true, 'an Executive entry: costs, as before (control)'],
  ]) {
    const r = await call(H.equipment, 'GET', { division }, undefined, U[who]);
    assert(`${who}, ${division === 'turf' ? 'Turf' : 'Paving'}'s view: 200, ${why}`, r.statusCode === 200 && r.body && r.body.costs === costs, show(r));
  }
}

async function testKeys() {
  console.log('\n[the Scheduler\'s keys in api/data: GET, PUT, DELETE, _batch]');
  await put('fct_scheduler_crews', [{ id: 'c1', name: 'Crew One', lead: 'Test Foreman One' }]);
  await put('fct_scheduler_rows', { note: 'Sample Field Job A, Monday' });
  await put('fct_lists', { employees: [], equipment: [] });
  for (const who of OLD.concat(['NO_ACC'])) {
    for (const key of ['fct_scheduler_crews', 'fct_scheduler_rows', 'fct_scheduler_assignments']) {
      const r = await call(H.data, 'GET', { key }, undefined, U[who]);
      assert(`${who}: GET ${key} refused (403) (regression: before, 200)`, r.statusCode === 403 && !(r.body && 'value' in r.body), show(r));
    }
    const before = await appData();
    const p = await call(H.data, 'PUT', { key: 'fct_scheduler_rows' }, { value: { note: 'overwritten' } }, U[who]);
    assert(`${who}: PUT fct_scheduler_rows refused (403), nothing written (regression: before, written)`, p.statusCode === 403
      && J(await appData()) === J(before), `${show(p)} ${J(await appData()).slice(0, 200)}`);
    const d = await call(H.data, 'DELETE', { key: 'fct_scheduler_rows' }, undefined, U[who]);
    assert(`${who}: DELETE fct_scheduler_rows refused (403), nothing removed`, d.statusCode === 403 && J(await appData()) === J(before), show(d));
    const b = await call(H.data, 'GET', { key: '_batch', keys: 'fct_scheduler_crews,fct_lists' }, undefined, U[who]);
    const vs = (b.body && b.body.values) || {};
    assert(`${who}: _batch: the Scheduler's key left out and named refused, its Turf key sent (control)`, b.statusCode === 200
      && !('fct_scheduler_crews' in vs) && (b.body.refused || []).includes('fct_scheduler_crews') && 'fct_lists' in vs, show(b));
  }
  for (const who of ['PLAT', 'S_L1', 'S_L3']) {
    const r = await call(H.data, 'GET', { key: 'fct_scheduler_rows' }, undefined, U[who]);
    assert(`${who}: GET fct_scheduler_rows: 200, as stored`, r.statusCode === 200 && r.body && r.body.value && r.body.value.note === 'Sample Field Job A, Monday', show(r));
    const b = await call(H.data, 'GET', { key: '_batch', keys: 'fct_scheduler_crews' }, undefined, U[who]);
    assert(`${who}: _batch: the Scheduler's key sent`, b.statusCode === 200 && b.body && b.body.values && 'fct_scheduler_crews' in b.body.values, show(b));
  }
  const p = await call(H.data, 'PUT', { key: 'fct_scheduler_rows' }, { value: { note: 'Sample Field Job A, Tuesday' } }, U.PLAT);
  const after = (await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':fct_scheduler_rows']))[0];
  assert('PLAT: PUT fct_scheduler_rows: 200, written', p.statusCode === 200 && after && after.value.note === 'Sample Field Job A, Tuesday', show(p));
}

async function testReports() {
  console.log('\n[a report sent or scheduled from the Scheduler or the Executive Division (report-catalog mayUseDivision)]');
  // No recipients: a login let through the division check is answered 400
  // for that, never sent anything; one turned away is answered 403 first.
  const send = (who, type) => call(H.send, 'POST', {}, { report_type: type, recipients: [], subject: 'Sample Report', html: '<p>Sample</p>' }, U[who]);
  const refused = r => r.statusCode === 403 && r.body && r.body.error === 'You do not have access to send this report';
  const through = r => r.statusCode === 400 && r.body && r.body.error === 'At least one recipient is required';
  for (const who of OLD.concat(['NO_ACC'])) {
    for (const type of ['executive', 'scheduler_dispatch']) {
      const r = await send(who, type);
      assert(`${who}: email ${type === 'executive' ? 'an' : 'a'} ${type} report: refused (403)${OLD.includes(who) ? ' (regression: before, let through by the company list)' : ''}`, refused(r), show(r));
    }
  }
  for (const [who, type] of [['PLAT', 'executive'], ['PLAT', 'scheduler_dispatch'], ['E_L1', 'executive'], ['S_L1', 'scheduler_dispatch'], ['OLD_L3', 'turf_daily_pm']]) {
    const r = await send(who, type);
    assert(`${who}: email ${type === 'executive' ? 'an' : 'a'} ${type} report: let through the division check (control)`, through(r), show(r));
  }
  // Auto Reports (company admins): the divisions it offers.
  for (const [who, want] of [['OLD_ADMIN', false], ['PLAT', true]]) {
    const r = await call(H.schedules, 'GET', {}, undefined, U[who]);
    const keys = r.body && Array.isArray(r.body.divisions) ? r.body.divisions.map(d => d.key) : null;
    assert(`${who}: Auto Reports offers the Scheduler and the Executive Division: ${want ? 'yes (control)' : 'no (regression: before, offered by the company list)'}; Turf either way`,
      r.statusCode === 200 && keys && keys.includes('turf') && keys.includes('executive') === want && keys.includes('scheduler') === want, `${r.statusCode} ${J(keys)}`);
  }
}

async function testMathisHelp() {
  console.log('\n[(guard) Mathis\'s help: the same rule, from the same helper]');
  const help = require(path.join(ROOT, 'api/lib/mathis-help.js'));
  const { authzFrom } = require(path.join(ROOT, 'api/lib/mathis-context.js'));
  for (const [who, sched, exec] of [['OLD_L1', false, false], ['OLD_L3', false, false], ['OLD_OWN', false, false], ['OLD_ADMIN', false, false],
    ['PLAT', true, true], ['S_L1', true, false], ['E_L1', false, true], ['NO_ACC', false, false]]) {
    const authz = authzFrom(await payloadOf(who));
    const s = help.needMet(authz, 'scheduler', 'view'), e = help.needMet(authz, 'executive', 'view');
    assert(`(guard) ${who}: the Scheduler's help ${sched ? 'given' : 'not given'}, the Executive Division's ${exec ? 'given' : 'not given'}`,
      s === sched && e === exec, J({ s, e }));
  }
}

(async () => {
  try {
    await setup();
    for (const part of [testAccessRead, testHelper, testScheduler, testExecutive, testEquipment, testKeys, testReports, testMathisHelp]) {
      try { await part(); }
      catch (err) { failed++; console.error(`  ✗ ${part.name} threw:`, err && err.stack || err); }
    }
  } catch (err) {
    failed++;
    console.error('  ✗ suite crashed:', err && err.stack || err);
  } finally {
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
