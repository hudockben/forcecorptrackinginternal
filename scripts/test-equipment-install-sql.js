#!/usr/bin/env node
'use strict';
/**
 * The equipment register installed as each division's equipment list, over a
 * real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-equipment-install-sql.js
 *
 * Applying the sheet (api/equipment-rename.js) makes the register the list:
 *
 *   - each machine goes on its home division ("Kiewit Pinetree" is Kiewit),
 *     on each division where it has a current name, and on every job
 *     division when it moves between them; Quarry only by home or name; a
 *     Trucking or Dust machine on none (said);
 *   - its rate is the sheet's; one with none goes on at $0 (said);
 *   - a machine Sold or Retired is renamed everywhere and comes off the list;
 *   - a name on a list that no row claims comes off, unless the admin keeps
 *     it ("Turf Machine", the Inventory tab's default, is never offered);
 *   - past daily rows keep their names and their own rates;
 *   - Turf's Timesheet picker table and the quarry's equipment table follow;
 *     a quarry machine gets an id of its own; a division with no list yet
 *     gets one;
 *   - a tab open since before (a whole save, a PATCH) cannot bring a retired
 *     name back or drop a register machine; a rate typed over is put back; a
 *     machine added by hand stays; a mark on a hand-added entry is taken off;
 *   - a list saved while the apply runs stops it, and nothing changes;
 *   - the sheet renaming a machine (same VIN) renames it, history and all,
 *     rather than putting it on the list twice; names kept stay kept;
 *   - the odometer is kept with the machine;
 *   - undo takes each install back, newest first, keeping edits made since,
 *     and the lists are free again;
 *   - a division sets its own rate on a register machine in Manage Lists (the
 *     name stays the sheet's): only that division's list changes, the rate
 *     stays through later saves and loads of the sheet (the preview says so),
 *     and set back to the sheet's rate it follows the sheet again; the
 *     sheet's rate kept beside it is hidden below level 3.
 *
 * Only this test's rows (company TESTEQINS) are written, and they are taken off.
 */

const path   = require('path');
const Module = require('module');
const { Client } = require('pg');

const url = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_eqren_test';
const dbName = (url.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
const CO = 'TESTEQINS';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : ''}`); }
}

const db = new Client({ connectionString: url });
let beforeTx = null;   // run once, just before a transaction's first statement
const lazy = (text, params) => {
  let p = null;
  const go = () => (p = p || db.query(text, params).then(r => r.rows));
  return { _text: text, _params: params, then: (a, b) => go().then(a, b), catch: b => go().catch(b) };
};
const neonShim = () => {
  const sql = (strings, ...vals) => {
    if (typeof strings === 'string') return lazy(strings, vals[0] || []);
    const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
    return lazy(text, vals);
  };
  sql.transaction = async queries => {
    if (beforeTx) { const f = beforeTx; beforeTx = null; await f(); }
    await db.query('BEGIN');
    try {
      const out = [];
      for (const q of queries) out.push((await db.query(q._text, q._params)).rows);
      await db.query('COMMIT');
      return out;
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    }
  };
  return sql;
};

const PAYLOAD = { companyCode: CO, userId: 1, username: 'tester', role: 'admin', isPlatformAdmin: false,
  divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin', quarry: 'admin' },
  allowedDivisions: ['turf', 'paving', 'kiewit', 'quarry'] };
const AUTH = path.resolve(__dirname, '../api/lib/auth.js');
const realAuth = require(AUTH);
const authStub = Object.assign({}, realAuth, {
  requireAuth: async () => PAYLOAD,
  requireDivision: async req => ({ payload: PAYLOAD, division: (req.query && req.query.division) || 'turf' }),
  hasDivisionAccess: () => true,
  hasAnyDivisionAccess: () => true,
});
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === AUTH) return authStub;
  return orig.apply(this, arguments);
};
process.env.DATABASE_URL = url;
const renameHandler = require(path.resolve(__dirname, '../api/equipment-rename.js'));
const dataHandler = require(path.resolve(__dirname, '../api/data/[key].js'));
const R = require(path.resolve(__dirname, '../api/lib/equipment-rename.js'));

const HEADERS = { authorization: 'Bearer t', referer: 'https://app.example.test/tracker.html', 'user-agent': 'TestBrowser/1.0', 'x-fct-page-rev': '99' };
const run = (handler, method, query, body) => new Promise((resolve, reject) => {
  const req = { method, query: query || {}, headers: { ...HEADERS }, body: body || {} };
  const res = {
    setHeader() {}, status(c) { this._c = c; return this; },
    json(o) { resolve({ code: this._c || 200, body: o }); return this; },
    end() { resolve({ code: this._c || 200, body: null }); return this; },
  };
  Promise.resolve(handler(req, res)).catch(reject);
});
const call = (method, body) => run(renameHandler, method, {}, body);
const put = (key, value, extra) => run(dataHandler, 'PUT', { key }, Object.assign({ value }, extra || {}));
const patch = (key, fields, extra) => run(dataHandler, 'PATCH', { key }, Object.assign({ fields }, extra || {}));

const q = (text, params) => db.query(text, params || []).then(r => r.rows);
const val = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:${key}`]); return r.length ? r[0].value : undefined; };
const seed = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 day')
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [`${CO}:${key}`, JSON.stringify(value)]);
const names = arr => (arr || []).map(el => (typeof el === 'string' ? el : el && el.name));
// G5 changed the saves of a division's lists below to name the version they
// were read at: from G5 a whole save or merge of a list naming none is taken
// only where there is no list yet (create-only), and only from a page of
// build 8 (MIN_LIST_REV), which saves the lists whole only on a version. The
// register's rewrite of a stale copy is the same either way.
const onVersion = async key => {
  const r = await q(`SELECT ${require(path.resolve(__dirname, '../api/lib/job-version.js')).VERSION_SQL} AS version FROM app_data WHERE key = $1`, [`${CO}:${key}`]);
  return { baseVersion: r.length ? r[0].version : null };
};
const byName = arr => Object.fromEntries((arr || []).filter(el => el && typeof el === 'object').map(el => [el.name, el]));
const picker = async () => Object.fromEntries((await q(`SELECT name, unit_cost::float8 AS c, active FROM equipment_list WHERE company_code=$1`, [CO])).map(x => [x.name, x]));

async function cleanup() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${CO}:%`]);
  for (const t of ['equipment_rename_backup', 'equipment_aliases', 'equipment_units', 'equipment_list', 'daily_tracking',
                   'quarry_equipment', 'quarry_daily_entries', 'employees', 'suppliers']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* table absent here */ }
  }
  await q(`DELETE FROM equipment_rename_batches WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}

const TURF_LIST = {
  employees: ['Bob'],
  equipment: [{ name: 'Excavator 1', unit_cost: 90 }, { name: 'Pickup', unit_cost: 25 }, { name: 'Lowboy', unit_cost: 60 },
              { name: 'Turf Machine', unit_cost: 5 }, { name: 'Rental Lift', unit_cost: 40 }],
};
const PAVING_LIST = { equipment: [{ name: 'Roller 3', unit_cost: 70 }, { name: 'Pickup', unit_cost: 25 }] };
const QUARRY_LIST = { equipment: [{ id: 'q1', name: 'Crusher Loader' }, { id: 'q2', name: 'Old Dozer' }], product: [{ id: 'p1', name: '57 stone' }] };

async function seedAll() {
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Install test', '{turf,paving,kiewit,quarry}')`, [CO]);
  await seed('fct_lists', TURF_LIST);
  await seed('fct_paving_lists', PAVING_LIST);
  await seed('fct_quarry_lists', QUARRY_LIST);
  for (const el of TURF_LIST.equipment) {
    await q(`INSERT INTO equipment_list (company_code, name, unit_cost, active) VALUES ($1, $2, $3, TRUE)`, [CO, el.name, el.unit_cost]);
  }
  for (const el of QUARRY_LIST.equipment) await q(`INSERT INTO quarry_equipment (id, company_code, name) VALUES ($1, $2, $3)`, [el.id, CO, el.name]);
  await q(`INSERT INTO daily_tracking (company_code, division, date, equipment, equip_hours, equip_unit_cost, updated_at)
           VALUES ($1, 'turf', '2026-11-02', 'Pickup', 4, 25, NOW() - interval '1 day')`, [CO]);
}

const ROWS = [
  { sheetRow: 2, make: 'Cat', model: '315', type: 'Excavator', vin: '1CAT315EXC0001234', homeDivision: 'Turf', current: { turf: 'Excavator 1' }, internalRate: '$95.00' },
  { sheetRow: 3, make: 'Ford', model: 'F-250', type: 'Pickup', vin: '1FTF250PICKUP1111', homeDivision: 'Turf', moves: 'Yes', internalRate: 30, odometerMiles: '85,250' },
  { sheetRow: 4, make: 'Hamm', model: 'HD12', type: 'Roller', vin: 'HAMMHD12ROLLR4444', homeDivision: 'Paving', current: { paving: 'Roller 3' }, internalRate: 75 },
  { sheetRow: 5, make: 'Volvo', model: 'L60', type: 'Loader', vin: 'VOLVOL60LOADR2222', homeDivision: 'Kiewit Pinetree', internalRate: 85 },
  { sheetRow: 6, make: 'Cat', model: '950', type: 'Loader', vin: 'CAT950LOADER03333', homeDivision: 'Quarry', current: { quarry: 'Crusher Loader' }, internalRate: 110 },
  { sheetRow: 7, make: 'Komatsu', model: 'D51', type: 'Dozer', vin: 'KOMATSUD51DOZ6666', homeDivision: 'Quarry', status: 'Sold', current: { quarry: 'Old Dozer' } },
  { sheetRow: 8, make: 'Mack', model: 'Granite', type: 'Tri-Axle', vin: '1M2GR0000TRI04321', homeDivision: 'Trucking', internalRate: 80 },
  { sheetRow: 9, make: 'Cat', model: '305', type: 'Mini Excavator', vin: 'CAT305MINIEX07777', homeDivision: 'Turf' },
];
const N = {
  cat315: 'Cat 315 Excavator - 1234', ford: 'Ford F-250 Pickup - 1111', hamm: 'Hamm HD12 Roller - 4444', volvo: 'Volvo L60 Loader - 2222',
  cat950: 'Cat 950 Loader - 3333', dozer: 'Komatsu D51 Dozer - 6666', mack: 'Mack Granite Tri-Axle - 4321', mini: 'Cat 305 Mini Excavator - 7777',
};
const ALL = ['turf', 'paving', 'kiewit', 'quarry'];

(async () => {
  await db.connect();
  await cleanup();
  await seedAll();
  // Batch ids that cross from two digits to three: the history and its Undo
  // follow the number, not the text ('99' sorts after '101' as text).
  await q(`SELECT setval(pg_get_serial_sequence('equipment_rename_batches', 'id'), GREATEST(98, (SELECT COALESCE(MAX(id), 0) FROM equipment_rename_batches)))`);

  console.log('\nWhere each machine goes');
  const t = d => R.installTargets(R.cleanRow(ROWS.find(r => r.sheetRow === d), 0), ALL, null);
  assert('home division only', t(2).join() === 'turf', t(2));
  assert('moves between divisions: every job division, not Quarry', t(3).join() === 'turf,paving,kiewit', t(3));
  assert('"Kiewit Pinetree" is Kiewit', t(5).join() === 'kiewit', t(5));
  assert('Trucking is no division here', t(8).length === 0, t(8));
  assert('Sold: none', t(7).length === 0, t(7));
  assert('home division names: Kiewit Pinetree, kiewit, quarry, turf; Dust, Trucking, Lowboy and Admin none',
    R.homeDivisionKey('Kiewit Pinetree') === 'kiewit' && R.homeDivisionKey('kiewit') === 'kiewit'
    && R.homeDivisionKey('Trucking') === null && R.homeDivisionKey('Lowboy') === null && R.homeDivisionKey(' Quarry ') === 'quarry'
    && R.homeDivisionKey('TURF') === 'turf' && R.homeDivisionKey('Dust') === null && R.homeDivisionKey('Admin') === null);

  console.log('\nPreview');
  let r = await call('POST', { action: 'preview', rows: ROWS, divisions: ALL, keep: { turf: ['rental lift'] } });
  const pv = r.body;
  assert('answers 200, no problems, can apply', r.code === 200 && pv.problems.length === 0 && pv.canApply, pv.problems);
  assert('Turf: adds the pickup and the mini excavator', pv.lists.turf.added.join('|') === `${N.ford}|${N.mini}`, pv.lists.turf);
  assert('Turf: offers Pickup, Lowboy, Rental Lift to take off (Rental Lift kept), never Turf Machine',
    pv.lists.turf.offered.map(o => `${o.name}${o.kept ? '*' : ''}`).sort().join('|') === 'Lowboy|Pickup|Rental Lift*', pv.lists.turf.offered);
  assert('... with what each carries (Pickup: 1 daily row, 4 hrs)', pv.lists.turf.offered.find(o => o.name === 'Pickup').rows === 1
    && pv.lists.turf.offered.find(o => o.name === 'Pickup').hours === 4, pv.lists.turf.offered);
  assert('Turf: Excavator 1\'s rate 90 → the sheet\'s 95', pv.lists.turf.rates.some(x => x.name === N.cat315 && x.from === 90 && x.to === 95), pv.lists.turf.rates);
  assert('Turf: the mini excavator has no rate (said)', pv.lists.turf.unpriced.join() === N.mini, pv.lists.turf.unpriced);
  assert('Kiewit: the pickup and the loader', pv.lists.kiewit.added.join('|') === `${N.ford}|${N.volvo}`, pv.lists.kiewit);
  assert('Quarry: the sold dozer comes off', pv.lists.quarry.gone.join() === N.dozer, pv.lists.quarry);
  assert('the Trucking tri-axle goes on no list (said)', pv.nowhere.length === 1 && pv.nowhere[0].name === N.mack && pv.nowhere[0].home === 'trucking', pv.nowhere);
  assert('each row says where it goes', pv.rows.find(x => x.sheetRow === 3).goesOn.join() === 'Turf,Paving,Pinetree', pv.rows.find(x => x.sheetRow === 3));
  assert('a preview changes nothing', JSON.stringify((await val('fct_lists')).equipment) === JSON.stringify(TURF_LIST.equipment)
    && (await val('fct_kiewit_lists')) === undefined);

  console.log('\nApply');
  r = await call('POST', { action: 'apply', rows: ROWS, divisions: ALL, keep: { turf: ['Rental Lift'] }, expectLastBatchId: pv.lastBatchId });
  assert('applied', r.code === 200 && r.body.applied, r.body);
  const firstBatch = r.body.batchId;
  let L = await val('fct_lists');
  assert('Turf list: renamed, retired names off, kept and default names on, new machines after', names(L.equipment).join('|')
    === [N.cat315, 'Turf Machine', 'Rental Lift', N.ford, N.mini].join('|'), L.equipment);
  let E = byName(L.equipment);
  assert('... at the sheet\'s rates, register machines marked, the rest not', E[N.cat315].unit_cost === 95 && E[N.cat315].register === true
    && E[N.ford].unit_cost === 30 && E[N.mini].unit_cost === 0 && E[N.mini].register === true
    && E['Turf Machine'].unit_cost === 5 && !E['Turf Machine'].register && E['Rental Lift'].unit_cost === 40 && !E['Rental Lift'].register, L.equipment);
  assert('... employees untouched', JSON.stringify(L.employees) === '["Bob"]', L);
  let P = await picker();
  assert('Timesheet picker table follows: old names off, new on at their rates', !P.Pickup.active && !P.Lowboy.active && !P['Excavator 1'].active
    && P[N.cat315].active && P[N.cat315].c === 95 && P[N.ford].active && P[N.ford].c === 30 && P[N.mini].active
    && P['Turf Machine'].active && P['Rental Lift'].active, P);
  const pl = await val('fct_paving_lists');
  assert('Paving: the roller renamed at 75, Pickup off, the moving pickup on', names(pl.equipment).join('|') === `${N.hamm}|${N.ford}`
    && byName(pl.equipment)[N.hamm].unit_cost === 75, pl.equipment);
  const kl = await val('fct_kiewit_lists');
  assert('Kiewit had no list: it has one now', kl && names(kl.equipment).join('|') === `${N.ford}|${N.volvo}`, kl);
  let ql = await val('fct_quarry_lists');
  assert('Quarry: the loader renamed, keeping its id; the sold dozer off; products kept', ql.equipment.length === 1
    && ql.equipment[0].id === 'q1' && ql.equipment[0].name === N.cat950 && ql.equipment[0].register === true && ql.product[0].name === '57 stone', ql);
  let qe = await q(`SELECT id, name FROM quarry_equipment WHERE company_code=$1 ORDER BY id`, [CO]);
  assert('the quarry equipment table follows', qe.length === 1 && qe[0].id === 'q1' && qe[0].name === N.cat950, qe);
  const past = await q(`SELECT equipment, equip_unit_cost::float8 AS uc FROM daily_tracking WHERE company_code=$1`, [CO]);
  assert('the past "Pickup" row keeps its name and its own rate', past.length === 1 && past[0].equipment === 'Pickup' && past[0].uc === 25, past);
  const units = Object.fromEntries((await q(`SELECT name, odometer_miles::float8 AS mi FROM equipment_units WHERE company_code=$1`, [CO])).map(u => [u.name, u.mi]));
  assert('the odometer is kept with the machine; none where none was given', units[N.ford] === 85250 && units[N.cat315] === null, units);
  const backup = await q(`SELECT source, row_key FROM equipment_rename_backup WHERE company_code=$1 AND batch_id=$2::bigint`, [CO, firstBatch]);
  assert('each list and mirror row was copied first', ['fct_lists', 'fct_paving_lists', 'fct_quarry_lists'].every(k => backup.some(b => b.row_key === `${CO}:${k}`))
    && backup.some(b => b.source === 'equipment_list') && backup.some(b => b.source === 'quarry_equipment'), backup);

  console.log('\nA tab open since before');
  r = await put('fct_lists', { ...TURF_LIST, employees: ['Bob', 'Al'] }, await onVersion('fct_lists'));
  L = await val('fct_lists');
  E = byName(L.equipment);
  assert('saved, not refused', r.code === 200, r);
  assert('its edit kept; retired names stay off; the old name saved as the new one at the sheet\'s rate', JSON.stringify(L.employees) === '["Bob","Al"]'
    && !E.Pickup && !E.Lowboy && !E['Excavator 1'] && E[N.cat315] && E[N.cat315].unit_cost === 95 && E[N.cat315].register === true, L.equipment);
  assert('... and the register machines it never saw put back', E[N.ford] && E[N.ford].unit_cost === 30 && E[N.mini] && E[N.mini].register === true, L.equipment);
  P = await picker();
  assert('the picker table keeps the old names off', !P.Pickup.active && !P.Lowboy.active && P[N.ford].active, P);
  const cur = (await val('fct_lists')).equipment;
  r = await put('fct_lists', { employees: ['Bob', 'Al'], equipment: [...cur.map(el => (el.name === N.cat315 ? { ...el, unit_cost: 999 } : el)),
    { name: 'Compactor', unit_cost: 15, register: true }].filter(el => el.name !== N.ford) }, await onVersion('fct_lists'));
  E = byName((await val('fct_lists')).equipment);
  assert('a register rate typed over is put back; a deleted register machine back on', r.code === 200 && E[N.cat315].unit_cost === 95 && E[N.ford], E);
  assert('a machine added by hand stays, without the register\'s mark', E.Compactor && E.Compactor.unit_cost === 15 && !E.Compactor.register, E);
  r = await patch('fct_paving_lists', { equipment: [{ name: 'Pickup', unit_cost: 25 }] }, await onVersion('fct_paving_lists'));
  const pp = await val('fct_paving_lists');
  assert('a PATCH of the list is kept to it too', r.code === 200 && names(pp.equipment).sort().join('|') === [N.ford, N.hamm].sort().join('|'), pp);
  r = await put('fct_quarry_lists', QUARRY_LIST);
  ql = await val('fct_quarry_lists');
  assert('the quarry: an old copy saves as the register has it, not refused as a wipe', r.code === 200 && ql.equipment.length === 1
    && ql.equipment[0].name === N.cat950 && ql.equipment[0].id === 'q1', { code: r.code, ql });

  console.log('\nThe same sheet checked again');
  r = await call('POST', { action: 'preview', rows: ROWS, divisions: ALL });
  const again = r.body.rows.find(x => x.sheetRow === 2).renames.find(x => x.division === 'turf');
  assert('no problems: a row still showing its old name is taken as renamed, not as a merge', r.code === 200 && r.body.problems.length === 0
    && again && again.already && !again.changes, { problems: r.body.problems, again });
  assert('... and nothing said about the old name being gone', !r.body.warnings.some(w => /Excavator 1|Roller 3|Crusher Loader/.test(w.message)), r.body.warnings);
  assert('... nothing to add', ALL.every(d => !r.body.lists[d] || !r.body.lists[d].added.length), r.body.lists);

  console.log('\nA list saved while the apply runs');
  const ROWS_RATE = ROWS.map(x => (x.sheetRow === 4 ? { ...x, internalRate: 76 } : x)); // changes Paving's list
  r = await call('POST', { action: 'preview', rows: ROWS_RATE, divisions: ALL });
  assert('a rate changed in the sheet is shown', r.body.lists.paving.rates.some(x => x.name === N.hamm && x.from === 75 && x.to === 76), r.body.lists.paving.rates);
  const batches = (await q(`SELECT COUNT(*)::int n FROM equipment_rename_batches WHERE company_code=$1`, [CO]))[0].n;
  beforeTx = async () => seed('fct_paving_lists', { equipment: [...(await val('fct_paving_lists')).equipment, { name: 'Saw', unit_cost: 9 }] });
  r = await call('POST', { action: 'apply', rows: ROWS_RATE, divisions: ALL, expectLastBatchId: r.body.lastBatchId });
  assert('stops the apply (409), asking for a fresh check', r.code === 409 && r.body.stale && /saved an equipment list/.test(r.body.error), r.body);
  assert('nothing changed: no batch; the save stands', (await q(`SELECT COUNT(*)::int n FROM equipment_rename_batches WHERE company_code=$1`, [CO]))[0].n === batches
    && names((await val('fct_paving_lists')).equipment).includes('Saw'));

  console.log('\nThe sheet renames a machine (same VIN)');
  const ROWS2 = ROWS.map(x => (x.sheetRow === 2 ? { ...x, model: '315 GC' } : x));
  r = await call('POST', { action: 'preview', rows: ROWS2, divisions: ['turf'] });
  const carried = r.body.rows.find(x => x.sheetRow === 2).renames.find(x => x.division === 'turf');
  assert('the old register name is the current name', carried && carried.carried && carried.from === N.cat315 && carried.changes, r.body.rows.find(x => x.sheetRow === 2));
  assert('Rental Lift, kept last time, is kept by default', r.body.lists.turf.offered.find(o => o.name === 'Rental Lift').kept === true, r.body.lists.turf.offered);
  await q(`INSERT INTO daily_tracking (company_code, division, date, equipment, equip_hours, updated_at) VALUES ($1, 'turf', '2027-03-01', $2, 6, NOW())`, [CO, N.cat315]);
  r = await call('POST', { action: 'apply', rows: ROWS2, divisions: ['turf'], keep: { turf: ['Rental Lift', 'Compactor'] }, expectLastBatchId: r.body.lastBatchId });
  assert('applied', r.code === 200 && r.body.applied, r.body);
  L = await val('fct_lists');
  assert('renamed in place, not on the list twice', names(L.equipment).filter(n => /Cat 315/.test(n)).join('|') === 'Cat 315 GC Excavator - 1234'
    && names(L.equipment)[0] === 'Cat 315 GC Excavator - 1234', L.equipment);
  assert('... and its 2027 hours went with it', (await q(`SELECT equipment FROM daily_tracking WHERE company_code=$1 AND date='2027-03-01'`, [CO]))[0].equipment === 'Cat 315 GC Excavator - 1234');
  r = await put('fct_lists', { employees: ['Bob', 'Al'], equipment: [{ name: N.cat315, unit_cost: 95, register: true }, { name: 'Pickup', unit_cost: 25 },
    { name: 'Compactor', unit_cost: 15 }, { name: 'Rental Lift', unit_cost: 40 }] }, await onVersion('fct_lists'));
  E = byName((await val('fct_lists')).equipment);
  assert('an old copy now: the first name and the retired one both handled, the kept ones kept', E['Cat 315 GC Excavator - 1234'] && !E[N.cat315] && !E.Pickup
    && E[N.ford] && E[N.mini] && E.Compactor && E['Rental Lift'], Object.keys(E));

  console.log('\nHistory and undo');
  r = await call('GET');
  const h = r.body.history;
  assert('history counts what each apply did to the lists', h[0].lists.turf && h[0].lists.turf.installed === 3
    && h[1].lists.turf.added === 2 && h[1].lists.turf.retired === 2 && h[1].lists.quarry.retired === 1, h.map(x => x.lists));
  r = await call('POST', { action: 'undo', batchId: h[0].id });
  assert('the newest undone', r.code === 200 && r.body.ok, r.body);
  E = byName((await val('fct_lists')).equipment);
  assert('the machine has its first name back', E[N.cat315] && !E['Cat 315 GC Excavator - 1234'], Object.keys(E));
  r = await call('POST', { action: 'undo', batchId: firstBatch });
  assert('the first undone', r.code === 200 && r.body.ok, r.body);
  L = await val('fct_lists');
  E = byName(L.equipment);
  assert('Turf: the old names and rates back; the machines it added off', E['Excavator 1'] && E['Excavator 1'].unit_cost === 90 && !E['Excavator 1'].register
    && E.Pickup && E.Pickup.unit_cost === 25 && E.Lowboy && !E[N.ford] && !E[N.mini] && !E[N.cat315], L.equipment);
  assert('... the edits made since kept (Compactor, Al)', E.Compactor && JSON.stringify(L.employees) === '["Bob","Al"]', L);
  P = await picker();
  assert('the picker table follows back', P.Pickup.active && P['Excavator 1'].active && P['Excavator 1'].c === 90 && !P[N.ford].active && !P[N.cat315].active, P);
  const pl2 = await val('fct_paving_lists');
  assert('Paving: the roller and Pickup back, the pickup off, the saw kept', names(pl2.equipment).sort().join('|') === ['Pickup', 'Roller 3', 'Saw'].sort().join('|')
    && byName(pl2.equipment)['Roller 3'].unit_cost === 70, pl2.equipment);
  assert('Kiewit: its list holds nothing again', names((await val('fct_kiewit_lists')).equipment).length === 0, await val('fct_kiewit_lists'));
  ql = await val('fct_quarry_lists');
  assert('Quarry: both machines back under their ids', ql.equipment.map(x => `${x.id}:${x.name}`).join('|') === 'q1:Crusher Loader|q2:Old Dozer', ql.equipment);
  qe = await q(`SELECT id, name FROM quarry_equipment WHERE company_code=$1 ORDER BY id`, [CO]);
  assert('... and in the quarry equipment table', qe.map(x => `${x.id}:${x.name}`).join('|') === 'q1:Crusher Loader|q2:Old Dozer', qe);
  r = await put('fct_lists', { employees: ['Bob'], equipment: [{ name: 'Pickup', unit_cost: 25 }, { name: 'Lowboy', unit_cost: 60 }] }, await onVersion('fct_lists'));
  assert('the lists are free again: a save goes as sent', r.code === 200 && names((await val('fct_lists')).equipment).join('|') === 'Pickup|Lowboy');

  console.log('\nA division\'s own rate on a register machine (Pinetree)');
  const listOp = (key, ops) => run(dataHandler, 'POST', { key }, { rid: `own-${Math.random().toString(36).slice(2)}`, ops });
  const JOBS = ['turf', 'paving', 'kiewit'];
  r = await call('POST', { action: 'preview', rows: ROWS, divisions: JOBS });
  r = await call('POST', { action: 'apply', rows: ROWS, divisions: JOBS, expectLastBatchId: r.body.lastBatchId });
  assert('the sheet applied again', r.code === 200 && r.body.applied, r.body);
  let K = byName((await val('fct_kiewit_lists')).equipment);
  assert('... Pinetree has the loader at 85 and the moving pickup at 30, from the sheet', K[N.volvo].unit_cost === 85 && K[N.ford].unit_cost === 30
    && K[N.volvo].register === true && !('own_rate' in K[N.volvo]), K);
  r = await listOp('fct_kiewit_lists', [{ op: 'set', list: 'equipment', match: N.volvo, fields: { unit_cost: 110 }, expect: { unit_cost: 85 } }]);
  const R1 = (r.body && r.body.results && r.body.results[0]) || {};
  K = byName((await val('fct_kiewit_lists')).equipment);
  assert('Pinetree sets the loader to 110: saved, marked its own, the sheet\'s 85 beside it', r.code === 200 && R1.status === 'ok'
    && K[N.volvo].unit_cost === 110 && K[N.volvo].own_rate === true && K[N.volvo].register_rate === 85 && K[N.volvo].register === true, { r: r.body, K });
  assert('... and the answer carries the entry as stored', R1.entry && R1.entry.unit_cost === 110 && R1.entry.own_rate === true && R1.entry.register_rate === 85, R1);
  r = await listOp('fct_kiewit_lists', [{ op: 'set', list: 'equipment', match: N.ford, fields: { unit_cost: 40 }, expect: { unit_cost: 30 } }]);
  K = byName((await val('fct_kiewit_lists')).equipment);
  assert('the pickup at 40 in Pinetree only: Turf and Paving keep the sheet\'s 30', K[N.ford].unit_cost === 40 && K[N.ford].own_rate === true
    && byName((await val('fct_lists')).equipment)[N.ford].unit_cost === 30 && byName((await val('fct_paving_lists')).equipment)[N.ford].unit_cost === 30, K);
  const words = [];
  for (const op of [{ op: 'rename', list: 'equipment', match: N.volvo, to: 'Loader 9' }, { op: 'remove', list: 'equipment', match: N.volvo },
    { op: 'set', list: 'equipment', match: N.volvo, fields: { unit_cost: 120, name: 'Loader 9' }, expect: { unit_cost: 110 } }]) {
    const x = await listOp('fct_kiewit_lists', [op]);
    const res0 = (x.body && x.body.results && x.body.results[0]) || {};
    words.push(x.code === 400 ? 'bad' : res0.status === 'refused' && /Rename or remove it on the Equipment Rename page; its rate can be changed/.test(res0.detail || '') ? 'refused' : `${x.code} ${res0.status}`);
  }
  K = byName((await val('fct_kiewit_lists')).equipment);
  assert('its name stays the sheet\'s: a rename and a remove refused in words; a set with anything but the rate not taken', words[0] === 'refused' && words[1] === 'refused'
    && words[2] !== 'ok' && K[N.volvo] && K[N.volvo].unit_cost === 110 && !K['Loader 9'], words);
  r = await put('fct_kiewit_lists', await val('fct_kiewit_lists'), await onVersion('fct_kiewit_lists'));
  K = byName((await val('fct_kiewit_lists')).equipment);
  assert('a whole save of the list as the page holds it keeps both rates', r.code === 200 && K[N.volvo].unit_cost === 110 && K[N.ford].unit_cost === 40, K);
  const ROWS_OWN = ROWS.map(x => (x.sheetRow === 5 ? { ...x, internalRate: 90 } : x));
  r = await call('POST', { action: 'preview', rows: ROWS_OWN, divisions: JOBS });
  const kv = r.body.lists.kiewit;
  assert('a new sheet with the loader at 90: the preview says Pinetree keeps its own two rates, and does not count them as re-priced',
    (kv.ownRates || []).length === 2 && kv.ownRates.some(o => o.name === N.volvo && o.rate === 110 && o.sheet === 90) && kv.ownRates.some(o => o.name === N.ford && o.rate === 40 && o.sheet === 30)
    && !kv.rates.some(x => x.name === N.volvo || x.name === N.ford), kv);
  r = await call('POST', { action: 'apply', rows: ROWS_OWN, divisions: JOBS, expectLastBatchId: r.body.lastBatchId });
  K = byName((await val('fct_kiewit_lists')).equipment);
  assert('loaded: Pinetree keeps 110 and 40, the sheet\'s new 90 beside the loader', r.code === 200 && K[N.volvo].unit_cost === 110 && K[N.volvo].register_rate === 90
    && K[N.ford].unit_cost === 40 && K[N.ford].register_rate === 30, K);
  r = await listOp('fct_kiewit_lists', [{ op: 'set', list: 'equipment', match: N.volvo, fields: { unit_cost: 90 }, expect: { unit_cost: 110 } }]);
  K = byName((await val('fct_kiewit_lists')).equipment);
  assert('Use sheet rate (the loader set to the sheet\'s 90): the marks come off', r.code === 200 && K[N.volvo].unit_cost === 90
    && !('own_rate' in K[N.volvo]) && !('register_rate' in K[N.volvo]) && K[N.volvo].register === true, K);
  const ROWS_OWN2 = ROWS.map(x => (x.sheetRow === 5 ? { ...x, internalRate: 95 } : x));
  r = await call('POST', { action: 'preview', rows: ROWS_OWN2, divisions: JOBS });
  r = await call('POST', { action: 'apply', rows: ROWS_OWN2, divisions: JOBS, expectLastBatchId: r.body.lastBatchId });
  K = byName((await val('fct_kiewit_lists')).equipment);
  assert('... and it follows the sheet again (95); the pickup keeps its 40', K[N.volvo].unit_cost === 95 && K[N.ford].unit_cost === 40, K);
  const LE = require(path.resolve(__dirname, '../api/lib/list-entries.js'));
  const shown = LE.shownEntry(LE.keyInfo('fct_kiewit_lists'), 'equipment', K[N.ford], true);
  assert('below level 3 neither rate is sent', shown && shown.name === N.ford && !('unit_cost' in shown) && !('register_rate' in shown), shown);
  const left = R.enforceInstall({ equipment: [{ name: 'Spare Loader', unit_cost: 50, register: true, own_rate: true, register_rate: 45 }] }, 'kiewit',
    { installed: [], retired: new Set() });
  assert('a machine the register no longer puts on the list keeps its rate, without the marks', JSON.stringify(left.equipment) === JSON.stringify([{ name: 'Spare Loader', unit_cost: 50 }]), left);

  await cleanup();
  await db.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async err => {
  console.error(err);
  try { await cleanup(); await db.end(); } catch { /* already closed */ }
  process.exit(1);
});
