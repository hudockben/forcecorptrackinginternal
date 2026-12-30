#!/usr/bin/env node
'use strict';
/**
 * Kiewit's 4-hour minimum (api/lib/equipment-day-minimum.js): a machine that
 * runs less than 4 hours in a day in Kiewit Pinetree or Kiewit Mansio is
 * charged 4, the top-up carried by one entry of the day.
 *
 * The rule is written three times, and this holds them equal on one set of
 * entries in Postgres:
 *   - the view daily_equip_minimum (neon-schema.sql), which the SQL readers join;
 *   - dayMinimums in api/lib/equipment-day-minimum.js;
 *   - _eqDayMinimums in kiewit-pinetree.html (the page's calcDaily adds it).
 * Then the readers: the Executive report's job figures, Mathis's daily
 * entries and archived-job costs, the equipment figures' charged dollars.
 *
 *   PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_daymin_test \
 *     node scripts/test-equipment-day-minimum-sql.js
 *
 * Set the database up first: auth-schema.sql THEN neon-schema.sql.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { Client } = require('pg');

const url = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_daymin_test';
const dbName = (url.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
const CO = 'TESTDAYMIN';
const ROOT = path.resolve(__dirname, '..');
const DM = require('../api/lib/equipment-day-minimum');
const { fnSource } = require('./lib/fn-source');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`); }
}
const close = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6;

const db = new Client({ connectionString: url });
const q = (text, params) => db.query(text, params).then(r => r.rows);

// The page's copy of the rule, taken from the page as it ships.
function pageRule(file) {
  const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const src = fnSource(html, '_eqDayMinimums');
  if (!src) throw new Error(`${file}: the page has no _eqDayMinimums (the 4-hour minimum's rule)`);
  const ctx = {};
  vm.runInNewContext(src + '\nthis._eqDayMinimums = _eqDayMinimums;', ctx);
  return ctx._eqDayMinimums;
}

// ── The entries ─────────────────────────────────────────────────────────────
const D1 = '2027-01-11', D2 = '2027-01-12';
const KJ = ['kj1', 'kj2', 'kj3'], DEAD = 'kjdead', MJ = 'mj1';
let n = 0;
const rows = [];
function row(division, project, date, equipment, hours, rate, extra) {
  const r = Object.assign({
    row_id: extra && extra.row_id ? extra.row_id : `dm-${String(++n).padStart(3, '0')}`,
    division, project_id: project, date, equipment, equip_hours: hours, equip_unit_cost: rate,
    job_class: '', field_type: '', timesheet_entry_id: null,
  }, extra || {});
  rows.push(r);
  return r.row_id;
}
const ids = {};
// 1. One job, 2.5 hours: 1.5 more on that entry.
ids.alone = row('kiewit', 'kj1', D1, 'Cat 315 Excavator - 1234', 2.5, 121);
// 2. Two jobs, 2 + 2: the day has its 4.
ids.fourA = row('kiewit', 'kj1', D1, 'Deere 310 Backhoe - 5555', 2, 100);
ids.fourB = row('kiewit', 'kj2', D1, 'Deere 310 Backhoe - 5555', 2, 100);
// 3. 0.5 + 0.5 on kj1, 1.5 on kj2: kj2 ran it most, and carries 1.5.
ids.splitA = row('kiewit', 'kj1', D1, 'Volvo A40 Truck - 0001', 0.5, 140);
ids.splitB = row('kiewit', 'kj1', D1, 'Volvo A40 Truck - 0001', 0.5, 140);
ids.splitC = row('kiewit', 'kj2', D1, 'Volvo A40 Truck - 0001', 1.5, 140);
// 4. A tie between jobs: the first job id.
ids.tieJob2 = row('kiewit', 'kj2', D1, 'Cat D6 Dozer - 7777', 1, 150);
ids.tieJob1 = row('kiewit', 'kj1', D1, 'Cat D6 Dozer - 7777', 1, 150);
// 5. A tie inside one job: the first entry id.
ids.tieRowB = row('kiewit', 'kj3', D1, 'Bomag Roller - 2222', 1, 80, { row_id: 'dm-tie-b' });
ids.tieRowA = row('kiewit', 'kj3', D1, 'Bomag Roller - 2222', 1, 80, { row_id: 'dm-tie-a' });
// 6. Case and spacing folded: one machine.
ids.foldA = row('kiewit', 'kj1', D1, 'Cat 950  Loader - 3333', 1, 110);
ids.foldB = row('kiewit', 'kj2', D1, ' cat 950 loader - 3333 ', 2, 110);
// 7. Trucking keeps its own pricing.
ids.ticket = row('kiewit', 'kj1', D1, 'Mack GU713 Tri-Axle - 0634', 2, 121, { job_class: 'Trucking' });
ids.haul = row('kiewit', 'kj1', D2, 'Mack GU713 Tri-Axle - 0634', 2, 121, { field_type: 'Haul — Stone' });
// (A payroll row is one by its link to the timesheet entry, or by its
// "ts<id>-" id where the link was lost.)
ids.payTruck = row('kiewit', 'kj1', D1, 'Mack GU713 Tri-Axle - 0635', 2, 121, { timesheet_entry_id: 'TS1' });
ids.payTruckLost = row('kiewit', 'kj2', D1, 'Lowboy Truck - 0640', 2, 121, { row_id: 'ts9001-a' });
ids.handTruck = row('kiewit', 'kj1', D1, 'Mack GU713 Tri-Axle - 0636', 3, 121);
// …but a payroll row naming any other machine counts.
ids.payMachine = row('kiewit', 'kj2', D1, 'Cat 320 Excavator - 4444', 3, 125, { row_id: 'ts9002-a', timesheet_entry_id: 'TS2' });
// 8. A deleted job's entries are left out: kj1's hour is the day.
ids.deadRow = row('kiewit', DEAD, D1, 'Hamm Roller - 8888', 3, 90);
ids.liveRow = row('kiewit', 'kj1', D1, 'Hamm Roller - 8888', 1, 90);
// 9. Mansio's days are its own; 10. Turf has no minimum.
ids.mansio = row('mansio', MJ, D1, 'Cat 315 Excavator - 1234', 1, 121);
ids.turf = row('turf', 'tj1', D1, 'Cat 315 Excavator - 1234', 1, 121);
// 11. Hours of 0 neither carry nor make a day.
ids.zeroOnly = row('kiewit', 'kj1', D1, 'Generator - 51', 0, 0);
ids.zeroPart = row('kiewit', 'kj3', D1, 'Light Plant - 61', 0, 40);
ids.zeroCarry = row('kiewit', 'kj1', D1, 'Light Plant - 61', 2, 40);
// 12. A correction of -1 takes its hour off the day.
ids.corrA = row('kiewit', 'kj1', D1, 'Skid Steer - 71', 3, 70);
ids.corrB = row('kiewit', 'kj1', D1, 'Skid Steer - 71', -1, 70);
// 13. Exactly 4 in parts: none.
ids.exactA = row('kiewit', 'kj1', D1, 'Grader - 81', 3.5, 130);
ids.exactB = row('kiewit', 'kj2', D1, 'Grader - 81', 0.5, 130);
// 14. Another day is another day.
ids.d2 = row('kiewit', 'kj1', D2, 'Cat 315 Excavator - 1234', 3, 121);
// 15. No machine named: nothing.
row('kiewit', 'kj1', D1, '', 1, 50);
// 16. Decimals that do not add exactly in floating point: 1.1 + 1.2 + 0.3.
ids.decA = row('kiewit', 'kj1', D1, 'Compactor - 91', 1.1, 60);
ids.decB = row('kiewit', 'kj1', D1, 'Compactor - 91', 1.2, 60);
ids.decC = row('kiewit', 'kj1', D1, 'Compactor - 91', 0.3, 60);
// 17. A rate of 0 still makes the day, and its top-up costs 0.
ids.noRate = row('kiewit', 'kj3', D2, 'Water Truck - 11', 2, 0);
// 18. Pickups are charged the hours they ran (the owner's call of
// 2026-12-29: a pickup's hours are the drive to the site and back), told by
// the name: logged by hand, by payroll, in any spelling. None.
ids.pickup = row('kiewit', 'kj2', D2, 'Chevrolet 3500 Pickup - 0042', 2, 20);
ids.pickupPay = row('kiewit', 'kj1', D2, 'Ford F-250 Pick-up - 0043', 1.5, 25, { row_id: 'ts9003-a', timesheet_entry_id: 'TS2' });
ids.pickupWord = row('kiewit', 'kj3', D2, 'GMC Sierra PICK UP - 0044', 1, 25);
// …but a name that only holds "pick" is a machine: 2 more.
ids.picker = row('kiewit', 'kj3', D2, 'Picker 9', 2, 30);

const EXPECT = new Map([
  [ids.alone, 1.5], [ids.splitC, 1.5], [ids.tieJob1, 2], [ids.tieRowA, 2], [ids.foldB, 1],
  [ids.handTruck, 1], [ids.payMachine, 1], [ids.liveRow, 3], [ids.mansio, 3], [ids.zeroCarry, 2],
  [ids.corrA, 2], [ids.d2, 1], [ids.decB, 1.4], [ids.noRate, 2], [ids.picker, 2],
]);

async function load() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM timesheet_entries WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  for (const j of KJ) await q(`INSERT INTO app_data (key, value) VALUES ($1, $2)`, [`${CO}:fct_kiewit_project_${j}`, JSON.stringify({ id: j, name: j.toUpperCase() })]);
  await q(`INSERT INTO app_data (key, value) VALUES ($1, 'null'::jsonb)`, [`${CO}:fct_kiewit_project_${DEAD}`]);
  await q(`INSERT INTO app_data (key, value) VALUES ($1, $2)`, [`${CO}:fct_mansio_project_${MJ}`, JSON.stringify({ id: MJ, name: 'M1' })]);
  await q(`INSERT INTO app_data (key, value) VALUES ($1, $2)`, [`${CO}:fct_project_tj1`, JSON.stringify({ id: 'tj1', name: 'T1' })]);
  // Two timesheet entries for the payroll rows to link to.
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Day minimum test', '{kiewit,mansio,turf}')`, [CO]);
  const [u] = await q(`INSERT INTO users (username, company_code, password_hash) VALUES ('dm-user', $1, 'x') RETURNING id`, [CO]);
  const entry = {};
  for (const k of ['TS1', 'TS2']) {
    const [e] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, status)
                         VALUES ($1, $2, 'dm-user', 'daily', $3, 'approved') RETURNING id`, [CO, u.id, D1]);
    entry[k] = e.id;
  }
  for (const r of rows) if (r.timesheet_entry_id) r.timesheet_entry_id = entry[r.timesheet_entry_id];
  for (const r of rows) {
    await q(`INSERT INTO daily_tracking (row_id, company_code, division, project_id, date, equipment, equip_hours,
               equip_unit_cost, job_class, field_type, timesheet_entry_id, labor_hours, rate)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,0)`,
      [r.row_id, CO, r.division, r.project_id, r.date, r.equipment || null, r.equip_hours, r.equip_unit_cost,
        r.job_class || null, r.field_type || null, r.timesheet_entry_id]);
  }
}

async function viewMap() {
  const got = await q(`SELECT dem_row_id, dem_min_hours::float8 AS h, dem_ran_hours::float8 AS ran, dem_division
                       FROM daily_equip_minimum WHERE dem_company_code = $1`, [CO]);
  return new Map(got.map(r => [r.dem_row_id, { hours: r.h, ran: r.ran, division: r.dem_division }]));
}

const sameMaps = (a, b) => a.size === b.size && [...a].every(([k, v]) => b.has(k) && close(b.get(k).hours, v.hours) && close(b.get(k).ran, v.ran));
const show = m => JSON.stringify([...m].map(([k, v]) => [k, v.hours]).sort());

(async () => {
  await db.connect();
  try {
    await db.query(`SELECT 1 FROM daily_equip_minimum LIMIT 0`);
  } catch (e) {
    console.error('The view daily_equip_minimum is missing: load neon-schema.sql into the test database first.');
    process.exit(1);
  }
  await load();

  console.log('\nThe view: which entry carries each short day, and how much');
  const view = await viewMap();
  assert('the view tops up exactly the short days', view.size === EXPECT.size
    && [...EXPECT].every(([id, h]) => view.has(id) && close(view.get(id).hours, h)),
  { want: [...EXPECT].sort(), got: show(view) });
  assert('one job, 2.5 hours: 1.5 more on it', view.has(ids.alone) && close(view.get(ids.alone).hours, 1.5) && close(view.get(ids.alone).ran, 2.5));
  assert('2 + 2 on two jobs: no top-up', !view.has(ids.fourA) && !view.has(ids.fourB));
  assert('the job that ran it most carries it (1.5 on kj2 over 0.5 + 0.5 on kj1)', view.has(ids.splitC) && !view.has(ids.splitA) && !view.has(ids.splitB));
  assert('a tie between jobs goes to the first job id', view.has(ids.tieJob1) && !view.has(ids.tieJob2));
  assert('a tie inside a job goes to the first entry id', view.has(ids.tieRowA) && !view.has(ids.tieRowB));
  assert('case and spacing are folded: one machine, 3 hours', view.has(ids.foldB) && close(view.get(ids.foldB).ran, 3) && !view.has(ids.foldA));
  assert('the Trucking tab\'s ticket row, a payroll haul and a payroll truck (linked, or by its ts id) have no minimum',
    !view.has(ids.ticket) && !view.has(ids.haul) && !view.has(ids.payTruck) && !view.has(ids.payTruckLost));
  assert('a truck logged by hand on a job counts (3 hours: 1 more)', view.has(ids.handTruck) && close(view.get(ids.handTruck).hours, 1));
  assert('a payroll row naming a machine that is not a truck counts', view.has(ids.payMachine));
  assert('a deleted job\'s hours are left out (kj1\'s 1 hour makes the day: 3 more)', view.has(ids.liveRow) && close(view.get(ids.liveRow).ran, 1) && !view.has(ids.deadRow));
  assert('Mansio\'s day is its own', view.has(ids.mansio) && view.get(ids.mansio).division === 'mansio' && close(view.get(ids.mansio).hours, 3));
  assert('Turf has no minimum', !view.has(ids.turf));
  assert('a 0-hour entry neither carries nor makes a day', !view.has(ids.zeroOnly) && !view.has(ids.zeroPart) && view.has(ids.zeroCarry));
  assert('a correction takes its hours off the day (3 - 1: 2 more on the 3)', view.has(ids.corrA) && close(view.get(ids.corrA).hours, 2) && !view.has(ids.corrB));
  assert('exactly 4 in parts: none', !view.has(ids.exactA) && !view.has(ids.exactB));
  assert('the next day is its own day', view.has(ids.d2) && close(view.get(ids.d2).hours, 1));
  assert('1.1 + 1.2 + 0.3 is 2.6: 1.4 more, on the 1.2', view.has(ids.decB) && close(view.get(ids.decB).hours, 1.4));
  assert('pickups (by hand, by payroll, "PICK UP") have no minimum: charged the hours they ran',
    !view.has(ids.pickup) && !view.has(ids.pickupPay) && !view.has(ids.pickupWord));
  assert('a machine whose name only holds "pick" (Picker 9, 2 hours): 2 more', view.has(ids.picker) && close(view.get(ids.picker).hours, 2));
  assert('counts(): a pickup does not count, a picker does',
    !DM.counts({ equipment: 'Chevrolet 3500 Pickup - 0042', date: D2, equip_hours: 2 }) && DM.counts({ equipment: 'Picker 9', date: D2, equip_hours: 2 }));

  console.log('\nThe JS rule and the page\'s copy give the same');
  // The live jobs' entries, each division on its own, as the readers hold them.
  const live = r => r.project_id !== DEAD;
  const js = new Map();
  for (const d of DM.DIVISIONS) {
    for (const [k, v] of DM.dayMinimums(rows.filter(r => r.division === d && live(r)))) js.set(k, v);
  }
  assert('dayMinimums gives what the view gives', sameMaps(view, js), { view: show(view), js: show(js) });
  assert('appliesTo: Kiewit and Mansio only', DM.appliesTo('kiewit') && DM.appliesTo('mansio') && !DM.appliesTo('turf') && !DM.appliesTo('paving'));
  for (const file of ['kiewit-pinetree.html', 'kiewit-mansio.html']) {
    const rule = pageRule(file);
    const page = new Map();
    for (const d of DM.DIVISIONS) {
      // The page's shape: jobs with their rows (ids as `id`, numbers as text).
      const jobs = new Map();
      for (const r of rows.filter(x => x.division === d && live(x))) {
        if (!jobs.has(r.project_id)) jobs.set(r.project_id, { id: r.project_id, dailyRows: [] });
        jobs.get(r.project_id).dailyRows.push({
          id: r.row_id, date: r.date, equipment: r.equipment, equip_hours: String(r.equip_hours),
          equip_unit_cost: String(r.equip_unit_cost), job_class: r.job_class, field_type: r.field_type,
          timesheet_entry_id: r.timesheet_entry_id == null ? null : String(r.timesheet_entry_id),
        });
      }
      for (const [k, v] of rule([...jobs.values()])) page.set(k, v);
    }
    assert(`${file}'s copy gives what the view gives`, sameMaps(view, page), { view: show(view), page: show(page) });
  }
  assert('topUpCost prices the top-up at the entry\'s own rate (1.5 × 121)',
    close(DM.topUpCost(rows.find(r => r.row_id === ids.alone), js), 181.5) && DM.topUpCost(rows.find(r => r.row_id === ids.fourA), js) === 0);

  console.log('\nThe view keeps to the company and division a reader asks for');
  const plan = await q(`EXPLAIN SELECT dt.row_id, COALESCE(dem.dem_min_hours, 0) FROM daily_tracking dt
                        ${DM.sqlJoin('dt')}
                        WHERE dt.company_code = '${CO}' AND dt.division = 'kiewit'`);
  const text = plan.map(r => r['QUERY PLAN']).join('\n');
  const scans = text.split('\n').filter(l => /daily_tracking/.test(l)).length;
  const keyed = (text.match(/company_code = 'TESTDAYMIN'/g) || []).length;
  assert('both scans of daily_tracking (the reader\'s and the view\'s) are held to the company', scans >= 2 && keyed >= 2, text);
  const viaJoin = await q(`SELECT dt.row_id, ${DM.sqlTopUp('dt')}::float8 AS topup FROM daily_tracking dt ${DM.sqlJoin('dt')}
                           WHERE dt.company_code = $1 AND ${DM.sqlTopUp('dt')} > 0`, [CO]);
  assert('sqlJoin and sqlTopUp price the top-ups (1.5 × 121 on the first)',
    viaJoin.length === EXPECT.size - 1 && close(viaJoin.find(r => r.row_id === ids.alone).topup, 181.5), viaJoin);

  await runReaders();
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
  await db.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async e => {
  console.error(e);
  try { await db.end(); } catch (_) { /* closed */ }
  process.exit(1);
});

// ── The readers ─────────────────────────────────────────────────────────────
// The Neon driver as the readers call it: a tag, or (text, params).
function neonShim() {
  const lazy = (text, params) => {
    let p = null;
    const go = () => (p = p || db.query(text, params).then(r => r.rows));
    return { then: (a, b) => go().then(a, b), catch: b => go().catch(b) };
  };
  return (strings, ...vals) => {
    if (typeof strings === 'string') return lazy(strings, vals[0] || []);
    const text = strings.reduce((t, x, i) => t + x + (i < vals.length ? '$' + (i + 1) : ''), '');
    return lazy(text, vals);
  };
}

async function runReaders() {
  const sql = neonShim();
  const view = await viewMap();
  const topOf = r => (view.has(r.row_id) ? view.get(r.row_id).hours * r.equip_unit_cost : 0);
  const baseOf = r => r.equip_hours * r.equip_unit_cost;
  const jobCost = (division, job) => rows.filter(r => r.division === division && r.project_id === job)
    .reduce((t, r) => t + baseOf(r) + topOf(r), 0);
  const jobBase = (division, job) => rows.filter(r => r.division === division && r.project_id === job)
    .reduce((t, r) => t + baseOf(r), 0);
  // The job index the readers list jobs from.
  await q(`INSERT INTO app_data (key, value) VALUES ($1, $2)`, [`${CO}:fct_kiewit_projects_index`, JSON.stringify(KJ)]);
  await q(`INSERT INTO app_data (key, value) VALUES ($1, $2)`, [`${CO}:fct_mansio_projects_index`, JSON.stringify([MJ])]);

  console.log('\nThe Executive report: each job\'s actual cost takes its top-ups');
  const REPORT = require('../api/executive/report');
  const fin = await REPORT.buildFinancials(sql, CO, 'kiewit', KJ.map(id => ({ id, name: id })), null, {});
  for (const j of KJ) {
    const got = fin.perProject.get(j);
    assert(`${j}: actual is hours × rate plus its top-ups (${jobCost('kiewit', j).toFixed(2)})`,
      got && close(got.actual, jobCost('kiewit', j)), got && got.actual);
  }
  assert('kj1 carries 1.5 × 121 for the excavator\'s 2.5-hour day among its top-ups',
    fin.perProject.get('kj1').actual - jobBase('kiewit', 'kj1') >= 181.5 - 1e-6);
  const finM = await REPORT.buildFinancials(sql, CO, 'mansio', [{ id: MJ, name: 'M1' }], null, {});
  assert('Mansio: 1 hour at 121 is charged 4 (484)', close(finM.perProject.get(MJ).actual, 484), finM.perProject.get(MJ));
  const finT = await REPORT.buildFinancials(sql, CO, 'turf', [{ id: 'tj1', name: 'T1' }], null, {});
  assert('Turf: 1 hour at 121 stays 121', close(finT.perProject.get('tj1').actual, 121), finT.perProject.get('tj1'));
  const tier = await REPORT.readTierDays(sql, CO, 'kiewit', KJ);
  for (const j of KJ) {
    const sum = (tier.get(j) || []).reduce((t, d) => t + d[1], 0);
    assert(`${j}: the report's day-by-day costs add up to the same`, close(sum, jobCost('kiewit', j)), sum);
  }
  const kj1d1 = (tier.get('kj1') || []).filter(d => d[0] === D1).reduce((t, d) => t + d[1], 0);
  const kj1d1Want = rows.filter(r => r.division === 'kiewit' && r.project_id === 'kj1' && r.date === D1).reduce((t, r) => t + baseOf(r) + topOf(r), 0);
  assert('…and its top-ups land on the day they belong to', close(kj1d1, kj1d1Want), { kj1d1, kj1d1Want });

  console.log('\nMathis\'s daily entries');
  const jobsData = require('../api/lib/mathis-data/jobs');
  const daily = jobsData.datasets.find(d => d.key === 'daily_entries');
  const got = await daily.load({ sql, companyCode: CO, authz: { role: 'admin' } }, { divisions: ['kiewit', 'mansio'] });
  const alone = got.rows.find(r => r.equipment === 'Cat 315 Excavator - 1234' && r.date === D1 && r.division === 'kiewit');
  assert('the 2.5-hour entry: equip_hours 2.5, equip_min_hours 1.5, equipment cost 484',
    alone && close(alone.equip_hours, 2.5) && close(alone.equip_min_hours, 1.5) && close(alone.equip_cost, 484) && close(alone.total_cost, 484), alone);
  const four = got.rows.find(r => r.equipment === 'Deere 310 Backhoe - 5555' && r.job === 'KJ1');
  assert('a day with its 4 hours: no hours added, cost unchanged', four && four.equip_min_hours === null && close(four.equip_cost, 200), four);
  const mansio = got.rows.find(r => r.division === 'mansio');
  assert('Mansio\'s entry carries its own top-up', mansio && close(mansio.equip_min_hours, 3) && close(mansio.equip_cost, 484), mansio);
  const allCost = got.rows.reduce((t, r) => t + (r.total_cost || 0), 0);
  const wantAll = rows.filter(r => r.division !== 'turf' && r.project_id !== DEAD).reduce((t, r) => t + baseOf(r) + topOf(r), 0);
  assert('the entries\' total cost is every job\'s hours × rate plus every top-up', close(allCost, wantAll), { allCost, wantAll });
  const engine = require('../api/lib/mathis-data/engine');
  // limitsFor is given the divisions the read covered, as runQuery gives it.
  const said = (who, read) => engine.limitsFor(daily, who, read).filter(l => /4 hours a day/.test(l));
  const allThree = { role: 'admin', companyCode: CO, allowedDivisions: ['kiewit', 'mansio', 'turf'] };
  const admin = said(allThree, ['kiewit', 'mansio']);
  assert('Mathis is told the rule for each Kiewit division, with equip_min_hours',
    admin.length === 2 && admin.every(l => /equip_min_hours/.test(l)) && admin.some(l => /^Kiewit Pinetree/.test(l)) && admin.some(l => /^Kiewit Mansio/.test(l)), admin);
  assert('…and that pickups have no minimum', admin.every(l => /Pickups[^.]*no minimum/.test(l)), admin);
  const pick = got.rows.find(r => r.equipment === 'Chevrolet 3500 Pickup - 0042');
  assert('Mathis: the pickup\'s 2 hours at 20 cost 40, no hours added', pick && pick.equip_min_hours === null && close(pick.equip_cost, 40), pick);
  // Told the read covered both Kiewit divisions, so only the level gate
  // can keep the rule from a login that holds neither.
  const turfOnly = said({ role: 'admin', companyCode: CO, allowedDivisions: ['turf'] }, ['kiewit', 'mansio', 'turf']);
  assert('…and a login without those divisions is told nothing of it', turfOnly.length === 0, turfOnly);
  const turfRead = said(allThree, ['turf']);
  assert('…nor is an admin who holds them, on a read of Turf alone (a Turf answer, shared, carries no Kiewit rule)', turfRead.length === 0, turfRead);
  const pinetreeRead = said(allThree, ['kiewit']);
  assert('…and a read of Kiewit Pinetree alone is told Pinetree\'s rule, not Mansio\'s',
    pinetreeRead.length === 1 && /^Kiewit Pinetree/.test(pinetreeRead[0]), pinetreeRead);

  console.log('\nThe equipment figures: charged takes the top-ups, hours stay the hours run');
  const EM = require('../api/lib/equipment-metrics');
  const per = EM.periodFor(2027, '2027-12-31');
  const hours = await EM.readHours(sql, CO, per);
  const exc = hours.get('kiewit|cat 315 excavator - 1234');
  assert('Pinetree\'s excavator: 5.5 hours run, charged 968 (2.5 + 1.5 more, and 3 + 1 more, at 121)',
    exc && close(exc.slot.hours, 5.5) && close(exc.slot.charged, 968), exc && exc.slot);
  const excM = hours.get('mansio|cat 315 excavator - 1234');
  assert('the same machine in Mansio: 1 hour run, charged 484', excM && close(excM.slot.hours, 1) && close(excM.slot.charged, 484), excM && excM.slot);
  const excT = hours.get('turf|cat 315 excavator - 1234');
  assert('…and in Turf: 1 hour, charged 121', excT && close(excT.slot.charged, 121), excT && excT.slot);
  const hamm = hours.get('kiewit|hamm roller - 8888');
  assert('a deleted job\'s hours stay out, and the live job\'s hour is charged 4', hamm && close(hamm.slot.hours, 1) && close(hamm.slot.charged, 360), hamm && hamm.slot);
  const byJob = await EM.readMachineJobs(sql, CO, per, { units: [], hours, key: 'kiewit|cat 315 excavator - 1234' });
  const kj1 = (byJob || []).find(j => j.id === 'kj1');
  assert('the machine\'s jobs: kj1 charged 968', kj1 && close(kj1.charged, 968), byJob);

  console.log('\nThe Mathis digest\'s machines, given the top-ups');
  const dailyM = require('../api/lib/daily-cost-metrics');
  const projects = KJ.map(id => ({ id, name: id, dailyRows: rows.filter(r => r.division === 'kiewit' && r.project_id === id)
    .map(r => ({ id: r.row_id, equipment: r.equipment, equip_hours: r.equip_hours, equip_unit_cost: r.equip_unit_cost })) }));
  const mins = new Map([...view].filter(([, v]) => v.division === 'kiewit'));
  const usage = dailyM.equipmentUsage(projects, p => p.name, mins);
  const u = usage.rows.find(x => x.name === 'Cat 315 Excavator - 1234');
  assert('equipmentUsage adds the top-ups to a machine\'s cost, not its hours', u && close(u.hours, 5.5) && close(u.cost, 968), u);
  const plain = dailyM.equipmentUsage(projects, p => p.name);
  assert('…and without them stays hours × rate', close(plain.rows.find(x => x.name === 'Cat 315 Excavator - 1234').cost, 665.5));
}
