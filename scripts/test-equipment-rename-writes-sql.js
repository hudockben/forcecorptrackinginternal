#!/usr/bin/env node
'use strict';
/**
 * After a rename, an old machine name cannot come back, over a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-equipment-rename-writes-sql.js
 *
 * People leave tabs open for days, and a phone files a timesheet off a picker
 * it loaded last week. After machines are renamed (api/equipment-rename.js),
 * every write path puts an old name through the aliases, so it is saved under
 * the new one. Checked here, through the real handlers:
 *
 *   - a stale Manage Lists save (old names, and an edit) keeps the edit and
 *     the new names — and is not refused as a wipe for "dropping" them;
 *   - a stale job save, a PATCH of assigned equipment, Inventory, the quarry's
 *     days, the Scheduler's bookings and crews (each booking by its own
 *     division; a name two divisions use left alone);
 *   - a daily row posted or upserted by its old name; the Trucking tab;
 *   - a timesheet's machines and truck, and split rows by the division they
 *     post to;
 *   - a division with no renames, a company with none, and keys that name no
 *     machine are saved exactly as sent;
 *   - the Turf picker table follows the list: a name the list drops goes off
 *     the picker (the half-typed names Manage Lists' per-keystroke saves left
 *     behind), comes back on when listed again, and an empty list takes
 *     nothing off.
 *
 * Only this test's rows (company TESTEQWR) are written, and they are taken off.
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
const CO = 'TESTEQWR';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600) : ''}`); }
}

const db = new Client({ connectionString: url });
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return db.query(strings, vals[0] || []).then(r => r.rows);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return db.query(text, vals).then(r => r.rows);
};

const PAYLOAD = { companyCode: CO, isPlatformAdmin: true, userId: 1, username: 'tester', role: 'admin',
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
const dataHandler = require(path.resolve(__dirname, '../api/data/[key].js'));
const dailyHandler = require(path.resolve(__dirname, '../api/daily-rows.js'));
const truckingHandler = require(path.resolve(__dirname, '../api/trucking.js'));
const R = require(path.resolve(__dirname, '../api/lib/equipment-rename.js'));
const { syncLists } = require(path.resolve(__dirname, '../api/lib/sync-normalized.js'));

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
const put = (key, value, extra) => run(dataHandler, 'PUT', { key }, Object.assign({ value }, extra || {}));
const patch = (key, fields, extra) => run(dataHandler, 'PATCH', { key }, Object.assign({ fields }, extra || {}));

const q = (text, params) => db.query(text, params || []).then(r => r.rows);
const sqlTag = neonShim();
const val = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:${key}`]); return r.length ? r[0].value : undefined; };
// A change to a stored job record names the version it was read at (G1b),
// the version a read with versions=1 hands out.
const onVersion = async key => {
  const r = await q(`SELECT ${require(path.resolve(__dirname, '../api/lib/job-version.js')).VERSION_SQL} AS version FROM app_data WHERE key = $1`, [`${CO}:${key}`]);
  return { baseVersion: r.length ? r[0].version : null };
};
const seed = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [`${CO}:${key}`, JSON.stringify(value)]);
const alias = (division, old, to) => q(`INSERT INTO equipment_aliases (company_code, division, old_norm, old_name, new_name) VALUES ($1, $2, $3, $4, $5)`,
  [CO, division, R.normName(old), old, to]);

async function cleanup() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${CO}:%`]);
  for (const t of ['equipment_aliases', 'equipment_list', 'daily_tracking', 'trucking_entries', 'quarry_equipment', 'quarry_daily_entries',
                   'employees', 'suppliers', 'inventory_items', 'projects', 'bid_items']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* table absent here */ }
  }
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}

(async () => {
  await db.connect();
  await cleanup();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Writes test', '{turf,paving,kiewit,quarry}')`, [CO]);

  console.log('\nNo renames yet: saves go as sent');
  const plain = { employees: ['Bob', 'Al'], equipment: [{ name: 'Excavator 1', unit_cost: 95 }, 'Skid Steer', 'Laser'], suppliers: ['A', 'B'] };
  let r = await put('fct_lists', plain);
  assert('a list save with no aliases is stored as sent', r.code === 200 && JSON.stringify((await val('fct_lists')).equipment) === JSON.stringify(plain.equipment), r);

  // The rename, as its aliases: Turf's Excavator 1 and Skid Steer, Paving's
  // Excavator 1 (another machine), Quarry's loader.
  await seed('fct_lists', { ...plain, equipment: [{ name: 'Cat 315 Excavator - 1234', unit_cost: 95 }, 'Bobcat S650 Skid Steer - 9999', 'Laser'] });
  await seed('fct_paving_lists', { equipment: ['Cat 320 Excavator - 5678', 'Roller 3'] });
  await alias('turf', 'Excavator 1', 'Cat 315 Excavator - 1234');
  await alias('turf', 'Skid Steer', 'Bobcat S650 Skid Steer - 9999');
  await alias('paving', 'Excavator 1', 'Cat 320 Excavator - 5678');
  await alias('quarry', 'Crusher Loader', 'Cat 950 Loader - 3333');

  // A stale copy saved whole on the version it read. G5 changed these saves
  // from ones naming no version: from G5 a whole save of a list naming none
  // is taken only where there is no list yet (create-only), and only from a
  // page of build 8 (MIN_LIST_REV), which saves the lists whole only on a
  // version. The rename's rewrite is the same either way.
  console.log('\nA stale Manage Lists tab');
  r = await put('fct_lists', { ...plain, equipment: [{ name: 'Excavator 1', unit_cost: 99 }, 'skid steer', 'Laser', 'Compactor'] }, await onVersion('fct_lists'));
  const L = await val('fct_lists');
  assert('saved, not refused', r.code === 200, r);
  assert('old names saved as the new ones; its rate edit and its new machine kept', JSON.stringify(L.equipment)
    === JSON.stringify([{ name: 'Cat 315 Excavator - 1234', unit_cost: 99 }, 'Bobcat S650 Skid Steer - 9999', 'Laser', 'Compactor']), L.equipment);
  assert('employees and suppliers untouched', JSON.stringify(L.employees) === '["Bob","Al"]' && JSON.stringify(L.suppliers) === '["A","B"]', L);
  r = await put('fct_lists', { ...plain, equipment: ['Excavator 1', 'Cat 315 Excavator - 1234', 'Laser', 'Compactor', 'Skid Steer'] }, await onVersion('fct_lists'));
  assert('a list holding a machine by both names keeps it once', JSON.stringify((await val('fct_lists')).equipment)
    === JSON.stringify(['Cat 315 Excavator - 1234', 'Laser', 'Compactor', 'Bobcat S650 Skid Steer - 9999']), (await val('fct_lists')).equipment);
  r = await put('fct_paving_lists', { equipment: ['Excavator 1', 'Roller 3'] }, await onVersion('fct_paving_lists'));
  assert('Paving\'s list by Paving\'s aliases', JSON.stringify((await val('fct_paving_lists')).equipment) === '["Cat 320 Excavator - 5678","Roller 3"]');
  r = await put('fct_kiewit_lists', { equipment: ['Excavator 1'] }, await onVersion('fct_kiewit_lists'));
  assert('Kiewit has no renames: "Excavator 1" saved as sent', JSON.stringify((await val('fct_kiewit_lists')).equipment) === '["Excavator 1"]');

  console.log('\nJobs, Inventory, the quarry, the Scheduler');
  const job = { id: '1', name: 'Job 1', assigned_equipment: ['Excavator 1', 'Laser'],
    ppSchedule: { '01||A': { '2027-03-01': { equipment: ['Skid Steer'], crew: { Bob: 'Excavator 1' }, employees: ['Bob'] } } } };
  await seed('fct_projects_index', { ids: ['1'], _ts: 1 });
  r = await put('fct_project_1', job);
  const j = await val('fct_project_1');
  assert('a stale job save: assigned equipment and the planner by their new names', r.code === 200
    && JSON.stringify(j.assigned_equipment) === '["Cat 315 Excavator - 1234","Laser"]'
    && j.ppSchedule['01||A']['2027-03-01'].equipment[0] === 'Bobcat S650 Skid Steer - 9999'
    && j.ppSchedule['01||A']['2027-03-01'].crew.Bob === 'Cat 315 Excavator - 1234', { code: r.code, j });
  r = await patch('fct_project_1', { assigned_equipment: ['Skid Steer'] }, await onVersion('fct_project_1'));
  assert('a PATCH of assigned equipment by the new name', r.code === 200 && JSON.stringify((await val('fct_project_1')).assigned_equipment) === '["Bobcat S650 Skid Steer - 9999"]', r);
  await seed('fct_paving_project_9', { id: '9', assigned_equipment: [] });
  r = await put('fct_paving_project_9', { id: '9', assigned_equipment: ['Excavator 1'] }, await onVersion('fct_paving_project_9'));
  assert('a Paving job by Paving\'s aliases', JSON.stringify((await val('fct_paving_project_9')).assigned_equipment) === '["Cat 320 Excavator - 5678"]');
  r = await put('fct_inventory', [{ id: 'i1', equipment: 'Turf Machine' }, { id: 'i2', equipment: 'excavator 1' }]);
  const inv = await val('fct_inventory');
  assert('Inventory by its new names', r.code === 200 && inv[0].equipment === 'Turf Machine' && inv[1].equipment === 'Cat 315 Excavator - 1234', inv);
  r = await put('fct_quarry_daily', [{ id: 'd1', equipmentId: 'q1', equipmentName: 'Crusher Loader', hours: 8 }]);
  assert('the quarry\'s days by the new name', (await val('fct_quarry_daily'))[0].equipmentName === 'Cat 950 Loader - 3333');
  await seed('fct_scheduler_assignments', { version: 1, assignments: {}, siteTimes: {} });
  r = await put('fct_scheduler_assignments', { version: 1, siteTimes: {}, assignments: { '2027-03-01': [
    { id: 'b1', resource: 'Excavator 1', kind: 'equip', division: 'turf', jobId: '1', costCode: '01' },
    { id: 'b2', resource: 'Excavator 1', kind: 'equip', division: 'paving', jobId: '9', costCode: '02' },
    { id: 'b3', resource: 'Cat 315 Excavator - 1234', kind: 'equip', division: 'turf', jobId: '1', costCode: '01' },
    { id: 'b4', resource: 'Excavator 1', kind: 'emp', division: 'turf', jobId: '1' },
  ] } });
  const bookings = (await val('fct_scheduler_assignments')).assignments['2027-03-01'];
  const bk = Object.fromEntries(bookings.map(b => [b.id, b]));
  assert('Scheduler: each booking by its own division\'s aliases', bk.b1.resource === 'Cat 315 Excavator - 1234' && bk.b2.resource === 'Cat 320 Excavator - 5678', bookings);
  assert('Scheduler: a booking the rename makes a duplicate of another is kept once', !bk.b3 && bookings.length === 3, bookings);
  assert('Scheduler: a person is not a machine', bk.b4.resource === 'Excavator 1', bk.b4);
  r = await put('fct_scheduler_crews', { version: 1, crews: [{ id: 'c1', members: [{ name: 'Skid Steer', kind: 'equip' }, { name: 'Excavator 1', kind: 'equip' }] }] });
  const crew = (await val('fct_scheduler_crews')).crews[0].members;
  assert('crews: Skid Steer (Turf\'s alone) renamed; Excavator 1 (two machines) left', crew[0].name === 'Bobcat S650 Skid Steer - 9999' && crew[1].name === 'Excavator 1', crew);
  r = await put('fct_fin_settings', { note: 'Excavator 1' });
  assert('a key that names no machine is saved as sent', r.code === 200 && JSON.stringify(await val('fct_fin_settings')) === '{"note":"Excavator 1"}', r);

  console.log('\nDaily rows and the Trucking tab');
  await seed('fct_project_7', { id: '7', name: 'Job 7' });
  r = await run(dailyHandler, 'POST', { division: 'turf' }, { projectId: '7', rows: [
    { id: 'r1', date: '2026-12-01', field_type: 'equipment', equipment: 'Excavator 1', equip_hours: 4 },
    { id: 'r2', date: '2026-12-01', field_type: 'equipment', equipment: 'Laser', equip_hours: 1 }] });
  let rows = await q(`SELECT row_id, equipment FROM daily_tracking WHERE company_code=$1 ORDER BY row_id`, [CO]);
  assert('posted rows: the old name saved as the new, the other as sent', r.code === 200 && rows[0].equipment === 'Cat 315 Excavator - 1234' && rows[1].equipment === 'Laser', { r, rows });
  r = await run(dailyHandler, 'PUT', { division: 'turf', id: 'r2' }, { projectId: '7', row: { date: '2026-12-01', field_type: 'equipment', equipment: 'skid steer', equip_hours: 2 } });
  rows = await q(`SELECT row_id, equipment FROM daily_tracking WHERE company_code=$1 ORDER BY row_id`, [CO]);
  assert('an upserted row by the new name', r.code === 200 && rows[1].equipment === 'Bobcat S650 Skid Steer - 9999', { r, rows });
  r = await run(dailyHandler, 'POST', { division: 'kiewit' }, { projectId: '7', rows: [{ id: 'r3', date: '2026-12-01', equipment: 'Excavator 1' }] });
  rows = await q(`SELECT equipment FROM daily_tracking WHERE company_code=$1 AND row_id='r3'`, [CO]);
  assert('a Kiewit row (no renames there) as sent', rows.length === 0 || rows[0].equipment === 'Excavator 1', { r, rows });
  r = await run(truckingHandler, 'PUT', { division: 'turf' }, { truckingEntries: [{ id: 'tr1', truck_type: 'Skid Steer', loads: '2' }] });
  assert('the Trucking tab by the new name, blob and table', r.code === 200 && (await val('fct_trucking:turf'))[0].truck_type === 'Bobcat S650 Skid Steer - 9999'
    && (await q(`SELECT truck_type FROM trucking_entries WHERE company_code=$1`, [CO]))[0].truck_type === 'Bobcat S650 Skid Steer - 9999', r);

  console.log('\nTimesheets and payroll splits');
  const entry = { division: 'turf', equipment_used: [{ name: 'Excavator 1', hours: 4 }, { name: 'Laser', hours: 1 }], truck_unit: 'Skid Steer' };
  await R.renameEntry(sqlTag, CO, entry);
  assert('an entry\'s machines and truck by their new names, hours kept', JSON.stringify(entry.equipment_used) === JSON.stringify([{ name: 'Cat 315 Excavator - 1234', hours: 4 }, { name: 'Laser', hours: 1 }])
    && entry.truck_unit === 'Bobcat S650 Skid Steer - 9999', entry);
  const pentry = { division: 'paving', equipment_used: [{ name: 'Excavator 1', hours: 2 }], truck_unit: null };
  await R.renameEntry(sqlTag, CO, pentry);
  assert('a Paving entry by Paving\'s', pentry.equipment_used[0].name === 'Cat 320 Excavator - 5678', pentry);
  const dentry = { division: 'trucking', equipment_used: null, truck_unit: 'Excavator 1' };
  await R.renameEntry(sqlTag, CO, dentry);
  assert('a Trucking entry\'s unit (not renamed by this pass) as sent', dentry.truck_unit === 'Excavator 1', dentry);
  const split = await R.renameSplitRows(sqlTag, CO, [
    { equipment: 'Excavator 1', hours: 2 }, { equipment: 'Excavator 1', hours: 2, dest: { division: 'paving', job_id: '9' } },
    { equipment: '', hours: 1 }, { equipment: 'Excavator 1', dest: { division: 'dust' } }], 'turf');
  assert('split rows by the division each posts to', split[0].equipment === 'Cat 315 Excavator - 1234' && split[1].equipment === 'Cat 320 Excavator - 5678'
    && split[2].equipment === '' && split[3].equipment === 'Excavator 1', split);

  console.log('\nThe Turf picker table follows the list');
  // Through the real save, as Manage Lists does it: before, the upsert's
  // conflict target missed the table's partial index and every sync failed.
  await q(`DELETE FROM equipment_list WHERE company_code=$1`, [CO]);
  await syncLists(sqlTag, CO, { equipment: [{ name: 'Excavator 1', unit_cost: 95 }] });
  await syncLists(sqlTag, CO, { equipment: [{ name: 'Excavator 1', unit_cost: 97 }] });
  const once = await q(`SELECT name, unit_cost::float8 AS c FROM equipment_list WHERE company_code=$1`, [CO]);
  assert('a second sync of the same machine updates it (the upsert finds the partial index)', once.length === 1 && once[0].c === 97, once);
  await q(`DELETE FROM equipment_list WHERE company_code=$1`, [CO]);
  for (const typed of ['E', 'Ex', 'Exca', 'Excavator 2']) {
    await syncLists(sqlTag, CO, { equipment: ['Laser', { name: typed, unit_cost: 50 }] });
  }
  let picker = await q(`SELECT name, active FROM equipment_list WHERE company_code=$1 ORDER BY name`, [CO]);
  assert('half-typed names go off the picker; the finished name and the rest stay', picker.filter(p => p.active).map(p => p.name).join('|') === 'Excavator 2|Laser', picker);
  assert('... kept as rows, not deleted', picker.length === 5, picker);
  await syncLists(sqlTag, CO, { equipment: ['Laser', 'Exca'] });
  picker = await q(`SELECT name, active FROM equipment_list WHERE company_code=$1 AND active ORDER BY name`, [CO]);
  assert('a name listed again comes back on', picker.map(p => p.name).join('|') === 'Exca|Laser', picker);
  await syncLists(sqlTag, CO, { equipment: [] });
  await syncLists(sqlTag, CO, { employees: ['Bob'] });
  picker = await q(`SELECT name FROM equipment_list WHERE company_code=$1 AND active ORDER BY name`, [CO]);
  assert('a list with no machines, or none at all, takes nothing off', picker.map(p => p.name).join('|') === 'Exca|Laser', picker);

  await cleanup();
  await db.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async err => {
  console.error(err);
  try { await cleanup(); await db.end(); } catch { /* already gone */ }
  process.exit(1);
});
