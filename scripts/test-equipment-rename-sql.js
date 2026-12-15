#!/usr/bin/env node
'use strict';
/**
 * Renaming machines from the equipment register, over a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-equipment-rename-sql.js
 *
 * Every record of a machine names it as plain text, so a rename has to reach
 * all of them at once or the machine's history splits in two. Checked here,
 * through the real handler (api/equipment-rename.js) and its statements:
 *
 *   - the preview says what each old name carries (list, daily rows and
 *     hours, timesheets, jobs, planned days) and what stops a rename;
 *   - a rename of one division (Turf) renames its list (both arrays; the
 *     sheet's rate where it gives one, else the list's; each machine marked
 *     as the register's — the install itself is test-equipment-install-sql.js),
 *     the Timesheet picker's table (old name off, new name on at
 *     the list's rate), its daily rows (spacing and case folded), its
 *     timesheets (machines, truck, split rows, sent rows — a split row sent to
 *     Paving left alone), its job records (assigned equipment, Projection
 *     Planner equipment and crew), the projects mirror, Inventory and the
 *     Trucking tab with its table, its Scheduler bookings — and nothing of
 *     Paving's, whose "Excavator 1" is another machine;
 *   - the job index is stamped so open job pages re-read;
 *   - every value changed is copied first (equipment_rename_backup);
 *   - the old names become aliases, and the register keeps each machine with
 *     its VIN; a Fuel Admin truck with no VIN gets the sheet's;
 *   - a second rename (Paving, Kiewit, Quarry) reaches the quarry's list,
 *     table, days and day table, and the Scheduler's crews;
 *   - a rename checked before another landed is refused, and nothing moves;
 *   - a rename that fails half way changes nothing (one transaction);
 *   - Undo renames back, newest first, and its aliases point the other way;
 *   - only a company admin may rename.
 *
 * Only this test's rows (company TESTEQREN) are written, and they are taken off.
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
const CO = 'TESTEQREN';
let UID = [];

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600) : ''}`); }
}

const db = new Client({ connectionString: url });
// The driver's queries are lazy until awaited, and sql.transaction runs a
// list of them as one transaction; the shim keeps both.
let failOn = null;   // a statement text fragment to fail, once, inside a transaction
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
    await db.query('BEGIN');
    try {
      const out = [];
      for (const q of queries) {
        if (failOn && q._text.includes(failOn)) { failOn = null; throw new Error('connection lost (test)'); }
        out.push((await db.query(q._text, q._params)).rows);
      }
      await db.query('COMMIT');
      return out;
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    }
  };
  return sql;
};

let PAYLOAD = { companyCode: CO, userId: 1, username: 'tester', role: 'admin', isPlatformAdmin: false,
  divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin', quarry: 'admin' } };
const AUTH = path.resolve(__dirname, '../api/lib/auth.js');
const realAuth = require(AUTH);
const authStub = Object.assign({}, realAuth, { requireAuth: async () => PAYLOAD });
const orig = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === AUTH) return authStub;
  return orig.apply(this, arguments);
};
process.env.DATABASE_URL = url;
const handler = require(path.resolve(__dirname, '../api/equipment-rename.js'));

const call = (method, body) => new Promise((resolve, reject) => {
  const req = { method, query: {}, headers: { authorization: 'Bearer t' }, body: body || {} };
  const res = {
    setHeader() {}, status(c) { this._c = c; return this; },
    json(o) { resolve({ code: this._c || 200, body: o }); return this; },
    end() { resolve({ code: this._c || 200, body: null }); return this; },
  };
  Promise.resolve(handler(req, res)).catch(reject);
});

const q = (text, params) => db.query(text, params || []).then(r => r.rows);
const val = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:${key}`]); return r.length ? r[0].value : undefined; };
const seed = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 day')
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [`${CO}:${key}`, JSON.stringify(value)]);

async function cleanup() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${CO}:%`]);
  for (const t of ['equipment_rename_backup', 'equipment_aliases', 'equipment_units', 'equipment_list', 'daily_tracking',
                   'timesheet_entries', 'projects', 'trucking_entries', 'quarry_equipment', 'quarry_daily_entries', 'fuel_vehicles']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]);
  }
  await q(`DELETE FROM equipment_rename_batches WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}

const TURF_LIST = {
  employees: ['Bob'],
  equipment: [{ name: 'Excavator 1', unit_cost: '95' }, 'Skid Steer', { name: 'Tri-Axle 12', unit_cost: 80 }, { name: 'Ford F-250 Pickup', unit_cost: 20 }, { name: 'Turf Machine', unit_cost: 5 }],
  equipmentList: ['Excavator 1', 'Skid Steer'],
};
const PLAN = { '01||A': { '2027-03-01': { employees: ['Bob'], equipment: ['Excavator 1', 'Laser'], crew: { Bob: 'Skid Steer', Al: 'Laser' } } } };
const SCHED = { version: 1, siteTimes: { '2027-03-01': { 'turf::1': '7:00' } }, assignments: { '2027-03-01': [
  { id: 'b1', resource: 'Excavator 1', kind: 'equip', division: 'turf', jobId: '1', costCode: '01' },
  { id: 'b2', resource: 'Excavator 1', kind: 'equip', division: 'paving', jobId: '9', costCode: '02' },
  { id: 'b3', resource: 'Roller 3', kind: 'equip', division: 'turf', jobId: '1', costCode: '01' },
  { id: 'b4', resource: 'Excavator 1', kind: 'emp', division: 'turf', jobId: '1' },
] } };
const CREWS = { version: 1, crews: [{ id: 'c1', name: 'Paving crew', members: [{ name: 'Roller 3', kind: 'equip' }, { name: 'Excavator 1', kind: 'equip' }, { name: 'Bob', kind: 'emp' }] }] };

async function seedAll() {
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Rename test', '{turf,paving,kiewit,quarry}')`, [CO]);
  const users = await q(`INSERT INTO users (username, company_code, password_hash) VALUES ('eqren_bob', $1, 'x'), ('eqren_al', $1, 'x') RETURNING id`, [CO]);
  UID = users.map(u => u.id);
  await seed('fct_lists', TURF_LIST);
  await seed('fct_paving_lists', { equipment: [{ name: 'Excavator 1', unit_cost: 120 }, 'Roller 3'] });
  await seed('fct_kiewit_lists', { equipment: ['Loader 2'] });
  await seed('fct_quarry_lists', { equipment: [{ id: 'q1', name: 'Crusher Loader' }], products: ['57 stone'] });
  await seed('fct_quarry_daily', [{ id: 'd1', equipmentId: 'q1', equipmentName: 'Crusher Loader', hours: 8 }, { id: 'd2', equipmentId: 'q9', equipmentName: 'Other', hours: 1 }]);
  await seed('fct_project_1', { id: '1', name: 'Job 1', assigned_equipment: ['Excavator 1', 'Skid Steer', 'Laser'], ppSchedule: PLAN });
  await seed('fct_project_2', { id: '2', name: 'Job 2', assigned_equipment: ['Laser'] });
  await seed('fct_paving_project_9', { id: '9', name: 'Paving job', assigned_equipment: ['Excavator 1'] });
  await seed('fct_projects_index', { ids: ['1', '2'], _ts: 1 });
  await seed('fct_paving_projects_index', { ids: ['9'], _ts: 1 });
  await seed('fct_inventory', [{ id: 'i1', equipment: 'Turf Machine' }, { id: 'i2', equipment: 'EXCAVATOR 1' }]);
  await seed('fct_trucking:turf', [{ id: 'tr1', truck_type: 'Tri-Axle 12', loads: '3' }]);
  await seed('fct_scheduler_assignments', SCHED);
  await seed('fct_scheduler_crews', CREWS);
  for (const [name, cost] of [['Excavator 1', 95], ['Skid Steer', 0], ['Tri-Axle 12', 80], ['Ford F-250 Pickup', 20], ['Turf Machine', 5]]) {
    await q(`INSERT INTO equipment_list (company_code, name, unit_cost, active) VALUES ($1, $2, $3, TRUE)`, [CO, name, cost]);
  }
  const row = (division, equipment, hours) => q(
    `INSERT INTO daily_tracking (company_code, division, date, equipment, equip_hours, updated_at) VALUES ($1, $2, '2026-11-02', $3, $4, NOW() - interval '1 day')`,
    [CO, division, equipment, hours]);
  await row('turf', 'excavator  1', 6);
  await row('turf', 'Excavator 1', 2);
  await row('turf', 'Skid Steer', 3);
  await row('turf', 'Laser', 1);
  await row('paving', 'Excavator 1', 5);
  await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, division, equipment_used, truck_unit, proposed_split, split_destinations)
           VALUES ($1, $5, 'bob', 'daily', '2026-11-02', 'turf', $2::jsonb, 'Tri-Axle 12', $3::jsonb, $4::jsonb)`,
    [CO, JSON.stringify([{ name: 'Excavator 1', hours: 4 }, { name: 'Laser', hours: 1 }]),
     JSON.stringify([{ equipment: 'Excavator 1', hours: 2 }, { equipment: 'Excavator 1', hours: 2, dest: { division: 'paving' } }]),
     JSON.stringify([{ equipment: 'Skid Steer', hours: 1 }]), UID[0]]);
  await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, division, equipment_used)
           VALUES ($1, $3, 'al', 'daily', '2026-11-02', 'paving', $2::jsonb)`, [CO, JSON.stringify([{ name: 'Excavator 1', hours: 5 }]), UID[1]]);
  await q(`INSERT INTO projects (id, company_code, name, assigned_equipment) VALUES ('1', $1, 'Job 1', $2::jsonb)`, [CO, JSON.stringify(['Excavator 1', 'Laser'])]);
  await q(`INSERT INTO trucking_entries (id, company_code, division, truck_type) VALUES ('tr1-${CO}', $1, 'turf', 'Tri-Axle 12')`, [CO]);
  await q(`INSERT INTO quarry_equipment (id, company_code, name) VALUES ('q1', $1, 'Crusher Loader')`, [CO]);
  await q(`INSERT INTO quarry_daily_entries (id, company_code, equipment_name) VALUES ('d1', $1, 'Crusher Loader')`, [CO]);
  await q(`INSERT INTO fuel_vehicles (company_code, truck_number, vin) VALUES ($1, 12, NULL), ($1, 14, '1M2AX04C0EM000014')`, [CO]);
}

const ROWS = [
  { sheetRow: 2, make: 'Cat', model: '315', type: 'Excavator', vin: '1CAT315EXC0001234', homeDivision: 'Turf', current: { turf: 'Excavator 1' }, internalRate: '$95.00', annualPayment: '30,000' },
  { sheetRow: 3, make: 'Cat', model: '320', type: 'Excavator', vin: '1CAT320EXC0005678', homeDivision: 'Paving', current: { paving: 'Excavator 1' } },
  { sheetRow: 4, make: 'Bobcat', model: 'S650', type: 'Skid Steer', vin: 'ABOBCATS650009999', current: { turf: 'Skid Steer' } },
  { sheetRow: 5, make: 'Mack', model: 'Granite', type: 'Tri-Axle', vin: '1M2GR0000TRI04321', current: { turf: 'Tri-Axle 12' }, fuelTruck: '12' },
  { sheetRow: 6, make: 'Ford', model: 'F-250', type: 'Pickup', vin: '1FTF250PICKUP1111', current: { turf: 'Ford F-250 Pickup' }, fuelTruck: '14' },
  { sheetRow: 7, make: 'Volvo', model: 'L60', type: 'Loader', vin: 'VOLVOL60LOADR2222', current: { kiewit: 'Loader 2' } },
  { sheetRow: 8, make: 'Cat', model: '950', type: 'Loader', vin: 'CAT950LOADER03333', current: { quarry: 'Crusher Loader' } },
  { sheetRow: 9, make: 'Hamm', model: 'HD12', type: 'Roller', vin: 'HAMMHD12ROLLR4444', current: { paving: 'Roller 3' } },
  { sheetRow: 10, make: 'Intl', model: '7400', type: 'Water Truck', vin: 'INTL7400WATER5555', current: { dust: 'Water Truck 1' } },
  { sheetRow: 11 },
];

(async () => {
  await db.connect();
  await cleanup();
  await seedAll();

  console.log('\nOnly a company admin');
  PAYLOAD = { ...PAYLOAD, role: 'user' };
  let r = await call('POST', { action: 'preview', rows: ROWS, divisions: ['turf'] });
  assert('a non-admin is refused (403)', r.code === 403, r);
  PAYLOAD = { ...PAYLOAD, role: 'admin' };

  console.log('\nGET before any rename');
  r = await call('GET');
  assert('answers the divisions open to the admin, and Dust as later', r.code === 200 && r.body.divisions.map(d => d.key).join() === 'turf,paving,kiewit,quarry'
    && r.body.later.some(d => d.key === 'dust'), r.body);
  assert('no batch yet, nothing to undo', r.body.lastBatchId === null && r.body.undoable === null, r.body);

  console.log('\nPreview, Turf only');
  r = await call('POST', { action: 'preview', rows: ROWS, divisions: ['turf'] });
  const pv = r.body;
  assert('preview answers 200 with no problems', r.code === 200 && pv.problems.length === 0, pv.problems);
  assert('can apply', pv.canApply === true, pv);
  const exc = pv.rows.find(x => x.sheetRow === 2).renames.find(x => x.division === 'turf');
  assert('Excavator 1 on Turf: on the list, 2 daily rows (spacing folded), 8 hours', exc.onList && exc.rows === 2 && exc.hours === 8, exc);
  assert('... a timesheet, a job, and its planned days and bookings', exc.entries === 1 && exc.jobs === 1 && exc.planned === 2, exc);
  assert('... its inventory entry (case folded)', exc.other === 1, exc);
  const pav = pv.rows.find(x => x.sheetRow === 3).renames[0];
  assert('Paving\'s row is shown as not renamed this time', pav.notThisTime === true, pav);
  assert('the Dust row is said to wait for a later pass', pv.warnings.some(w => /Dust is not renamed by this pass/.test(w.message)), pv.warnings);
  assert('Turf Machine on Turf\'s list is unclaimed', (pv.unclaimed.turf || []).includes('Turf Machine'), pv.unclaimed);
  assert('nothing of Paving\'s is listed as unclaimed on a Turf-only preview', !pv.unclaimed.paving, pv.unclaimed);
  assert('totals: 4 Turf renames', pv.totals.turf && pv.totals.turf.renames === 4, pv.totals);
  assert('one Fuel Admin VIN to fill (truck 12); truck 14 already has one that differs', pv.fuelVins === 1
    && pv.warnings.some(w => /truck #14 has VIN/.test(w.message)), pv.warnings);
  assert('a preview changes nothing', (await val('fct_lists')).equipment[0].name === 'Excavator 1');

  console.log('\nApply refused without a check, or over a stale one');
  r = await call('POST', { action: 'apply', rows: ROWS, divisions: ['turf'] });
  assert('apply without expectLastBatchId is refused (400)', r.code === 400, r.body);
  r = await call('POST', { action: 'apply', rows: ROWS, divisions: ['turf'], expectLastBatchId: '999' });
  assert('apply over a different last batch is refused (409 stale)', r.code === 409 && r.body.stale === true, r.body);

  console.log('\nA rename that fails half way changes nothing');
  failOn = 'UPDATE timesheet_entries';
  r = await call('POST', { action: 'apply', rows: ROWS, divisions: ['turf'], expectLastBatchId: null });
  assert('the failure is answered (500), saying nothing was changed', r.code === 500 && /Nothing was changed/.test(r.body.error), r.body);
  assert('the list is as it was', (await val('fct_lists')).equipment[0].name === 'Excavator 1');
  assert('the daily rows are as they were', (await q(`SELECT COUNT(*)::int n FROM daily_tracking WHERE company_code=$1 AND equipment ILIKE 'cat%'`, [CO]))[0].n === 0);
  assert('no batch, no backup, no alias was left', (await q(`SELECT (SELECT COUNT(*) FROM equipment_rename_batches WHERE company_code=$1)
      + (SELECT COUNT(*) FROM equipment_rename_backup WHERE company_code=$1) + (SELECT COUNT(*) FROM equipment_aliases WHERE company_code=$1) AS n`, [CO]))[0].n === '0');

  console.log('\nApply, Turf only');
  r = await call('POST', { action: 'apply', rows: ROWS, divisions: ['turf'], expectLastBatchId: null });
  assert('applied (200) with a batch id', r.code === 200 && r.body.applied === true && /^\d+$/.test(r.body.batchId), r.body);
  const turfBatch = r.body.batchId;
  const counts = r.body.counts || {};
  assert('counts: 3 daily rows renamed on Turf (Excavator ×2, Skid Steer)', counts['turf.daily_rows'] === 3, counts);

  const L = await val('fct_lists');
  assert('Turf list renamed, at the sheet\'s rate, order kept, marked as the register\'s', L.equipment[0].name === 'Cat 315 Excavator - 1234'
    && L.equipment[0].unit_cost === 95 && L.equipment[0].register === true
    && L.equipment[1].name === 'Bobcat S650 Skid Steer - 9999' && L.equipment[1].register === true
    && L.equipment[2].name === 'Mack Granite Tri-Axle - 4321' && L.equipment[2].unit_cost === 80, L.equipment);
  assert('Turf Machine left alone; employees untouched', L.equipment[4].name === 'Turf Machine' && L.employees[0] === 'Bob', L);
  assert('the old equipmentList array is renamed too', L.equipmentList.join('|') === 'Cat 315 Excavator - 1234|Bobcat S650 Skid Steer - 9999', L.equipmentList);
  const el = await q(`SELECT name, unit_cost::float8 AS c, active FROM equipment_list WHERE company_code=$1 ORDER BY name`, [CO]);
  const elBy = Object.fromEntries(el.map(x => [x.name, x]));
  assert('picker table: old name off', elBy['Excavator 1'] && elBy['Excavator 1'].active === false, el);
  assert('picker table: new name on, at the list\'s rate', elBy['Cat 315 Excavator - 1234'] && elBy['Cat 315 Excavator - 1234'].active && elBy['Cat 315 Excavator - 1234'].c === 95, el);
  assert('picker table: untouched names stay on', elBy['Turf Machine'].active === true, el);

  const dt = await q(`SELECT division, equipment, updated_at > NOW() - interval '1 hour' AS fresh FROM daily_tracking WHERE company_code=$1 ORDER BY division, equip_hours`, [CO]);
  const turfRows = dt.filter(x => x.division === 'turf').map(x => x.equipment);
  assert('Turf daily rows renamed, both spellings', turfRows.filter(x => x === 'Cat 315 Excavator - 1234').length === 2 && turfRows.includes('Bobcat S650 Skid Steer - 9999') && turfRows.includes('Laser'), turfRows);
  assert('renamed rows are stamped updated', dt.filter(x => x.equipment === 'Cat 315 Excavator - 1234').every(x => x.fresh), dt);
  assert('Paving\'s Excavator 1 daily row untouched', dt.find(x => x.division === 'paving').equipment === 'Excavator 1', dt);

  const ts = await q(`SELECT division, equipment_used, truck_unit, proposed_split, split_destinations FROM timesheet_entries WHERE company_code=$1 ORDER BY user_id`, [CO]);
  assert('Turf timesheet: machine renamed, hours and the other machine kept', JSON.stringify(ts[0].equipment_used) === JSON.stringify([{ name: 'Cat 315 Excavator - 1234', hours: 4 }, { name: 'Laser', hours: 1 }]), ts[0].equipment_used);
  assert('Turf timesheet: truck renamed', ts[0].truck_unit === 'Mack Granite Tri-Axle - 4321', ts[0].truck_unit);
  assert('split rows: Turf\'s renamed, the one sent to Paving left', ts[0].proposed_split[0].equipment === 'Cat 315 Excavator - 1234' && ts[0].proposed_split[1].equipment === 'Excavator 1', ts[0].proposed_split);
  assert('sent rows renamed', ts[0].split_destinations[0].equipment === 'Bobcat S650 Skid Steer - 9999', ts[0].split_destinations);
  assert('Paving timesheet untouched', ts[1].equipment_used[0].name === 'Excavator 1', ts[1].equipment_used);

  const j1 = await val('fct_project_1');
  assert('job: assigned equipment renamed, order kept', j1.assigned_equipment.join('|') === 'Cat 315 Excavator - 1234|Bobcat S650 Skid Steer - 9999|Laser', j1.assigned_equipment);
  const day = j1.ppSchedule['01||A']['2027-03-01'];
  assert('Projection Planner: equipment and crew machine renamed, the rest kept', day.equipment.join('|') === 'Cat 315 Excavator - 1234|Laser'
    && day.crew.Bob === 'Bobcat S650 Skid Steer - 9999' && day.crew.Al === 'Laser' && day.employees[0] === 'Bob', day);
  assert('a job naming no renamed machine is not rewritten', JSON.stringify((await val('fct_project_2')).assigned_equipment) === '["Laser"]');
  assert('Paving\'s job untouched', (await val('fct_paving_project_9')).assigned_equipment[0] === 'Excavator 1');
  const pj = await q(`SELECT assigned_equipment FROM projects WHERE company_code=$1`, [CO]);
  assert('projects mirror renamed', JSON.stringify(pj[0].assigned_equipment) === '["Cat 315 Excavator - 1234","Laser"]', pj[0]);
  assert('Turf job index stamped; Paving\'s not', (await val('fct_projects_index'))._ts > 1 && (await val('fct_paving_projects_index'))._ts === 1);

  const inv = await val('fct_inventory');
  assert('inventory: Excavator renamed, Turf Machine kept', inv[0].equipment === 'Turf Machine' && inv[1].equipment === 'Cat 315 Excavator - 1234', inv);
  assert('Trucking tab renamed', (await val('fct_trucking:turf'))[0].truck_type === 'Mack Granite Tri-Axle - 4321');
  assert('Trucking table renamed', (await q(`SELECT truck_type FROM trucking_entries WHERE company_code=$1`, [CO]))[0].truck_type === 'Mack Granite Tri-Axle - 4321');

  const sch = await val('fct_scheduler_assignments');
  const bk = Object.fromEntries(sch.assignments['2027-03-01'].map(b => [b.id, b]));
  assert('Scheduler: the Turf job\'s Excavator 1 booking renamed', bk.b1.resource === 'Cat 315 Excavator - 1234', bk.b1);
  assert('Scheduler: a Paving job\'s Excavator 1 left (another machine)', bk.b2.resource === 'Excavator 1', bk.b2);
  assert('Scheduler: a person called the same is not a machine', bk.b4.resource === 'Excavator 1', bk.b4);
  assert('Scheduler: site times kept', sch.siteTimes['2027-03-01']['turf::1'] === '7:00', sch.siteTimes);
  const crews1 = await val('fct_scheduler_crews');
  assert('crews: "Excavator 1" is two machines (Paving keeps one), so left', crews1.crews[0].members[1].name === 'Excavator 1', crews1);

  const bkp = await q(`SELECT source, row_key, before FROM equipment_rename_backup WHERE company_code=$1 AND batch_id=$2`, [CO, turfBatch]);
  const listCopy = bkp.find(b => b.source === 'app_data' && b.row_key === `${CO}:fct_lists`);
  assert('backup: the whole list as it was, once (not overwritten by the second array)', listCopy && listCopy.before.equipment[0].name === 'Excavator 1' && listCopy.before.equipmentList[0] === 'Excavator 1', listCopy);
  assert('backup: each renamed daily row\'s old name', bkp.filter(b => b.source === 'daily_tracking.equipment').map(b => b.before.equipment).sort().join('|') === 'Excavator 1|Skid Steer|excavator  1', bkp.filter(b => b.source === 'daily_tracking.equipment'));
  assert('backup: the job record as it was', bkp.some(b => b.row_key === `${CO}:fct_project_1` && b.before.assigned_equipment[0] === 'Excavator 1'));
  assert('backup: the timesheet columns as they were', bkp.some(b => b.source === 'timesheet_entries.truck_unit' && b.before.truck_unit === 'Tri-Axle 12')
    && bkp.some(b => b.source === 'timesheet_entries.equipment_used' && b.before.equipment_used[0].name === 'Excavator 1'));
  assert('backup: nothing copied that was not changed', !bkp.some(b => b.row_key === `${CO}:fct_project_2`) && !bkp.some(b => b.row_key === `${CO}:fct_paving_lists`));

  const al = await q(`SELECT division, old_norm, old_name, new_name FROM equipment_aliases WHERE company_code=$1 ORDER BY old_norm`, [CO]);
  assert('aliases: Turf\'s four old names, as spelled on the sheet', al.length === 4 && al.every(a => a.division === 'turf')
    && al.find(a => a.old_norm === 'excavator 1').new_name === 'Cat 315 Excavator - 1234' && al.find(a => a.old_norm === 'tri-axle 12').old_name === 'Tri-Axle 12', al);
  const units = await q(`SELECT unit_key, name, vin, internal_rate::float8 AS rate, annual_payment::float8 AS pay, app_names FROM equipment_units WHERE company_code=$1 ORDER BY name`, [CO]);
  assert('register: every machine on the sheet stored, keyed by VIN', units.length === 9 && units.every(u => u.unit_key === u.vin), units.map(u => u.unit_key));
  const u315 = units.find(u => u.vin === '1CAT315EXC0001234');
  assert('register: rate and payment read from "$95.00" and "30,000"', u315.rate === 95 && u315.pay === 30000, u315);
  assert('register: the Dust name is kept with the machine', units.find(u => u.vin === 'INTL7400WATER5555').app_names.dust === 'Water Truck 1');
  const fv = await q(`SELECT truck_number, vin FROM fuel_vehicles WHERE company_code=$1 ORDER BY truck_number`, [CO]);
  assert('Fuel Admin: truck 12 gets its VIN, truck 14 keeps its own', fv[0].vin === '1M2GR0000TRI04321' && fv[1].vin === '1M2AX04C0EM000014', fv);

  console.log('\nA second rename: Paving, Kiewit and Quarry');
  r = await call('POST', { action: 'preview', rows: ROWS, divisions: ['paving', 'kiewit', 'quarry'] });
  assert('preview answers the Turf batch as the last one', r.code === 200 && r.body.lastBatchId === turfBatch && r.body.problems.length === 0, r.body);
  const turfTwice = r.body.rows.find(x => x.sheetRow === 2).renames[0];
  assert('Turf\'s row is not renamed again', turfTwice.notThisTime === true);
  const stale = await call('POST', { action: 'apply', rows: ROWS, divisions: ['paving', 'kiewit', 'quarry'], expectLastBatchId: null });
  assert('apply checked before the Turf rename landed is refused, and nothing moves', stale.code === 409
    && (await val('fct_paving_lists')).equipment[0].name === 'Excavator 1', stale.body);
  r = await call('POST', { action: 'apply', rows: ROWS, divisions: ['paving', 'kiewit', 'quarry'], expectLastBatchId: turfBatch });
  assert('applied', r.code === 200 && r.body.applied, r.body);
  const secondBatch = r.body.batchId;
  const pl = (await val('fct_paving_lists')).equipment;
  assert('Paving list renamed (rate kept: the sheet gives none)', pl.length === 2
    && pl[0].name === 'Cat 320 Excavator - 5678' && pl[0].unit_cost === 120 && pl[0].register === true
    && pl[1].name === 'Hamm HD12 Roller - 4444' && pl[1].register === true && !('unit_cost' in pl[1]), pl);
  assert('Paving daily row, timesheet, job renamed', (await q(`SELECT equipment FROM daily_tracking WHERE company_code=$1 AND division='paving'`, [CO]))[0].equipment === 'Cat 320 Excavator - 5678'
    && (await q(`SELECT equipment_used FROM timesheet_entries WHERE company_code=$1 AND division='paving'`, [CO]))[0].equipment_used[0].name === 'Cat 320 Excavator - 5678'
    && (await val('fct_paving_project_9')).assigned_equipment[0] === 'Cat 320 Excavator - 5678');
  const ts2 = await q(`SELECT proposed_split FROM timesheet_entries WHERE company_code=$1 AND division='turf'`, [CO]);
  assert('the Turf entry\'s split row sent to Paving now renamed by Paving\'s map', ts2[0].proposed_split[1].equipment === 'Cat 320 Excavator - 5678'
    && ts2[0].proposed_split[0].equipment === 'Cat 315 Excavator - 1234', ts2[0].proposed_split);
  const sch2 = Object.fromEntries((await val('fct_scheduler_assignments')).assignments['2027-03-01'].map(b => [b.id, b]));
  assert('Scheduler: the Paving booking renamed by Paving', sch2.b2.resource === 'Cat 320 Excavator - 5678', sch2.b2);
  assert('Scheduler: Paving\'s roller booked on a Turf job renamed (Turf holds no "Roller 3")', sch2.b3.resource === 'Hamm HD12 Roller - 4444', sch2.b3);
  const crews2 = await val('fct_scheduler_crews');
  assert('crews: the roller renamed; "Excavator 1" still two machines, left', crews2.crews[0].members[0].name === 'Hamm HD12 Roller - 4444'
    && crews2.crews[0].members[1].name === 'Excavator 1' && crews2.crews[0].members[2].name === 'Bob', crews2);
  assert('Kiewit list renamed', (await val('fct_kiewit_lists')).equipment[0].name === 'Volvo L60 Loader - 2222', (await val('fct_kiewit_lists')).equipment);
  const ql = await val('fct_quarry_lists');
  assert('Quarry list renamed, id and other lists kept', ql.equipment[0].id === 'q1' && ql.equipment[0].name === 'Cat 950 Loader - 3333' && ql.products[0] === '57 stone', ql);
  assert('Quarry table renamed', (await q(`SELECT name FROM quarry_equipment WHERE company_code=$1`, [CO]))[0].name === 'Cat 950 Loader - 3333');
  const qd = await val('fct_quarry_daily');
  assert('Quarry days renamed, the other machine kept', qd[0].equipmentName === 'Cat 950 Loader - 3333' && qd[0].hours === 8 && qd[1].equipmentName === 'Other', qd);
  assert('Quarry day table renamed', (await q(`SELECT equipment_name FROM quarry_daily_entries WHERE company_code=$1`, [CO]))[0].equipment_name === 'Cat 950 Loader - 3333');

  console.log('\nHistory and undo, newest first');
  r = await call('GET');
  assert('history lists both renames, newest first; the newest is undoable', r.body.history.length === 2 && r.body.history[0].id === secondBatch
    && r.body.undoable === secondBatch && r.body.history[0].divisions.join() === 'paving,kiewit,quarry', r.body);
  assert('history keeps the counts', r.body.history[1].counts['turf.daily_rows'] === 3, r.body.history[1]);
  r = await call('POST', { action: 'undo', batchId: turfBatch });
  assert('undoing the older rename first is refused', r.code === 409 && /Undo the newer changes first/.test(r.body.error), r.body);
  r = await call('POST', { action: 'undo', batchId: secondBatch });
  assert('undo of the newest rename applied', r.code === 200 && r.body.undone === secondBatch, r.body);
  assert('Paving list back as it was', JSON.stringify((await val('fct_paving_lists')).equipment) === JSON.stringify([{ name: 'Excavator 1', unit_cost: 120 }, 'Roller 3']));
  assert('Quarry days back', (await val('fct_quarry_daily'))[0].equipmentName === 'Crusher Loader');
  assert('Turf is untouched by the Paving undo', (await val('fct_lists')).equipment[0].name === 'Cat 315 Excavator - 1234');
  const al2 = await q(`SELECT division, old_norm, new_name FROM equipment_aliases WHERE company_code=$1 AND division='paving' ORDER BY old_norm`, [CO]);
  assert('Paving\'s aliases now point back (new name → old name)', al2.length === 2 && al2.find(a => a.old_norm === 'cat 320 excavator - 5678').new_name === 'Excavator 1', al2);
  r = await call('POST', { action: 'undo', batchId: secondBatch });
  assert('undoing it twice is refused', r.code === 409, r.body);
  r = await call('GET');
  assert('now the Turf rename is the one to undo', r.body.undoable === turfBatch, r.body);
  r = await call('POST', { action: 'undo', batchId: turfBatch });
  assert('undo of the Turf rename applied', r.code === 200, r.body);
  const L2 = await val('fct_lists');
  assert('Turf list back, rate kept', L2.equipment[0].name === 'Excavator 1' && L2.equipment[0].unit_cost === '95' && L2.equipmentList[0] === 'Excavator 1', L2);
  const el2 = Object.fromEntries((await q(`SELECT name, active FROM equipment_list WHERE company_code=$1`, [CO])).map(x => [x.name, x.active]));
  assert('picker table: old name back on, new name off', el2['Excavator 1'] === true && el2['Cat 315 Excavator - 1234'] === false, el2);
  const turfRows2 = (await q(`SELECT equipment FROM daily_tracking WHERE company_code=$1 AND division='turf'`, [CO])).map(x => x.equipment);
  assert('Turf daily rows back (to the sheet\'s spelling)', turfRows2.filter(x => x === 'Excavator 1').length === 2, turfRows2);
  const sch3 = Object.fromEntries((await val('fct_scheduler_assignments')).assignments['2027-03-01'].map(b => [b.id, b]));
  assert('Scheduler bookings back', sch3.b1.resource === 'Excavator 1' && sch3.b2.resource === 'Excavator 1' && sch3.b3.resource === 'Roller 3', sch3);
  const j1b = await val('fct_project_1');
  assert('Projection Planner back', j1b.ppSchedule['01||A']['2027-03-01'].crew.Bob === 'Skid Steer', j1b.ppSchedule);

  console.log('\nProblems stop a rename');
  r = await call('POST', { action: 'preview', rows: [...ROWS, { sheetRow: 20, make: 'Cat', model: '315', type: 'Excavator', vin: 'XXXXXXXXXXXXX1234', current: { turf: 'Laser' } }], divisions: ['turf'] });
  assert('two machines given the same new name stop it', r.body.problems.some(p => /same new name as row 2/.test(p.message)) && r.body.canApply === false, r.body.problems);
  r = await call('POST', { action: 'apply', rows: [...ROWS, { sheetRow: 20, make: 'Cat', model: '315', type: 'Excavator', vin: 'XXXXXXXXXXXXX1234', current: { turf: 'Laser' } }], divisions: ['turf'], expectLastBatchId: r.body.lastBatchId });
  assert('and apply refuses it (409), changing nothing', r.code === 409 && (await val('fct_lists')).equipment[0].name === 'Excavator 1', r.body);
  r = await call('POST', { action: 'preview', rows: [{ sheetRow: 2, make: 'Cat', model: '315', type: 'Excavator', vin: '1CAT315EXC0001234', current: { turf: 'Excavator 1' } },
    { sheetRow: 3, make: 'Bobcat', model: 'S650', type: 'Skid Steer', vin: 'ABOBCATS650009999', current: { turf: 'Excavator 1' } }], divisions: ['turf'] });
  assert('one old name on two rows stops it', r.body.problems.some(p => /also on row 2/.test(p.message)), r.body.problems);
  r = await call('POST', { action: 'preview', rows: [{ sheetRow: 2, newName: 'Laser', current: { turf: 'Excavator 1' } }], divisions: ['turf'] });
  assert('a new name another Turf machine carries stops it', r.body.problems.some(p => /already has a machine called "Laser"/.test(p.message)), r.body.problems);
  r = await call('POST', { action: 'preview', rows: [{ sheetRow: 2, newName: 'Laser', current: { paving: 'Excavator 1' } }], divisions: ['turf'] });
  assert('... but not a rename of a division not chosen', r.body.problems.length === 0, r.body.problems);
  r = await call('POST', { action: 'preview', rows: [{ sheetRow: 2, newName: 'Skid Steer', current: { turf: 'Excavator 1' } }, { sheetRow: 3, newName: 'Excavator 1', current: { turf: 'Skid Steer' } }], divisions: ['turf'] });
  assert('a swap (A→B, B→A) is allowed', r.body.problems.length === 0 && r.body.canApply, r.body.problems);
  r = await call('POST', { action: 'apply', rows: [{ sheetRow: 2, newName: 'Skid Steer', current: { turf: 'Excavator 1' } }, { sheetRow: 3, newName: 'Excavator 1', current: { turf: 'Skid Steer' } }], divisions: ['turf'], expectLastBatchId: r.body.lastBatchId });
  const swapped = (await val('fct_lists')).equipment;
  assert('... and swaps', r.code === 200 && swapped[0].name === 'Skid Steer' && swapped[0].unit_cost === '95' && swapped[1].name === 'Excavator 1', { code: r.code, body: r.body, swapped });
  const elSwap = Object.fromEntries((await q(`SELECT name, unit_cost::float8 AS c, active FROM equipment_list WHERE company_code=$1`, [CO])).map(x => [x.name, x]));
  assert('... the picker table follows the swap, rates moved with the machines', elSwap['Skid Steer'].active && elSwap['Skid Steer'].c === 95 && elSwap['Excavator 1'].active && elSwap['Excavator 1'].c === 0, elSwap);
  const swapAliases = await q(`SELECT old_norm FROM equipment_aliases WHERE company_code=$1 AND division='turf' AND old_norm IN ('excavator 1','skid steer')`, [CO]);
  assert('... and leaves no alias for either name (each is live)', swapAliases.length === 0, swapAliases);

  await cleanup();
  await db.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async err => {
  console.error(err);
  try { await cleanup(); await db.end(); } catch { /* already gone */ }
  process.exit(1);
});
