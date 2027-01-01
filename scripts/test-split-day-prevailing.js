#!/usr/bin/env node
'use strict';
/**
 * A split day's prevailing-wage hours follow the job each part went to: the
 * rule, the payroll figures Mathis reads, and the Payroll page's own copy.
 * No database (scripts/test-split-day-prevailing-sql.js runs it through the
 * real approval).
 *
 * Run: node scripts/test-split-day-prevailing.js
 *
 * The owner's rule (2026-12-29): when payroll's split sends part of a day to
 * another job, the hours of each part are prevailing or standard by THAT
 * job's flag, the way the job cost tab already prices them; a day nobody split
 * reads by its own job, as before. A row stamped as travel is never prevailing
 * up to the travel filed on the timesheet (past it, it is work: the owner,
 * 2026-12-30), and an off-site haul stays standard either way. Travel is the
 * approval's stamp alone: a job page may re-code a payroll row's cost and sub
 * code, and that must not move anyone's pay hours.
 *
 * Invented data only.
 */

const fs   = require('fs');
const path = require('path');
const { requireFn } = require('./lib/fn-source');

const ROOT = path.resolve(__dirname, '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'payroll.html'), 'utf8');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); }
}
const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 0.001;
const tryReq = p => { try { return require(path.join(ROOT, p)); } catch (err) { return { __missing: err.message }; } };

const M = require(path.join(ROOT, 'api/lib/payroll-metrics.js'));
const L = tryReq('api/lib/split-prevailing.js');
const report = require(path.join(ROOT, 'api/executive/report.js'));

// ── The rule ───────────────────────────────────────────────────────────────
console.log('\n[the rule: a split day by the jobs its cost rows went to]');
assert('api/lib/split-prevailing.js holds the rule', typeof L.splitPrevailing === 'function', L.__missing);
if (typeof L.splitPrevailing === 'function') {
  const flags = { 'turf/PW1': true, 'turf/STD1': false, 'paving/V9': true, 'paving/PW1': false };
  const flagOf = (d, j) => flags[`${d}/${j}`] === true;
  // A day of 9 work hours and 1 of travel, as filed: the split always adds up
  // to the two (validateSplit), and a day whose rows do not is not read by them.
  const day = (job, hours = 9, travel = 1) => ({ division: 'turf', job_id: job, computed_hours: hours, travel_hours: travel });
  const row = (job, h, over = {}) => Object.assign({ division: 'turf', project_id: job, labor_hours: h, field_type: null, sub_code: 'A', cost_code: '02-100' }, over);
  const T = (job, h) => row(job, h, { field_type: 'Travel', cost_code: '02-900', sub_code: '' });

  assert('a day whose rows are all on its own job is not a split day (null: read by its own job)',
    L.splitPrevailing(day('PW1'), [row('PW1', 9), T('PW1', 1)], false, flagOf) === null);
  assert('nor is a day with no rows at all (not approved, or nothing posted)',
    L.splitPrevailing(day('PW1'), [], false, flagOf) === null);
  let s = L.splitPrevailing(day('STD1'), [row('STD1', 5), row('PW1', 4), T('STD1', 1)], false, flagOf);
  assert('a standard day with 4 h sent to a prevailing-wage job: 4 prevailing', s && near(s.pw, 4) && near(s.haul, 0), s);
  s = L.splitPrevailing(day('PW1'), [row('PW1', 5), row('STD1', 4), T('PW1', 1)], false, flagOf);
  assert('a prevailing day with 4 h sent to a standard job: 5 prevailing (travel never)', s && near(s.pw, 5), s);
  s = L.splitPrevailing(day('PW1'), [row('PW1', 6), T('PW1', 1)], true, flagOf);
  assert('a prevailing day that sent 3 h to a tab with no cost rows (Truck Tracking): a split day, 6 prevailing',
    s && near(s.pw, 6), s);
  s = L.splitPrevailing(day('STD1'), [row('STD1', 6), row('V9', 3, { division: 'paving' }), T('STD1', 1)], false, flagOf);
  assert('hours sent to another division read that division\'s job (paving V9: prevailing)', s && near(s.pw, 3), s);
  s = L.splitPrevailing(day('PW1'), [row('PW1', 6), row('PW1', 3, { division: 'paving' }), T('PW1', 1)], false, flagOf);
  assert('  and the same job number in another division is another job (paving PW1: standard)', s && near(s.pw, 6), s);
  s = L.splitPrevailing(day('PW1', 9, 0), [row('PW1', 5, { sub_code: 'Travel Time' }), row('STD1', 4)], false, flagOf);
  assert('a payroll row re-coded to a travel sub code on a job page keeps its hours prevailing: only the approval\'s Travel stamp counts',
    s && near(s.pw, 5), s);
  s = L.splitPrevailing(day('PW1', 9, 0), [row('PW1', 5, { cost_code: '02-900 Travel' }), row('STD1', 4)], false, flagOf);
  assert('  and the same for a travel cost code', s && near(s.pw, 5), s);
  // A day with its drive filed and stamped Travel on its own standard job: a
  // code typed on a job page, read as travel, would take most of the 5 h sent
  // to prevailing-wage PW1 off its prevailing hours (only the drive filed is
  // the drive, but shared over every row read as travel).
  s = L.splitPrevailing(day('STD1'), [row('STD1', 4), row('PW1', 5, { sub_code: 'Travel Time' }), T('STD1', 1)], false, flagOf);
  assert('  and on a day whose filed drive is stamped on another job: the 5 h re-coded on PW1 stay prevailing, all of them',
    s && near(s.pw, 5), s);
  s = L.splitPrevailing(day('STD1'), [row('STD1', 4), row('PW1', 5, { cost_code: '02-900 Travel' }), T('STD1', 1)], false, flagOf);
  assert('  the same for a travel cost code', s && near(s.pw, 5), s);
  s = L.splitPrevailing(day('STD1', 9, 0), [row('STD1', 3), row('PW1', 4, { field_type: 'Haul — To/From Site' }), row('PW1', 2, { field_type: 'Haul — On Site' })], false, flagOf);
  assert('an off-site haul on a prevailing-wage job is standard (and noted as moved); an on-site haul stays prevailing',
    s && near(s.pw, 2) && near(s.haul, 4), s);
  // 8 work and 3 travel, all 11 booked as work on prevailing-wage rows.
  s = L.splitPrevailing(day('STD1', 8, 3), [row('PW1', 6), row('PW1', 5)], false, flagOf);
  assert('never more than the day\'s work hours (prevailing + standard is still the day)', s && near(s.pw, 8), s);
  s = L.splitPrevailing(day('STD1', 8, 3), [row('PW1', 6), row('PW1', 5, { field_type: 'Haul — To/From Site' })], false, flagOf);
  assert('  and the off-site haul comes off the day\'s work first, standard wherever it sits: 5 noted as moved, 3 prevailing (8 - 5)',
    s && near(s.pw, 3) && near(s.haul, 5), s);

  console.log('\n[an off-site haul sent to another prevailing-wage job]');
  // A prevailing-wage day of 9 work and 1 travel filed with no travel row: 6 h
  // on its own job (the drive booked there as work) and a 4 h off-site haul
  // sent to another prevailing-wage job. By hand: 9 work less the 4 h haul.
  const pw2 = (d, j) => j === 'PW2' || flagOf(d, j);
  s = L.splitPrevailing(day('PW1'), [row('PW1', 6), row('PW2', 4, { field_type: 'Haul — To/From Site' })], false, pw2, () => '');
  assert('own job 6 h, a 4 h off-site haul on prevailing-wage job PW2: 5 prevailing and 4 noted as moved (9 - 4), never 6 and 3',
    s && near(s.pw, 5) && near(s.haul, 4), s);
  assert('  the haul\'s part is truck time, none of it prevailing',
    s && s.parts.length === 1 && s.parts[0].job_id === 'PW2' && near(s.parts[0].truck, 4) && near(s.parts[0].pw, 0), s && s.parts);
  {
    const t = M.payrollMetrics({ entries: [
      { id: 1, username: 'testworker', entry_type: 'daily', status: 'approved', division: 'turf', job_id: 'PW1', work_date: '2026-11-02',
        created_at: '2026-11-02T12:00:00Z', computed_hours: 9, travel_hours: 1, prevailing_wage: true,
        haul_type: 'off_site', haul_hours: 4, haul_off_site_hours: 4 },
      { id: 2, username: 'testworker', entry_type: 'daily', status: 'approved', division: 'turf', job_id: 'PW1', work_date: '2026-11-03',
        created_at: '2026-11-03T12:00:00Z', computed_hours: 9, travel_hours: 1, prevailing_wage: true,
        haul_type: 'off_site', haul_hours: 4, haul_off_site_hours: 4, split_pw_hours: s && s.pw, split_pw_haul_hours: s && s.haul },
    ], periodStart: '2026-11-01', periodEnd: '2026-11-14' });
    assert('  the same as the day with its haul left on its own job (5 prevailing, 4 moved): payroll adds up 10 and 8',
      near(t.totals.pwHours, 10) && near(t.totals.haulHours, 8) && near(t.totals.stdHours, 10), t.totals);
  }

  console.log('\n[a row with no labour hours moves none of the worker\'s hours]');
  // A machine or a material on another job, with no labour on it.
  const machine = job => row(job, 0, { equipment: 'Sample Roller', equip_hours: 2 });
  assert('a prevailing day, 9 work filed with no travel, 8 h on its job and 1 h stamped Travel: not a split day (null)',
    L.splitPrevailing(day('PW1', 9, 0), [row('PW1', 8), T('PW1', 1)], false, flagOf) === null);
  assert('  nor with a machine row of no labour on standard job STD1 beside it (still null: 9 prevailing by its own job, not 8)',
    L.splitPrevailing(day('PW1', 9, 0), [row('PW1', 8), T('PW1', 1), machine('STD1')], false, flagOf) === null);
  assert('  nor an off-site haul day with such a row (still read as its own job: 5 prevailing, not 6)',
    L.splitPrevailing(day('PW1'), [row('PW1', 6), row('PW1', 4, { field_type: 'Haul — To/From Site' }), machine('STD1')], false, flagOf) === null);
  assert('  nor a standard day with one on prevailing-wage job PW1 (no part of 0 h)',
    L.splitPrevailing(day('STD1'), [row('STD1', 9), T('STD1', 1), machine('PW1')], false, flagOf) === null);
  assert('  nor a row of no labour sent to a tab',
    L.splitPrevailing(day('PW1'), [row('PW1', 9), T('PW1', 1)], [{ labor_hours: 0, equipment: 'Sample Roller', equip_hours: 2,
      dest: { division: 'trucking', job_id: 'X', job_label: 'X' } }], flagOf) === null);
  s = L.splitPrevailing(day('STD1'), [row('STD1', 5), row('PW1', 4), T('STD1', 1), machine('V9')], false, flagOf, () => '');
  assert('a split day with such a row on a third job: its parts are the jobs the hours went to, not that one',
    s && near(s.pw, 4) && s.parts.length === 1 && s.parts[0].job_id === 'PW1', s && s.parts);
  s = L.splitPrevailing(day('STD1'), [row('STD1', 5), row('PW1', 4), T('STD1', 1)], [{ labor_hours: 0, equipment: 'Sample Roller', equip_hours: 2,
    dest: { division: 'trucking', job_id: 'X', job_label: 'X' } }], flagOf, () => '');
  assert('  nor one sent to a tab with no labour on it', s && near(s.pw, 4) && s.parts.length === 1 && s.parts[0].job_id === 'PW1', s && s.parts);

  console.log('\n[the rows and the day: to the cent, and no further]');
  assert('rows 0.05 h over the day (10.05 of 10): not the day, read by its own job (null)',
    L.splitPrevailing(day('STD1'), [row('STD1', 5.05), row('PW1', 4), T('STD1', 1)], false, flagOf) === null);
  assert('  nor 0.05 h short (9.95)',
    L.splitPrevailing(day('STD1'), [row('STD1', 4.95), row('PW1', 4), T('STD1', 1)], false, flagOf) === null);
  s = L.splitPrevailing(day('STD1'), [row('STD1', 5.01), row('PW1', 4), T('STD1', 1)], false, flagOf);
  assert('  but a cent over (10.01) is the day, kept to the cent', s && near(s.pw, 4), s);

  console.log('\n[a split day whose rows are no longer the day reads by its own job]');
  assert('its cost rows gone part way through an un-approve, only the 3 h sent to Truck Tracking left: not read by them (null)',
    L.splitPrevailing(day('PW1'), [], [{ labor_hours: 3, is_travel: false, dest: { division: 'trucking', job_id: 'Sample Customer A', job_label: 'Sample Customer A' } }], flagOf) === null);
  assert('  nor a day with one of its rows gone (5 of its 10 hours)',
    L.splitPrevailing(day('STD1'), [row('PW1', 4), T('STD1', 1)], false, flagOf) === null);
  assert('  nor one with a row left over from an earlier approval beside its own (14 of 10)',
    L.splitPrevailing(day('STD1'), [row('STD1', 5), row('PW1', 4), T('STD1', 1), row('PW1', 4)], false, flagOf) === null);
  s = L.splitPrevailing(day('STD1', 8.33, 1.17), [row('STD1', 3.33), row('PW1', 5), T('STD1', 1.17)], false, flagOf);
  assert('  but rows that add up to the day to the cent are read (8.33 + 1.17)', s && near(s.pw, 5), s);
  s = L.splitPrevailing(day('PW1'), [row('PW1', 6), T('PW1', 1)], [{ labor_hours: 3, is_haul: true, dest: { division: 'trucking', job_id: 'X', job_label: 'X' } }], flagOf);
  assert('  and the hours sent to a tab count toward the day (6 + 1 + 3)', s && near(s.pw, 6), s);

  console.log('\n[the day\'s drive booked as work on a prevailing-wage job]');
  s = L.splitPrevailing(day('STD1'), [row('PW1', 10)], false, flagOf, () => '');
  assert('the whole day (9 work, 1 travel) sent as 10 h of work to Job B: 9 prevailing, and the part carries 9, never more than the day',
    s && near(s.pw, 9) && s.parts.length === 1 && near(s.parts[0].hours, 10) && near(s.parts[0].pw, 9), s);
  s = L.splitPrevailing(day('STD1', 8, 2), [row('PW1', 6), row('V9', 4, { division: 'paving' })], false, flagOf, () => '');
  const sc = s ? Object.fromEntries(s.parts.map(p => [p.job_id, p])) : {};
  assert('  two parts over the day\'s 8 work hours (6 + 4 prevailing): 8, each part scaled the same (4.8 and 3.2)',
    s && near(s.pw, 8) && sc.PW1 && near(sc.PW1.pw, 4.8) && sc.V9 && near(sc.V9.pw, 3.2), s);

  console.log('\n[the parts that went to another job, for the Projects report]');
  const labels = { 'turf/PW1': 'Sample Field Job B · 26001', 'paving/V9': 'Sample Field Job C' };
  const labelOf = (d, j) => labels[`${d}/${j}`] || '';
  s = L.splitPrevailing(day('STD1'), [row('STD1', 5), row('PW1', 4), T('STD1', 1)], false, flagOf, labelOf);
  assert('a standard day with 4 h sent to prevailing-wage job B: one part, on job B by the name the job picker shows, 4 h, all prevailing',
    s && Array.isArray(s.parts) && s.parts.length === 1 && s.parts[0].division === 'turf' && s.parts[0].job_id === 'PW1'
      && s.parts[0].job_label === 'Sample Field Job B · 26001' && near(s.parts[0].hours, 4) && near(s.parts[0].pw, 4)
      && near(s.parts[0].travel, 0) && near(s.parts[0].truck, 0), s);
  s = L.splitPrevailing(day('PW1'), [row('PW1', 3), row('STD1', 3), T('STD1', 1), row('STD1', 1, { field_type: 'Haul — On Site' }),
    row('V9', 2, { division: 'paving', field_type: 'Haul — To/From Site' })], false, flagOf, labelOf);
  const byJob = s ? Object.fromEntries(s.parts.map(p => [`${p.division}/${p.job_id}`, p])) : {};
  assert('a part carries its travel and its time in the truck (either haul), and no prevailing hours on a standard job',
    s && s.parts.length === 2 && byJob['turf/STD1'] && near(byJob['turf/STD1'].hours, 5) && near(byJob['turf/STD1'].travel, 1)
      && near(byJob['turf/STD1'].truck, 1) && near(byJob['turf/STD1'].pw, 0), s);
  assert('  an off-site haul sent to a prevailing-wage job is truck time and not prevailing (noted as moved)',
    byJob['paving/V9'] && near(byJob['paving/V9'].hours, 2) && near(byJob['paving/V9'].truck, 2) && near(byJob['paving/V9'].pw, 0)
      && near(s.pw, 3) && near(s.haul, 2), s);
  assert('  and the day\'s own job is never one of its parts', s && !s.parts.some(p => p.division === 'turf' && p.job_id === 'PW1'), s);
  // A driver's day: the haul question answered on the timesheet (haul_type).
  const haulDay = (over = {}) => Object.assign(day('PW1'), { haul_type: 'off_site' }, over);
  const TRUCKS = { division: 'trucking', job_id: 'Sample Customer A', job_label: 'Sample Customer A' };
  s = L.splitPrevailing(haulDay(), [row('PW1', 6), T('PW1', 1)], [
    { labor_hours: 3, is_travel: false, is_haul: true, dest: TRUCKS },
  ], flagOf, labelOf);
  assert('hours sent to Truck Tracking are a part too, by the customer the split named, never prevailing',
    s && near(s.pw, 6) && s.parts.length === 1 && s.parts[0].division === 'trucking' && s.parts[0].job_label === 'Sample Customer A'
      && near(s.parts[0].hours, 3) && near(s.parts[0].truck, 3) && near(s.parts[0].pw, 0), s);

  console.log('\n[the truck on hours sent to a tab is the approval\'s answer]');
  const sentTruck = (b, e) => {
    const x = L.splitPrevailing(e || haulDay(), [row('PW1', 6), T('PW1', 1)], [Object.assign({ labor_hours: 3, dest: TRUCKS }, b)], flagOf, labelOf);
    return x && x.parts[0] ? x.parts[0] : null;
  };
  let pt = sentTruck({ equipment: 'Sample Triaxle', equip_hours: 3 });
  assert('a truck named and priced on it, the haul box left unanswered: truck time, as the approval counts it in the day\'s haul hours',
    pt && near(pt.truck, 3) && near(pt.travel, 0), pt);
  pt = sentTruck({ equipment: 'Sample Triaxle', equip_hours: 3 }, haulDay({ truck_unit: 'sample triaxle' }));
  assert('  and when it is the truck the driver named (any case)', pt && near(pt.truck, 3), pt);
  pt = sentTruck({ equipment: 'Sample Roller', equip_hours: 3 }, haulDay({ truck_unit: 'Sample Triaxle' }));
  assert('  but not another machine than the truck he named', pt && near(pt.truck, 0), pt);
  pt = sentTruck({ equipment: 'Sample Triaxle', equip_hours: 0 });
  assert('  nor a truck named with no hours on it', pt && near(pt.truck, 0), pt);
  pt = sentTruck({ equipment: 'Sample Triaxle', equip_hours: 3, is_haul: false });
  assert('  nor where the approver said it was not a haul', pt && near(pt.truck, 0), pt);
  pt = sentTruck({ is_haul: true }, day('PW1'));
  assert('  nor on a day with no haul answered (the approval counts no haul hours on it)', pt && near(pt.truck, 0), pt);
  // 6 work and 4 travel filed: the hour stamped Travel and the 3 h sent are the day's drive.
  pt = sentTruck({ equipment: 'Sample Triaxle', equip_hours: 3, sub_code: 'Travel' }, haulDay({ computed_hours: 6, travel_hours: 4 }));
  assert('a row sent to a tab with a travel code is travel, as the approval reads it, not truck time', pt && near(pt.travel, 3) && near(pt.truck, 0), pt);
  pt = sentTruck({ equipment: 'Sample Triaxle', equip_hours: 3, sub_code: 'Travel' });
  assert('  but only up to the travel filed (1 h, with the 1 h stamped Travel on its own job): 0.75 of its 3 h, the rest work, still not truck time',
    pt && near(pt.travel, 0.75) && near(pt.truck, 0) && near(pt.hours, 3) && near(pt.pw, 0), pt);

  console.log('\n[the drive is the travel filed, not the rows stamped Travel (owner, 2026-12-30)]');
  // Sample Field Job E: a second prevailing-wage job.
  const pwE = (d, j) => j === 'PW2' || flagOf(d, j);
  // E9a by hand: a prevailing day of 9 work filed with NO travel; 4 h on its own
  // job, an hour stamped Travel there, and 4 h sent to prevailing-wage PW2.
  // Unsplit, the day is 9 prevailing (its work hours, whatever its rows were
  // coded), so split it is 9 too: the hour stamped Travel is work.
  s = L.splitPrevailing(day('PW1', 9, 0), [row('PW1', 4), T('PW1', 1), row('PW2', 4)], false, pwE, () => '');
  assert('filed travel 0: 9 prevailing (4 + the 1 h stamped Travel + 4), as the same day unsplit, never 8',
    s && near(s.pw, 9) && near(s.haul, 0), s);
  assert('  PW2\'s part is its 4 h, all prevailing work, no drive',
    s && s.parts.length === 1 && s.parts[0].job_id === 'PW2' && near(s.parts[0].hours, 4) && near(s.parts[0].pw, 4) && near(s.parts[0].travel, 0), s && s.parts);
  assert('  and the same rows unsplit (all on PW1) are not a split day: read by its own job, 9 prevailing',
    L.splitPrevailing(day('PW1', 9, 0), [row('PW1', 8), T('PW1', 1)], false, pwE) === null);
  s = L.splitPrevailing(day('PW1', 9, 0), [row('PW1', 4), row('PW2', 4), T('PW2', 1)], false, pwE, () => '');
  assert('  the hour stamped Travel on the part instead: still 9, and the part 5 h prevailing, no drive',
    s && near(s.pw, 9) && s.parts.length === 1 && near(s.parts[0].hours, 5) && near(s.parts[0].pw, 5) && near(s.parts[0].travel, 0), s);
  s = L.splitPrevailing(day('PW1', 9, 0), [row('PW1', 4), T('STD1', 1), row('PW2', 4)], false, pwE, () => '');
  assert('  stamped Travel on standard STD1: work there, standard (8 prevailing, STD1\'s part 1 h of work, none of it drive)',
    s && near(s.pw, 8) && s.parts.find(p => p.job_id === 'STD1') && near(s.parts.find(p => p.job_id === 'STD1').travel, 0)
      && near(s.parts.find(p => p.job_id === 'STD1').pw, 0), s);
  // Filed travel smaller than the stamped row: 8 work and half an hour of
  // travel filed; an hour stamped Travel on PW1. Half of it is the drive and
  // half is work: 4 + 0.5 + 3.5 = 8, the day's work hours, as unsplit.
  s = L.splitPrevailing(day('PW1', 8, 0.5), [row('PW1', 4), T('PW1', 1), row('PW2', 3.5)], false, pwE, () => '');
  assert('filed travel 0.5, an hour stamped Travel: 8 prevailing (its work hours, as unsplit), not 7.5',
    s && near(s.pw, 8) && s.parts.length === 1 && near(s.parts[0].pw, 3.5) && near(s.parts[0].travel, 0), s);
  s = L.splitPrevailing(day('PW1', 8, 0.5), [row('PW1', 4), row('PW2', 3.5), T('PW2', 1)], false, pwE, () => '');
  assert('  stamped on the part: its drive is the 0.5 filed, its other 0.5 prevailing work (part 4.5 h, 4 prevailing, 0.5 drive)',
    s && near(s.pw, 8) && near(s.parts[0].hours, 4.5) && near(s.parts[0].pw, 4) && near(s.parts[0].travel, 0.5), s);
  // Two rows stamped Travel, 2 h, on a day filed with 1: each is half drive.
  s = L.splitPrevailing(day('PW1', 9, 1), [row('PW1', 4), T('PW1', 1), row('PW2', 4), T('PW2', 1)], false, pwE, () => '');
  assert('  two hours stamped Travel on a day filed with one: each half drive, half prevailing work (9 prevailing, part 5 h, 4.5 prevailing, 0.5 drive)',
    s && near(s.pw, 9) && near(s.parts[0].hours, 5) && near(s.parts[0].pw, 4.5) && near(s.parts[0].travel, 0.5), s);
  // Filed travel larger than the stamped rows: 8 work and 1.5 travel filed, an
  // hour stamped Travel; the other half hour booked as work on PW1. The rows on
  // prevailing-wage jobs come to 8.5, more than the day's 8: 8, each part
  // scaled with the day.
  s = L.splitPrevailing(day('PW1', 8, 1.5), [row('PW1', 4.5), T('PW1', 1), row('PW2', 4)], false, pwE, () => '');
  assert('filed travel 1.5, an hour stamped Travel: 8 prevailing (its work hours, as unsplit), the part scaled to 8 in 8.5',
    s && near(s.pw, 8) && s.parts.length === 1 && Math.abs(s.parts[0].pw - 4 * 8 / 8.5) < 0.006 && near(s.parts[0].travel, 0), s);
  s = L.splitPrevailing(day('STD1', 8, 1.5), [row('STD1', 4.5), T('STD1', 1), row('PW1', 4)], false, pwE, () => '');
  assert('  a standard day, the same: the 4 h sent to PW1 prevailing, the Travel hour the drive (filed covers it)',
    s && near(s.pw, 4) && near(s.parts[0].pw, 4) && near(s.parts[0].travel, 0), s);
  s = L.splitPrevailing(day('STD1', 9, 0), [row('STD1', 4), row('PW1', 4), T('PW1', 1)], false, pwE, () => '');
  assert('a standard day filed with no travel, the hour stamped Travel sent to PW1 with 4 h of work: 5 prevailing, the part 5 h of work',
    s && near(s.pw, 5) && near(s.parts[0].hours, 5) && near(s.parts[0].pw, 5) && near(s.parts[0].travel, 0), s);
  s = L.splitPrevailing(day('PW1', 9, 1), [row('PW1', 5), row('PW2', 4), T('PW1', 1)], false, pwE, () => '');
  assert('filed travel that covers the hour stamped Travel: the drive, as before (9 prevailing of 9 work)',
    s && near(s.pw, 9) && near(s.parts[0].pw, 4), s);
}

// ── What payroll and Mathis add up ─────────────────────────────────────────
console.log('\n[payroll-metrics reads a split day by its parts]');
const entry = over => Object.assign({ id: 1, username: 'testworker', entry_type: 'daily', status: 'approved', division: 'turf',
  job_id: 'STD1', work_date: '2026-11-02', created_at: '2026-11-02T12:00:00Z', computed_hours: 9, travel_hours: 1,
  prevailing_wage: false, haul_type: null, haul_hours: null, haul_off_site_hours: null }, over);
const tot = list => M.payrollMetrics({ entries: list, periodStart: '2026-11-01', periodEnd: '2026-11-14' }).totals;
{
  let t = tot([entry({ split_pw_hours: 4, split_pw_haul_hours: 0 })]);
  assert('a standard day with 4 h sent to a prevailing-wage job: 4 prevailing, 6 standard', near(t.pwHours, 4) && near(t.stdHours, 6), t);
  t = tot([entry({ job_id: 'PW1', prevailing_wage: true, split_pw_hours: 5, split_pw_haul_hours: 0 })]);
  assert('a prevailing day with 4 h sent to a standard job: 5 prevailing, 5 standard', near(t.pwHours, 5) && near(t.stdHours, 5), t);
  t = tot([entry({ job_id: 'PW1', prevailing_wage: true })]);
  assert('a prevailing day nobody split: 9 prevailing, as before', near(t.pwHours, 9) && near(t.stdHours, 1), t);
  t = tot([entry({ job_id: 'PW1', prevailing_wage: true, haul_type: 'off_site', haul_hours: 3, haul_off_site_hours: 3 })]);
  assert('  and its off-site haul still comes out of prevailing (6), noted as 3 moved', near(t.pwHours, 6) && near(t.haulHours, 3), t);
  t = tot([entry({ haul_type: 'off_site', haul_hours: 4, haul_off_site_hours: 4, split_pw_hours: 2, split_pw_haul_hours: 4 })]);
  assert('a split day\'s off-site haul on a prevailing-wage job is noted as moved (the haul note), standard either way',
    near(t.pwHours, 2) && near(t.haulHours, 4) && near(t.stdHours, 8), t);
  t = tot([entry({ split_pw_hours: 6, split_pw_haul_hours: 8 })]);
  assert('the haul noted as moved on a split day is never more than the rest of its work hours (9 - 6 = 3)',
    near(t.pwHours, 6) && near(t.haulHours, 3), t);
  t = tot([entry({ split_pw_hours: 'not a number' })]);
  assert('a split figure that cannot be read falls back to the day\'s own job (no prevailing on a standard job)', near(t.pwHours, 0), t);
  if (typeof M.prevailingWorkHours === 'function') {
    assert('prevailingWorkHours clamps a split figure to the day', M.prevailingWorkHours(entry({ split_pw_hours: 12 }), 9) === 9
      && M.prevailingWorkHours(entry({ split_pw_hours: -2 }), 9) === 0);
  } else assert('payroll-metrics exports prevailingWorkHours', false);

  // The week: 5 days, 50 hours; the last day (all overtime) is a split day.
  const week = [1, 2, 3, 4].map(i => entry({ id: i, work_date: `2026-11-0${i + 1}`, job_id: 'PW1', prevailing_wage: true }))
    .concat(entry({ id: 5, work_date: '2026-11-06', split_pw_hours: 3, split_pw_haul_hours: 0 }));
  const w = M.weeklyOvertime(week, { from: '2026-11-02', to: '2026-11-08' }).weeks[0];
  assert('the weekly overtime on a split day past the fortieth hour is split by its parts (3 of 10 prevailing)',
    near(w.otHours, 10) && near(w.otPwHours, 3) && near(w.otStdHours, 7), w);
}

// ── The page's own copy ────────────────────────────────────────────────────
console.log('\n[payroll.html says the same thing]');
let pagePw = null;
try {
  pagePw = new Function(`${requireFn(PAGE, 'isOffSiteHaul', 'payroll.html')}
    ${requireFn(PAGE, 'offSiteHaulWork', 'payroll.html')}
    ${requireFn(PAGE, 'prevailingWorkHours', 'payroll.html')}
    return prevailingWorkHours;`)();
} catch (err) { pagePw = null; }
assert('payroll.html carries its own prevailingWorkHours', typeof pagePw === 'function');
if (typeof pagePw === 'function' && typeof M.prevailingWorkHours === 'function') {
  const cases = [];
  for (const pw of [true, false, null]) for (const sp of [undefined, null, 0, 4, 9, 12, -1, 'x']) {
    for (const haul of [null, 'off_site', 'on_site']) {
      cases.push(entry({ prevailing_wage: pw, split_pw_hours: sp, haul_type: haul, haul_hours: haul ? 3 : null, haul_off_site_hours: haul === 'off_site' ? 3 : null }));
    }
  }
  const bad = cases.filter(c => !near(pagePw(c, 9), M.prevailingWorkHours(c, 9)));
  assert(`  and it agrees with payroll-metrics on all ${cases.length} cases`, bad.length === 0, bad.slice(0, 3));
}
{
  // The page's weekly overtime (the Hours Report's OT split) on the same week.
  let page = null;
  try {
    page = new Function(`const OT_WEEKLY_THRESHOLD = 40;
      ${['isOffSiteHaul', 'offSiteHaulWork', 'prevailingWorkHours', 'weekStartOf', 'weekEndOf', 'stampKey', 'compareIds', 'byEntryOrder', 'weeklyOvertime']
        .map(n => requireFn(PAGE, n, 'payroll.html')).join('\n')}
      return weeklyOvertime;`)();
  } catch (err) { page = null; }
  assert('the page\'s weekly overtime lifts with the helper', typeof page === 'function');
  if (typeof page === 'function') {
    const week = [1, 2, 3, 4].map(i => entry({ id: i, work_date: `2026-11-0${i + 1}`, job_id: 'PW1', prevailing_wage: true }))
      .concat(entry({ id: 5, work_date: '2026-11-06', split_pw_hours: 3, split_pw_haul_hours: 0 }));
    const w = page(week, { from: '2026-11-02', to: '2026-11-08' }).weeks[0];
    assert('  and splits the split day\'s overtime by its parts too (3 of 10)', near(w.otPwHours, 3) && near(w.otStdHours, 7), w);
  }
}
{
  console.log('\n[the Prevailing Wage pill on a split day]');
  const pill = new Function('offSiteHaulWork', 'isOffSiteHaul',
    `${requireFn(PAGE, 'prevailingWageHtml', 'payroll.html')}; return prevailingWageHtml;`,
  )(M.offSiteHaulWork, e => !!e && e.haul_type === 'off_site');
  const p = over => pill(entry(over));
  assert('some of its work sent to a prevailing-wage job: "Part", with both figures',
    />Part</.test(p({ split_pw_hours: 4 })) && /4\.00 h/.test(p({ split_pw_hours: 4 })) && /5\.00 h/.test(p({ split_pw_hours: 4 })),
    p({ split_pw_hours: 4 }));
  assert('all of it: "Yes" though the day\'s own job is standard', />Yes</.test(p({ split_pw_hours: 9 })), p({ split_pw_hours: 9 }));
  assert('none of it: "No" though the day\'s own job is prevailing wage',
    />No</.test(p({ job_id: 'PW1', prevailing_wage: true, split_pw_hours: 0 })), p({ job_id: 'PW1', prevailing_wage: true, split_pw_hours: 0 }));
  assert('a day nobody split still reads its own job', />Yes</.test(p({ prevailing_wage: true })) && />No</.test(p({})));
  assert('amber for prevailing, grey for standard, never a new colour',
    /pw-yes/.test(p({ split_pw_hours: 4 })) && /pw-no/.test(p({ split_pw_hours: 0 })));
  // An off-site haul sent to a prevailing-wage job: none of the day pays the
  // premium, but the haul is what took it off (split_pw_haul_hours).
  const haulSent = p({ haul_type: 'off_site', haul_hours: 9, haul_off_site_hours: 9, split_pw_hours: 0, split_pw_haul_hours: 9 });
  assert('a whole day\'s off-site haul sent to a prevailing-wage job: the pill says why it still pays the standard rate',
    />Haul</.test(haulSent) && /Hours sent to a prevailing-wage job still pay the standard rate here/.test(haulSent), haulSent);
  const haulStd = p({ haul_type: 'off_site', haul_hours: 9, haul_off_site_hours: 9, split_pw_hours: 0, split_pw_haul_hours: 0 });
  assert('  and says nothing of the premium when the haul went to a standard job', !/prevailing-wage job still pay/.test(haulStd), haulStd);
}
{
  // A Payroll tab of an older build is told to reload rather than read the
  // list (api/lib/page-rev.js); the page itself must name a build the server
  // reads it to, on every request, or the current page is refused too.
  console.log('\n[the Payroll page names its build, and the server reads it to it]');
  // The page's own authHeaders, alone: it runs before the rest of the page's
  // script (init), so it may lean on nothing declared there but the token.
  const PR = require(path.join(ROOT, 'api/lib/page-rev.js'));
  let h = null, err = null;
  try {
    h = new Function('token', `${requireFn(PAGE, 'authHeaders', 'payroll.html')}\nreturn authHeaders;`)('t0k')(false);
  } catch (e) { err = e.message; }
  const sent = h && h['X-FCT-Payroll-Rev'];
  const asSent = { headers: { referer: 'https://app.example.test/payroll.html', 'x-fct-payroll-rev': sent } };
  assert('every request the page makes names its build, one the server reads the time list to',
    typeof sent === 'string' && /^\d+$/.test(sent) && PR.payrollRev(asSent) >= PR.MIN_PAYROLL_REV && !PR.oldPayrollPage(asSent),
    { sent, min: PR.MIN_PAYROLL_REV, err });
  assert('  and a Payroll page that names none is an old one',
    PR.oldPayrollPage({ headers: { referer: 'https://app.example.test/payroll.html' } }) === true);
  // Read as X-FCT-Page-Rev is (pageRev): a header sent twice reaches the
  // handler as "1, 1".
  const rev = v => PR.payrollRev({ headers: { 'x-fct-payroll-rev': v } });
  assert('  a build named twice ("1, 1", or as two values) is that build, as for the job pages',
    rev('1, 1') === 1 && rev(['1', '1']) === 1 && rev('1,1') === 1 && rev('1, 1') === PR.pageRev({ headers: { 'x-fct-page-rev': '1, 1' } }),
    [rev('1, 1'), rev(['1', '1']), rev('1,1')]);
  assert('  the oldest of two builds, and none where a part is not a build',
    rev('2, 1') === 1 && rev('1, x') === 0 && rev('') === 0 && rev(undefined) === 0 && rev(' 1 ') === 1,
    [rev('2, 1'), rev('1, x'), rev(''), rev(undefined), rev(' 1 ')]);
  assert('  and a current page that sent it twice reads the list',
    !PR.oldPayrollPage({ headers: { referer: 'https://app.example.test/payroll.html', 'x-fct-payroll-rev': `${sent}, ${sent}` } }));
}
{
  console.log('\n[Mathis is told how a split day reads]');
  const D = require(path.join(ROOT, 'api/lib/mathis-digests.js'));
  assert('its payroll limits say each part of a split day follows the flag of the job it was sent to',
    Array.isArray(D.PAYROLL_LIMITS) && D.PAYROLL_LIMITS.some(l => /When payroll split a day across jobs, each part follows the flag of the job it was sent to/.test(l)));
}
{
  console.log('\n[the split screen says prevailing wage follows the job]');
  assert('the Send to column no longer says pay is unchanged either way',
    !/the hours and his pay are unchanged either way/.test(PAGE) && /prevailing wage follows the job each row goes to/.test(PAGE));
}

// ── The reads ──────────────────────────────────────────────────────────────
(async () => {
  console.log('\n[the read Mathis\'s payroll digest makes]');
  // A database answering as Postgres would: the split days' cost rows, and the jobs' records.
  const fakeSql = opts => (strings, ...values) => {
    const text = strings.join('?');
    if (/FROM daily_tracking/.test(text)) {
      if (opts.rowsThrow) return Promise.reject(new Error('cost rows unavailable'));
      return Promise.resolve(opts.lines || [
        { kind: 'row', entry_id: '11', division: 'turf', project_id: 'STD1', labor_hours: 4, field_type: null },
        { kind: 'row', entry_id: '11', division: 'turf', project_id: 'PW1',  labor_hours: 4, field_type: null },
        // A job whose record is gone: read as standard, as the rate fill reads it.
        { kind: 'row', entry_id: '11', division: 'turf', project_id: 'GONE1', labor_hours: 1, field_type: null },
        { kind: 'row', entry_id: '11', division: 'turf', project_id: 'STD1', labor_hours: 1, field_type: 'Travel' },
        // Lines for a submitted day and a day off, which no read of this kind
        // should turn into split days (only an approved day has cost rows).
        { kind: 'row', entry_id: '12', division: 'turf', project_id: 'PW1', labor_hours: 4, field_type: null },
        { kind: 'row', entry_id: '13', division: 'turf', project_id: 'PW1', labor_hours: 4, field_type: null },
      ]);
    }
    if (/FROM app_data/.test(text)) {
      const keys = values[0] || [];
      const blobs = { 'SFA:fct_project_PW1': { 'project-name': 'Sample Field Job B', prevailing_wage: true },
        'SFA:fct_project_STD1': { 'project-name': 'Sample Field Job A', prevailing_wage: false } };
      return Promise.resolve(keys.filter(k => blobs[k]).map(k => ({ key: k, value: blobs[k] })));
    }
    return Promise.resolve([]);
  };
  const rows = () => [entry({ id: 11 }), entry({ id: 12, status: 'submitted', work_date: '2026-11-03' }),
    { id: 13, username: 'testworker', entry_type: 'time_off', status: 'approved', division: 'turf', job_id: 'STD1',
      work_date: '2026-11-04', time_off_type: 'vacation', created_at: '2026-11-04T12:00:00Z' }];
  let list = rows();
  await report.attachPrevailingWage(fakeSql({}), 'SFA', list);
  assert('the approved split day gets its 4 prevailing hours; the hour on a job whose record is gone is standard',
    near(tot([list[0]]).pwHours, 4) && near(Number(list[0].split_pw_hours), 4), list.map(e => [e.id, e.prevailing_wage, e.split_pw_hours]));
  assert('  a submitted day (nothing posted) reads its own job\'s, whatever lines come back for it',
    list[1].split_pw_hours === undefined && near(tot([list[1]]).pwHours, 0), list[1]);
  assert('  and so does a day off', list[2].split_pw_hours === undefined && list[2].split_parts === undefined, list[2]);
  assert('  the split day\'s parts: job B 4 h prevailing and the gone job 1 h, named by the job record (none for the gone one)',
    Array.isArray(list[0].split_parts) && list[0].split_parts.length === 2
      && list[0].split_parts.some(p => p.job_id === 'PW1' && near(p.hours, 4) && near(p.pw, 4) && p.job_label === 'Sample Field Job B')
      && list[0].split_parts.some(p => p.job_id === 'GONE1' && near(p.hours, 1) && near(p.pw, 0) && p.job_label === ''),
    list[0].split_parts);
  list = rows();
  let threw = null;
  try { await report.attachPrevailingWage(fakeSql({ rowsThrow: true }), 'SFA', list); } catch (err) { threw = err; }
  assert('a cost-row read that fails throws, so the digest shows the split as could not be read, not as 0',
    threw instanceof Error, threw && threw.message);
  list = rows();
  await report.attachPrevailingWage(fakeSql({ lines: [{ id: 11, username: 'x' }, { kind: 'row', entry_id: '999', division: 'turf', project_id: 'PW1', labor_hours: 9 }] }), 'SFA', list);
  assert('lines that are not this read\'s, or of another day, are left alone (no split figures made up)',
    list[0].split_pw_hours === undefined, list[0]);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
