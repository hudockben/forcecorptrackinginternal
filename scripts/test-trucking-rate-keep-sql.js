#!/usr/bin/env node
'use strict';
/**
 * Trucking rates kept on the server, against a real Postgres: the real
 * api/trucking.js and api/daily-rows.js, real sign-in tokens, the real
 * requireAuth reading each users row (the rules are api/lib/trucking-keep.js).
 *
 *   sales          the stored rate whatever is sent (999, a blank, no rate at
 *                  all, ?force=1); a new entry or a new truck type takes the
 *                  equipment list's rate where the list has one; never told
 *                  any rate back
 *   level 1 and 2  a typed rate is taken (0 is a rate); a blank keeps the
 *                  stored one; a truck type picked with no new rate is
 *                  priced from the list, for a truck only (a Lowboy or
 *                  Tri-Axle by name, or a type the division's entries carry
 *                  at its list rate — not one an entry merely names); the
 *                  rate the server replaced, sent again by a tab that still
 *                  holds it, is not taken, until the tab sends the stored rate
 *                  or a rate of its own; told the rates that are not what it
 *                  sent
 *   admin, level 3 as sent, answered as before; their own save of a filled
 *                  rate leaves a level 1/2 tab's old copy refused
 *   either way     with no list stored the entries are kept by the table; the
 *                  table mirrors the list stored; a failed read refuses the
 *                  save, ?force=1 too; an unread equipment list fills nothing
 *   linked rows    the Daily Tracking row an entry links takes its rate when
 *                  the rate moves, the link is new, or the save's own rate
 *                  was not taken — row first or entry first, and when two
 *                  saves race (the row ends as the list stored); a payroll
 *                  row is never touched; only a truck's own row (job class
 *                  Trucking, no labour hours) follows its entry: below level
 *                  3 a new link to any other row is not taken, and at any
 *                  level a row that is not a truck's keeps its price
 *   the division   a login with the sales level in turf and no role in paving
 *                  is refused in paving before anything is kept (its level
 *                  there would otherwise read as sales)
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-trucking-rate-keep-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own.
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
process.env.JWT_SECRET = process.env.JWT_SECRET || 'trucking-rate-keep-test-secret';

const CO = 'R15TRKKEEP';
const pool = new Pool({ connectionString: URL, max: 10 });

// The driver the handlers get: each statement as the neon driver sends it.
// `hook` (when set) is told of each statement before it runs and may throw
// (a failed read) or wait (a colleague's save landing in between).
let hook = null;
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      let text = '';
      strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      if (hook) await hook(text, values);
      return (await pool.query(text, values)).rows;
    } };
  }
  return origLoad.apply(this, arguments);
};

const ROOT = path.resolve(__dirname, '..');
const jwt = require('jsonwebtoken');
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const H = {
  trucking: require(path.join(ROOT, 'api/trucking.js')),
  rows:     require(path.join(ROOT, 'api/daily-rows.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
// The same value whatever order its keys come back in (a stored jsonb keeps its own).
const canon = v => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const quiet = async fn => {
  const w = console.warn, e = console.error;
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; }
};

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(handler, method, query, body, user) {
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': PAGE_REV, authorization: 'Bearer ' + user.token };
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
const PEOPLE = {
  T_ADMIN: { turf: 'admin' }, T_L3: { turf: 'level3' }, T_L2: { turf: 'level2' }, T_L1: { turf: 'level1' },
  T_SALES: { turf: 'sales' }, P_L2: { paving: 'level2' }, P_SALES: { paving: 'sales' }, M_L3: { mansio: 'level3' },
  PLAT: null, LEGACY_L2: 'legacy',
};
const U = {};
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Trucking Rate Keep Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio']]);
  for (const [name, roles] of Object.entries(PEOPLE)) {
    const plat = roles === null, legacy = roles === 'legacy';
    const role = plat ? 'admin' : legacy ? 'level2' : 'level1';
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [('r15trk_' + name).toLowerCase(), CO, role, plat, plat || legacy ? null : JSON.stringify(roles)]);
    const token = jwt.sign({ userId: row.id, username: ('r15trk_' + name).toLowerCase(), companyCode: CO, role: 'admin' },
      process.env.JWT_SECRET, { expiresIn: '1h' });
    U[name] = { id: row.id, token };
  }
}
async function teardown() {
  await q(`DELETE FROM record_tombstone_rejects WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM record_tombstones WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM trucking_entries_cleared WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM trucking_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM timesheet_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}

// ── Stored values ────────────────────────────────────────────────────────
const LISTS = {
  equipment: [
    { name: 'Tri-Axle 12', unit_cost: 95 }, { name: 'Lowboy 3', unit_cost: '140.50' },
    { name: 'Dump Truck 7', unit_cost: 88 }, { name: 'Excavator 5', unit_cost: 210 },
    { name: 'Water Truck', unit_cost: 0 }, 'String Machine',
  ],
  employees: [{ name: 'Dale', non_prevailing_rate: 30, prevailing_rate: 45 }],
};
const PAVING_LISTS = { equipment: [{ name: 'Tri-Axle 40', unit_cost: 101 }, { name: 'Tri-Axle 12', unit_cost: 77 }] };
const put = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const read = async key => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const tab = division => read('fct_trucking:' + division);
const entryOf = async (division, id) => ((await tab(division)) || []).find(e => e && e.id === id) || {};
const mirror = async division => Object.fromEntries((await q(
  `SELECT id, rate::float8 AS rate FROM trucking_entries WHERE company_code = $1 AND division = $2`, [CO, division])).map(r => [r.id, r.rate]));
// What the server logged of a ticket a save sent and did not take (record_tombstone_rejects).
const rejected = async (division, id) => q(`SELECT answer, payload FROM record_tombstone_rejects WHERE company_code = $1
  AND kind = 'trucking_ticket' AND scope = $2 AND record_id = $3 ORDER BY id`, [CO, 'fct_trucking:' + division, id]);
const rowRate = async rowId => { const r = await q(`SELECT equip_unit_cost::float8 AS v FROM daily_tracking WHERE row_id = $1`, [rowId]); return r.length ? r[0].v : undefined; };

const E = (id, extra) => Object.assign({ id, tr_number: 'TR-' + id, driver: 'Dale', truck_type: 'Dump Truck 7', project_id: '',
  date: '2026-12-10', material_hauled: 'Stone', loads: '3', rate: '100', hours: '8', status: 'pending', notes: '',
  cost_code: '', sub_code: '' }, extra || {});
// The division's entries as stored before each case: e2 carries Dump Truck 7
// at its list rate, which makes it one of the division's trucks.
const BASE = () => [E('e1'), E('e2', { rate: '88' }), E('e3', { truck_type: 'Excavator 5', rate: '1' })];
const save = (user, list, division = 'turf', query = {}) =>
  call(H.trucking, 'PUT', Object.assign({ division }, query), { truckingEntries: list }, user);
const edit = (list, id, extra) => list.map(e => (e.id === id ? Object.assign({}, e, extra) : e));
async function fresh(list = BASE(), division = 'turf') {
  await put('fct_trucking:' + division, list);
  await q(`DELETE FROM trucking_entries WHERE company_code = $1 AND division = $2`, [CO, division]);
}

// ── Sales ────────────────────────────────────────────────────────────────
async function testSales() {
  console.log('\n[sales: the stored rate, whatever is sent]');
  await fresh();
  let r = await save(U.T_SALES, edit(BASE(), 'e1', { rate: '999', hours: '9' }));
  assert('sales sends 999 with an hours edit: 200', r.statusCode === 200, show(r));
  let e1 = await entryOf('turf', 'e1');
  assert('…the stored rate 100 is kept, the hours are taken', e1.rate === '100' && e1.hours === '9', JSON.stringify(e1));
  assert('…the answer tells sales no rate', r.body && r.body.ok === true && !('rates' in r.body), show(r));
  assert('…the table mirrors the list stored', (await mirror('turf')).e1 === 100, JSON.stringify(await mirror('turf')));

  r = await save(U.T_SALES, edit(BASE(), 'e1', { rate: '' }));
  assert('a blank: 100 kept', r.statusCode === 200 && (await entryOf('turf', 'e1')).rate === '100', JSON.stringify(await entryOf('turf', 'e1')));
  const noRate = BASE().map(e => { const { rate, ...rest } = e; return rest; });
  r = await save(U.T_SALES, noRate);
  const all = await tab('turf');
  assert('entries sent with no rate at all (a tab that was sent none): every stored rate kept',
    r.statusCode === 200 && all.map(e => e.rate).join(',') === '100,88,1', JSON.stringify(all.map(e => e.rate)));

  // Sales add no ticket (the Trucking tab gives them no Add): a whole save holding a new one answers it
  // deleted and logs it 'not-added', with whatever rate was sent; nothing is priced (SFX-6).
  r = await save(U.T_SALES, [...BASE(), E('e9', { truck_type: 'Excavator 5', rate: '999' })]);
  let log = await rejected('turf', 'e9');
  assert('a new entry, Excavator 5, 999 sent: not added (sales add no ticket), answered deleted, logged not-added with no rate (sales\' 999 kept nowhere); the list as it was',
    r.statusCode === 200 && same(r.body.deleted, ['e9']) && !(await entryOf('turf', 'e9')).id
    && (await tab('turf')).map(e => e.id).join(',') === 'e1,e2,e3'
    && log.length === 1 && log[0].answer === 'not-added' && log[0].payload.truck_type === 'Excavator 5' && !('rate' in log[0].payload),
    show(r) + ' ' + JSON.stringify(log));
  r = await save(U.T_SALES, [...BASE(), E('e10', { truck_type: 'Rental Truck', rate: '50' })]);
  log = await rejected('turf', 'e10');
  assert('a new entry of a type not on the list, 50 sent: not added either, logged not-added',
    r.statusCode === 200 && same(r.body.deleted, ['e10']) && !(await entryOf('turf', 'e10')).id
    && log.length === 1 && log[0].answer === 'not-added', show(r) + ' ' + JSON.stringify(log));

  await fresh();
  r = await save(U.T_SALES, edit(BASE(), 'e1', { truck_type: 'Tri-Axle 12', rate: '100' }));
  assert('e1 moved to Tri-Axle 12 (the tab sends the old rate): the list\'s 95', r.statusCode === 200 && (await entryOf('turf', 'e1')).rate === '95', JSON.stringify(await entryOf('turf', 'e1')));
  r = await save(U.T_SALES, edit(BASE(), 'e1', { truck_type: 'Water Truck', rate: '100' }));
  assert('to a type the list prices at 0: the stored rate stays (the page fills nothing then)', (await entryOf('turf', 'e1')).rate === '95', JSON.stringify(await entryOf('turf', 'e1')));
  r = await save(U.T_SALES, edit(BASE(), 'e1', { truck_type: 'String Machine', rate: '100' }));
  assert('to a machine listed by name only: the stored rate stays', (await entryOf('turf', 'e1')).rate === '95', JSON.stringify(await entryOf('turf', 'e1')));
  r = await save(U.T_SALES, edit(BASE(), 'e1', { truck_type: 'String Machine', rate_was: '5' }));
  assert('a rate_was sent is not stored', !('rate_was' in (await entryOf('turf', 'e1'))), JSON.stringify(await entryOf('turf', 'e1')));

  console.log('\n[sales, with ?force=1]');
  await fresh();
  r = await save(U.T_SALES, edit(BASE(), 'e1', { rate: '999' }), 'turf', { force: '1' });
  assert('999 under ?force=1: 100 kept', r.statusCode === 200 && (await entryOf('turf', 'e1')).rate === '100', JSON.stringify(await entryOf('turf', 'e1')));

  console.log('\n[paving sales: paving\'s own list]');
  await put('fct_paving_lists', PAVING_LISTS);
  await fresh([E('p1', { truck_type: 'Tri-Axle 40', rate: '101' })], 'paving');
  r = await save(U.P_SALES, [E('p1', { truck_type: 'Tri-Axle 12', rate: '999' })], 'paving');
  assert('Tri-Axle 12 picked in paving: paving\'s 77, not turf\'s 95', r.statusCode === 200 && (await entryOf('paving', 'p1')).rate === '77', JSON.stringify(await entryOf('paving', 'p1')));

  console.log('\n[a login with the sales level in turf and none in paving]');
  const before = JSON.stringify(await tab('paving'));
  r = await save(U.T_SALES, [E('p1', { truck_type: 'Tri-Axle 12', rate: '999' })], 'paving');
  assert('its paving save is refused (403) before anything is kept', r.statusCode === 403, show(r));
  assert('…paving\'s list as it was', JSON.stringify(await tab('paving')) === before, JSON.stringify(await tab('paving')));
}

// ── Level 1 and 2 ────────────────────────────────────────────────────────
async function testKeeper() {
  console.log('\n[level 1 and 2: a typed rate is taken, a blank keeps the stored one]');
  await fresh();
  let r = await save(U.T_L2, edit(BASE(), 'e1', { rate: '120' }));
  assert('level 2 types 120: taken, nothing told back', r.statusCode === 200 && (await entryOf('turf', 'e1')).rate === '120'
    && JSON.stringify(r.body) === '{"ok":true}', show(r));
  r = await save(U.T_L2, edit(BASE(), 'e1', { rate: '' }));
  assert('a blank: 120 kept, and the answer says so', r.statusCode === 200 && (await entryOf('turf', 'e1')).rate === '120'
    && r.body.rates && r.body.rates.e1 === '120' && Object.keys(r.body.rates).length === 1, show(r));
  r = await save(U.T_L2, edit(BASE(), 'e1', { rate: '0' }));
  assert('0 is a rate: stored', (await entryOf('turf', 'e1')).rate === '0' && !r.body.rates, show(r));
  await fresh();
  r = await save(U.T_L1, edit(BASE(), 'e1', { rate: '   ' }));
  assert('level 1, spaces only: 100 kept', (await entryOf('turf', 'e1')).rate === '100', JSON.stringify(await entryOf('turf', 'e1')));
  r = await save(U.LEGACY_L2, edit(BASE(), 'e1', { rate: '' }));
  assert('a login with no role map (level 2 by its role): a blank keeps 100', (await entryOf('turf', 'e1')).rate === '100', JSON.stringify(await entryOf('turf', 'e1')));
  r = await save(U.T_L2, edit(BASE(), 'e1', { rate: '999' }), 'turf', { force: '1' });
  assert('?force=1 keeps the same way: a blank after it…', (await entryOf('turf', 'e1')).rate === '999');
  r = await save(U.T_L2, edit(BASE(), 'e1', { rate: '' }), 'turf', { force: '1' });
  assert('…keeps 999', (await entryOf('turf', 'e1')).rate === '999', JSON.stringify(await entryOf('turf', 'e1')));

  console.log('\n[level 2 picks a truck type: priced from the list, for a truck]');
  await fresh();
  let list = edit(BASE(), 'e1', { truck_type: 'Tri-Axle 12' });          // the tab sends the old rate, 100
  r = await save(U.T_L2, list);
  let e1 = await entryOf('turf', 'e1');
  assert('Tri-Axle 12 (a truck by name), 100 sent: the list\'s 95, and the answer says so', e1.rate === '95' && r.body.rates && r.body.rates.e1 === '95', show(r) + ' ' + JSON.stringify(e1));
  assert('…the rate it replaced is noted', e1.rate_was === '100', JSON.stringify(e1));
  const mirrored = await mirror('turf'), blobNow = await tab('turf');
  assert('…the table mirrors the list stored, entry by entry', blobNow.every(x => mirrored[x.id] === parseFloat(x.rate)) && Object.keys(mirrored).length === blobNow.length,
    JSON.stringify(mirrored));
  list = edit(list, 'e1', { hours: '10' });                                // the same tab edits hours: 100 again
  r = await save(U.T_L2, list);
  e1 = await entryOf('turf', 'e1');
  assert('the tab edits hours, sending 100 again: 95 stays, hours taken, told 95', e1.rate === '95' && e1.hours === '10' && r.body.rates && r.body.rates.e1 === '95', show(r) + ' ' + JSON.stringify(e1));
  assert('…the old rate still noted', e1.rate_was === '100', JSON.stringify(e1));
  r = await save(U.T_L2, edit(list, 'e1', { rate: '120' }));
  e1 = await entryOf('turf', 'e1');
  assert('then a rate typed: 120 taken, the note dropped', e1.rate === '120' && !('rate_was' in e1) && !r.body.rates, show(r) + ' ' + JSON.stringify(e1));

  await fresh();
  list = edit(BASE(), 'e1', { truck_type: 'Tri-Axle 12' });
  await save(U.T_L2, list);
  r = await save(U.T_L2, edit(list, 'e1', { rate: '95' }));
  e1 = await entryOf('turf', 'e1');
  assert('a tab that sends the filled 95 has caught up: the note dropped', e1.rate === '95' && !('rate_was' in e1), JSON.stringify(e1));
  r = await save(U.T_L2, edit(list, 'e1', { rate: '100' }));
  assert('…and 100 typed after that is taken', (await entryOf('turf', 'e1')).rate === '100', JSON.stringify(await entryOf('turf', 'e1')));

  await fresh();
  list = edit(BASE(), 'e1', { truck_type: 'Tri-Axle 12' });
  await save(U.T_L2, list);
  list = edit(list, 'e1', { truck_type: 'Lowboy 3' });                    // the stale tab picks again, still holding 100
  r = await save(U.T_L2, list);
  e1 = await entryOf('turf', 'e1');
  assert('the stale tab picks Lowboy 3, sending 100: the list\'s 140.50, 100 still noted', e1.rate === '140.50' && e1.rate_was === '100', JSON.stringify(e1));
  r = await save(U.T_L2, edit(list, 'e1', { loads: '4' }));
  assert('…its next edit sends 100: 140.50 stays', (await entryOf('turf', 'e1')).rate === '140.50', JSON.stringify(await entryOf('turf', 'e1')));

  await fresh();
  r = await save(U.T_L2, edit(BASE(), 'e1', { truck_type: 'Lowboy 3', rate: '' }));
  e1 = await entryOf('turf', 'e1');
  assert('a pick sent with a blank rate: the list\'s 140.50, nothing noted (the tab holds no rate)', e1.rate === '140.50' && !('rate_was' in e1) && r.body.rates.e1 === '140.50', JSON.stringify(e1));
  r = await save(U.T_L2, edit(BASE(), 'e1', { truck_type: 'Lowboy 3', rate: '100' }));
  assert('…so 100 typed afterwards is taken', (await entryOf('turf', 'e1')).rate === '100', JSON.stringify(await entryOf('turf', 'e1')));

  await fresh();
  r = await save(U.T_L2, edit(BASE(), 'e1', { truck_type: 'Tri-Axle 12', rate: '130' }));
  assert('a pick with a rate typed in the same save: the typed 130', (await entryOf('turf', 'e1')).rate === '130' && !r.body.rates, show(r));
  r = await save(U.T_L2, [...BASE(), E('e8', { truck_type: 'Tri-Axle 12', rate: '' })]);
  assert('a new entry, Tri-Axle 12, no rate: the list\'s 95', (await entryOf('turf', 'e8')).rate === '95' && r.body.rates.e8 === '95', show(r));
  r = await save(U.T_L2, [...BASE(), E('e8', { truck_type: 'Tri-Axle 12', rate: '' }), E('e11', { truck_type: 'Tri-Axle 12', rate: '91' })]);
  assert('a new entry with a typed 91: taken', (await entryOf('turf', 'e11')).rate === '91', JSON.stringify(await entryOf('turf', 'e11')));

  console.log('\n[level 2: not any machine\'s rate]');
  await fresh();
  r = await save(U.T_L2, edit(BASE(), 'e1', { truck_type: 'Excavator 5' }));
  e1 = await entryOf('turf', 'e1');
  assert('Excavator 5 picked (on the list at 210, not a truck): 100 stays, nothing told', e1.rate === '100' && !r.body.rates && !('rate_was' in e1), show(r) + ' ' + JSON.stringify(e1));
  assert('…though an entry names it (e3, at a rate of its own, 1)', (await entryOf('turf', 'e3')).truck_type === 'Excavator 5');
  r = await save(U.T_L2, edit(BASE(), 'e3', { truck_type: 'Excavator 5', rate: '' }));
  assert('e3 itself sent blank: its 1 kept, not the list\'s 210', (await entryOf('turf', 'e3')).rate === '1', JSON.stringify(await entryOf('turf', 'e3')));
  await fresh(edit(BASE(), 'e1', { truck_type: 'Tri-Axle 12', rate: '95' }));
  r = await save(U.T_L2, edit(BASE(), 'e1', { truck_type: 'Dump Truck 7', rate: '95' }));
  assert('Dump Truck 7 picked (e2 carries it at its list rate, 88): the list\'s 88', (await entryOf('turf', 'e1')).rate === '88', JSON.stringify(await entryOf('turf', 'e1')));
  await fresh([E('e1'), E('e2', { rate: '70' })]);
  r = await save(U.T_L2, [E('e1', { truck_type: 'Tri-Axle 12' }), E('e2', { rate: '70' })]);
  r = await save(U.T_L2, [E('e1', { truck_type: 'Dump Truck 7', rate: '95' }), E('e2', { rate: '70' })]);
  assert('Dump Truck 7 where no entry carries it at 88: no fill', (await entryOf('turf', 'e1')).rate === '95', JSON.stringify(await entryOf('turf', 'e1')));

  console.log('\n[an equipment list that cannot be read]');
  await fresh();
  hook = async (text, values) => {
    if (/^SELECT value FROM app_data WHERE key = \$1$/.test(text.trim()) && values[0] === CO + ':fct_lists') throw new Error('connection lost (test)');
  };
  r = await save(U.T_L2, edit(BASE(), 'e1', { truck_type: 'Tri-Axle 12' }));
  hook = null;
  assert('a pick saves (200) and fills nothing: 100 stays', r.statusCode === 200 && (await entryOf('turf', 'e1')).rate === '100', show(r));
}

// ── Admin and level 3 ────────────────────────────────────────────────────
async function testFull() {
  console.log('\n[admin and level 3: as sent, answered as before]');
  for (const who of ['T_L3', 'T_ADMIN', 'PLAT']) {
    await fresh();
    const list = edit(edit(BASE(), 'e1', { rate: '' }), 'e2', { rate: '999', truck_type: 'Excavator 5' });
    const r = await save(U[who], list);
    assert(`${who}: 200, { ok: true } and nothing else`, r.statusCode === 200 && JSON.stringify(r.body) === '{"ok":true}', show(r));
    // The stamps of each write (_t, _l: api/lib/blob-entries.js) aside.
    const stored = (await tab('turf')).map(e => Object.fromEntries(Object.entries(e).filter(([k]) => !k.startsWith('_'))));
    assert(`${who}: the list stored is the list sent (a blank stays blank)`, same(stored, list), JSON.stringify(stored));
  }
  await fresh();
  const noRate = BASE().map(e => { const { rate, ...rest } = e; return rest; });
  let r0 = await save(U.T_L3, edit(noRate, 'e1', { hours: '4' }));
  const kept = await tab('turf');
  assert('level 3 sending entries with no rate at all (a tab that was sent none — a sales login moved up): every stored rate kept',
    r0.statusCode === 200 && kept.map(e => e.rate).join(',') === '100,88,1' && (await entryOf('turf', 'e1')).hours === '4', JSON.stringify(kept.map(e => [e.rate, e.hours])));
  await fresh([E('m1')], 'mansio');
  let r = await save(U.M_L3, [E('m1', { rate: '' })], 'mansio');
  assert('mansio level 3: a blank stored as sent', r.statusCode === 200 && (await entryOf('mansio', 'm1')).rate === '', JSON.stringify(await entryOf('mansio', 'm1')));

  console.log('\n[a level 3 save after a level 2 fill]');
  await fresh();
  const stale = edit(BASE(), 'e1', { truck_type: 'Tri-Axle 12' });
  await save(U.T_L2, stale);
  r = await save(U.T_L3, edit(edit(BASE(), 'e1', { truck_type: 'Tri-Axle 12', rate: '95', rate_was: 'junk' }), 'e2', { hours: '2' }));
  let e1 = await entryOf('turf', 'e1');
  assert('level 3 saves another entry, e1 as stored (95): the note on e1 stays (not the one it sent)', e1.rate === '95' && e1.rate_was === '100', JSON.stringify(e1));
  await save(U.T_L2, edit(stale, 'e1', { hours: '11' }));
  assert('…so the level 2 tab still holding 100 does not put it back', (await entryOf('turf', 'e1')).rate === '95', JSON.stringify(await entryOf('turf', 'e1')));
  r = await save(U.T_L3, edit(BASE(), 'e1', { truck_type: 'Tri-Axle 12', rate: '97', rate_was: '100' }));
  e1 = await entryOf('turf', 'e1');
  assert('level 3 types 97: taken, the note dropped', e1.rate === '97' && !('rate_was' in e1), JSON.stringify(e1));
}

// ── Reads ────────────────────────────────────────────────────────────────
async function testReads() {
  console.log('\n[with no list stored, the entries are kept by the table]');
  // In the four job divisions a stored list of none is the list (its last
  // ticket removed), never the table behind it: a ticket the table still
  // holds is a new ticket to a save, priced as one (linked-entries.js listOf).
  await put('fct_trucking:turf', []);
  await q(`DELETE FROM trucking_entries WHERE company_code = $1 AND division = 'turf'`, [CO]);
  await q(`INSERT INTO trucking_entries (id, company_code, division, truck_type, rate, hours, status) VALUES ('t1', $1, 'turf', 'Dump Truck 7', 100, 8, 'pending')`, [CO]);
  // t1 is a leftover (in the table, on no stored list): no save puts it back, sales' least of all (SFX-6).
  let r = await save(U.T_SALES, [E('t1', { rate: '999' })]);
  const kept = await q(`SELECT entry FROM trucking_entries_cleared WHERE company_code = $1 AND id = 't1'`, [CO]);
  assert('an empty list stored, the table still holding 100 (a leftover): sales\' save answered deleted, t1 not put back; the save sets it aside, kept whole at 100',
    r.statusCode === 200 && same(r.body.deleted, ['t1']) && (await tab('turf')).length === 0
    && kept.length === 1 && parseFloat(kept[0].entry.rate) === 100 && (await rejected('turf', 't1')).some(j => j.answer === 'deleted'),
    show(r) + ' ' + JSON.stringify(await tab('turf')) + ' ' + JSON.stringify(kept));
  // Its own seed: no list row at all (the table is the list then), the table holding t1 at 100.
  await q(`DELETE FROM app_data WHERE key = $1`, [CO + ':fct_trucking:turf']);
  await q(`DELETE FROM record_tombstones WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM trucking_entries_cleared WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM trucking_entries WHERE company_code = $1 AND division = 'turf'`, [CO]);
  await q(`INSERT INTO trucking_entries (id, company_code, division, truck_type, rate, hours, status) VALUES ('t1', $1, 'turf', 'Dump Truck 7', 100, 8, 'pending')`, [CO]);
  r = await save(U.T_L2, [E('t1', { rate: '' })]);
  assert('no list stored at all: level 2\'s blank keeps the table\'s 100', r.statusCode === 200 && parseFloat((await entryOf('turf', 't1')).rate) === 100, JSON.stringify(await tab('turf')));

  console.log('\n[a read that fails refuses the save, ?force=1 too]');
  await fresh();
  const before = JSON.stringify(await tab('turf'));
  hook = async (text, values) => {
    if (/^SELECT value FROM app_data WHERE key = \$1$/.test(text.trim()) && values[0] === CO + ':fct_trucking:turf') throw new Error('connection lost (test)');
  };
  r = await save(U.T_SALES, edit(BASE(), 'e1', { rate: '999' }), 'turf', { force: '1' });
  hook = null;
  assert('the stored list unread under ?force=1: 503, nothing saved', r.statusCode === 503 && JSON.stringify(await tab('turf')) === before, show(r));
  await q(`DELETE FROM app_data WHERE key = $1`, [CO + ':fct_trucking:turf']);
  hook = async text => { if (/FROM trucking_entries/.test(text) && /^\s*SELECT \*/.test(text)) throw new Error('connection lost (test)'); };
  r = await save(U.T_SALES, BASE());
  hook = null;
  assert('the table unread with no list stored: 503, nothing saved', r.statusCode === 503 && (await tab('turf')) === undefined, show(r));
}

// ── Linked Daily Tracking rows ───────────────────────────────────────────
const JOB = 'r15trkjob';
const postRow = (user, id, equipUC, extra) => call(H.rows, 'POST', { division: 'turf' },
  { projectId: JOB, row: Object.assign({ id, date: '2026-12-10', employee: 'Dale', job_class: 'Trucking', equipment: 'Dump Truck 7',
    equip_unit_cost: equipUC, equip_hours: '8', quantity: '3', material: 'Stone' }, extra || {}) }, user);
const putRow = (user, id, row) => call(H.rows, 'PUT', { division: 'turf', id }, { projectId: JOB, row: Object.assign({ id }, row) }, user);
async function testLinkedRows() {
  console.log('\n[the linked Daily Tracking row takes the rate]');
  await put('fct_project_' + JOB, { id: JOB, 'project-name': 'Trucking job' });
  await fresh();
  // Row first: the page posts the row, then saves the entry. Below level 3
  // the row's money is the server's (api/daily-rows.js): no entry links it
  // yet, so it is priced from the list.
  let r = await postRow(U.T_L2, 'R15ROW1', '100');
  assert('the row posted before its entry: 200, at the list\'s 88 (a level 2\'s figure is not taken)', r.statusCode === 200 && (await rowRate('R15ROW1')) === 88, show(r));
  let list = [...BASE(), E('e5', { project_id: JOB, tr_row_id: 'R15ROW1' })];
  r = await save(U.T_L2, list);
  assert('the entry saved with its new link: the row takes its 100', r.statusCode === 200 && (await rowRate('R15ROW1')) === 100, await rowRate('R15ROW1'));
  list = edit(list, 'e5', { truck_type: 'Tri-Axle 12' });
  r = await save(U.T_L2, list);
  assert('row first: Tri-Axle 12 picked, the entry filled 95, the row 95', (await entryOf('turf', 'e5')).rate === '95' && (await rowRate('R15ROW1')) === 95, `${JSON.stringify(await entryOf('turf', 'e5'))} row ${await rowRate('R15ROW1')}`);
  list = edit(list, 'e5', { hours: '9' });
  await save(U.T_L2, list);
  assert('…the tab\'s next edit (still holding 100) leaves both at 95', (await entryOf('turf', 'e5')).rate === '95' && (await rowRate('R15ROW1')) === 95, await rowRate('R15ROW1'));

  // Entry first: the save lands before the row.
  list = [...BASE(), E('e6', { project_id: JOB, tr_row_id: 'R15ROW2', truck_type: 'Lowboy 3', rate: '' })];
  r = await save(U.T_L2, list);
  assert('entry first: the save with a link to a row not there yet: 200, the entry filled 140.50', r.statusCode === 200 && (await entryOf('turf', 'e6')).rate === '140.50', show(r));
  r = await postRow(U.T_L2, 'R15ROW2', '0', { equipment: 'Lowboy 3' });
  assert('the row lands after: its entry\'s 140.50, not the 0 the page posted', r.statusCode === 200 && (await rowRate('R15ROW2')) === 140.5, show(r));
  r = await save(U.T_L2, edit(list, 'e6', { rate: '150' }));
  assert('…the next rate typed on the entry moves the row: 150', (await rowRate('R15ROW2')) === 150, await rowRate('R15ROW2'));
  r = await save(U.T_L3, edit(list, 'e6', { rate: '155.25' }));
  assert('a level 3\'s typed rate moves the row too: 155.25', (await rowRate('R15ROW2')) === 155.25, await rowRate('R15ROW2'));
  r = await save(U.T_L3, edit(list, 'e6', { rate: '12abc' }));
  assert('a rate read as the page reads it (12abc → 12)', (await rowRate('R15ROW2')) === 12, await rowRate('R15ROW2'));

  console.log('\n[a rate sent and not taken: the row the page wrote follows the entry]');
  await fresh([...BASE(), E('e7', { project_id: JOB, tr_row_id: 'R15ROW3' })]);
  await postRow(U.T_L3, 'R15ROW3', '100');
  // An old sales tab types 999: the page writes it onto the row, then saves the list.
  r = await putRow(U.T_SALES, 'R15ROW3', { date: '2026-12-10', employee: 'Dale', job_class: 'Trucking', equipment: 'Dump Truck 7', equip_unit_cost: '999', equip_hours: '8', quantity: '3' });
  assert('the page\'s row write, first: 200, the row keeps 100 (no rate taken from sales)', r.statusCode === 200 && (await rowRate('R15ROW3')) === 100, show(r));
  // As a row write from before the server kept daily-row money left it.
  await q(`UPDATE daily_tracking SET equip_unit_cost = 999 WHERE row_id = 'R15ROW3'`);
  r = await save(U.T_SALES, [...BASE(), E('e7', { project_id: JOB, tr_row_id: 'R15ROW3', rate: '999' })]);
  assert('the save keeps 100 on the entry, and the row is put back to 100', (await entryOf('turf', 'e7')).rate === '100' && (await rowRate('R15ROW3')) === 100, `row ${await rowRate('R15ROW3')}`);
  // A rate that was taken, or none sent, moves no row: a level 3's own figure on it stays.
  await q(`UPDATE daily_tracking SET equip_unit_cost = 123 WHERE row_id = 'R15ROW3'`);
  r = await save(U.T_SALES, edit([...BASE(), E('e7', { project_id: JOB, tr_row_id: 'R15ROW3', rate: '100' })], 'e1', { hours: '7' }));
  assert('a save sending that entry\'s stored rate, another entry edited: the row\'s figure (123) stays', (await rowRate('R15ROW3')) === 123, await rowRate('R15ROW3'));
  const { rate: _r, ...noRate } = E('e7', { project_id: JOB, tr_row_id: 'R15ROW3' });
  r = await save(U.T_SALES, edit([...BASE(), noRate], 'e1', { hours: '6' }));
  assert('…nor one sending it with no rate (a tab sent none): 123 stays, the entry 100', (await rowRate('R15ROW3')) === 123 && (await entryOf('turf', 'e7')).rate === '100', await rowRate('R15ROW3'));
  r = await save(U.T_L2, edit([...BASE(), E('e7', { project_id: JOB, tr_row_id: 'R15ROW3', rate: '' })], 'e1', { hours: '5' }));
  assert('a level 2 blanking the rate (the page writes 0 on the row): 100 kept, the row put back to 100', (await entryOf('turf', 'e7')).rate === '100' && (await rowRate('R15ROW3')) === 100, await rowRate('R15ROW3'));

  console.log('\n[two saves racing: the row ends as the list stored]');
  await fresh([...BASE(), E('e7', { project_id: JOB, tr_row_id: 'R15ROW3' })]);
  await q(`UPDATE daily_tracking SET equip_unit_cost = 50 WHERE row_id = 'R15ROW3'`);
  // A level 3 tab saves an hours edit (rate 100, as it read); a level 2 types
  // 200 on the same entry between that save's read and its write.
  let other = null, once = true;
  hook = async (text, values) => {
    if (once && /^SELECT value FROM app_data WHERE key = \$1$/.test(text.trim()) && values[0] === CO + ':fct_trucking:turf') {
      once = false;
      hook = null;
      other = await save(U.T_L2, [...BASE(), E('e7', { project_id: JOB, tr_row_id: 'R15ROW3', rate: '200' })]);
    }
  };
  r = await save(U.T_L3, [...BASE(), E('e7', { project_id: JOB, tr_row_id: 'R15ROW3', hours: '6' })]);
  hook = null;
  assert('(control) both saved', r.statusCode === 200 && other && other.statusCode === 200, show(r) + ' ' + (other && show(other)));
  let stored = await entryOf('turf', 'e7');
  assert('the stale save, last, put 100 back, and the row is 100 with it (not 200, not 50)', stored.rate === '100' && (await rowRate('R15ROW3')) === 100,
    `entry ${stored.rate} row ${await rowRate('R15ROW3')}`);
  // Both change the rate: whichever pushes last pushes the list as last written.
  once = true;
  hook = async (text, values) => {
    if (once && /^SELECT value FROM app_data WHERE key = \$1$/.test(text.trim()) && values[0] === CO + ':fct_trucking:turf') {
      once = false;
      hook = null;
      other = await save(U.T_L3, [...BASE(), E('e7', { project_id: JOB, tr_row_id: 'R15ROW3', rate: '210' })]);
    }
  };
  r = await save(U.T_L3, [...BASE(), E('e7', { project_id: JOB, tr_row_id: 'R15ROW3', rate: '150' })]);
  hook = null;
  stored = await entryOf('turf', 'e7');
  assert('two rates typed at once: the row is the rate stored (150)', stored.rate === '150' && (await rowRate('R15ROW3')) === 150, `entry ${stored.rate} row ${await rowRate('R15ROW3')}`);

  console.log('\n[a link is to a truck\'s own row only]');
  // A level 3's excavator row: a labour row with its machine at 120.
  const EXC = { date: '2026-12-10', employee: 'Dale', job_class: 'Operator', labor_hours: '8', rate: '30',
    equipment: 'Excavator 5', equip_unit_cost: '120', equip_hours: '8' };
  await fresh();
  r = await call(H.rows, 'POST', { division: 'turf' }, { projectId: JOB, row: Object.assign({ id: 'R15EXC' }, EXC) }, U.T_L3);
  assert('(control) a level 3 posts an excavator row at 120', r.statusCode === 200 && (await rowRate('R15EXC')) === 120, show(r));
  for (const [who, extra] of [['T_L1', { rate: '1' }], ['T_L2', { rate: '1' }], ['T_SALES', { truck_type: 'Excavator 5', rate: '' }]]) {
    await fresh();
    r = await save(U[who], [...BASE(), E('e20', Object.assign({ project_id: JOB, tr_row_id: 'R15EXC' }, extra))]);
    const e = await entryOf('turf', 'e20');
    // Level 1 and sales add no ticket (SFX-6): theirs is answered deleted and logged not-added.
    const adds = who === 'T_L2';
    assert(adds ? `${who}: a new entry naming that row: saved, the row still 120, the entry not linked to it`
      : `${who}: a new entry naming that row: not added (answered deleted, logged not-added), the row still 120`,
      r.statusCode === 200 && (await rowRate('R15EXC')) === 120
      && (adds ? e.id === 'e20' && e.tr_row_id === undefined
        : !e.id && same(r.body.deleted, ['e20']) && (await rejected('turf', 'e20')).some(j => j.answer === 'not-added')),
      `${show(r)} row ${await rowRate('R15EXC')} entry ${JSON.stringify(e)}`);
  }
  await fresh([...BASE(), E('e21', { project_id: JOB, tr_row_id: 'R15ROW2' })]);
  r = await save(U.T_L2, [...BASE(), E('e21', { project_id: JOB, tr_row_id: 'R15EXC', rate: '2' })]);
  assert('level 2: an entry re-linked to it: the row still 120, the entry keeps its own link',
    r.statusCode === 200 && (await rowRate('R15EXC')) === 120 && (await entryOf('turf', 'e21')).tr_row_id === 'R15ROW2', `row ${await rowRate('R15EXC')}`);
  await fresh([...BASE(), E('e22', { project_id: JOB, tr_row_id: 'R15EXC' })]);
  r = await save(U.T_L2, [...BASE(), E('e22', { project_id: JOB, tr_row_id: 'R15EXC', rate: '3' })]);
  assert('level 2: a rate typed on an entry stored linked to it: the entry 3, the row still 120',
    r.statusCode === 200 && (await entryOf('turf', 'e22')).rate === '3' && (await rowRate('R15EXC')) === 120, `row ${await rowRate('R15EXC')}`);
  await fresh();
  r = await save(U.T_L3, [...BASE(), E('e23', { project_id: JOB, tr_row_id: 'R15EXC', rate: '4' })]);
  assert('a level 3 entry naming it: stored as sent, the row still 120',
    r.statusCode === 200 && (await entryOf('turf', 'e23')).tr_row_id === 'R15EXC' && (await rowRate('R15EXC')) === 120, `row ${await rowRate('R15EXC')}`);
  // A truck's own row, there first: linked and given the entry's rate.
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, job_class, equipment, equip_unit_cost, equip_hours)
           VALUES ('R15TRK', $1, $2, 'turf', '2026-12-10', 'Dale', ' trucking ', 'Dump Truck 7', 50, 8)`, [JOB, CO]);
  await fresh();
  r = await save(U.T_L2, [...BASE(), E('e24', { project_id: JOB, tr_row_id: 'R15TRK' })]);
  assert('(control) level 2: a new entry naming a truck\'s own row (job class " trucking "): linked, the row takes its 100',
    r.statusCode === 200 && (await entryOf('turf', 'e24')).tr_row_id === 'R15TRK' && (await rowRate('R15TRK')) === 100, `row ${await rowRate('R15TRK')}`);

  console.log('\n[a payroll row is never touched]');
  const [ts] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date) VALUES ($1, $2, 'r15trk_t_l2', 'daily', '2026-12-10') RETURNING id`, [CO, U.T_L2.id]);
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, equipment, equip_unit_cost, equip_hours, timesheet_entry_id)
           VALUES ('R15ROWPAY', $1, $2, 'turf', '2026-12-10', 'Dale', 'Tri-Axle 12', 70, 8, $3)`, [JOB, CO, ts.id]);
  const linked = [E('e12', { project_id: JOB, tr_row_id: 'R15ROWPAY' }), E('e13', { project_id: 'another-job', tr_row_id: 'R15ROW1' }),
    E('e14', { project_id: JOB, tr_row_id: 'R15ROW2' })];
  await fresh([...BASE(), ...linked]);
  const was = await rowRate('R15ROW1');
  r = await save(U.T_L3, [...BASE(), ...linked.map((e, i) => Object.assign({}, e, { rate: String(300 + i) }))]);
  assert('(control) one save moves three linked entries\' rates, and the ordinary row with them: 302', r.statusCode === 200 && (await rowRate('R15ROW2')) === 302, await rowRate('R15ROW2'));
  assert('an entry linked to a payroll row: the entry takes 300, the row stays 70', (await entryOf('turf', 'e12')).rate === '300' && (await rowRate('R15ROWPAY')) === 70, await rowRate('R15ROWPAY'));
  assert('an entry naming a row of another job: that row is not touched', (await entryOf('turf', 'e13')).rate === '301' && (await rowRate('R15ROW1')) === was, await rowRate('R15ROW1'));
}

(async () => {
  try {
    await setup();
    await put('fct_lists', LISTS);
    for (const section of [testSales, testKeeper, testFull, testReads, testLinkedRows]) {
      try {
        await section();
      } catch (err) {
        failed++;
        console.error(`  ✗ ${section.name} crashed:`, err && err.stack || err);
      } finally {
        hook = null;
      }
    }
  } catch (err) {
    failed++;
    console.error('  ✗ suite crashed:', err && err.stack || err);
  } finally {
    hook = null;
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
