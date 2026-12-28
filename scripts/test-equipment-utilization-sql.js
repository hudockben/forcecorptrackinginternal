#!/usr/bin/env node
'use strict';
/**
 * Equipment utilization and cost recovery (api/equipment-utilization.js and
 * api/lib/equipment-metrics.js), over a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-equipment-utilization-sql.js
 *
 * Checked:
 *   - the work-day calendar: the register sheet's six holidays, observed as
 *     the sheet observes them, and its 255 work days in 2027;
 *   - each machine's hours for the year: daily rows (case and spacing folded,
 *     the equipment-total override as what the job was charged, a deleted
 *     job's rows and other years' rows left out), the Trucking tab's entries
 *     with no daily row of their own, the quarry's daily entries; a machine
 *     that worked for two divisions; a division not renamed yet, matched by
 *     the name its list had (app_names);
 *   - the figures: available hours, utilization, ownership cost to date,
 *     break-even, recovery, shortfall; a machine put in service mid-year
 *     counted from then; a sold machine out of the fleet; an idle one; one
 *     with no costs on the register; names on no register row;
 *   - the totals, the company's and each division's;
 *   - a division's view: its own machines and those that worked for it;
 *   - who sees what: the Executive division for the company, a division's
 *     people for theirs, costs only for admins, level 3 and Executive;
 *   - a machine's jobs (machine=KEY) add up to its row: its old names, the
 *     Trucking tab and the quarry in, a deleted job out;
 *   - Dust's vehicles: outside the company's totals, one line a name, hours
 *     naming no vehicle said, a failed read answered as null and never as no
 *     hours;
 *   - hours per work day: company admins only, and it moves every figure.
 *
 * Only this test's rows (company TESTEQUT) are written, and they are taken off.
 */

const path   = require('path');
const Module = require('module');
const { Client } = require('pg');

const url = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_eqren_test';
const dbName = (url.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }
const CO = 'TESTEQUT';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : ''}`); }
}
const near = (a, b, eps) => a != null && b != null && Math.abs(a - b) <= (eps || 0.006);
const round2 = n => Math.round(n * 100) / 100;

const db = new Client({ connectionString: url });
const lazy = (text, params) => {
  let p = null;
  const go = () => (p = p || db.query(text, params).then(r => r.rows));
  return { then: (a, b) => go().then(a, b), catch: b => go().catch(b) };
};
const neonShim = () => (strings, ...vals) => {
  if (typeof strings === 'string') return lazy(strings, vals[0] || []);
  const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
  return lazy(text, vals);
};

const ADMIN = { companyCode: CO, userId: 1, username: 'boss', role: 'admin', isPlatformAdmin: false,
  divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin', quarry: 'admin', executive: 'admin' } };
let PAYLOAD = ADMIN;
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
const handler = require(path.resolve(__dirname, '../api/equipment-utilization.js'));
const M = require(path.resolve(__dirname, '../api/lib/equipment-metrics.js'));

const call = (method, query, body) => new Promise((resolve, reject) => {
  const req = { method, query: query || {}, headers: { authorization: 'Bearer t' }, body: body || {} };
  const res = {
    setHeader() {}, status(c) { this._c = c; return this; },
    json(o) { resolve({ code: this._c || 200, body: o }); return this; },
    end() { resolve({ code: this._c || 200, body: null }); return this; },
  };
  Promise.resolve(handler(req, res)).catch(reject);
});
const q = (text, params) => db.query(text, params || []).then(r => r.rows);
const seed = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [`${CO}:${key}`, JSON.stringify(value)]);

async function cleanup() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [`${CO}:%`]);
  for (const t of ['equipment_units', 'daily_tracking', 'dust_control_entries']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

const unit = (key, name, home, f) => q(`
  INSERT INTO equipment_units (company_code, unit_key, name, vin, home_division, moves_between_divisions, status, internal_rate,
    annual_payment, annual_depreciation, annual_insurance, in_service_date, app_names)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,
  [CO, key, name, f.vin || key.padEnd(17, '0'), home, !!f.moves, f.status || 'Active', f.rate == null ? null : f.rate,
   f.payment == null ? null : f.payment, f.dep == null ? null : f.dep, f.ins == null ? null : f.ins, f.inService || null, JSON.stringify(f.old || {})]);
const row = (division, project, date, equipment, hours, uc, override) => q(`
  INSERT INTO daily_tracking (company_code, division, project_id, date, equipment, equip_hours, equip_unit_cost, equip_total_override, updated_at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())`, [CO, division, project, date, equipment, hours, uc, override == null ? null : override]);

async function seedAll() {
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Utilization test', '{turf,paving,kiewit,quarry}')`, [CO]);
  await unit('A', 'Cat 315 Excavator - 1234', 'turf', { rate: 100, dep: 25500, old: { turf: 'Excavator 1' } });
  await unit('B', 'Bobcat S650 Skid Steer - 9999', 'turf', { rate: 50 });
  await unit('C', 'Hamm HD12 Roller - 4444', 'paving', { rate: 40, payment: 30000, ins: 10000, moves: true, old: { paving: 'Roller 3' } });
  await unit('D', 'Cat 950 Loader - 3333', 'quarry', { rate: 80, dep: 16000, old: { quarry: 'Crusher Loader' } });
  await unit('E', 'Volvo L60 Loader - 2222', 'kiewit', { rate: 70, dep: 9000, status: 'Sold' });
  await unit('F', 'Deere 310 Backhoe - 5555', 'turf', { rate: 50, dep: 10000, inService: '2025-07-01' });
  await unit('G', 'Kubota KX040 Mini Excavator - 6666', 'turf', { rate: 50, dep: 5000 });
  await unit('H', 'Mack Granite Tri-Axle - 4321', 'turf', { rate: 90, dep: 9000 });
  await seed('fct_project_j1', { id: 'j1', name: 'Job 1' });
  await seed('fct_project_j2', { id: 'j2', name: 'Deleted job' });
  await q(`UPDATE app_data SET value = 'null'::jsonb WHERE key = $1`, [`${CO}:fct_project_j2`]);
  // Turf, 2025.
  await row('turf', 'j1', '2025-03-03', 'Cat 315 Excavator - 1234', 6, 100);
  await row('turf', 'j1', '2025-03-04', 'cat 315  excavator - 1234', 2, 100);
  await row('turf', 'j1', '2025-04-01', 'Cat 315 Excavator - 1234', 2, 100, 500);
  await row('turf', 'j2', '2025-04-02', 'Cat 315 Excavator - 1234', 50, 100);     // a deleted job
  await row('turf', 'j1', '2024-06-03', 'Cat 315 Excavator - 1234', 100, 100);    // another year
  await row('turf', 'j1', '2025-03-03', 'Bobcat S650 Skid Steer - 9999', 3, 50);
  await row('turf', 'j1', '2025-05-05', 'Hamm HD12 Roller - 4444', 5, 40);
  await row('turf', 'j3', '2025-08-01', 'Deere 310 Backhoe - 5555', 8, 50);       // a job in no record of its own
  await row('turf', 'j1', '2025-03-03', 'Laser', 1, 10);
  await row('turf', 'j1', '2025-03-05', 'Laser', 0, 10);                         // no hours, no total
  // Paving, 2025: not renamed yet.
  await row('paving', 'p1', '2025-06-02', 'Roller 3', 10, 40);
  await row('paving', 'p1', '2025-06-02', 'Excavator 1', 4, 120);                // Paving's own Excavator 1
  await seed('fct_trucking:turf', [
    { id: 't1', truck_type: 'Mack Granite Tri-Axle - 4321', date: '2025-09-02', hours: '4', rate: '90', project_id: 'j1' },
    { id: 't2', truck_type: 'Mack Granite Tri-Axle - 4321', date: '2025-09-03', hours: '6', rate: '90', project_id: 'j1', tr_row_id: 'dr-1' },
  ]);
  await seed('fct_quarry_daily', [
    { id: 'q1', date: '2025-03-03', equipmentName: 'Cat 950 Loader - 3333', hours: 7, rate: 25 },
    { id: 'q2', date: '2024-03-03', equipmentName: 'Cat 950 Loader - 3333', hours: 99, rate: 25 },
  ]);
}

(async () => {
  await db.connect();
  await cleanup();

  console.log('\nThe calendar');
  assert('2027: the six holidays, observed as the sheet has them', JSON.stringify(M.holidays(2027)) ===
    JSON.stringify(['2027-01-01', '2027-05-31', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24']), M.holidays(2027));
  assert('2027 has 255 work days, as the sheet counts (2,040 hours at 8)', M.workDays('2027-01-01', '2027-12-31') === 255);
  assert('a Saturday New Year\'s Day is observed the year before: 2022 has five in the year', M.holidays(2022).length === 5 && !M.holidays(2022).includes('2022-01-01'));
  assert('a Sunday holiday goes to Monday (2022-12-26), a Saturday one to Friday (2026-07-03)', M.holidays(2022).includes('2022-12-26') && M.holidays(2026).includes('2026-07-03'));
  const p26 = M.periodFor(2026, '2026-12-11');
  assert('a year still running is measured to today', p26.started && !p26.complete && p26.to === '2026-12-11' && p26.workDays === M.workDays('2026-01-01', '2026-12-11'), p26);
  const p27 = M.periodFor(2027, '2026-12-11');
  assert('a year not started has no days yet', !p27.started && p27.workDays === 0 && p27.yearWorkDays === 255, p27);
  assert('today is the company\'s day, not UTC\'s (10pm in New York is still the 11th)', M.todayIn('America/New_York', new Date('2026-12-12T03:00:00Z')) === '2026-12-11');

  await seedAll();
  const W = M.workDays('2025-01-01', '2025-12-31');

  console.log('\nThe company, 2025');
  let r = await call('GET', { division: 'all', year: '2025' });
  assert('answers 200, the period complete, costs shown to an admin', r.code === 200 && r.body.period.complete && r.body.costs === true, r.body.error || r.body.period);
  const all = r.body;
  const by = Object.fromEntries(all.machines.map(m => [m.key, m]));
  const A = by.A;
  assert('Excavator: 10 hours (case and spacing folded; the deleted job and 2024 left out)', A.hours === 10, A);
  assert('... charged $1,300: the override taken as the row\'s total', A.charged === 1300, A.charged);
  assert('... 3 days, 1 job, last used 2025-04-01', A.days === 3 && A.jobs === 1 && A.lastUsed === '2025-04-01', A);
  assert('... available hours: every work day × 8', A.availableHours === W * 8 && near(A.utilization, 10 / (W * 8), 0.0001), A);
  assert('... ownership $25,500, break-even 255 hours, all of it to date', A.annualCost === 25500 && A.costToDate === 25500 && A.breakEvenYear === 255 && A.breakEvenToDate === 255, A);
  assert('... recovery 10 ÷ 255, short by $24,500', near(A.recovery, 10 / 255, 0.0001) && A.shortfall === 24500 && A.state === 'short', A);
  assert('... monthly hours', A.months['2025-03'] === 8 && A.months['2025-04'] === 2, A.months);
  assert('Skid steer: hours, no costs on the register', by.B.hours === 3 && by.B.state === 'no-cost' && by.B.breakEvenToDate == null && by.B.recovery == null, by.B);
  const C = by.C;
  assert('Roller: 5 hours for Turf under its new name, 10 for Paving under the old one', C.byDivision.turf === 5 && C.byDivision.paving === 10 && C.hours === 15, C);
  assert('... break-even 1,000 hours a year (40,000 ÷ 40)', C.breakEvenYear === 1000 && C.state === 'short', C);
  assert('Loader at the quarry: 7 hours (2024\'s left out), nothing charged to jobs', by.D.hours === 7 && by.D.charged === null && by.D.byDivision.quarry === 7, by.D);
  assert('Sold loader: out of the fleet', by.E.state === 'gone' && by.E.inFleet === false, by.E);
  const daysF = M.workDays('2025-07-01', '2025-12-31');
  assert('Backhoe in service 2025-07-01: counted from then', by.F.availableHours === daysF * 8 && near(by.F.costToDate, 10000 * daysF / W, 0.01), by.F);
  assert('... a job with no record of its own still counts', by.F.hours === 8);
  assert('Mini excavator: idle, short by its whole cost', by.G.state === 'idle' && by.G.hours === 0 && by.G.shortfall === 5000, by.G);
  assert('Tri-axle: the Trucking tab\'s entry (the one with a daily row left out), charged 4 × 90', by.H.hours === 4 && by.H.charged === 360, by.H);
  const loose = all.machines.filter(m => !m.onRegister);
  assert('names on no register row, by division: Turf\'s Laser, Paving\'s Excavator 1', loose.length === 2
    && loose.some(m => m.name === 'Laser' && m.homeDivision === 'turf' && m.hours === 1)
    && loose.some(m => m.name === 'Excavator 1' && m.homeDivision === 'paving' && m.hours === 4 && m.state === 'unregistered'), loose);
  assert('Paving\'s Excavator 1 is not taken for Turf\'s old Excavator 1', A.byDivision.paving === undefined);
  const f = all.fleet;
  assert('fleet: 7 machines (the sold one out), 6 used, 1 idle', f.machines === 7 && f.used === 6 && f.idle === 1, f);
  assert('fleet hours 47 (10+3+15+7+8+4)', f.hours === 47, f.hours);
  assert('fleet available hours and utilization', f.availableHours === 6 * W * 8 + daysF * 8 && near(f.utilization, 47 / f.availableHours, 0.0001), f);
  const costed = ['A', 'C', 'D', 'F', 'G', 'H'].map(k => by[k]);
  assert('fleet ownership to date, earned and recovery over the 6 with costs', f.costed === 6
    && near(f.costToDate, costed.reduce((s, m) => s + m.costToDate, 0), 0.02)
    && near(f.earned, 1000 + 15 * 40 + 7 * 80 + 8 * 50 + 0 + 4 * 90, 0.01) && near(f.recovery, f.earned / f.costToDate, 0.0001), f);
  assert('below break-even: all 6; shortfall summed', f.belowBreakEven === 6 && near(f.shortfall, costed.reduce((s, m) => s + m.shortfall, 0), 0.02), f);
  assert('2 names off the register, 5 hours', f.unregistered === 2 && f.unregisteredHours === 5, f);
  const bd = Object.fromEntries(all.byDivision.map(d => [d.key, d]));
  assert('by division: Turf is home to 5, worked 31 hours there', bd.turf.machines === 5 && bd.turf.hoursWorked === 31, bd.turf);
  assert('... Paving home to the roller; 14 hours worked there', bd.paving.machines === 1 && bd.paving.hoursWorked === 14, bd.paving);
  assert('... Quarry home to the loader, 7 hours; Kiewit\'s sold loader is not counted', bd.quarry.machines === 1 && bd.quarry.hoursWorked === 7 && (!bd.kiewit || bd.kiewit.machines === 0), all.byDivision);

  console.log('\nA division\'s view');
  PAYLOAD = { ...ADMIN, role: 'level2', divisionRoles: { paving: 'level3' } };
  r = await call('GET', { division: 'paving', year: '2025' });
  assert('Paving level 3: 200, costs shown', r.code === 200 && r.body.costs === true, r.body);
  const pv = r.body;
  assert('the roller (home) and Paving\'s Excavator 1 (on no register row)', pv.machines.length === 2 && pv.machines.some(m => m.key === 'C') && pv.machines.some(m => m.name === 'Excavator 1'), pv.machines.map(m => m.name));
  assert('Paving\'s totals are its own machines\'', pv.fleet.machines === 1 && pv.fleet.hours === 15, pv.fleet);
  assert('no company roll-up in a division\'s view', pv.byDivision === null);
  PAYLOAD = { ...ADMIN, role: 'level2', divisionRoles: { turf: 'level3' } };
  r = await call('GET', { division: 'turf', year: '2025' });
  assert('Turf\'s view: its five, the roller that worked for it, and the Laser', r.code === 200 && r.body.machines.length === 7
    && r.body.machines.some(m => m.key === 'C') && r.body.fleet.machines === 5, r.body.machines && r.body.machines.map(m => m.name));
  PAYLOAD = { ...ADMIN, role: 'level1', divisionRoles: { paving: 'level1' } };
  r = await call('GET', { division: 'paving', year: '2025' });
  const lv1 = r.body.machines.find(m => m.key === 'C');
  assert('Paving level 1: hours and utilization, no costs', r.code === 200 && r.body.costs === false && lv1.hours === 15 && lv1.utilization != null
    && !('annualCost' in lv1) && !('breakEvenToDate' in lv1) && !('recovery' in lv1) && !('rate' in lv1) && lv1.state === 'used', lv1);
  assert('... and no cost totals', !('costToDate' in r.body.fleet) && !('shortfall' in r.body.fleet), r.body.fleet);
  r = await call('GET', { division: 'turf', year: '2025' });
  assert('... Turf, which they cannot open, is refused', r.code === 403, r.body);
  r = await call('GET', { division: 'all', year: '2025' });
  assert('... the company view is the Executive division\'s', r.code === 403, r.body);
  PAYLOAD = { ...ADMIN, role: 'level1', divisionRoles: { executive: 'level1' } };
  r = await call('GET', { division: 'all', year: '2025' });
  assert('the Executive division sees the company, costs and all', r.code === 200 && r.body.costs === true, r.body.error);
  r = await call('GET', { division: 'dust', year: '2025' });
  assert('a division with no figures yet is refused (400)', r.code === 400);

  PAYLOAD = { ...ADMIN, divisionRoles: { turf: 'admin' } };
  r = await call('GET', { division: 'all', year: '2025' });
  assert('a company admin sees the company without an Executive role (the Equipment page is theirs)', r.code === 200 && r.body.costs === true, r.body.error);

  console.log('\nA machine\'s jobs');
  PAYLOAD = ADMIN;
  for (const m of all.machines) {
    r = await call('GET', { division: 'all', year: '2025', machine: m.key });
    const sum = f => (r.body.jobs || []).reduce((s, j) => s + (j[f] || 0), 0);
    assert(`${m.name}: its jobs add up to its ${m.hours} hours and its charge`, r.code === 200 && near(sum('hours'), m.hours) && near(sum('charged'), m.charged || 0), { m: [m.hours, m.charged], jobs: r.body });
  }
  r = await call('GET', { division: 'all', year: '2025', machine: 'A' });
  assert('... named by the job, the deleted job left out', r.body.jobs.some(j => j.id === 'j1' && j.division === 'turf' && j.name === 'Job 1') && !r.body.jobs.some(j => j.id === 'j2'), r.body.jobs);
  r = await call('GET', { division: 'all', year: '2025', machine: 'nope' });
  assert('... a machine not listed is 404', r.code === 404, r.body);
  PAYLOAD = { ...ADMIN, role: 'level3', divisionRoles: { turf: 'level3' } };
  r = await call('GET', { division: 'all', year: '2025', machine: 'A' });
  assert('... and closed to a division login', r.code === 403);

  console.log('\nDust vehicles');
  PAYLOAD = ADMIN;
  assert('none logged: an empty list, not an error', all.vehicles && all.vehicles.list.length === 0 && all.vehicles.hours === 0, all.vehicles);
  const dustRow = (id, date, st, en, v1, u1, v2, u2) => q(`INSERT INTO dust_control_entries
    (id, company_code, date, start_time, end_time, company, vehicle1, v1_unit, vehicle2, v2_unit) VALUES ($1,$2,$3,$4,$5,'Gas Co',$6,$7,$8,$9)`, [id, CO, date, st, en, v1, u1, v2, u2]);
  await dustRow('eqd-1', '2025-03-06', '07:00', '17:00', 'Distributor', '4000', 'Escort', '7549');
  await dustRow('eqd-2', '2025-03-07', '22:00', '02:00', 'escort', '7550', null, null);      // overnight, another truck of that name
  await dustRow('eqd-3', '2024-03-07', '07:00', '09:00', 'Escort', '7549', null, null);      // another year
  await dustRow('eqd-4', '2025-03-08', '07:00', '10:00', null, null, null, null);            // no vehicle
  r = await call('GET', { division: 'all', year: '2025' });
  const V = r.body.vehicles, dist = V.list.find(v => v.name === 'Distributor'), esc = V.list.find(v => /escort/i.test(v.name));
  assert('each vehicle on a job has the job\'s hours, by customer', V.list.length === 2 && dist.hours === 10 && dist.days === 1 && dist.customers.length === 1 && dist.customers[0].hours === 10, V.list);
  assert('... and its utilization on the company\'s available hours', dist.utilization === Math.round(10 / (W * 8) * 1e4) / 1e4, dist.utilization);
  assert('two unit numbers under one name: hours, but no utilization', esc.hours === 14 && esc.units.join() === '7549,7550' && esc.utilization === null, esc);
  assert('hours naming no vehicle are said apart', V.noVehicle === 3 && V.hours === 24, V);
  assert('the company\'s own totals do not move', JSON.stringify(r.body.fleet) === JSON.stringify(all.fleet) && JSON.stringify(r.body.byDivision) === JSON.stringify(all.byDivision));
  r = await call('GET', { division: 'turf', year: '2025' });
  assert('a division\'s view has none', r.code === 200 && !('vehicles' in JSON.parse(JSON.stringify(r.body))));
  const readVehicles = M.readVehicles;
  M.readVehicles = async () => { throw new Error('the test\'s failed read'); };
  try { r = await call('GET', { division: 'all', year: '2025' }); }
  finally { M.readVehicles = readVehicles; }
  assert('a failed read is null, and the machines still come', r.code === 200 && r.body.vehicles === null && r.body.fleet.machines === all.fleet.machines, r.body.vehicles);

  console.log('\nThe year');
  PAYLOAD = ADMIN;
  const thisYear = Number(M.todayIn(M.TZ).slice(0, 4));
  r = await call('GET', { division: 'all', year: String(thisYear + 1) });
  assert('next year: not started, no hours', r.code === 200 && r.body.period.started === false && r.body.fleet.hours === 0, r.body.period);
  r = await call('GET', { division: 'all', year: String(thisYear + 2) });
  assert('the year after is refused', r.code === 400);
  r = await call('GET', { division: 'all' });
  assert('no year asked: this year, to date', r.code === 200 && r.body.year === thisYear && r.body.period.to === M.todayIn(M.TZ), r.body.period);
  assert('the years offered run from the first with hours (2024) to next year', r.body.years.includes(2024) && r.body.years.includes(thisYear + 1) && r.body.years[0] === thisYear + 1, r.body.years);

  console.log('\nHours per work day');
  PAYLOAD = { ...ADMIN, role: 'level3', divisionRoles: { executive: 'admin' } };
  r = await call('PUT', {}, { hoursPerDay: 10 });
  assert('only a company admin may change it', r.code === 403);
  PAYLOAD = ADMIN;
  r = await call('PUT', {}, { hoursPerDay: 30 });
  assert('a day of 30 hours is refused', r.code === 400);
  r = await call('PUT', {}, { hoursPerDay: 10 });
  assert('10 hours saved', r.code === 200 && r.body.hoursPerDay === 10, r.body);
  r = await call('GET', { division: 'all', year: '2025' });
  const A10 = r.body.machines.find(m => m.key === 'A');
  assert('every available hour moves with it; break-even does not', r.body.hoursPerDay === 10 && A10.availableHours === W * 10 && A10.breakEvenYear === 255, A10);

  console.log('\nTruck Tracking (the Trucking division), by unit number');
  const fleetOf = [
    { unit_key: 'm1', name: 'Mack GU713 Tri-Axle - 0634', vin: '1M2AX07C4GM030634', type: 'Tri-Axle', home_division: 'trucking' },
    { unit_key: 'm2', name: 'Peterbilt 389 Lowboy - 9246', vin: '1XPXD49X8KD639246', type: 'Lowboy', home_division: 'lowboy' },
    { unit_key: 'm3', name: 'Hamm HD120 Roller - 0634', vin: 'H1800634', type: 'Roller', home_division: 'paving' },
    { unit_key: 'm4', name: 'Kenworth W900L Truck Tractor - 2409', vin: '1XKWK40X46J142409', type: 'Truck Tractor', home_division: 'dust' },
    { unit_key: 'm5', name: 'Cat 315 Excavator - 1234', vin: 'CAT0315XX00001234', type: 'Excavator', home_division: 'turf' },
  ];
  const match = M.unitMatcher(fleetOf);
  const names = t => match(t).units.map(u => u.unit_key).join(',');
  assert('a unit\'s number is the truck with that VIN ending, not the roller with the same one', names('0634') === 'm1' && match('0634').others[0].unit_key === 'm3', match('0634'));
  assert('a spreadsheet\'s 634 for 0634, "#9246", "Unit 9246" and "Truck 2409" all match', names('634') === 'm1' && names('#9246') === 'm2'
    && names('Unit 9246') === 'm2' && names('Truck 2409') === 'm4', [names('634'), names('#9246'), names('Unit 9246'), names('Truck 2409')]);
  assert('the machine\'s own name typed out matches it, excavator or not', names('cat 315  excavator - 1234') === 'm5');
  assert('an excavator\'s number alone is no truck', names('1234') === '' && match('1234').others.length === 1);
  assert('a fleet number with no machine, a blank, and a two-digit number match nothing', names('12') === '' && names('') === '' && names('1000') === '' && names('34') === '');
  await unit('T1', 'Peterbilt 389 Lowboy - 9246', 'trucking', { vin: '1XPXD49X8KD639246', rate: 121, dep: 12100 });
  await unit('T2', 'Ford F550 Dump Truck - 0038', 'paving', { vin: '1FDUF5HT1BEB10038', rate: 121 });
  await unit('R0', 'Hamm HD120 Roller - 0038', 'paving', { vin: 'H1800038', rate: 40 });
  await unit('X1', 'Mack GU713 Tri-Axle - 5000', 'trucking', { vin: '1M2AX07C4GM035000', rate: 121 });
  await unit('X2', 'Kenworth T800 Tri-Axle - 5000', 'trucking', { vin: '1NKDL40XX7J175000', rate: 121 });
  await unit('XC', 'Cat 336 Excavator - 7777', 'turf', { vin: 'CAT0336DAW3K07777', rate: 150 });
  // Paving's F550 on two days: payroll's row (from a timesheet, never the same
  // haul as Truck Tracking's) and a foreman's own row (the same haul, maybe).
  await q(`INSERT INTO daily_tracking (company_code, division, project_id, date, equipment, equip_hours, equip_unit_cost, row_id, updated_at)
    VALUES ($1,'paving','p1','2025-05-06','Ford F550 Dump Truck - 0038',4,121,'ts99-1',NOW())`, [CO]);
  await row('paving', 'p1', '2025-05-07', 'Ford F550 Dump Truck - 0038', 3, 121);
  await seed('fct_truck_division_lists', { drivers: [], customers: [], units: [{ name: 'Spare 12', number: '9246' }, { name: '9246', number: '' }] });
  await seed('fct_truck_division', [
    { id: 'a', unit: '9246', actual_date: '2025-02-03', total_hours: 10, haul_fee: 120, customer: 'Kovalchick' },
    { id: 'b', unit: '9246', actual_date: '2025-02-04', total_hours: '8.5', haul_fee: '120' },
    { id: 'c', unit: '9246', actual_date: '2024-12-31', total_hours: 5, haul_fee: 120 },                 // another year
    { id: 'd', unit: 'Truck 4321', actual_date: '2025-09-02', total_hours: 6, haul_fee: 100 },             // the job's Trucking tab has 4 that day
    { id: 'e', unit: '4321', actual_date: '2025-09-03', total_hours: 3, haul_fee: 100 },                   // that day's tab entry has a daily row
    { id: 'f', unit: '0038', actual_date: '2025-05-06', total_hours: 4, haul_fee: 110 },                   // payroll's row that day
    { id: 'g', unit: 'F550 0038', actual_date: '2025-05-07', total_hours: 2, haul_fee: 110 },              // the foreman's 3 that day
    { id: 'h', unit: '5000', actual_date: '2025-06-02', total_hours: 5, haul_fee: 100 },                   // two trucks end in 5000
    { id: 'i', unit: '7777', actual_date: '2025-06-03', total_hours: 2, haul_fee: 100 },                   // an excavator's number
    { id: 'j', unit: 'Spare 12', actual_date: '2025-02-05', total_hours: 1, haul_fee: '' },                // the roster's number
    { id: 'k', unit: '', actual_date: '2025-03-01', total_hours: 1, haul_fee: 90 },                        // no unit
    { id: 'l', unit: '9246', actual_date: '2/10/2025', total_hours: 2, haul_fee: 120 },                    // a spreadsheet's date
    { id: 'm', unit: '9246', actual_date: '2025-02-11', total_hours: 0, haul_fee: 120 },                   // no hours
    null, 'junk',
  ]);
  // Another company's record, under the old unprefixed key: never read.
  const hadLegacy = (await q(`SELECT 1 FROM app_data WHERE key = 'fct_truck_division'`)).length > 0;
  if (!hadLegacy) {
    await q(`INSERT INTO app_data (key, value, updated_at) VALUES ('fct_truck_division', $1::jsonb, NOW())`,
      [JSON.stringify([{ id: 'z', unit: '9246', actual_date: '2025-02-06', total_hours: 100, haul_fee: 120 }])]);
  }

  PAYLOAD = ADMIN;
  r = await call('GET', { division: 'all', year: '2025' });
  assert('the company view answers 200', r.code === 200, r.body.error);
  const tb = Object.fromEntries(r.body.machines.filter(m => m.onRegister).map(m => [m.key, m]));
  assert('Lowboy 9246: 21.5 hours under Trucking (10 + 8.5 + the roster\'s Spare 12 + 2 on a M/D/YYYY date; 2024, no-hours and the other company\'s record left out)',
    tb.T1.hours === 21.5 && tb.T1.byDivision.trucking === 21.5, tb.T1);
  assert('... charged at the haul fee: 1,200 + 1,020 + 0 + 240', tb.T1.charged === 2460, tb.T1.charged);
  assert('... earned at its internal rate, recovery against its own ownership cost', tb.T1.earned === round2(21.5 * 121) && tb.T1.state === 'short', tb.T1);
  assert('... 4 days, last used 2025-02-10', tb.T1.days === 4 && tb.T1.lastUsed === '2025-02-10', tb.T1);
  assert('Tri-axle 4321: the job\'s 4 hours on 09-02 count once (Truck Tracking adds the 2 beyond them), 09-03 adds all 3',
    tb.H.byDivision.turf === 4 && tb.H.byDivision.trucking === 5 && tb.H.hours === 9, tb.H);
  assert('... charged: the job\'s 360, plus 600 × 2/6 and 300', tb.H.charged === 860, tb.H.charged);
  assert('F550 0038, not the roller with the same number: payroll\'s day adds in full, the foreman\'s day only beyond his 3',
    tb.T2.byDivision.trucking === 4 && tb.T2.byDivision.paving === 7 && tb.T2.hours === 11 && !tb.R0.byDivision.trucking, { T2: tb.T2.byDivision, R0: tb.R0.byDivision });
  assert('the two trucks ending in 5000 get none of it', !tb.X1.byDivision.trucking && !tb.X2.byDivision.trucking && tb.X1.hours === 0, tb.X1);
  assert('the excavator whose VIN ends 7777 gets none of it', !tb.XC.byDivision.trucking, tb.XC);
  const tLoose = r.body.machines.filter(m => !m.onRegister && m.homeDivision === 'trucking');
  assert('units no machine answers to are listed as not on the register: Unit 5000, Unit 7777, Unit (none)',
    tLoose.length === 3 && tLoose.some(m => m.name === 'Unit 5000' && m.hours === 5) && tLoose.some(m => m.name === 'Unit 7777' && m.hours === 2)
    && tLoose.some(m => m.name === 'Unit (none)' && m.hours === 1), tLoose.map(m => [m.name, m.hours]));
  const ts = r.body.trucking;
  assert('the summary: 11 rows, 44.5 hours; 8 matched, 30.5 hours kept', ts && ts.rows === 11 && ts.hours === 44.5 && ts.matchedRows === 8 && ts.matchedHours === 30.5, ts);
  assert('... 6 hours on 2 days set aside as already on a job', ts.setAside.days === 2 && ts.setAside.hours === 6, ts.setAside);
  assert('... 5000 is two trucks', ts.several.length === 1 && ts.several[0].unit === '5000' && ts.several[0].hours === 5
    && JSON.stringify(ts.several[0].machines) === JSON.stringify(['Kenworth T800 Tri-Axle - 5000', 'Mack GU713 Tri-Axle - 5000']), ts.several);
  assert('... 7777 is no truck (the excavator named), and one row has no unit', ts.unmatched.length === 2
    && ts.unmatched.some(u => u.unit === '7777' && JSON.stringify(u.notTrucks) === JSON.stringify(['Cat 336 Excavator - 7777']))
    && ts.unmatched.some(u => u.unit === '' && u.hours === 1), ts.unmatched);
  const tbd = Object.fromEntries(r.body.byDivision.map(d => [d.key, d]));
  assert('by division: Trucking is home to the lowboy and the two 5000s; 38.5 hours worked there', tbd.trucking && tbd.trucking.machines === 3
    && tbd.trucking.hoursWorked === 38.5 && tbd.trucking.label === 'Trucking', tbd.trucking);

  // Truck Tracking is in the machines, once: not in a list of its own too.
  assert('no Truck Tracking unit is among the vehicles listed apart', !r.body.vehicles.list.some(v => /9246|5000|7777/.test(v.name)), r.body.vehicles.list.map(v => v.name));
  for (const m of r.body.machines.filter(x => (x.byDivision.trucking || 0) > 0)) {
    const d = await call('GET', { division: 'all', year: '2025', machine: m.key });
    const sum = f => (d.body.jobs || []).reduce((t, j) => t + (j[f] || 0), 0);
    assert(`${m.name}: its jobs and customers add up to its ${m.hours} hours and its charge`, d.code === 200 && near(sum('hours'), m.hours, 0.02) && near(sum('charged'), m.charged || 0, 0.02), { m: [m.hours, m.charged], jobs: d.body });
    if (m.key === 'T1') assert('... Kovalchick\'s 10 hours by name', d.body.jobs.some(j => j.division === 'trucking' && j.name === 'Kovalchick' && j.hours === 10), d.body.jobs);
  }

  PAYLOAD = { ...ADMIN, role: 'level1', divisionRoles: { trucking: 'level1' } };
  r = await call('GET', { division: 'trucking', year: '2025' });
  assert('Trucking\'s own view: 200 for a level 1, hours without costs', r.code === 200 && r.body.costs === false && r.body.focus === 'trucking', r.body.error || r.body.costs);
  const tv = r.body;
  assert('... its own machines and those that hauled for it', ['T1', 'X1', 'X2', 'H', 'T2'].every(k => tv.machines.some(m => m.key === k))
    && !tv.machines.some(m => m.key === 'A' || m.key === 'R0'), tv.machines.map(m => m.name));
  assert('... its totals are its own three machines\'', tv.fleet.machines === 3 && tv.fleet.hours === 21.5, tv.fleet);
  assert('... with the summary of how its units matched', tv.trucking && tv.trucking.rows === 11, tv.trucking);
  PAYLOAD = { ...ADMIN, role: 'level2', divisionRoles: { trucking: 'level3' } };
  r = await call('GET', { division: 'trucking', year: '2025' });
  assert('Trucking level 3 sees the costs', r.code === 200 && r.body.costs === true, r.body.costs);
  PAYLOAD = { ...ADMIN, role: 'level2', divisionRoles: { turf: 'level3' } };
  r = await call('GET', { division: 'trucking', year: '2025' });
  assert('a Turf login cannot open Trucking\'s', r.code === 403, r.body);
  r = await call('GET', { division: 'turf', year: '2025' });
  const tH = r.body.machines.find(m => m.key === 'H');
  assert('Turf\'s view: the tri-axle\'s Trucking hours under other divisions; no Truck Tracking summary, no Trucking units',
    r.code === 200 && tH.byDivision.trucking === 5 && r.body.trucking === null && !r.body.machines.some(m => /^Unit /.test(m.name)), { tH, t: r.body.trucking });

  if (!hadLegacy) await q(`DELETE FROM app_data WHERE key = 'fct_truck_division'`);
  await cleanup();
  await db.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async err => { console.error(err); try { await cleanup(); await db.end(); } catch { /* ignore */ } process.exit(1); });
