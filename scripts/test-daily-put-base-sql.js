#!/usr/bin/env node
'use strict';
/**
 * A Daily Tracking row save that names the boxes it changed (`base`), against
 * a real Postgres (api/daily-rows.js PUT, api/lib/daily-row-ops.js takeBase).
 *
 * A job page sends a whole row on every save, built from what that window
 * last read, so one window's save put back a box another window (or a ticket
 * on the Trucking tab) changed a moment before, and nobody was told. A save
 * that sends `base` ({ box: [the values the page may find stored there] })
 * writes only the boxes it changed, where they still hold one of those
 * values, keeps linked boxes together, and is answered with what is stored.
 * No page sends `base` yet, so every page build in use today (5 to 11) must
 * be answered exactly as before.
 *
 *   two windows, different boxes of one row: both values kept
 *   the same box: the first saved value kept, the second listed in skipped
 *   each of the 18 boxes: written where its base matches, skipped where not
 *   several values accepted for a box; "already there" (stored equals sent)
 *     never skipped and never breaks its linked boxes
 *   "8" and "8.0000", blank and none, dates (also one sent as 12/15/2026), a
 *     machine renamed since, a fifth decimal place rounded as Postgres does
 *   boxes not named keep what is stored, also boxes a row leaves out
 *   linked boxes: a person with their job class and rate, a machine with its
 *     price and hours, the material money, the codes with their quantity,
 *     travel and a haul with the rate; hours and rate corrected apart
 *   below level 3 no money is taken from base (the server prices as today);
 *     the sales level takes no crew boxes from base; the answer's row shown
 *     at the caller's level
 *   base shapes: unknown keys and __proto__ ignored; not an object = a whole
 *     save; 20 values a box; a list of the wrong kind ignored
 *   a payroll row (its four boxes; a box payroll keeps is listed as skipped;
 *     nothing to change leaves its stamp alone), a row not stored yet, a
 *     deleted row, a payroll row deleted between the read and the write
 *   the answer still carries the order (po), the codes kept and noPrice
 *   a write landing between the read and the write: tried again; every try
 *     beaten: 200, every box skipped, the stored row; deleted in between:
 *     the removed answer; units held below level 3: the 400
 *   nothing to change: nothing written, the stamp left alone
 *   Kiewit's operator rate ($75) kept through a save of another box, a change
 *     of the person (level 3 and level 2), hours typed on a machine another
 *     window set, and the machine cleared (kept together with the rate); an
 *     edit of hours or a code from an older copy is not refused because
 *     another window changed the machine; a row stored at the old rate goes
 *     to 75 on a save that changes nothing else
 *   saves with no base (every page today): the same stored row and the same
 *     answer as before, at every level, also with a write landing between;
 *     a fingerprint of them is printed (PARITY) to compare with the code
 *     before this change
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-daily-put-base-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own. Made-up names only.
 *      PARITY_OUT=<file> also writes the no-base fingerprint's cases there.
 *
 * Fails on the code before it: base is ignored there, and the later whole
 * row wins (the first check below already fails).
 */

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'daily-put-base-test-secret';

const ROOT = path.resolve(__dirname, '..');
const CO = 'SFXBASEPUT';
const pool = new Pool({ connectionString: URL, max: 6 });

// A test may run something just before a statement the handler sends
// (beforeQuery: text => Promise), to land another window's write there.
let beforeQuery = null;
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      let text = '', params = values;
      if (typeof strings === 'string') { text = strings; params = values[0] || []; }
      else strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      if (beforeQuery) await beforeQuery(text);
      return (await pool.query(text, params)).rows;
    } };
  }
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
// The build every page is at today (FCT_PAGE_REV, the four job pages).
const PAGE_REV = '11';
const ROWS = require(path.join(ROOT, 'api/daily-rows.js'));
const rowOps = require(path.join(ROOT, 'api/lib/daily-row-ops.js'));
const KIT = ROWS.kit;

let passed = 0, failed = 0;
const failures = [];
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else {
    failed++; failures.push(label);
    console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : ''}`);
  }
}
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const J = v => JSON.stringify(v);
const quiet = async fn => {
  const w = console.warn, e = console.error, l = console.log;
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; console.log = l; }
};

// ── People, jobs, lists (made-up names only) ─────────────────────────────
const U = {};
const LISTS = {
  employees: [
    { name: 'Test Worker One', non_prevailing_rate: 40, prevailing_rate: 55, job_class: 'Laborer' },
    { name: 'Test Worker Two', non_prevailing_rate: 50, prevailing_rate: 65, job_class: 'Operator' },
    { name: 'Test Operator One', non_prevailing_rate: 60, prevailing_rate: 70, job_class: 'Operator' },
    { name: 'Test Operator Two', non_prevailing_rate: 52, prevailing_rate: 62, job_class: 'Operator' },
  ],
  equipment: [
    { name: 'Sample Loader - 0101', unit_cost: 90 }, { name: 'Sample Roller - 0202', unit_cost: 60 },
    { name: 'Sample Pickup - 0303', unit_cost: 20 }, { name: 'Sample Excavator - 0404', unit_cost: 110 },
  ],
};
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sample Company A', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  const all = { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' };
  const people = {
    ADMIN: all,
    L3: { turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3' },
    L2: { turf: 'level2', paving: 'level2', kiewit: 'level2', mansio: 'level2' },
    L1: { turf: 'level1', paving: 'level1', kiewit: 'level1', mansio: 'level1' },
    SALES: { turf: 'sales', paving: 'sales' },
  };
  for (const [name, roles] of Object.entries(people)) {
    const username = ('sfxbase_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, false, $4::jsonb) RETURNING id`,
      [username, CO, name === 'ADMIN' ? 'admin' : 'level1', JSON.stringify(roles)]);
    U[name] = { id: row.id, username, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'level1' },
      process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
  const put = (key, value) => q(
    `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
  await put('fct_lists', LISTS);
  await put('fct_kiewit_lists', LISTS);
  await put('fct_mansio_lists', LISTS);
  await put('fct_project_sj1', { id: 'sj1', 'project-name': 'Sample Field Job A', prevailing_wage: false });
  await put('fct_kiewit_project_kj1', { id: 'kj1', 'project-name': 'Sample Field Job B', prevailing_wage: false });
  await put('fct_mansio_project_mj1', { id: 'mj1', 'project-name': 'Sample Field Job C', prevailing_wage: false });
}
async function teardown() {
  await q(`DELETE FROM po_deliveries WHERE company_code = $1`, [CO]).catch(() => {});
  await q(`DELETE FROM purchase_orders WHERE company_code = $1`, [CO]).catch(() => {});
  await q(`DELETE FROM daily_operator_rate_backup WHERE company_code = $1`, [CO]).catch(() => {});
  await q(`DELETE FROM record_tombstone_rejects WHERE company_code = $1`, [CO]).catch(() => {});
  await q(`DELETE FROM record_tombstones WHERE company_code = $1`, [CO]).catch(() => {});
  await q(`DELETE FROM equipment_aliases WHERE company_code = $1`, [CO]).catch(() => {});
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
const show = r => `${r.statusCode} ${J(r.body)}`;

// ── Rows ─────────────────────────────────────────────────────────────────
const SEED = {
  date: '2026-12-10', field_type: 'Labor', employee: 'Test Worker One', cost_code: 'Site Prep', sub_code: 'Grading',
  job_class: 'Laborer', rate: 40, labor_hours: 8, equipment: 'Sample Loader - 0101', equip_unit_cost: 90, equip_hours: 6,
  material: 'Sample Stone', supplier: 'Sample Supplier A', po_num: null, units_purchased: 10, unit_cost: 5,
  material_cost: 50, quantity: 100,
};
const COLS = Object.keys(SEED);
const JOB_OF = { turf: 'sj1', kiewit: 'kj1', mansio: 'mj1', paving: 'pj1' };
async function seed(id, over = {}, opts = {}) {
  const division = opts.division || 'turf';
  const r = Object.assign({}, SEED, over);
  const vals = COLS.map(k => r[k]);
  await q(`DELETE FROM daily_tracking WHERE row_id = $1`, [id]);
  await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND record_id = $2`, [CO, id]).catch(() => {});
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, timesheet_entry_id, ${COLS.join(', ')}, updated_at)
           VALUES ($1, $2, $3, $4, $5, ${COLS.map((_, i) => '$' + (i + 6)).join(', ')}, NOW() - interval '1 hour')`,
    [id, opts.project || JOB_OF[division], CO, division, opts.ts || null, ...vals]);
}
/** Another window's write, straight to the table (the stamp moves, as every write's does). */
async function other(id, fields) {
  const keys = Object.keys(fields);
  await q(`UPDATE daily_tracking SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')},
             updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 microsecond')
           WHERE company_code = $1 AND row_id = $2`, [CO, id, ...keys.map(k => fields[k])]);
}
async function stored(id) {
  const [r] = await q(`
    SELECT row_id, project_id, to_char(date, 'YYYY-MM-DD') AS date, field_type, employee, cost_code, sub_code, job_class,
           rate::float8 AS rate, labor_hours::float8 AS labor_hours, equipment, equip_unit_cost::float8 AS equip_unit_cost,
           equip_hours::float8 AS equip_hours, material, supplier, po_num, units_purchased::float8 AS units_purchased,
           unit_cost::float8 AS unit_cost, material_cost::float8 AS material_cost, quantity::float8 AS quantity,
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, id]);
  return r || null;
}
/** The row as a job page holds it (the GET's shape), with its job. */
async function copyOf(id) {
  const [r] = await q(`SELECT * FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, id]);
  return Object.assign(KIT.dbRowToFrontend(r), { _projectId: r.project_id, _division: r.division });
}
// As _drOut sends a row below level 3 (tracker.html): no money, costFree.
function belowL3Body(row) {
  const o = Object.assign({}, row);
  ['rate', 'equip_unit_cost', 'equip_total_override', 'total_cost', 'noPrice'].forEach(k => { delete o[k]; });
  if (String(o.po_num == null ? '' : o.po_num).trim() === '') { delete o.unit_cost; delete o.material_cost; }
  o.costFree = true;
  return o;
}
// As the sales level holds a row (no crew boxes) and writes it back.
function salesBody(row) {
  const o = belowL3Body(row);
  ['employee', 'job_class', 'labor_hours', 'equipment', 'equip_hours', 'num_laborers'].forEach(k => { delete o[k]; });
  return o;
}
/**
 * One window's save of its copy with `changes`: the whole row, as every page
 * sends it, and base naming each changed box with the copy's value (or the
 * `base` given). opts: user, shape (a function the row goes through), noJob.
 */
function save(copy, changes, opts = {}) {
  const user = opts.user || U.L3;
  const division = opts.division || copy._division || 'turf';
  let row = Object.assign({}, copy, changes);
  delete row._division;
  if (opts.shape) row = opts.shape(row);
  const base = opts.base !== undefined ? opts.base
    : Object.fromEntries(Object.keys(changes).map(k => [k, [copy[k] === undefined ? '' : copy[k]]]));
  const body = Object.assign({ row }, opts.noJob ? {} : { projectId: copy._projectId }, opts.noBase ? {} : { base }, opts.extra || {});
  return call('PUT', { division, id: String(copy.id) }, body, user);
}
const hasBaseKeys = b => Boolean(b) && ['skipped', 'row', 'version'].some(k => Object.prototype.hasOwnProperty.call(b, k));
const skippedOf = r => (r && r.body && Array.isArray(r.body.skipped) ? r.body.skipped.slice().sort() : null);

// ── The helper itself ────────────────────────────────────────────────────
function testHelper() {
  console.log('\n[the compare helper (api/lib/daily-row-ops.js)]');
  assert('daily-row-ops exports baseOf and decideBase', typeof rowOps.baseOf === 'function' && typeof rowOps.decideBase === 'function');
  if (typeof rowOps.baseOf !== 'function' || typeof rowOps.decideBase !== 'function') return;
  assert('no base, or a base that is not a plain object: none (a whole save)',
    [undefined, null, 'x', 7, [], [['quantity', 1]], true].every(b => rowOps.baseOf(b === undefined ? {} : { base: b }) === null));
  const b1 = rowOps.baseOf(JSON.parse('{"base":{"quantity":"100","__proto__":["x"],"nope":[1],"rate":[{"a":1}],"labor_hours":[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21]}}'));
  assert('only the 18 boxes count; a single value is a list of one; a list holding anything but text, numbers or none is ignored; 20 values at most',
    b1 && b1.boxes instanceof Map && J([...b1.boxes.keys()].sort()) === J(['labor_hours', 'quantity'])
      && J(b1.boxes.get('quantity')) === J(['100']) && b1.boxes.get('labor_hours').length === 20, b1 && J([...b1.boxes]));
  const st = { date: '2026-12-10', labor_hours: '8.0000', supplier: null, quantity: '100.0000', equipment: 'A', equip_unit_cost: '90.0000' };
  const d = rowOps.decideBase({ stored: st, sent: { labor_hours: '9', supplier: 'S', quantity: '100', date: '2026-12-11' },
    base: new Map([['labor_hours', ['8']], ['supplier', ['']], ['quantity', ['1']], ['date', ['2026-12-10']]]),
    allowed: () => true, division: 'turf', keeper: false });
  assert('"8" matches 8.0000, blank matches none, a date matches its day; a box already holding what is sent is taken too',
    d && d.merged.labor_hours === '9' && d.merged.supplier === 'S' && d.merged.date === '2026-12-11' && d.merged.quantity === '100'
      && J(d.named) === J(['date', 'labor_hours', 'supplier', 'quantity']), d);
  const d2 = rowOps.decideBase({ stored: st, sent: { labor_hours: '7' }, base: new Map([['labor_hours', ['8']]]),
    allowed: () => true, division: 'turf', keeper: false });
  assert('boxes the row leaves out keep what is stored (the date its day, text, a machine); money left out is left to the write',
    d2 && d2.merged.labor_hours === '7' && d2.merged.date === '2026-12-10' && d2.merged.supplier === '' && d2.merged.equipment === 'A'
      && !('equip_unit_cost' in d2.merged), d2);
  const d3 = rowOps.decideBase({ stored: Object.assign({ sub_code: 'Grading' }, st), sent: { labor_hours: '9', sub_code: 'Fine' },
    base: new Map([['labor_hours', ['8']], ['sub_code', ['Grading']]]), allowed: () => true, division: 'turf', payroll: true });
  assert('a payroll row: a box payroll keeps is named (so it can be listed) but never taken; its codes are',
    d3 && J(d3.named) === J(['sub_code', 'labor_hours']) && d3.merged.labor_hours === '8.0000' && d3.merged.sub_code === 'Fine', d3);
  const same = (stored, sent) => rowOps.sameAsStored({ unit_cost: stored }, { unit_cost: sent }, 'unit_cost');
  assert('a fifth decimal place rounds half away from zero, as Postgres stores it (0.00015 is 0.0002; -0.00015 is -0.0002)',
    same('0.0002', '0.00015') && same('-0.0002', '-0.00015') && same('1.0001', '1.00005') && same('0.0001', '0.00014999')
      && !same('0.0001', '0.00015') && same('0.3000', 0.1 + 0.2) && same('0', '1e-7'));
  // A Kiewit row with a person and 4 hours, no machine (60); another window
  // gives it the excavator (75). An older copy naming only the hours.
  const kst = { employee: 'Op', job_class: 'Operator', equipment: 'Sample Excavator - 0404', equip_unit_cost: '110.0000', labor_hours: '4.0000',
    rate: '75.0000', cost_code: 'Earthwork', sub_code: 'Dig', field_type: 'Labor' };
  const k = rowOps.decideBase({ stored: kst, sent: Object.assign({}, kst, { equipment: '', equip_unit_cost: '0', rate: '60', labor_hours: '8' }),
    base: new Map([['labor_hours', ['4']]]), allowed: () => true, division: 'kiewit', keeper: false });
  assert('Kiewit: hours named on an older copy without the machine: taken (the copy\'s machine and rate are not written, so the row stays an operator\'s)',
    k && k.merged.labor_hours === '8' && k.merged.equipment === 'Sample Excavator - 0404' && k.merged.rate === '75.0000', k);
}

// ── Two windows ──────────────────────────────────────────────────────────
async function testTwoWindows() {
  console.log('\n[two windows, one row]');
  await seed('b1');
  const a = await copyOf('b1'), b = await copyOf('b1');
  const r1 = await save(a, { quantity: '120' });
  const r2 = await save(b, { labor_hours: '9' });
  let s = await stored('b1');
  assert('two saves to different boxes both stay (quantity 120 from one window, hours 9 from the other)',
    r1.statusCode === 200 && r2.statusCode === 200 && s.quantity === 120 && s.labor_hours === 9, [show(r1), show(r2), s]);
  assert('…each answered with nothing skipped and the row as stored, with its version',
    J(skippedOf(r2)) === '[]' && r2.body.row && r2.body.row.quantity === '120.0000' && r2.body.row.labor_hours === '9.0000'
      && r2.body.version === s.version, show(r2));

  await seed('b2');
  const c = await copyOf('b2'), e = await copyOf('b2');
  await save(c, { labor_hours: '5' });
  const r3 = await save(e, { labor_hours: '6' });
  s = await stored('b2');
  assert('the same box from both: the first saved value (5) stays, the second is skipped (200, never 409)',
    r3.statusCode === 200 && s.labor_hours === 5 && J(skippedOf(r3)) === J(['labor_hours']) && r3.body.row.labor_hours === '5.0000', [show(r3), s]);

  await seed('b3');
  const f = await copyOf('b3');
  await other('b3', { labor_hours: 5 });
  const r4 = await save(f, { labor_hours: '50' }, { base: { labor_hours: ['8', '5'] } });
  assert('several values sent for a box: taken when the stored value is any of them', r4.statusCode === 200 && (await stored('b3')).labor_hours === 50, show(r4));

  await seed('b4');
  const g = await copyOf('b4');
  await other('b4', { material: 'Sample Sand', supplier: 'Sample Supplier B', date: '2026-12-09', field_type: 'Finish' });
  const r5 = await save(g, { quantity: '130' });
  s = await stored('b4');
  assert('a stale copy naming one box: the other boxes keep what is stored (material, supplier, date, field type)',
    r5.statusCode === 200 && s.quantity === 130 && s.material === 'Sample Sand' && s.supplier === 'Sample Supplier B'
      && s.date === '2026-12-09' && s.field_type === 'Finish', s);
}

// ── Each of the 18 boxes ─────────────────────────────────────────────────
async function testEachBox() {
  console.log('\n[each of the 18 boxes: written where its base matches, skipped where not]');
  // A new value for each box, and another window's value for it.
  const CASES = {
    date: ['2026-12-15', '2026-12-09'], field_type: ['Finish', 'Other Type'], employee: ['Test Worker Two', 'Test Operator Two'],
    cost_code: ['Site Work', 'Other Code'], sub_code: ['Fine Grading', 'Other Sub'], job_class: ['Operator', 'Foreman'],
    rate: ['41', 47], labor_hours: ['7', 5], equipment: ['Sample Roller - 0202', 'Sample Pickup - 0303'],
    equip_unit_cost: ['91', 95], equip_hours: ['5', 4], material: ['Sample Sand', 'Sample Gravel'],
    supplier: ['Sample Supplier B', 'Sample Supplier C'], po_num: ['PO-1234', 'PO-5678'], units_purchased: ['11', 13],
    unit_cost: ['6', 7], material_cost: ['52', 57], quantity: ['101', 99],
  };
  const same = (k, got, want) => (typeof got === 'number' ? got === Number(want) : String(got) === String(want));
  const wrote = [], kept = [];
  for (const [k, [mine, theirs]] of Object.entries(CASES)) {
    await seed('e-' + k);
    let a = await copyOf('e-' + k);
    let r = await save(a, { [k]: mine });
    let s = await stored('e-' + k);
    if (!(r.statusCode === 200 && same(k, s[k], mine) && J(skippedOf(r)) === '[]')) wrote.push(`${k}: ${show(r)} ${J(s[k])}`);
    await seed('e-' + k);
    a = await copyOf('e-' + k);
    await other('e-' + k, { [k]: theirs });
    r = await save(a, { [k]: mine });
    s = await stored('e-' + k);
    if (!(r.statusCode === 200 && same(k, s[k], theirs) && J(skippedOf(r)) === J([k]))) kept.push(`${k}: ${show(r)} ${J(s[k])}`);
  }
  assert('each box named alone, its base matching: written, nothing skipped (18 boxes)', wrote.length === 0, wrote.join(' | '));
  assert('each box named alone, changed by another window meanwhile: the other value kept, the box listed in skipped (18 boxes)', kept.length === 0, kept.join(' | '));
}

// ── Already there, and the values compared ───────────────────────────────
async function testCompare() {
  console.log('\n[already there, and how values compare]');
  await seed('c1');
  const a = await copyOf('c1');
  await other('c1', { equipment: 'Sample Roller - 0202', equip_unit_cost: 60 });
  const r1 = await save(a, { equipment: 'Sample Roller - 0202', equip_unit_cost: '60', equip_hours: '7' });
  let s = await stored('c1');
  assert('a machine and its price already stored as sent: not skipped, and its hours still land (the group not broken)',
    r1.statusCode === 200 && J(skippedOf(r1)) === '[]' && s.equipment === 'Sample Roller - 0202' && s.equip_hours === 7, [show(r1), s]);

  await seed('c2');
  const b = await copyOf('c2');
  await other('c2', { units_purchased: 12, material_cost: 60 });
  const r2 = await save(b, { units_purchased: '12', material_cost: '60', quantity: '140' });
  s = await stored('c2');
  assert('the material money already stored as sent: not skipped, nothing else lost',
    r2.statusCode === 200 && J(skippedOf(r2)) === '[]' && s.units_purchased === 12 && s.material_cost === 60 && s.quantity === 140, [show(r2), s]);

  await seed('c3', { supplier: null, po_num: null });
  const c = await copyOf('c3');
  const r3 = await save(c, { labor_hours: '7.5', supplier: 'Sample Supplier C', po_num: 'PO-9001', date: '2026-12-12' },
    { base: { labor_hours: ['8'], supplier: [''], po_num: [null], date: ['2026-12-10'] } });
  s = await stored('c3');
  assert('"8" against 8.0000, blank and none against none, a date against its day: all taken',
    r3.statusCode === 200 && J(skippedOf(r3)) === '[]' && s.labor_hours === 7.5 && s.supplier === 'Sample Supplier C'
      && s.po_num === 'PO-9001' && s.date === '2026-12-12', [show(r3), s]);

  // A machine renamed in the register after the window took its copy.
  await seed('c4', { equipment: 'Sample Loader - 0101' });
  await q(`INSERT INTO equipment_aliases (company_code, division, old_norm, old_name, new_name) VALUES ($1, 'turf', 'old sample loader', 'Old Sample Loader', 'Sample Loader - 0101')`, [CO]);
  const d = Object.assign(await copyOf('c4'), { equipment: 'Old Sample Loader' });
  const r4 = await save(d, { equipment: 'Sample Roller - 0202', equip_unit_cost: '60' });
  s = await stored('c4');
  assert('a machine renamed since the copy was taken: its old name in base still matches (the new machine lands)',
    r4.statusCode === 200 && J(skippedOf(r4)) === '[]' && s.equipment === 'Sample Roller - 0202' && s.equip_unit_cost === 60, [show(r4), s]);
  await seed('c5', { equipment: 'Sample Loader - 0101' });
  const e = Object.assign(await copyOf('c5'), { equipment: 'Old Sample Loader' });
  const r5 = await save(e, { equip_hours: '3' });
  s = await stored('c5');
  assert('…and a window still holding the old name changes that machine\'s hours (the machine not taken as changed)',
    r5.statusCode === 200 && J(skippedOf(r5)) === '[]' && s.equip_hours === 3 && s.equipment === 'Sample Loader - 0101', [show(r5), s]);
  await q(`DELETE FROM equipment_aliases WHERE company_code = $1`, [CO]);

  // A fifth decimal place: compared as Postgres rounds it into the column.
  const fifth = ['0.00015', '-0.00015', '0.00025', '0.00035', '1.00005', '2.00005', '0.00014999', '123456.78905', '0.00005', '1e-5'];
  const pg = await q(`SELECT v, v::numeric(14,4)::text AS kept FROM unnest($1::text[]) AS v`, [fifth]);
  const off = typeof rowOps.sameAsStored !== 'function' ? pg
    : pg.filter(p => !rowOps.sameAsStored({ quantity: p.kept }, { quantity: p.v }, 'quantity'));
  assert('each number with a fifth decimal place compares equal to what Postgres stores for it', pg.length === fifth.length && off.length === 0, off);
  await seed('c6', { unit_cost: 5 });
  const g = await copyOf('c6');
  await other('c6', { unit_cost: 0.0002 });
  const r6 = await save(g, { unit_cost: '0.00015' });
  s = await stored('c6');
  assert('another window stored unit cost 0.0002, this window sends 0.00015 (stored as 0.0002): already there, not skipped',
    r6.statusCode === 200 && s.unit_cost === 0.0002 && J(skippedOf(r6)) === '[]', [show(r6), s]);

  await seed('c7');
  const h = await copyOf('c7');
  const r7 = await save(h, { date: '12/15/2026' }, { base: { date: ['2026-12-10'] } });
  s = await stored('c7');
  assert('a date sent as 12/15/2026: stored as 2026-12-15, and not listed as skipped', r7.statusCode === 200 && s.date === '2026-12-15' && J(skippedOf(r7)) === '[]', [show(r7), s]);
}

// ── Linked boxes ─────────────────────────────────────────────────────────
async function testLinked() {
  console.log('\n[linked boxes are kept together]');
  await seed('l1');
  let a = await copyOf('l1');
  await other('l1', { rate: 47 });
  let r = await save(a, { employee: 'Test Worker Two', job_class: 'Operator', rate: '50' });
  let s = await stored('l1');
  assert('a person picked while another window set the rate by hand: neither the pick nor its rate is saved',
    r.statusCode === 200 && s.employee === 'Test Worker One' && s.job_class === 'Laborer' && s.rate === 47
      && J(skippedOf(r)) === J(['employee', 'job_class', 'rate']), [show(r), s]);

  await seed('l2');
  a = await copyOf('l2');
  await other('l2', { rate: 47 });
  r = await save(a, { employee: 'Test Worker Two', job_class: 'Operator' });
  s = await stored('l2');
  assert('…also when the pick\'s own rate is the same as before (the rate not named): the person is not left at someone else\'s rate',
    r.statusCode === 200 && s.employee === 'Test Worker One' && s.rate === 47 && J(skippedOf(r)) === J(['employee', 'job_class']), [show(r), s]);

  await seed('l3');
  a = await copyOf('l3');
  r = await save(a, { employee: 'Test Worker Two', job_class: 'Operator', rate: '50' });
  s = await stored('l3');
  assert('…and with nobody else in between the pick lands whole', r.statusCode === 200 && s.employee === 'Test Worker Two' && s.rate === 50 && s.job_class === 'Operator', s);

  await seed('l4');
  a = await copyOf('l4');
  await other('l4', { sub_code: 'Fine Grading' });
  r = await save(a, { quantity: '150' });
  s = await stored('l4');
  assert('a quantity typed while another window changed the sub code: not saved (it is counted against the code)',
    r.statusCode === 200 && s.quantity === 100 && s.sub_code === 'Fine Grading' && J(skippedOf(r)) === J(['quantity']), [show(r), s]);

  await seed('l5');
  a = await copyOf('l5');
  await other('l5', { unit_cost: 6 });
  r = await save(a, { units_purchased: '20', material_cost: '100' });
  s = await stored('l5');
  assert('units typed while another window changed the unit cost: not saved, the material cost left as stored',
    r.statusCode === 200 && s.units_purchased === 10 && s.unit_cost === 6 && s.material_cost === 50, [show(r), s]);

  await seed('l6');
  a = await copyOf('l6');
  r = await save(a, { units_purchased: '20' });
  s = await stored('l6');
  assert('units alone at level 3: the material cost set to units x unit cost, as the page does (20 x 5 = 100)',
    r.statusCode === 200 && s.units_purchased === 20 && s.material_cost === 100, [show(r), s]);

  await seed('l7');
  a = await copyOf('l7');
  await other('l7', { equipment: 'Sample Roller - 0202', equip_unit_cost: 60 });
  r = await save(a, { equip_hours: '7' });
  s = await stored('l7');
  assert('machine hours typed while another window changed the machine: not saved', r.statusCode === 200 && s.equip_hours === 6 && J(skippedOf(r)) === J(['equip_hours']), [show(r), s]);

  await seed('l8');
  a = await copyOf('l8');
  await other('l8', { employee: 'Test Worker Two', job_class: 'Operator', rate: 50 });
  r = await save(a, { labor_hours: '9' });
  s = await stored('l8');
  assert('labour hours typed while another window changed the person: not saved', r.statusCode === 200 && s.labor_hours === 8 && s.employee === 'Test Worker Two', [show(r), s]);

  await seed('l9');
  a = await copyOf('l9'); const b = await copyOf('l9');
  await save(a, { rate: '45' });
  r = await save(b, { labor_hours: '9' });
  s = await stored('l9');
  assert('a rate corrected in one window and the hours in another: both kept (they are not linked to each other)',
    r.statusCode === 200 && s.rate === 45 && s.labor_hours === 9 && J(skippedOf(r)) === '[]', [show(r), s]);

  console.log('\n[travel and a haul carry the rate with them]');
  await seed('t1');
  a = await copyOf('t1');
  await other('t1', { rate: 47 });
  r = await save(a, { sub_code: 'Travel', rate: '45' });
  s = await stored('t1');
  assert('Travel picked (its flat rate) while another window set the rate by hand: neither saved',
    r.statusCode === 200 && s.sub_code === 'Grading' && s.rate === 47 && J(skippedOf(r)) === J(['rate', 'sub_code']), [show(r), s]);

  await seed('t2');
  a = await copyOf('t2');
  await other('t2', { sub_code: 'Fine Grading' });
  r = await save(a, { rate: '44' });
  s = await stored('t2');
  assert('a rate typed while another window changed the sub code (not to or from Travel): the rate lands',
    r.statusCode === 200 && s.rate === 44 && s.sub_code === 'Fine Grading' && J(skippedOf(r)) === '[]', [show(r), s]);

  await seed('t3');
  a = await copyOf('t3');
  await other('t3', { sub_code: 'Travel', rate: 45 });
  r = await save(a, { rate: '44' });
  s = await stored('t3');
  assert('…but not while another window made the row Travel', r.statusCode === 200 && s.rate === 45 && J(skippedOf(r)) === J(['rate']), [show(r), s]);

  await seed('t4');
  a = await copyOf('t4');
  await other('t4', { rate: 47 });
  r = await save(a, { field_type: 'Haul — On Site', rate: '0' });
  s = await stored('t4');
  assert('a haul picked (rate 0) while another window set the rate by hand: neither saved',
    r.statusCode === 200 && s.field_type === 'Labor' && s.rate === 47, [show(r), s]);
}

// ── Levels ───────────────────────────────────────────────────────────────
async function testLevels() {
  console.log('\n[below level 3 and the sales level]');
  await seed('v1');
  let a = await copyOf('v1');
  let r = await save(a, { rate: '99', quantity: '110' }, { user: U.L2, base: { rate: ['40.0000'], quantity: ['100.0000'] } });
  let s = await stored('v1');
  assert('level 2 naming a rate in base: the stored rate kept (the server prices below level 3), the quantity taken',
    r.statusCode === 200 && s.rate === 40 && s.quantity === 110, [show(r), s]);
  assert('…the rate not counted as named (nothing skipped)', J(skippedOf(r)) === '[]', show(r));
  assert('…its answer\'s row carries no money', r.body && r.body.row && !('rate' in r.body.row) && !('equip_unit_cost' in r.body.row)
    && !('unit_cost' in r.body.row) && !('material_cost' in r.body.row) && 'noPrice' in r.body.row, show(r));

  await seed('v2');
  a = await copyOf('v2');
  r = await save(a, { employee: 'Test Worker Two', job_class: 'Operator' }, { user: U.L2, shape: belowL3Body });
  s = await stored('v2');
  assert('level 2 picking another person: priced from the list as today (Test Worker Two, 50)',
    r.statusCode === 200 && s.employee === 'Test Worker Two' && s.rate === 50, [show(r), s]);

  await seed('v3');
  a = await copyOf('v3');
  await other('v3', { rate: 47 });
  r = await save(a, { labor_hours: '9' }, { user: U.L2, shape: belowL3Body });
  s = await stored('v3');
  assert('level 2 hours: taken, and a rate set meanwhile is kept (money is not compared below level 3)',
    r.statusCode === 200 && s.labor_hours === 9 && s.rate === 47, [show(r), s]);

  await seed('v5');
  a = await copyOf('v5');
  await other('v5', { rate: 47 });
  r = await save(a, { employee: 'Test Worker Two', job_class: 'Operator' }, { user: U.L2 });
  s = await stored('v5');
  assert('level 2 picking a person on a row sent with a rate (as an old tab may): the rate set meanwhile does not stand in the way, the server prices the pick (50)',
    r.statusCode === 200 && s.employee === 'Test Worker Two' && s.rate === 50 && J(skippedOf(r)) === '[]', [show(r), s]);

  await seed('v4');
  a = await copyOf('v4');
  r = await save(a, { employee: 'Test Worker Two', labor_hours: '2', quantity: '115' },
    { user: U.SALES, shape: salesBody, base: { employee: ['Test Worker One'], labor_hours: ['8.0000'], quantity: ['100.0000'] } });
  s = await stored('v4');
  assert('the sales level naming crew boxes in base: the stored person and hours kept, its quantity taken',
    r.statusCode === 200 && s.employee === 'Test Worker One' && s.labor_hours === 8 && s.quantity === 115, [show(r), s]);
  assert('…its answer\'s row carries no crew boxes and no money', r.body && r.body.row && !('employee' in r.body.row)
    && !('labor_hours' in r.body.row) && !('rate' in r.body.row), show(r));
  await seed('v6');
  a = await copyOf('v6');
  r = await save(a, { employee: 'Test Worker Two', labor_hours: '2', quantity: '116' }, { user: U.SALES, shape: belowL3Body });
  s = await stored('v6');
  assert('the sales level sending crew boxes in the row and in base (a crafted save): not taken, the quantity is',
    r.statusCode === 200 && s.employee === 'Test Worker One' && s.labor_hours === 8 && s.quantity === 116 && J(skippedOf(r)) === '[]', [show(r), s]);
}

// ── Shapes of base ───────────────────────────────────────────────────────
async function testShapes() {
  console.log('\n[shapes of base]');
  await seed('h1');
  let a = await copyOf('h1');
  const body = JSON.parse(JSON.stringify({ row: Object.assign({}, a, { quantity: '160' }), projectId: 'sj1' }));
  body.base = JSON.parse('{"quantity":["100.0000"],"__proto__":["x"],"nope":["y"]}');
  let r = await call('PUT', { division: 'turf', id: 'h1' }, body, U.L3);
  let s = await stored('h1');
  assert('unknown keys and __proto__ in base are ignored', r.statusCode === 200 && s.quantity === 160 && J(skippedOf(r)) === '[]', show(r));

  for (const [label, baseVal] of [['"x"', 'x'], ['[]', []], ['null', null]]) {
    await seed('h2');
    a = await copyOf('h2');
    await other('h2', { material: 'Sample Sand' });
    r = await save(a, { quantity: '170' }, { base: baseVal });
    s = await stored('h2');
    assert(`base ${label}: a whole save as today (the stale material goes back, the answer is today's)`,
      r.statusCode === 200 && s.quantity === 170 && s.material === 'Sample Stone' && !hasBaseKeys(r.body), [show(r), s]);
  }

  await seed('h3');
  a = await copyOf('h3');
  const twentyOne = Array.from({ length: 20 }, (_, i) => String(i + 20)).concat(['8']);
  r = await save(a, { labor_hours: '9' }, { base: { labor_hours: twentyOne } });
  s = await stored('h3');
  assert('21 values for a box: the 21st is not read (the stored 8 is only there)', r.statusCode === 200 && s.labor_hours === 8 && J(skippedOf(r)) === J(['labor_hours']), [show(r), s]);

  await seed('h4');
  a = await copyOf('h4');
  r = await save(a, { labor_hours: '9', quantity: '180' }, { base: { labor_hours: [{ v: 8 }], quantity: ['100'] } });
  s = await stored('h4');
  assert('a box whose list holds an object is not named: its stored value stays, the rest lands', r.statusCode === 200 && s.labor_hours === 8 && s.quantity === 180, [show(r), s]);

  await seed('h5');
  r = await call('PUT', { division: 'turf', id: 'h5' }, { row: { id: 'h5', quantity: '120' }, projectId: 'sj1', base: { quantity: ['100'] } }, U.L3);
  s = await stored('h5');
  assert('a row sent with only the box it changed: that box lands, every box it left out keeps what is stored (date, text, numbers, money)',
    r.statusCode === 200 && s.quantity === 120 && s.date === '2026-12-10' && s.field_type === 'Labor' && s.employee === 'Test Worker One'
      && s.cost_code === 'Site Prep' && s.sub_code === 'Grading' && s.material === 'Sample Stone' && s.supplier === 'Sample Supplier A'
      && s.labor_hours === 8 && s.equipment === 'Sample Loader - 0101' && s.equip_hours === 6 && s.units_purchased === 10
      && s.rate === 40 && s.unit_cost === 5 && s.material_cost === 50 && J(skippedOf(r)) === '[]', [show(r), s]);
  await seed('h6');
  r = await call('PUT', { division: 'turf', id: 'h6' }, { row: { id: 'h6', labor_hours: '9' }, projectId: 'sj1', base: { labor_hours: ['8'] } },
    U.L2);
  s = await stored('h6');
  assert('…the same at level 2 (the server prices): the hours land, the rest as stored', r.statusCode === 200 && s.labor_hours === 9
    && s.date === '2026-12-10' && s.cost_code === 'Site Prep' && s.units_purchased === 10 && s.quantity === 100 && s.rate === 40 && s.material_cost === 50, [show(r), s]);
}

// ── A payroll row, a new row, a deleted row ──────────────────────────────
async function testKinds() {
  console.log('\n[a payroll row, a row not stored yet, a deleted row]');
  const [ts] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date)
                        VALUES ($1, $2, $3, 'daily', '2026-12-10') RETURNING id`, [CO, U.L3.id, U.L3.username]);
  const pid = `ts${ts.id}-1-0-1`;
  await seed(pid, {}, { ts: ts.id });
  let a = await copyOf(pid);
  await other(pid, { job_class: 'Foreman' });
  let r = await save(a, { sub_code: 'Fine Grading', job_class: 'Operator', employee: 'Test Worker Two', labor_hours: '2' });
  let s = await stored(pid);
  assert('a payroll row: its codes change where they match, the job class another window set is kept, the crew is not touched',
    r.statusCode === 200 && s.sub_code === 'Fine Grading' && s.job_class === 'Foreman' && s.employee === 'Test Worker One' && s.labor_hours === 8, [show(r), s]);
  assert('…answered partial, with the job class skipped, the person and hours payroll keeps listed too, and the row as stored',
    r.body && r.body.partial === true && J(skippedOf(r)) === J(['employee', 'job_class', 'labor_hours']) && r.body.row && r.body.row.job_class === 'Foreman'
      && r.body.version === s.version, show(r));

  const pidp = `ts${ts.id}-1-0-4`;
  await seed(pidp, {}, { ts: ts.id });
  a = await copyOf(pidp);
  r = await save(a, { employee: 'Test Worker Two', job_class: 'Operator' });
  s = await stored(pidp);
  assert('a payroll row naming the person (payroll keeps them) with the job class that goes with them: neither saved, both listed as skipped',
    r.statusCode === 200 && s.employee === 'Test Worker One' && s.job_class === 'Laborer' && J(skippedOf(r)) === J(['employee', 'job_class']), [show(r), s]);

  const [ts2] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date)
                         VALUES ($1, $2, $3, 'daily', '2026-12-10') RETURNING id`, [CO, U.L3.id, U.L3.username]);
  const pid2 = `ts${ts2.id}-1-0-2`;
  await seed(pid2, {}, { ts: ts2.id });
  a = await copyOf(pid2);
  r = await save(a, { labor_hours: '2', sub_code: 'Fine Grading' });
  s = await stored(pid2);
  assert('a payroll row naming the hours (payroll keeps them) and the sub code: the sub code lands, the hours stay and are listed as skipped',
    r.statusCode === 200 && s.sub_code === 'Fine Grading' && s.labor_hours === 8 && J(skippedOf(r)) === J(['labor_hours']) && r.body.partial === true, [show(r), s]);
  await other(pid2, { job_class: 'Foreman' });
  const before = await stored(pid2);
  r = await save(a, { job_class: 'Operator' });
  s = await stored(pid2);
  assert('a payroll row whose only named box another window changed: nothing written, the stamp left alone',
    r.statusCode === 200 && r.body.partial === true && s.job_class === 'Foreman' && s.version === before.version
      && r.body.version === before.version && J(skippedOf(r)) === J(['job_class']), [show(r), before.version, s.version]);
  const pid3 = `ts${ts2.id}-1-0-3`;
  await seed(pid3, {}, { ts: ts2.id });
  a = await copyOf(pid3);
  let gone = 0;
  beforeQuery = async text => {
    if (gone === 0 && /UPDATE daily_tracking SET\s+cost_code/.test(text) && /timesheet_entry_id IS NOT NULL/.test(text)) {
      gone++;
      await q(`DELETE FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [CO, pid3]);
      await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, deleted_by, via)
               VALUES ($1, 'daily_row', 'turf', $2, 'turf', 'deleted', 'sfxbase_l3', 'daily-delete')`, [CO, pid3]);
    }
  };
  try { r = await save(a, { sub_code: 'Fine Grading' }); } finally { beforeQuery = null; }
  assert('a payroll row deleted between the read and the write: the removed answer (409 removed), not put back',
    gone === 1 && r.statusCode === 409 && r.body && r.body.removed === true && !(await stored(pid3)), show(r));

  const fresh = Object.assign({}, await copyOf(pid), { id: 'n1', timesheet_entry_id: null, _projectId: 'sj1', _division: 'turf' });
  r = await save(fresh, { quantity: '7' }, { base: { quantity: ['999'] } });
  s = await stored('n1');
  assert('a row not stored yet: added whole as today (base not read)', r.statusCode === 200 && s && s.quantity === 7 && s.employee === 'Test Worker One', [show(r), s]);

  await seed('g1');
  a = await copyOf('g1');
  await q(`DELETE FROM daily_tracking WHERE company_code = $1 AND row_id = 'g1'`, [CO]);
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, deleted_by, via)
           VALUES ($1, 'daily_row', 'turf', 'g1', 'turf', 'deleted', 'sfxbase_l3', 'daily-delete')`, [CO]);
  r = await save(a, { quantity: '9' });
  assert('a deleted row: the removed answer, as today (409 removed), and it stays deleted',
    r.statusCode === 409 && r.body && r.body.removed === true && !(await stored('g1')), show(r));
}

// ── A write landing in between ───────────────────────────────────────────
async function testRaces() {
  console.log('\n[a write landing between the read and the write]');
  if (!ROWS.hooks) { assert('the PUT\'s hook between read and write is there', false); return; }
  try {
    await seed('w1');
    let a = await copyOf('w1');
    let ran = 0;
    ROWS.hooks._beforeWrite = async w => { if (w.id === 'w1' && ran++ === 0) await other('w1', { quantity: 190 }); };
    let r = await save(a, { labor_hours: '9' });
    let s = await stored('w1');
    assert('another window\'s quantity lands in between: this save is tried again and both stay',
      r.statusCode === 200 && s.labor_hours === 9 && s.quantity === 190 && ran === 2 && J(skippedOf(r)) === '[]', [show(r), s, ran]);

    await seed('w1b');
    a = await copyOf('w1b');
    ran = 0;
    ROWS.hooks._beforeWrite = async w => { if (w.id === 'w1b' && ran++ === 0) await other('w1b', { quantity: 191 }); };
    r = await save(a, { labor_hours: '9' }, { noJob: true });
    s = await stored('w1b');
    assert('…the same sent with no job (the plain update): tried again, both stay',
      r.statusCode === 200 && s.labor_hours === 9 && s.quantity === 191 && ran === 2, [show(r), s, ran]);

    await seed('w1c');
    a = await copyOf('w1c');
    ran = 0;
    ROWS.hooks._beforeWrite = async w => { if (w.id === 'w1c' && ran++ === 0) await other('w1c', { supplier: 'Sample Supplier Z' }); };
    r = await save(a, { units_purchased: '20' });
    s = await stored('w1c');
    assert('units alone (the material cost worked out) with a supplier change landing in between: tried again from the row as sent, all three stay',
      r.statusCode === 200 && ran === 2 && s.units_purchased === 20 && s.material_cost === 100 && s.supplier === 'Sample Supplier Z'
        && J(skippedOf(r)) === '[]', [show(r), s, ran]);
    ROWS.hooks._beforeWrite = null;

    const [pts] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date)
                           VALUES ($1, $2, $3, 'daily', '2026-12-12') RETURNING id`, [CO, U.L3.id, U.L3.username]);
    const prow = `ts${pts.id}-2-0-1`;
    await seed(prow, {}, { ts: pts.id });
    a = await copyOf(prow);
    let landed = 0;
    beforeQuery = async text => {
      if (landed === 0 && /UPDATE daily_tracking SET\s+cost_code/.test(text) && /timesheet_entry_id IS NOT NULL/.test(text)) {
        landed++;
        await other(prow, { job_class: 'Foreman' });
      }
    };
    try { r = await save(a, { sub_code: 'Fine Grading' }); } finally { beforeQuery = null; }
    s = await stored(prow);
    assert('a payroll row: a job class set between the read and the write stays, the sub code still lands',
      r.statusCode === 200 && landed === 1 && s.sub_code === 'Fine Grading' && s.job_class === 'Foreman' && r.body.partial === true, [show(r), s, landed]);

    await seed('w2');
    a = await copyOf('w2');
    ran = 0;
    ROWS.hooks._beforeWrite = async w => { if (w.id === 'w2' && ran++ === 0) await other('w2', { labor_hours: 3 }); };
    r = await save(a, { labor_hours: '9' });
    s = await stored('w2');
    assert('…the same box landing in between: tried again, then skipped (the other value stays)',
      r.statusCode === 200 && s.labor_hours === 3 && J(skippedOf(r)) === J(['labor_hours']) && r.body.row.labor_hours === '3.0000', [show(r), s]);

    await seed('w3');
    a = await copyOf('w3');
    ran = 0;
    ROWS.hooks._beforeWrite = async w => { if (w.id === 'w3') { ran++; await other('w3', { material: 'Sample Sand ' + ran }); } };
    r = await save(a, { labor_hours: '9', quantity: '111' });
    s = await stored('w3');
    assert('a write landing in between every try: 200 after four tries, every box skipped, the row as stored',
      r.statusCode === 200 && ran === 4 && J(skippedOf(r)) === J(['labor_hours', 'quantity']) && s.labor_hours === 8 && s.quantity === 100
        && r.body.row && r.body.row.material === s.material && r.body.version === s.version, [show(r), s, ran]);

    await seed('w4');
    a = await copyOf('w4');
    ROWS.hooks._beforeWrite = async w => {
      if (w.id !== 'w4') return;
      ROWS.hooks._beforeWrite = null;
      await q(`DELETE FROM daily_tracking WHERE company_code = $1 AND row_id = 'w4'`, [CO]);
      await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, deleted_by, via)
               VALUES ($1, 'daily_row', 'turf', 'w4', 'turf', 'deleted', 'sfxbase_l3', 'daily-delete')`, [CO]);
    };
    r = await save(a, { labor_hours: '9' });
    assert('the row deleted in between: the removed answer (409 removed), not put back', r.statusCode === 409 && r.body.removed === true && !(await stored('w4')), show(r));
    await seed('w5');
    a = await copyOf('w5');
    ROWS.hooks._beforeWrite = async w => {
      if (w.id !== 'w5') return;
      ROWS.hooks._beforeWrite = null;
      await q(`DELETE FROM daily_tracking WHERE company_code = $1 AND row_id = 'w5'`, [CO]);
      await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, deleted_by, via)
               VALUES ($1, 'daily_row', 'turf', 'w5', 'turf', 'deleted', 'sfxbase_l3', 'daily-delete')`, [CO]);
    };
    r = await save(a, { labor_hours: '9' }, { noJob: true });
    assert('…also sent with no job (the plain update): the removed answer', r.statusCode === 409 && r.body.removed === true && !(await stored('w5')), show(r));
    ROWS.hooks._beforeWrite = null;

    await seed('w6');
    a = await copyOf('w6');
    r = await save(a, { units_purchased: '2000000' }, { user: U.L2, shape: belowL3Body });
    s = await stored('w6');
    assert('units of 2,000,000 below level 3: the 400 "too large", nothing written', r.statusCode === 400 && /too large/i.test(J(r.body)) && s.units_purchased === 10, [show(r), s]);
  } finally { ROWS.hooks._beforeWrite = null; }
}

// ── Nothing to change ────────────────────────────────────────────────────
async function testNoop() {
  console.log('\n[nothing to change]');
  await seed('z1');
  const a = await copyOf('z1');
  await other('z1', { labor_hours: 5 });
  const before = await stored('z1');
  const r = await save(a, { labor_hours: '6' });
  const after = await stored('z1');
  assert('every box skipped: nothing written, the stamp left alone, the answer\'s version the stored one',
    r.statusCode === 200 && after.version === before.version && r.body.version === before.version && J(skippedOf(r)) === J(['labor_hours']), [show(r), before.version, after.version]);
  const r2 = await save(a, { labor_hours: '5' });
  const again = await stored('z1');
  assert('a save sent again after it landed (already there): nothing written, nothing skipped', r2.statusCode === 200 && again.version === before.version && J(skippedOf(r2)) === '[]', show(r2));
}

// ── The answer's other keys ──────────────────────────────────────────────
async function testAnswerKeys() {
  console.log('\n[the answer still carries the order, the codes kept and noPrice]');
  // A row an order raised (Sample Supplier A's stone on PO-7101, its line
  // naming the row), the order filed on Sample Field Job A under Site Prep.
  const ORDER = { id: 'sfxbase-po1', po_number: 'PO-7101', project_id: 'sj1', division: 'turf', cost_code: 'Site Prep', sub_code: 'Grading',
    supplier: 'Sample Supplier A', status: 'Open', date: '2026-12-10',
    lines: [{ id: 'sfxbase-l1', po_row_id: 'a1', description: 'Sample Stone', qty: '10', unit_cost: '5', date: '2026-12-10' }] };
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':fct_purchase_orders:turf', J([ORDER])]);
  await seed('a1', { po_num: 'PO-7101', field_type: 'Material' });
  let a = await copyOf('a1');
  let r = await save(a, { units_purchased: '12', material_cost: '60' });
  let s = await stored('a1');
  const orders = r.body && r.body.po && r.body.po.orders;
  assert('a row on an order: the answer carries the order as the save left it (po), with skipped and the row',
    r.statusCode === 200 && s.units_purchased === 12 && Array.isArray(orders) && orders.length === 1 && orders[0].id === 'sfxbase-po1'
      && J(skippedOf(r)) === '[]' && r.body.version === s.version, show(r));

  a = await copyOf('a1');
  r = await save(a, { cost_code: 'Site Work', quantity: '130' },
    { extra: { poJob: { orderId: 'sfxbase-po1', lineId: 'sfxbase-l1', project_id: 'sj1', cost_code: 'Old Code', sub_code: 'Old Sub' } } });
  s = await stored('a1');
  assert('a re-code with a quantity from a page whose copy of the order is behind: the quantity lands, the codes kept (codesKept), the code listed as skipped',
    r.statusCode === 200 && s.quantity === 130 && s.cost_code === 'Site Prep' && r.body.codesKept && r.body.codesKept.cost_code === 'Site Prep'
      && r.body.codesKept.sub_code === 'Grading' && J(skippedOf(r)) === J(['cost_code']) && r.body.version === s.version, [show(r), s]);

  await seed('a2');
  a = await copyOf('a2');
  r = await save(a, { employee: 'Test Worker Two', job_class: 'Operator' }, { user: U.L2, shape: belowL3Body });
  assert('level 2: the answer says whether the row has a price on file (noPrice), with skipped and the row',
    r.statusCode === 200 && r.body.noPrice && r.body.noPrice.a2 && typeof r.body.noPrice.a2.labor === 'boolean'
      && J(skippedOf(r)) === '[]' && r.body.row && !('rate' in r.body.row), show(r));
  await other('a2', { labor_hours: 3 });
  r = await save(a, { labor_hours: '9' }, { user: U.L2, shape: belowL3Body });
  assert('…also when nothing is written (the hours another window changed kept)',
    r.statusCode === 200 && r.body.noPrice && r.body.noPrice.a2 && J(skippedOf(r)) === J(['labor_hours']), show(r));
}

// ── Kiewit's operator rate ───────────────────────────────────────────────
async function testOperator() {
  console.log('\n[Kiewit\'s operator rate through saves that name what changed]');
  const OPR = { employee: 'Test Operator One', job_class: 'Operator', equipment: 'Sample Excavator - 0404', equip_unit_cost: 110,
    labor_hours: 8, rate: 75, cost_code: 'Earthwork', sub_code: 'Dig' };
  await seed('k1', OPR, { division: 'kiewit' });
  let a = await copyOf('k1');
  let r = await save(a, { quantity: '210' });
  let s = await stored('k1');
  assert('a save of another box (quantity): the rate stays 75', r.statusCode === 200 && s.quantity === 210 && s.rate === 75, [show(r), s]);

  await seed('k2', OPR, { division: 'kiewit' });
  a = await copyOf('k2');
  r = await save(a, { employee: 'Test Operator Two' });
  s = await stored('k2');
  assert('the person changed (level 3; the page keeps 75, so the rate is not named): the new person at 75',
    r.statusCode === 200 && s.employee === 'Test Operator Two' && s.rate === 75, [show(r), s]);

  await seed('k3', OPR, { division: 'kiewit' });
  a = await copyOf('k3');
  r = await save(a, { employee: 'Test Operator Two', rate: '52' });
  s = await stored('k3');
  assert('…a body that sends the person\'s own rate (52) with it: still stored at 75', r.statusCode === 200 && s.employee === 'Test Operator Two' && s.rate === 75, [show(r), s]);

  await seed('k4', OPR, { division: 'kiewit' });
  a = await copyOf('k4');
  r = await save(a, { employee: 'Test Operator Two', job_class: 'Operator' }, { user: U.L2, shape: belowL3Body });
  s = await stored('k4');
  assert('the person changed at level 2 (the server prices): 75', r.statusCode === 200 && s.employee === 'Test Operator Two' && s.rate === 75, [show(r), s]);

  await seed('k5', Object.assign({}, OPR, { equipment: null, equip_unit_cost: 0, labor_hours: 0, rate: 60 }), { division: 'kiewit' });
  a = await copyOf('k5');
  await other('k5', { equipment: 'Sample Excavator - 0404', equip_unit_cost: 110 });
  r = await save(a, { labor_hours: '8' });
  s = await stored('k5');
  assert('hours typed on a row another window just gave a machine: the machine stays and the rate is 75',
    r.statusCode === 200 && s.labor_hours === 8 && s.equipment === 'Sample Excavator - 0404' && s.rate === 75, [show(r), s]);

  await seed('k6', OPR, { division: 'kiewit' });
  a = await copyOf('k6');
  r = await save(a, { equipment: '', equip_unit_cost: '0', rate: '60' });
  s = await stored('k6');
  assert('the machine cleared with the person\'s own rate: both land (60, no machine)', r.statusCode === 200 && s.equipment === null && s.rate === 60, [show(r), s]);

  await seed('k7', OPR, { division: 'kiewit' });
  a = await copyOf('k7');
  await other('k7', { equipment: 'Sample Roller - 0202', equip_unit_cost: 60 });
  r = await save(a, { equipment: '', equip_unit_cost: '0', rate: '60' });
  s = await stored('k7');
  assert('…while another window changed the machine: neither the clear nor its rate is saved (the roller at 75)',
    r.statusCode === 200 && s.equipment === 'Sample Roller - 0202' && s.rate === 75 && skippedOf(r) && skippedOf(r).includes('rate'), [show(r), s]);

  await seed('k9', OPR, { division: 'kiewit' });
  a = await copyOf('k9');
  await other('k9', { employee: 'Test Operator Two' });
  r = await save(a, { equipment: '', equip_unit_cost: '0', rate: '60' });
  s = await stored('k9');
  assert('the machine cleared with the first person\'s own rate while another window changed the person: neither saved (no row left at 75 without a machine)',
    r.statusCode === 200 && s.employee === 'Test Operator Two' && s.equipment === 'Sample Excavator - 0404' && s.rate === 75
      && skippedOf(r) && skippedOf(r).includes('equipment') && skippedOf(r).includes('rate'), [show(r), s]);

  // Another window gives a row with a person and 4 hours its machine (the
  // excavator, 75); this window's older copy has no machine and the rate 60.
  const NOMACH = Object.assign({}, OPR, { equipment: null, equip_unit_cost: 0, labor_hours: 4, rate: 60 });
  const EXC = { equipment: 'Sample Excavator - 0404', equip_unit_cost: 110, rate: 75 };
  await seed('ka1', NOMACH, { division: 'kiewit' });
  a = await copyOf('ka1');
  await other('ka1', EXC);
  r = await save(a, { labor_hours: '8' });
  s = await stored('ka1');
  assert('hours typed on an older copy after another window picked the excavator: the hours land, the machine and 75 stay, nothing skipped',
    r.statusCode === 200 && s.labor_hours === 8 && s.equipment === 'Sample Excavator - 0404' && s.rate === 75 && J(skippedOf(r)) === '[]', [show(r), s]);
  await seed('ka2', NOMACH, { division: 'kiewit' });
  a = await copyOf('ka2');
  await other('ka2', EXC);
  r = await save(a, { cost_code: 'Earthwork B' });
  s = await stored('ka2');
  assert('…a cost code changed on that older copy: it lands, 75 stays', r.statusCode === 200 && s.cost_code === 'Earthwork B'
    && s.equipment === 'Sample Excavator - 0404' && s.rate === 75 && J(skippedOf(r)) === '[]', [show(r), s]);
  await seed('ka3', OPR, { division: 'kiewit' });
  a = await copyOf('ka3');
  await other('ka3', { equipment: 'Sample Pickup - 0303', equip_unit_cost: 20, rate: 60 });
  r = await save(a, { labor_hours: '9' });
  s = await stored('ka3');
  assert('hours typed on an older copy after another window swapped the excavator for a pickup: the hours land, the pickup at 60',
    r.statusCode === 200 && s.labor_hours === 9 && s.equipment === 'Sample Pickup - 0303' && s.rate === 60 && J(skippedOf(r)) === '[]', [show(r), s]);
  await seed('ka6', NOMACH, { division: 'mansio' });
  a = await copyOf('ka6');
  await other('ka6', EXC);
  r = await save(a, { labor_hours: '8' }, { division: 'mansio' });
  s = await stored('ka6');
  assert('Kiewit Mansio: hours typed on an older copy after another window picked the excavator: the hours land at 75',
    r.statusCode === 200 && s.labor_hours === 8 && s.equipment === 'Sample Excavator - 0404' && s.rate === 75 && J(skippedOf(r)) === '[]', [show(r), s]);

  await seed('kx1', Object.assign({}, OPR, { rate: 60 }), { division: 'kiewit' });
  a = await copyOf('kx1');
  const was = await stored('kx1');
  r = await save(a, { quantity: '100' }, { base: { quantity: ['100'] } });
  s = await stored('kx1');
  assert('an operator\'s row stored at the old rate (60), a save that changes nothing else: stored at 75, nothing skipped',
    r.statusCode === 200 && s.rate === 75 && s.version !== was.version && r.body.version === s.version && J(skippedOf(r)) === '[]', [show(r), s]);

  await seed('k8', OPR, { division: 'mansio' });
  a = await copyOf('k8');
  r = await save(a, { quantity: '220' }, { division: 'mansio' });
  s = await stored('k8');
  assert('Kiewit Mansio: a save of another box keeps 75', r.statusCode === 200 && s.quantity === 220 && s.rate === 75, [show(r), s]);
}

// ── Saves with no base: as before ────────────────────────────────────────
const parity = [];
async function parityCase(label, id, fn) {
  const r = await fn();
  const s = await stored(id);
  if (s) delete s.version;
  parity.push({ label, status: r.statusCode, body: r.body, stored: s });
  return { r, s };
}
async function testOldBodies() {
  console.log('\n[saves with no base (every page build today): as before]');
  for (const [who, shape] of [['ADMIN', null], ['L3', null], ['L2', belowL3Body], ['L1', belowL3Body], ['SALES', salesBody]]) {
    const id = 'o-' + who.toLowerCase();
    await seed(id);
    const a = await copyOf(id);
    await other(id, { material: 'Sample Sand', sub_code: 'Fine Grading' });
    const { r, s } = await parityCase(`${who} whole save over a stale copy`, id,
      () => save(a, { quantity: '230', labor_hours: '9' }, { user: U[who], shape, noBase: true }));
    assert(`${who}: a whole save with no base lands whole (the stale material and sub code go back, as today)`,
      r.statusCode === 200 && s.quantity === 230 && s.material === 'Sample Stone' && s.sub_code === 'Grading', [show(r), s]);
    assert(`${who}: …answered as today (no skipped, row or version)`, !hasBaseKeys(r.body), show(r));
  }
  try {
    for (const who of ['ADMIN', 'L3', 'L2']) {
      const id = 'p-' + who.toLowerCase();
      await seed(id);
      const a = await copyOf(id);
      ROWS.hooks._beforeWrite = async w => { if (w.id === id) { ROWS.hooks._beforeWrite = null; await other(id, { quantity: 240 }); } };
      const { r, s } = await parityCase(`${who} whole save with a write landing in between`, id,
        () => save(a, { labor_hours: '9' }, { user: U[who], shape: who === 'L2' ? belowL3Body : null, noBase: true }));
      assert(`${who}: a write landing in between a save with no base: the save still wins, as today (quantity back to 100)`,
        r.statusCode === 200 && s.quantity === 100 && s.labor_hours === 9 && !hasBaseKeys(r.body), [show(r), s]);
    }
  } finally { ROWS.hooks._beforeWrite = null; }
  // More shapes, into the fingerprint only.
  await seed('o-nojob');
  await parityCase('L3 no job sent', 'o-nojob', async () => save(await copyOf('o-nojob'), { quantity: '5' }, { noBase: true, noJob: true }));
  await seed('o-kiewit', { employee: 'Test Operator One', equipment: 'Sample Excavator - 0404', labor_hours: 8, rate: 60 }, { division: 'kiewit' });
  await parityCase('L3 Kiewit operator', 'o-kiewit', async () => save(await copyOf('o-kiewit'), { rate: '62' }, { noBase: true }));
  await seed('o-kiewit2', { employee: 'Test Operator One', equipment: 'Sample Excavator - 0404', labor_hours: 8, rate: 75 }, { division: 'kiewit' });
  await parityCase('L2 Kiewit machine cleared', 'o-kiewit2', async () => save(await copyOf('o-kiewit2'), { equipment: '' }, { user: U.L2, shape: belowL3Body, noBase: true }));
  await seed('o-keeper');
  await parityCase('L2 person picked', 'o-keeper', async () => save(await copyOf('o-keeper'), { employee: 'Test Worker Two' }, { user: U.L2, shape: belowL3Body, noBase: true }));
  const [ts] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date)
                        VALUES ($1, $2, $3, 'daily', '2026-12-11') RETURNING id`, [CO, U.L3.id, U.L3.username]);
  await seed('o-payroll', {}, { ts: ts.id });
  parity.push({ note: 'payroll row id is minted per run' });
  const pr = await save(await copyOf('o-payroll'), { sub_code: 'Fine Grading', employee: 'Test Worker Two' }, { noBase: true });
  const ps = await stored('o-payroll'); delete ps.version;
  parity.push({ label: 'L3 payroll row', status: pr.statusCode, body: pr.body, stored: ps });
  assert('a payroll row with no base: its four boxes as sent, answered { ok, partial } as today',
    pr.statusCode === 200 && J(pr.body) === J({ ok: true, partial: true }) && ps.sub_code === 'Fine Grading' && ps.employee === 'Test Worker One', [show(pr), ps]);
  await seed('o-held');
  await parityCase('L2 units too large', 'o-held', async () => save(await copyOf('o-held'), { units_purchased: '2000000' }, { user: U.L2, shape: belowL3Body, noBase: true }));
  await parityCase('L3 new row', 'o-new', async () => save(Object.assign({}, await copyOf('o-held'), { id: 'o-new' }), { quantity: '3' }, { noBase: true }));

  const digest = crypto.createHash('sha1').update(J(parity)).digest('hex').slice(0, 16);
  console.log(`  PARITY ${digest} (${parity.length} cases)`);
  if (process.env.PARITY_OUT) fs.writeFileSync(process.env.PARITY_OUT, J(parity, null, 1) + '\n');
}

(async () => {
  try {
    await setup();
    testHelper();
    await testTwoWindows();
    await testEachBox();
    await testCompare();
    await testLinked();
    await testLevels();
    await testShapes();
    await testKinds();
    await testRaces();
    await testNoop();
    await testAnswerKeys();
    await testOperator();
    await testOldBodies();
  } catch (err) {
    failed++; console.error('  ✗ threw:', err && err.stack);
  } finally {
    try { await teardown(); } catch (e) { console.error('teardown:', e.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) console.log('FAILED: ' + failures.join(' | ').slice(0, 2000));
  process.exit(failed ? 1 : 0);
})();
