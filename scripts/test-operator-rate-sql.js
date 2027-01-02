#!/usr/bin/env node
'use strict';
/**
 * Kiewit's operator rate (api/lib/operator-rate.js), against a real Postgres:
 * in Kiewit Pinetree and Kiewit Mansio an entry where the employee ran a
 * machine other than a pickup is charged at $75 an hour, whatever his own
 * rate, and the entries already stored take it too.
 *
 *   the entries already stored (neon-schema.sql, run as the build runs it):
 *     every Kiewit and Mansio operator entry with labour hours set to 75,
 *     whatever it was (60 up, 80 down); a pickup, no machine, no employee,
 *     travel (sub code, cost code, field type), a haul, no labour hours, and
 *     every other division's entry left alone; each row the SQL picks is the
 *     row the JS rule picks, over a grid; the old rate kept once, the first
 *     time, in daily_operator_rate_backup; updated_at moved, so open tabs
 *     take it; a second run changes nothing; a row an older tab set back to
 *     60 is set to 75 again and its first old rate kept
 *   saves (api/daily-rows.js), whoever sends them:
 *     level 3: a new operator entry sent at 60 stored at 75 (POST), an edit
 *       to 60 or 80 stored at 75 (PUT with the job, and the plain update with
 *       no job), the machine cleared or a pickup picked: the rate sent kept;
 *       a turf entry on a machine: as sent
 *     level 2 (the server prices): a machine picked → 75, the machine
 *       cleared → the list's rate again, a pickup → the list's rate, an
 *       employee not on the list on a machine → 75, no labour hours → 0
 *     travel and a haul on a machine keep 45 and 0
 *     a payroll row's partial save leaves its rate as payroll set it
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-operator-rate-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own (and runs the schema's
 *      backfill, which every deploy runs on every company).
 *
 * Fails on the code before it: no backfill, no backup table, and saves store
 * the rate sent or the employee's own.
 */

const fs     = require('fs');
const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'operator-rate-test-secret';

const ROOT = path.resolve(__dirname, '..');
const CO = 'OPRATE75';
const pool = new Pool({ connectionString: URL, max: 6 });

const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      let text = '', params = values;
      if (typeof strings === 'string') { text = strings; params = values[0] || []; }
      else strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      return (await pool.query(text, params)).rows;
    } };
  }
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const ROWS = require(path.join(ROOT, 'api/daily-rows.js'));
let OP = null;
try { OP = require(path.join(ROOT, 'api/lib/operator-rate.js')); } catch { /* the code before it */ }

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const J = v => JSON.stringify(v);
const quiet = async fn => {
  const w = console.warn, e = console.error;
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; }
};

// The schema's backfill, as scripts/run-schema.js sends it: comment lines
// out, split on semicolons; the statements that name the backup table.
function backfillStatements() {
  const all = fs.readFileSync(path.join(ROOT, 'neon-schema.sql'), 'utf8')
    .split('\n').filter(l => !l.trim().startsWith('--')).join('\n')
    .split(';').map(s => s.trim()).filter(Boolean);
  return all.filter(s => /daily_operator_rate_backup/.test(s));
}
async function runBackfill() {
  const stmts = backfillStatements();
  for (const s of stmts) await q(s);
  return stmts.length;
}

// ── People, jobs, lists ──────────────────────────────────────────────────
const U = {};
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Operator Rate Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  const people = { K_L3: { kiewit: 'level3', turf: 'level3' }, K_L2: { kiewit: 'level2' }, M_L3: { mansio: 'level3' } };
  for (const [name, roles] of Object.entries(people)) {
    const username = ('op75_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', 'level1', false, $3::jsonb) RETURNING id`, [username, CO, JSON.stringify(roles)]);
    U[name] = { id: row.id, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' },
      process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
  const put = (key, value) => q(
    `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
  const lists = { employees: [{ name: 'Kevin', non_prevailing_rate: 60, prevailing_rate: 70, job_class: 'Operator' },
                              { name: 'Aaron', non_prevailing_rate: 80, prevailing_rate: 90, job_class: 'Salary' }],
                  equipment: [{ name: 'Cat 289D Skid - 4471', unit_cost: 55 }, { name: 'Chevrolet 3500 Pickup - 0042', unit_cost: 20 }] };
  await put('fct_kiewit_lists', lists);
  await put('fct_mansio_lists', lists);
  await put('fct_lists', lists);
  await put('fct_kiewit_project_kj', { id: 'kj', 'project-name': 'Hummingbird Rd', prevailing_wage: false });
  await put('fct_mansio_project_mj', { id: 'mj', 'project-name': 'Mansio Job', prevailing_wage: true });
  await put('fct_project_tj', { id: 'tj', 'project-name': 'Turf Job', prevailing_wage: false });
}
async function teardown() {
  await q(`DELETE FROM daily_operator_rate_backup WHERE company_code = $1`, [CO]).catch(() => {});
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM timesheet_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; } };
}
async function call(method, query, body, user) {
  const res = fakeRes();
  try {
    await quiet(() => ROWS({ method, query, body, headers: { 'x-fct-page-rev': PAGE_REV, authorization: 'Bearer ' + user.token } }, res));
  } catch (err) { res.statusCode = 'threw'; res.body = { error: err.message }; }
  return res;
}
const ROW = (id, extra) => Object.assign({ id, date: '2026-12-15', field_type: '', employee: '', cost_code: 'Grading', sub_code: 'Rough',
  job_class: '', rate: '', labor_hours: '', equipment: '', equip_unit_cost: '', equip_hours: '', material: '', supplier: '',
  po_num: '', units_purchased: '', unit_cost: '', material_cost: '', quantity: '' }, extra || {});
const post = (user, projectId, rows, division) => call('POST', { division }, { projectId, rows }, user);
const put  = (user, id, row, projectId, division) => call('PUT', { division, id }, { row: Object.assign({}, row, { id }), projectId }, user);
const rateOf = async id => {
  const [r] = await q(`SELECT rate::float8 AS rate FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, String(id)]);
  return r ? r.rate : null;
};
const show = r => `${r.statusCode} ${J(r.body)}`;

// ── The entries already stored ───────────────────────────────────────────
async function testBackfill() {
  console.log('\n[the entries already stored: neon-schema.sql\'s backfill, as the build runs it]');
  const n = backfillStatements().length;
  assert('the schema has the backfill (a backup table, the update, and the step back for an entry no longer an operator\'s)', n === 3, n);
  if (n !== 3) return;

  // Named rows, as the screenshot's job holds them.
  const named = [
    ['k-kevin-skid',   'kiewit', { employee: 'Kevin Cippoli', equipment: 'Cat 289D Skid - 4471',        labor_hours: 8,  rate: 60 }, 75],
    ['k-aaron-305',    'kiewit', { employee: 'Aaron Todd',    equipment: 'Cat 305-07CR',                labor_hours: 6,  rate: 80 }, 75],
    ['k-aaron-75',     'kiewit', { employee: 'Aaron Todd',    equipment: 'Cat 305-07CR',                labor_hours: 2,  rate: 75 }, 75],
    ['k-pickup',       'kiewit', { employee: 'Aaron Todd',    equipment: 'Chevrolet 3500 Pickup - 0042', labor_hours: 2,  rate: 80 }, 80],
    ['k-pick-up',      'kiewit', { employee: 'Aaron Todd',    equipment: 'Ford pick-up',                labor_hours: 2,  rate: 80 }, 80],
    ['k-no-machine',   'kiewit', { employee: 'Canyon Rank',   equipment: '',                            labor_hours: 8,  rate: 60 }, 60],
    ['k-no-employee',  'kiewit', { employee: '',              equipment: 'Cat 433e Roller',             labor_hours: 8,  rate: 60 }, 60],
    ['k-no-hours',     'kiewit', { employee: 'Kevin Cippoli', equipment: 'Cat 433e Roller',             labor_hours: 0,  rate: 0, equip_hours: 4 }, 0],
    ['k-travel-sub',   'kiewit', { employee: 'Kevin Cippoli', equipment: 'Cat 433e Roller', sub_code: 'Travel', labor_hours: 1, rate: 45 }, 45],
    ['k-travel-cc',    'kiewit', { employee: 'Kevin Cippoli', equipment: 'Cat 433e Roller', cost_code: '01-900 Travel', labor_hours: 1, rate: 45 }, 45],
    ['k-travel-ft',    'kiewit', { employee: 'Kevin Cippoli', equipment: 'Cat 433e Roller', field_type: 'Travel', labor_hours: 1, rate: 45 }, 45],
    ['k-haul',         'kiewit', { employee: 'Kevin Cippoli', equipment: 'Tri-Axle 12',     field_type: 'Haul — On Site', labor_hours: 8, rate: 0 }, 0],
    ['m-kevin-skid',   'mansio', { employee: 'Kevin Cippoli', equipment: 'Cat 289D Skid - 4471',        labor_hours: 8,  rate: 70 }, 75],
    ['t-kevin-skid',   'turf',   { employee: 'Kevin Cippoli', equipment: 'Cat 289D Skid - 4471',        labor_hours: 8,  rate: 60 }, 60],
    ['p-kevin-skid',   'paving', { employee: 'Kevin Cippoli', equipment: 'Cat 289D Skid - 4471',        labor_hours: 8,  rate: 60 }, 60],
  ];
  const ins = (id, division, r) => q(
    `INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, equipment, labor_hours, equip_hours,
                                 rate, sub_code, cost_code, field_type, updated_at)
     VALUES ($1, 'j', $2, $3, '2026-12-01', $4, $5, $6, $7, $8, $9, $10, $11, NOW() - interval '1 day')`,
    [id, CO, division, r.employee, r.equipment, r.labor_hours, r.equip_hours || 0, r.rate, r.sub_code || 'Rough', r.cost_code || 'Grading', r.field_type || null]);
  for (const [id, division, r] of named) await ins(id, division, r);

  // A grid: each row's fate by the JS rule.
  const grid = [];
  const EMP = ['', '  ', 'Kevin'], EQ = ['', ' ', 'Cat 289D Skid', 'F-250 Pickup', 'PICK UPS', 'pick-up', 'Picker 9', 'Pickaxe Rack', 'Pickup_2', 'F250Pickup', 'Pickup-2'];
  const SUB = ['Rough', 'travel', 'Travel Time', 'Travelling', 'Night-Travel'], CC = ['Grading', 'TRAVEL'], FT = [null, '', 'Labor', ' travel ', 'Haul — On Site', 'Haul – x', 'Hauling'];
  const HRS = [0, 8], DIV = ['kiewit', 'mansio', 'turf'];
  let k = 0;
  for (const employee of EMP) for (const equipment of EQ) for (const sub_code of SUB) for (const cost_code of CC)
  for (const field_type of FT) for (const labor_hours of HRS) for (const division of DIV) {
    const id = `g${k++}`;
    grid.push({ id, division, row: { employee, equipment, sub_code, cost_code, field_type, labor_hours, rate: 60 } });
  }
  for (let i = 0; i < grid.length; i += 400) {
    const part = grid.slice(i, i + 400), params = [], vals = [];
    part.forEach(g => {
      const o = params.length;
      vals.push(`($${o + 1}, 'j', $${o + 2}, $${o + 3}, '2026-12-02', $${o + 4}, $${o + 5}, $${o + 6}, 60, $${o + 7}, $${o + 8}, $${o + 9}, NOW() - interval '1 day')`);
      params.push(g.id, CO, g.division, g.row.employee, g.row.equipment, g.row.labor_hours, g.row.sub_code, g.row.cost_code, g.row.field_type);
    });
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, equipment, labor_hours, rate,
                                         sub_code, cost_code, field_type, updated_at) VALUES ${vals.join(',')}`, params);
  }

  await runBackfill();
  const after = new Map((await q(`SELECT row_id, rate::float8 AS rate, updated_at > NOW() - interval '1 hour' AS moved
                                  FROM daily_tracking WHERE company_code = $1`, [CO])).map(r => [r.row_id, r]));
  for (const [id, division, r, want] of named) {
    const got = after.get(id);
    assert(`${id} (${division}, ${r.employee || 'no employee'}, ${r.equipment || 'no machine'}, $${r.rate}): $${want}`,
      got && got.rate === want, got && got.rate);
  }
  const backup = new Map((await q(`SELECT row_id, old_rate::float8 AS old_rate, division FROM daily_operator_rate_backup WHERE company_code = $1`, [CO]))
    .map(r => [r.row_id, r]));
  assert('the old rates kept: Kevin\'s 60, Aaron\'s 80, Mansio\'s 70',
    backup.get('k-kevin-skid')?.old_rate === 60 && backup.get('k-aaron-305')?.old_rate === 80 && backup.get('m-kevin-skid')?.old_rate === 70,
    J([...backup.entries()].filter(([id]) => !id.startsWith('g'))));
  assert('nothing kept for a row already at 75 or one left alone',
    !backup.has('k-aaron-75') && !backup.has('k-pickup') && !backup.has('t-kevin-skid') && !backup.has('k-travel-ft'),
    J([...backup.keys()].filter(id => !id.startsWith('g'))));
  assert('updated_at moved on the rows set (open tabs take them), not on the rest',
    after.get('k-kevin-skid').moved && after.get('m-kevin-skid').moved && !after.get('k-aaron-75').moved
      && !after.get('k-pickup').moved && !after.get('t-kevin-skid').moved, J(['k-kevin-skid', 'k-aaron-75', 'k-pickup'].map(id => after.get(id))));

  if (OP) {
    const bad = []; let set = 0;
    for (const g of grid) {
      const want = OP.rateFor(g.row, g.division) ?? 60;
      const got = after.get(g.id);
      if (want === 75) set++;
      if (!got || got.rate !== want || (want === 75) !== backup.has(g.id)) bad.push(J({ g, got: got && got.rate, kept: backup.has(g.id) }));
    }
    assert(`the grid: the SQL sets the rows the JS rule sets, and only those (${set} of ${grid.length})`, bad.length === 0 && set > 0, bad.slice(0, 3).join(' | '));
  } else {
    assert('the rule module exists (api/lib/operator-rate.js)', false, 'not found');
  }

  console.log('\n[a second run, and a row an older tab set back]');
  const before = await q(`SELECT row_id, updated_at FROM daily_tracking WHERE company_code = $1 ORDER BY row_id`, [CO]);
  await runBackfill();
  const again = await q(`SELECT row_id, updated_at FROM daily_tracking WHERE company_code = $1 ORDER BY row_id`, [CO]);
  assert('a second run changes nothing (no updated_at moves)', J(before) === J(again));
  await q(`UPDATE daily_tracking SET rate = 62 WHERE company_code = $1 AND row_id = 'k-kevin-skid'`, [CO]);
  await runBackfill();
  assert('a row set back to 62 is at 75 again', (await rateOf('k-kevin-skid')) === 75, await rateOf('k-kevin-skid'));
  const [kept] = await q(`SELECT old_rate::float8 AS old_rate FROM daily_operator_rate_backup WHERE company_code = $1 AND row_id = 'k-kevin-skid'`, [CO]);
  assert('…its first old rate (60) still the one kept', kept && kept.old_rate === 60, J(kept));

  console.log('\n[putting them back, as the schema\'s note says]');
  await q(`UPDATE daily_tracking d SET rate = b.old_rate, updated_at = NOW()
             FROM daily_operator_rate_backup b WHERE d.row_id = b.row_id AND b.company_code = $1`, [CO]);
  assert('the note\'s statement puts Kevin back at 60 and Aaron at 80',
    (await rateOf('k-kevin-skid')) === 60 && (await rateOf('k-aaron-305')) === 80, `${await rateOf('k-kevin-skid')} ${await rateOf('k-aaron-305')}`);
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM daily_operator_rate_backup WHERE company_code = $1`, [CO]);
}

// ── Saves ────────────────────────────────────────────────────────────────
async function testSaves() {
  console.log('\n[level 3 saves: the rate is 75 on an operator entry, whatever is sent]');
  let r = await post(U.K_L3, 'kj', [ROW('s1', { employee: 'Kevin', labor_hours: '8', rate: '60', equipment: 'Cat 289D Skid - 4471' })], 'kiewit');
  assert('a new Kiewit entry, Kevin on the skid sent at 60: stored at 75', r.statusCode === 200 && (await rateOf('s1')) === 75, show(r) + ' ' + await rateOf('s1'));
  r = await post(U.K_L3, 'kj', [ROW('s2', { employee: 'Aaron', labor_hours: '8', rate: '80', equipment: 'Cat 305-07CR' }),
                                 ROW('s3', { employee: 'Aaron', labor_hours: '2', rate: '80', equipment: 'Chevrolet 3500 Pickup - 0042' }),
                                 ROW('s4', { employee: 'Aaron', labor_hours: '1', rate: '45', equipment: 'Cat 305-07CR', sub_code: 'travel' }),
                                 ROW('s5', { employee: 'Kevin', labor_hours: '8', rate: '0',  equipment: 'Tri-Axle 12', field_type: 'Haul — On Site' })], 'kiewit');
  assert('Aaron at 80 on the 305: 75; in the pickup: 80; travel: 45; a haul: 0',
    r.statusCode === 200 && (await rateOf('s2')) === 75 && (await rateOf('s3')) === 80 && (await rateOf('s4')) === 45 && (await rateOf('s5')) === 0,
    show(r) + ' ' + J([await rateOf('s2'), await rateOf('s3'), await rateOf('s4'), await rateOf('s5')]));
  r = await put(U.K_L3, 's1', ROW('s1', { employee: 'Kevin', labor_hours: '8', rate: '62', equipment: 'Cat 289D Skid - 4471' }), 'kj', 'kiewit');
  assert('an edit to 62 (the job sent): 75', r.statusCode === 200 && (await rateOf('s1')) === 75, show(r) + ' ' + await rateOf('s1'));
  r = await call('PUT', { division: 'kiewit', id: 's1' }, { row: ROW('s1', { employee: 'Kevin', labor_hours: '8', rate: '90', equipment: 'Cat 289D Skid - 4471' }) }, U.K_L3);
  assert('an edit to 90 with no job sent (the plain update): 75', r.statusCode === 200 && (await rateOf('s1')) === 75, show(r) + ' ' + await rateOf('s1'));
  r = await put(U.K_L3, 's1', ROW('s1', { employee: 'Kevin', labor_hours: '8', rate: '60', equipment: '' }), 'kj', 'kiewit');
  assert('the machine cleared, 60 sent: 60 (his own again, as the page fills it)', r.statusCode === 200 && (await rateOf('s1')) === 60, show(r) + ' ' + await rateOf('s1'));
  r = await post(U.M_L3, 'mj', [ROW('s6', { employee: 'Kevin', labor_hours: '8', rate: '70', equipment: 'Cat 289D Skid - 4471' })], 'mansio');
  assert('Mansio: the same, sent at its prevailing 70: 75', r.statusCode === 200 && (await rateOf('s6')) === 75, show(r) + ' ' + await rateOf('s6'));
  r = await post(U.K_L3, 'tj', [ROW('s7', { employee: 'Kevin', labor_hours: '8', rate: '60', equipment: 'Cat 289D Skid - 4471' })], 'turf');
  assert('turf: Kevin on the skid at 60: as sent, 60', r.statusCode === 200 && (await rateOf('s7')) === 60, show(r) + ' ' + await rateOf('s7'));
  r = await put(U.K_L3, 's7', ROW('s7', { employee: 'Kevin', labor_hours: '8', rate: '61', equipment: 'Cat 289D Skid - 4471' }), 'tj', 'turf');
  assert('…and an edit to 61 there: 61', r.statusCode === 200 && (await rateOf('s7')) === 61, show(r) + ' ' + await rateOf('s7'));

  console.log('\n[level 2 saves: the server prices them]');
  r = await post(U.K_L2, 'kj', [ROW('l1', { employee: 'Kevin', labor_hours: '8' })], 'kiewit');
  assert('Kevin, no machine: his 60', r.statusCode === 200 && (await rateOf('l1')) === 60, show(r) + ' ' + await rateOf('l1'));
  r = await put(U.K_L2, 'l1', ROW('l1', { employee: 'Kevin', labor_hours: '8', equipment: 'Cat 289D Skid - 4471' }), 'kj', 'kiewit');
  assert('the skid picked: 75', r.statusCode === 200 && (await rateOf('l1')) === 75, show(r) + ' ' + await rateOf('l1'));
  r = await put(U.K_L2, 'l1', ROW('l1', { employee: 'Kevin', labor_hours: '8', equipment: '' }), 'kj', 'kiewit');
  assert('the machine cleared: his 60 again', r.statusCode === 200 && (await rateOf('l1')) === 60, show(r) + ' ' + await rateOf('l1'));
  r = await put(U.K_L2, 'l1', ROW('l1', { employee: 'Kevin', labor_hours: '8', equipment: 'Cat 289D Skid - 4471' }), 'kj', 'kiewit');
  r = await put(U.K_L2, 'l1', ROW('l1', { employee: 'Kevin', labor_hours: '8', equipment: 'Chevrolet 3500 Pickup - 0042' }), 'kj', 'kiewit');
  assert('the skid, then the pickup: his 60', r.statusCode === 200 && (await rateOf('l1')) === 60, show(r) + ' ' + await rateOf('l1'));
  r = await call('PUT', { division: 'kiewit', id: 'l1' }, { row: ROW('l1', { employee: 'Kevin', labor_hours: '8', equipment: 'Cat 433e Roller' }) }, U.K_L2);
  assert('the roller, no job sent (the plain update): 75', r.statusCode === 200 && (await rateOf('l1')) === 75, show(r) + ' ' + await rateOf('l1'));
  r = await call('PUT', { division: 'kiewit', id: 'l1' }, { row: ROW('l1', { employee: 'Kevin', labor_hours: '8', equipment: '' }) }, U.K_L2);
  assert('…the machine cleared there: his 60', r.statusCode === 200 && (await rateOf('l1')) === 60, show(r) + ' ' + await rateOf('l1'));
  r = await post(U.K_L2, 'kj', [ROW('l2', { employee: 'Walk-in', labor_hours: '8', equipment: 'Cat 289D Skid - 4471' }),
                                 ROW('l3', { employee: 'Kevin', labor_hours: '', equipment: 'Cat 289D Skid - 4471', equip_hours: '4' })], 'kiewit');
  assert('someone not on the list on the skid: 75; the machine\'s own row (no labour hours): 0',
    r.statusCode === 200 && (await rateOf('l2')) === 75 && (await rateOf('l3')) === 0, show(r) + ' ' + J([await rateOf('l2'), await rateOf('l3')]));

  console.log('\n[a payroll row]');
  const [ts] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date)
                        VALUES ($1, $2, 'op75_k_l2', 'daily', '2026-12-15') RETURNING id`, [CO, U.K_L2.id]);
  const tsRow = `ts${ts.id}-1-0-1`;
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, equipment, labor_hours, rate, timesheet_entry_id)
           VALUES ($1, 'kj', $2, 'kiewit', '2026-12-15', 'Kevin', 'Cat 289D Skid - 4471', 8, 75, $3)`, [tsRow, CO, ts.id]);
  r = await put(U.K_L3, tsRow, ROW(tsRow, { employee: 'Kevin', labor_hours: '8', rate: '1', equipment: 'Cat 289D Skid - 4471', cost_code: 'Fine Grade' }), 'kj', 'kiewit');
  assert('a payroll row\'s save (its codes): its rate stays as payroll set it, 75', r.statusCode === 200 && (await rateOf(tsRow)) === 75, show(r) + ' ' + await rateOf(tsRow));
}

(async () => {
  try {
    await setup();
    await testBackfill();
    await testSaves();
  } catch (err) {
    failed++; console.error('  ✗ threw:', err && err.stack);
  } finally {
    await teardown().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
