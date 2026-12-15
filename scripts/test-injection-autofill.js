#!/usr/bin/env node
'use strict';
/**
 * Payroll approval → daily_tracking auto-fill: rate, job class, equipment cost.
 *
 * Run: node scripts/test-injection-autofill.js
 *
 * An injected cost row is only worth anything if it carries money. Two lookups
 * feed that, and both were failing quietly — a row landed with the raw login in
 * the employee column, no job class, rate 0 and equipment unit cost 0, so the
 * labor and equipment cost both read $0.00 in the tracking tab.
 *
 *   Employee   The roster blob stores display names ("Zach Brewer"); the
 *              timesheet carries the login. The old matcher tried the name
 *              verbatim and then a " surname" suffix, which only ever covered a
 *              surname login. A "brewerzach" or "zachbrewer" login matched
 *              nothing, so there was no rate to copy.
 *
 *   Equipment  Cost came from the division's list blob alone, but the payroll
 *              modal offers a wider set — api/equipment.js serves the
 *              equipment_list table and the split modal adds the project's
 *              assigned_equipment. Anything offerable but absent from the blob
 *              resolved to $0.
 *
 * No DB or server required: the neon driver and the auth module are stubbed at
 * require time, and the sql tagged template is an in-memory mock that records
 * every statement so the INSERT's values can be asserted directly.
 */

const path   = require('path');
const Module = require('module');

let CURRENT_SQL = null;
// Set to override the identity the handler sees on the next call — used to
// prove a non-admin cannot reach the backfill.
let NEXT_AUTH = null;
const ADMIN = { companyCode: 'FCT', userId: 1, username: 'admin', payrollAdmin: true };
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => CURRENT_SQL };
  if (request === './lib/auth') {
    return {
      // Payroll's grant is two answers — see payrollAccess in api/lib/auth.js.
      // Mirrored here rather than stubbed to a constant: canApprove is what
      // every money path gates on, and a stub that always said yes would let
      // the coder tests pass without any of it being enforced.
      //   payrollAdmin  → holds payroll
      //   payrollCoder  → holds it as a CODER: may propose, may not approve
      payrollAccess: (p) => {
        const canCode = !!(p && p.payrollAdmin);
        const isCoder = canCode && !!p.payrollCoder;
        return { canCode, canApprove: canCode && !isCoder, isCoder };
      },
      requireAuth: () => NEXT_AUTH || ADMIN,
      requireDivision: () => null,
      // Mirror the real gate: payroll admin is what canAdmin is built from
      // (hasDivisionAccess(payload, 'payroll')). A stub that always says yes
      // would let the permission test pass without a permission check.
      hasDivisionAccess: (p, area) => (area === 'payroll' ? !!(p && p.payrollAdmin) : true),
    };
  }
  return origLoad.apply(this, arguments);
};

const { matchRosterEmployee, insertSplitRows } =
  require(path.resolve(__dirname, '..', 'api', 'timesheet-entries.js'))._test;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const ROSTER = [
  { name: 'Zach Brewer',  job_class: 'Operator', non_prevailing_rate: 32.5, prevailing_rate: 58 },
  { name: 'Jamey Boring', job_class: 'Laborer',  non_prevailing_rate: 26,   prevailing_rate: 47 },
  { name: 'Steve Travis', job_class: 'Foreman',  non_prevailing_rate: 41,   prevailing_rate: 66 },
  { name: 'Lucas Mowery', job_class: 'Laborer',  non_prevailing_rate: 25,   prevailing_rate: 45 },
];

// ── 1) Roster matching ──────────────────────────────────────────────────────
function rosterTests() {
  console.log('\n[matchRosterEmployee]');
  const hit = login => { const m = matchRosterEmployee(ROSTER, login); return m && m.name; };

  // The shapes actually in use on this rollout.
  assert('surname + first name  ("brewerzach")',  hit('brewerzach')  === 'Zach Brewer');
  assert('surname + first name  ("boringjamey")', hit('boringjamey') === 'Jamey Boring');
  assert('surname + first name  ("travissteve")', hit('travissteve') === 'Steve Travis');
  // The shapes that already worked, which must keep working.
  assert('surname alone         ("mowery")',      hit('mowery')      === 'Lucas Mowery');
  assert('the full name itself  ("Zach Brewer")', hit('Zach Brewer') === 'Zach Brewer');
  // Other common conventions.
  assert('first + surname       ("zachbrewer")',  hit('zachbrewer')  === 'Zach Brewer');
  assert('initial + surname     ("zbrewer")',     hit('zbrewer')     === 'Zach Brewer');
  assert('surname + initial     ("brewerz")',     hit('brewerz')     === 'Zach Brewer');
  assert('case and punctuation are ignored',      hit('Brewer.Zach') === 'Zach Brewer');

  // Never guess. A wrong guess copies someone else's pay rate onto the row.
  assert('an unknown login matches nothing',      hit('nobody') === undefined || hit('nobody') === null);
  assert('a blank login matches nothing',         matchRosterEmployee(ROSTER, '')   === null);
  assert('a null login matches nothing',          matchRosterEmployee(ROSTER, null) === null);
  assert('an empty roster matches nothing',       matchRosterEmployee([], 'brewerzach')   === null);
  assert('a missing roster matches nothing',      matchRosterEmployee(null, 'brewerzach') === null);

  const twoBrewers = [
    { name: 'Zach Brewer', job_class: 'A' },
    { name: 'Zeb Brewer',  job_class: 'B' },
  ];
  assert('an ambiguous surname is refused, not guessed',
    matchRosterEmployee(twoBrewers, 'brewer') === null);
  assert('an ambiguous initial+surname is refused',
    matchRosterEmployee([{ name: 'Zach Brewer' }, { name: 'Zeb Brewer' }], 'zbrewer') === null);
  assert('an exact full name still wins over the ambiguity',
    matchRosterEmployee(twoBrewers, 'zebbrewer').name === 'Zeb Brewer');

  // Names the parser must not choke on.
  assert('a hyphenated name resolves',  matchRosterEmployee([{ name: 'Mary-Jane Olsen' }], 'olsenmaryjane').name === 'Mary-Jane Olsen');
  assert('an apostrophe resolves',      matchRosterEmployee([{ name: "Sean O'Brien" }],    'obriensean').name    === "Sean O'Brien");
  assert('a middle name resolves',      matchRosterEmployee([{ name: 'Ana Del Rio' }],     'riodel')             === null);
  assert('first+last across a middle name resolves',
    matchRosterEmployee([{ name: 'Ana Maria Rio' }], 'rioana').name === 'Ana Maria Rio');
  assert('a one-word roster entry is not mangled',
    matchRosterEmployee([{ name: 'Mowery' }], 'mowery').name === 'Mowery');

  // A login that shortens the first name — the reported case, "shuffstallmatt"
  // against a roster that spells him "Matthew Shuffstall".
  const SHUFF = [{ name: 'Matthew Shuffstall', job_class: 'Operator', non_prevailing_rate: 30 }];
  assert('surname + shortened first name  ("shuffstallmatt")',
    matchRosterEmployee(SHUFF, 'shuffstallmatt').name === 'Matthew Shuffstall');
  assert('shortened first name + surname  ("mattshuffstall")',
    matchRosterEmployee(SHUFF, 'mattshuffstall').name === 'Matthew Shuffstall');
  assert('the full spelling still matches',
    matchRosterEmployee(SHUFF, 'shuffstallmatthew').name === 'Matthew Shuffstall');
  // The shortening has to be a real prefix of the first name, not any leftover.
  assert('a leftover that is not the first name is refused',
    matchRosterEmployee(SHUFF, 'shuffstallbob') === null);
  assert('a one-letter leftover does not reach the prefix rule',
    matchRosterEmployee([{ name: 'Matthew Shuffstall' }, { name: 'Marcus Shuffstall' }], 'shuffstallm') === null);
  assert('two Shuffstalls with the same short name are refused',
    matchRosterEmployee([{ name: 'Matthew Shuffstall' }, { name: 'Matteo Shuffstall' }], 'shuffstallmatt') === null);
  assert('a shortened name still loses to an exact match elsewhere',
    matchRosterEmployee([{ name: 'Matthew Shuffstall' }, { name: 'Matt Shuffstall' }], 'shuffstallmatt').name === 'Matt Shuffstall');

  // Doubled letters are where the roster and the logins actually disagree on
  // this rollout — both of these are real.
  assert('roster drops a doubled letter  ("Matt Shufstall" / shuffstallmatt)',
    matchRosterEmployee([{ name: 'Matt Shufstall' }], 'shuffstallmatt').name === 'Matt Shufstall');
  assert('login drops a doubled letter   ("Kevin Cippolini" / cipollini)',
    matchRosterEmployee([{ name: 'Kevin Cippolini' }], 'cipollini').name === 'Kevin Cippolini');
  assert('and with the first name too    ("Kevin Cippolini" / cipollinikevin)',
    matchRosterEmployee([{ name: 'Kevin Cippolini' }], 'cipollinikevin').name === 'Kevin Cippolini');

  // The collapse is a last resort and stays as strict as every stage above it.
  assert('an exact spelling elsewhere still wins over a collapsed one',
    matchRosterEmployee([{ name: 'Matt Shufstall' }, { name: 'Matt Shuffstall' }], 'shuffstallmatt').name === 'Matt Shuffstall');
  // Two people whose names differ only by a doubled letter, and a login that
  // matches neither exactly — so the collapse is what they both land on.
  assert('two names that collapse alike are refused, not guessed',
    matchRosterEmployee([{ name: 'Matt Shufstall' }, { name: 'Matt Shuffstall' }], 'shufffstallmatt') === null);
  assert('collapsing does not invent a match out of nothing',
    matchRosterEmployee([{ name: 'Matt Shufstall' }], 'someoneelse') === null);
}

// ── 2) The injected row's money fields ──────────────────────────────────────
// Mock sql: serves the project blob, the lists blob and the equipment_list
// table, and records every statement.
function makeSql({ equipmentBlob = [], equipmentTable = [], prevailingWage = false } = {}) {
  const log = [];
  const sql = (strings, ...values) => {
    const q = strings.join(' ').replace(/\s+/g, ' ').trim();
    log.push({ q, values });
    // The division list blob — a single-key read.
    if (q.startsWith('SELECT value FROM app_data')) {
      return Promise.resolve([{ value: { employees: ROSTER, equipment: equipmentBlob } }]);
    }
    // Project blobs — batched with key = ANY(...) so one read covers every job
    // in the set. Mirrors prevailingWageByJob's actual query.
    if (q.startsWith('SELECT key, value FROM app_data')) {
      const keys = Array.isArray(values[0]) ? values[0] : [];
      return Promise.resolve(keys.map(k => ({ key: k, value: { prevailing_wage: prevailingWage } })));
    }
    if (q.includes('FROM equipment_list')) return Promise.resolve(equipmentTable);
    return Promise.resolve([]);
  };
  sql.log = log;
  sql.inserted = () => {
    const ins = log.find(e => e.q.startsWith('INSERT INTO daily_tracking'));
    if (!ins) return null;
    const v = ins.values;
    // Column order in insertSplitRows' INSERT.
    return {
      row_id: v[0], project_id: v[1], company_code: v[2], division: v[3], date: v[4],
      field_type: v[5], employee: v[6], cost_code: v[7], sub_code: v[8], job_class: v[9],
      rate: v[10], labor_hours: v[11], equipment: v[12],
      equip_unit_cost: v[13], equip_hours: v[14],
    };
  };
  // Every injected row, in order — a split posts one INSERT per row, and the
  // travel tests need to compare the work row against the travel row.
  sql.insertedAll = () => log
    .filter(e => e.q.startsWith('INSERT INTO daily_tracking'))
    .map(({ values: v }) => ({
      row_id: v[0], project_id: v[1], company_code: v[2], division: v[3], date: v[4],
      field_type: v[5], employee: v[6], cost_code: v[7], sub_code: v[8], job_class: v[9],
      rate: v[10], labor_hours: v[11], equipment: v[12],
      equip_unit_cost: v[13], equip_hours: v[14],
    }));
  sql.equipmentReads = () => log.filter(e => e.q.includes('FROM equipment_list')).length;
  return sql;
}

const ENTRY = { id: 99, job_id: 'J1', work_date: '2026-08-03' };
const splitRow = over => Object.assign({
  cost_code: 'General', sub_code: 'General Time',
  equipment: '', labor_hours: 8, equip_hours: 0, quantity: 0,
}, over);

async function injectionTests() {
  console.log('\n[insertSplitRows — labor]');
  {
    const sql = makeSql();
    await insertSplitRows(sql, [splitRow()], ENTRY, 'turf', 'FCT', 'brewerzach');
    const r = sql.inserted();
    assert('the roster name replaces the raw login', r.employee === 'Zach Brewer');
    assert('job class is filled in',                 r.job_class === 'Operator');
    assert('the non-prevailing rate is filled in',   r.rate === 32.5);
    assert('labor cost is no longer $0',             r.rate * r.labor_hours === 260);
  }
  {
    const sql = makeSql({ prevailingWage: true });
    await insertSplitRows(sql, [splitRow()], ENTRY, 'turf', 'FCT', 'brewerzach');
    assert('a prevailing-wage job takes the prevailing rate', sql.inserted().rate === 58);
  }
  {
    const sql = makeSql();
    await insertSplitRows(sql, [splitRow()], ENTRY, 'turf', 'FCT', 'ghost');
    const r = sql.inserted();
    assert('an unmatched login still injects the row', !!r);
    assert('an unmatched login keeps the login as the label', r.employee === 'ghost');
    assert('an unmatched login gets rate 0, not a wrong rate', r.rate === 0 && r.job_class === null);
  }

  // is_travel is validated on the way in and read back out of field_type by the
  // resplit modal (GET ?action=split). The injection wrote field_type as null,
  // so the flag never survived: reopening Edit Split showed the travel row as
  // ordinary work, and nothing in cost tracking could tell travel apart.
  console.log('\n[insertSplitRows — the travel flag]');
  {
    const sql = makeSql();
    await insertSplitRows(sql, [splitRow({ is_travel: true, labor_hours: 2 })], ENTRY, 'turf', 'FCT', 'brewerzach');
    assert('a travel row is stored as field_type Travel', sql.inserted().field_type === 'Travel');
  }
  {
    const sql = makeSql();
    await insertSplitRows(sql, [splitRow()], ENTRY, 'turf', 'FCT', 'brewerzach');
    assert('an ordinary row leaves field_type unset', sql.inserted().field_type === null);
  }

  // A truck driver's wage is already inside the truck's hourly rate — the
  // Triaxle at $121/h is the machine AND the man in it. Pricing his hours again
  // on the same row bills the job twice for one driver. The HOURS still have to
  // post, though: payroll balances the driver's day against them.
  console.log('\n[insertSplitRows — hauling]');
  const HAUL_ENTRY = t => Object.assign({}, ENTRY, { haul_type: t });
  {
    const sql = makeSql({ equipmentBlob: [{ name: 'Pickup Truck', unit_cost: 18.75 }] });
    await insertSplitRows(sql, [splitRow({ equipment: 'Pickup Truck', equip_hours: 8 })],
      HAUL_ENTRY('off_site'), 'turf', 'FCT', 'brewerzach');
    const r = sql.inserted();
    assert('an off-site haul posts a $0 labour rate', r.rate === 0);
    assert('  but keeps every hour worked',           r.labor_hours === 8);
    assert('  and says why, in field_type',           r.field_type === 'Haul — To/From Site');
    assert('  while the truck is still priced',       r.equip_unit_cost === 18.75 && r.equip_hours === 8);
  }
  {
    const sql = makeSql({ prevailingWage: true, equipmentBlob: [{ name: 'Pickup Truck', unit_cost: 18.75 }] });
    await insertSplitRows(sql, [splitRow({ equipment: 'Pickup Truck', equip_hours: 8 })],
      HAUL_ENTRY('on_site'), 'turf', 'FCT', 'brewerzach');
    const r = sql.inserted();
    // On site or off, the truck covers the labour — the two answers differ on
    // the PREVAILING question (api/lib/payroll-metrics.js), not on this one.
    assert('an on-site haul posts a $0 labour rate too', r.rate === 0);
    assert('  and carries its own field_type',           r.field_type === 'Haul — On Site');
  }
  // But only the rows the TRUCK bought. A man who hauls to the job and then
  // gets out and works it has both kinds of hour in one day, and the row with
  // no truck on it is his labour — the job owes it, and his hours belong in its
  // crew-size and units-per-man-hour denominators, which a haul stamp removes.
  {
    const sql = makeSql({ equipmentBlob: [{ name: 'Triaxle Dump', unit_cost: 121 }] });
    await insertSplitRows(sql, [
      splitRow({ sub_code: 'Milling - Trucking',     labor_hours: 6.5, equipment: 'Triaxle Dump', equip_hours: 6.5 }),
      splitRow({ sub_code: 'Scratch/leveling - Labor', labor_hours: 2.5 }),
    ], HAUL_ENTRY('off_site'), 'turf', 'FCT', 'brewerzach');
    const rows = sql.insertedAll();
    assert('the row he drove is the haul: $0 and stamped',
      rows[0].rate === 0 && rows[0].field_type === 'Haul — To/From Site',
      JSON.stringify(rows[0]));
    assert('the row he worked is not: his own rate, and no stamp',
      rows[1].rate === 32.5 && rows[1].field_type === null,
      JSON.stringify(rows[1]));
    assert('  and its hours are untouched either way',
      rows[0].labor_hours === 6.5 && rows[1].labor_hours === 2.5);
  }
  {
    // A truck NAMED but never given hours buys nothing, so it cannot be what
    // paid for the labour — this is the likeliest shape of the mistake, since
    // every split row starts at equip_hours 0.
    const sql = makeSql({ equipmentBlob: [{ name: 'Triaxle Dump', unit_cost: 121 }] });
    await insertSplitRows(sql, [splitRow({ equipment: 'Triaxle Dump', equip_hours: 0 })],
      HAUL_ENTRY('off_site'), 'turf', 'FCT', 'brewerzach');
    assert('a named truck with no hours does not zero the man',
      sql.inserted().rate === 32.5 && sql.inserted().field_type === null);
  }
  {
    // And the approver's tick overrules the truck in either direction — for the
    // day it really is billed on another row or another job.
    const sql = makeSql();
    await insertSplitRows(sql, [splitRow({ is_haul: true })],
      HAUL_ENTRY('off_site'), 'turf', 'FCT', 'brewerzach');
    assert('a row ticked as a haul posts $0 with no truck on it at all',
      sql.inserted().rate === 0 && sql.inserted().field_type === 'Haul — To/From Site');
  }
  {
    const sql = makeSql({ equipmentBlob: [{ name: 'Triaxle Dump', unit_cost: 121 }] });
    await insertSplitRows(sql, [splitRow({ is_haul: false, equipment: 'Triaxle Dump', equip_hours: 8 })],
      HAUL_ENTRY('off_site'), 'turf', 'FCT', 'brewerzach');
    assert('and an unticked row pays him even with the truck right there',
      sql.inserted().rate === 32.5 && sql.inserted().field_type === null);
  }
  {
    const sql = makeSql({ prevailingWage: true });
    await insertSplitRows(sql, [splitRow({ is_travel: true, labor_hours: 2 })],
      HAUL_ENTRY('off_site'), 'turf', 'FCT', 'brewerzach');
    const r = sql.inserted();
    // The commute is not bought by the truck — the man drives himself to the
    // shop. Travel outranks the haul stamp so that labour stays paid.
    assert('travel inside a haul day keeps the travel rate', r.rate === 32.5);
    assert('  and stays marked Travel, not Haul',           r.field_type === 'Travel');
  }
  {
    const sql = makeSql();
    await insertSplitRows(sql, [splitRow()], HAUL_ENTRY(null), 'turf', 'FCT', 'brewerzach');
    assert('an entry with no haul answer is priced as ordinary work',
      sql.inserted().rate === 32.5 && sql.inserted().field_type === null);
  }
  {
    const sql = makeSql();
    await insertSplitRows(sql, [splitRow()], HAUL_ENTRY('nonsense'), 'turf', 'FCT', 'brewerzach');
    // A value the column's CHECK would refuse must not zero a man's rate on the
    // strength of being non-empty.
    assert('an unrecognized haul answer is ignored, not guessed at',
      sql.inserted().rate === 32.5 && sql.inserted().field_type === null);
  }

  // Prevailing wage pays a premium for time on the work, not for driving to it.
  // The rate used to be resolved once per entry from the job's flag and stamped
  // on every row, so travel on a prevailing job was paid the prevailing rate.
  console.log('\n[insertSplitRows — travel is never paid at the prevailing rate]');
  {
    const sql = makeSql({ prevailingWage: true });
    await insertSplitRows(sql, [
      splitRow({ labor_hours: 8 }),
      splitRow({ is_travel: true, sub_code: 'Travel Time', labor_hours: 2 }),
    ], ENTRY, 'turf', 'FCT', 'brewerzach');
    const [work, travel] = sql.insertedAll();
    assert('work on a prevailing job still takes the prevailing rate', work.rate === 58);
    assert('travel on that same job takes the standard rate',          travel.rate === 32.5);
    assert('the two rows are priced differently',                      work.rate !== travel.rate);
  }
  {
    const sql = makeSql({ prevailingWage: false });
    await insertSplitRows(sql, [splitRow({ is_travel: true, labor_hours: 2 })], ENTRY, 'turf', 'FCT', 'brewerzach');
    assert('travel on a non-prevailing job is unchanged', sql.inserted().rate === 32.5);
  }
  {
    // Paving books travel under sub codes like "19mm - Travel". Those hours are
    // travel whether or not anyone remembered to tick the box.
    const sql = makeSql({ prevailingWage: true });
    await insertSplitRows(sql, [splitRow({ sub_code: '19mm - Travel', labor_hours: 2 })], ENTRY, 'paving', 'FCT', 'brewerzach');
    assert('a "… - Travel" sub code is travel without the checkbox', sql.inserted().rate === 32.5);
  }
  {
    const sql = makeSql({ prevailingWage: true });
    await insertSplitRows(sql, [splitRow({ cost_code: 'Travel', sub_code: '', labor_hours: 2 })], ENTRY, 'turf', 'FCT', 'brewerzach');
    assert('a Travel cost code counts too', sql.inserted().rate === 32.5);
  }
  {
    const sql = makeSql({ prevailingWage: true });
    await insertSplitRows(sql, [splitRow({ sub_code: 'Paving - Mainline', labor_hours: 8 })], ENTRY, 'paving', 'FCT', 'brewerzach');
    assert('an ordinary code is not mistaken for travel', sql.inserted().rate === 58);
  }
  {
    // The one that matters: "travel" matched as a bare substring is inside
    // "Gravel", and this business codes gravel constantly. Every hour booked
    // to a gravel code on a prevailing-wage job would have been paid the
    // standard rate — an underpayment on prevailing work, which is a
    // compliance problem and not just a reporting one. Hence the word
    // boundary, and hence this test.
    for (const code of ['Gravel Haul', '2A Gravel', 'Gravel Base - Place']) {
      const sql = makeSql({ prevailingWage: true });
      await insertSplitRows(sql, [splitRow({ sub_code: code, labor_hours: 8 })], ENTRY, 'paving', 'FCT', 'brewerzach');
      const r = sql.inserted();
      assert(`"${code}" is work at the prevailing rate`, r.rate === 58);
      assert(`"${code}" is not marked as travel`,        r.field_type === null);
    }
  }
  {
    // "Traveler" is a structure in heavy civil, not a drive.
    const sql = makeSql({ prevailingWage: true });
    await insertSplitRows(sql, [splitRow({ sub_code: 'Form Traveler - Set', labor_hours: 8 })], ENTRY, 'paving', 'FCT', 'brewerzach');
    const r = sql.inserted();
    assert('"Form Traveler" is work, not travel', r.rate === 58);
    assert('and is not marked as a travel row',   r.field_type === null);
  }
  {
    // The marker and the rate come from one rule, so a row can never be priced
    // as travel while reading as ordinary work in cost tracking — which is also
    // what kept the resplit modal's Travel box unticked on reopen.
    const sql = makeSql({ prevailingWage: true });
    await insertSplitRows(sql, [splitRow({ sub_code: '19mm - Travel', labor_hours: 2 })], ENTRY, 'paving', 'FCT', 'brewerzach');
    const r = sql.inserted();
    assert('a code-marked travel row is stored as field_type Travel', r.field_type === 'Travel');
    assert('and its rate matches that marker',                        r.rate === 32.5);
  }

  console.log('\n[insertSplitRows — equipment]');
  {
    const sql = makeSql({ equipmentBlob: [{ name: 'Skid Steer', unit_cost: 45 }] });
    await insertSplitRows(sql, [splitRow({ equipment: 'Skid Steer', equip_hours: 3 })], ENTRY, 'turf', 'FCT', 'brewerzach');
    assert('the division blob supplies the unit cost', sql.inserted().equip_unit_cost === 45);
    assert('a blob hit costs no extra query',          sql.equipmentReads() === 0);
  }
  {
    // The reported case: the machine is offerable in the modal but absent from
    // the blob, so the cost has to come from the equipment_list table.
    const sql = makeSql({
      equipmentBlob:  [{ name: 'Skid Steer', unit_cost: 45 }],
      equipmentTable: [{ name: 'Pickup Truck', unit_cost: 18.75 }],
    });
    await insertSplitRows(sql, [splitRow({ equipment: 'Pickup Truck', equip_hours: 2 })], ENTRY, 'turf', 'FCT', 'brewerzach');
    const r = sql.inserted();
    assert('a machine missing from the blob falls back to the table', r.equip_unit_cost === 18.75);
    assert('equipment cost is no longer $0', r.equip_unit_cost * r.equip_hours === 37.5);
  }
  {
    const sql = makeSql({
      equipmentBlob:  [{ name: 'Pickup Truck', unit_cost: 0 }],
      equipmentTable: [{ name: 'Pickup Truck', unit_cost: 18.75 }],
    });
    await insertSplitRows(sql, [splitRow({ equipment: 'Pickup Truck', equip_hours: 2 })], ENTRY, 'turf', 'FCT', 'brewerzach');
    assert('a priced entry beats one listed at zero', sql.inserted().equip_unit_cost === 18.75);
  }
  {
    const sql = makeSql({
      equipmentBlob:  [{ name: 'Skid Steer', unit_cost: 45 }],
      equipmentTable: [{ name: 'Skid Steer', unit_cost: 99 }],
    });
    await insertSplitRows(sql, [splitRow({ equipment: 'Skid Steer', equip_hours: 3 })], ENTRY, 'turf', 'FCT', 'brewerzach');
    assert("the division's own price wins when it has one", sql.inserted().equip_unit_cost === 45);
  }
  {
    const sql = makeSql({ equipmentBlob: [{ name: 'Skid Steer', unit_cost: 45 }] });
    await insertSplitRows(sql, [splitRow({ equipment: '  skid steer ', equip_hours: 1 })], ENTRY, 'turf', 'FCT', 'brewerzach');
    assert('case and stray spaces do not zero the cost', sql.inserted().equip_unit_cost === 45);
  }
  {
    const sql = makeSql({ equipmentTable: [{ name: 'Pickup Truck', unit_cost: 18.75 }] });
    await insertSplitRows(sql, [splitRow()], ENTRY, 'turf', 'FCT', 'brewerzach');
    assert('a row with no equipment costs no extra query', sql.equipmentReads() === 0);
    assert('a row with no equipment has unit cost 0',      sql.inserted().equip_unit_cost === 0);
  }
  {
    // A table read that blows up must not take the approval down with it.
    const sql = makeSql({ equipmentTable: [] });
    const boom = (strings, ...values) => {
      const q = strings.join(' ').replace(/\s+/g, ' ').trim();
      if (q.includes('FROM equipment_list')) return Promise.reject(new Error('connection reset'));
      return sql(strings, ...values);
    };
    boom.log = sql.log;
    await insertSplitRows(boom, [splitRow({ equipment: 'Pickup Truck', equip_hours: 2 })], ENTRY, 'turf', 'FCT', 'brewerzach');
    assert('a failed cost lookup still injects the row', !!sql.inserted());
    assert('a failed cost lookup falls back to 0',       sql.inserted().equip_unit_cost === 0);
  }
}

// ── 3) The backfill: POST ?action=refresh-rates ─────────────────────────────
// Rates land on a cost row at approval time, so time approved before a rate
// existed keeps its zeros. This re-pulls them in place. What it must NOT do is
// as important as what it does: never overwrite a field the supervisor owns,
// never trade a real value for one it could not resolve, and never guess a rate
// for a login it cannot match.
async function refreshTests() {
  console.log('\n[POST ?action=refresh-rates]');
  const handler = require(path.resolve(__dirname, '..', 'api', 'timesheet-entries.js'));

  function run(rows, { equipmentTable = [], prevailingWage = false, query = {} } = {}) {
    const updates = [];
    const scans = [];    // the values each daily_tracking scan was sent
    const audits = [];
    CURRENT_SQL = (strings, ...values) => {
      const q = strings.join(' ').replace(/\s+/g, ' ').trim();
      if (q.startsWith('INSERT INTO timesheet_audit_log')) {
        audits.push(JSON.parse(values[5]));
        return Promise.resolve([]);
      }
      if (q.startsWith('SELECT value FROM app_data')) {
        return Promise.resolve([{ value: { employees: ROSTER, equipment: [] } }]);
      }
      if (q.startsWith('SELECT key, value FROM app_data')) {
        return Promise.resolve((values[0] || []).map(k => ({ key: k, value: { prevailing_wage: prevailingWage } })));
      }
      if (q.includes('FROM equipment_list'))   return Promise.resolve(equipmentTable);
      if (q.includes('FROM daily_tracking dt')) { scans.push({ q, values }); return Promise.resolve(rows); }
      if (q.startsWith('UPDATE daily_tracking')) {
        // Positional, so this list must track the SET clause's order.
        // field_type sits between rate and equip_unit_cost: the backfill
        // re-stamps a hauling row as well as re-pricing it.
        updates.push({
          employee: values[0], job_class: values[1], rate: values[2],
          field_type: values[3], equip_unit_cost: values[4], row_id: values[5],
        });
        return Promise.resolve([]);
      }
      return Promise.resolve([]);
    };
    const res = {
      statusCode: 200, body: null,
      setHeader() {}, status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; }, end() { return this; },
    };
    return handler({ method: 'POST', query: { action: 'refresh-rates', ...query }, body: {} }, res)
      .then(() => ({ res, updates, scans, audits }));
  }

  // project_id is the job the row is booked to, which is the job its
  // prevailing-wage flag is read from; every row an approval posts has one.
  // entry_division is the day's own division: the row's, unless it says the
  // row was sent there from another.
  const row = over => {
    const r = Object.assign({
      row_id: 'ts99-a-0-1', division: 'turf', project_id: 'J1', employee: 'brewerzach', job_class: null,
      rate: 0, equipment: '', equip_unit_cost: 0, username: 'brewerzach',
    }, over);
    if (!(over && 'entry_division' in over)) r.entry_division = r.division;
    return r;
  };

  // The backfill reads the driver's answer off the ENTRY (the scan joins
  // timesheet_entries) — but WHICH ROWS it applies to is the row's own business,
  // exactly as on the approval path. A row still carrying its haul stamp keeps
  // it; a row with the truck on it self-heals onto one; a row the approver
  // deliberately took off the haul stays off it, however many times this runs.
  {
    const { updates } = await run([row({
      rate: 32.5, haul_type: 'off_site', equipment: 'Triaxle Dump', equip_hours: 8,
    })]);
    assert('a row whose entry says off-site haul is re-priced to $0',
      updates.length === 1 && updates[0].rate === 0);
    assert('  and stamped so the cost tab says why',
      updates[0].field_type === 'Haul — To/From Site');
  }
  {
    const { updates } = await run([row({
      rate: 32.5, haul_type: 'on_site', equipment: 'Triaxle Dump', equip_hours: 8,
    })]);
    assert('an on-site haul is re-priced to $0 as well',
      updates.length === 1 && updates[0].rate === 0
      && updates[0].field_type === 'Haul — On Site');
  }
  {
    // A row already stamped keeps its stamp and its $0 even with no truck on
    // it — that is what the approver settled, and this sweep is not the place
    // to reopen it.
    const { updates } = await run([row({
      rate: 0, field_type: 'Haul — To/From Site', haul_type: 'off_site',
      employee: 'Zach Brewer', job_class: 'Operator',
    })]);
    assert('a stamped row with no truck is left exactly as approved',
      updates.length === 0, JSON.stringify(updates[0] || null));
  }
  {
    // THE ONE THIS GUARD EXISTS FOR. He hauled to & from, then got out and
    // worked the site; payroll un-hauled that row so the job pays him for it.
    // Re-stamping it here would put the $0 back and quietly undo them.
    const { updates } = await run([row({
      rate: 32.5, field_type: null, equipment: '', equip_hours: 0,
      haul_type: 'off_site', sub_code: 'Scratch/leveling - Labor',
      employee: 'Zach Brewer', job_class: 'Operator',
    })]);
    assert('the site-labour row the approver un-hauled is not re-zeroed',
      updates.length === 0, JSON.stringify(updates[0] || null));
  }
  {
    // The driver went back and said it was not a haul after all.
    const { updates } = await run([row({ rate: 0, field_type: 'Haul — On Site', haul_type: null })]);
    assert('a corrected answer un-stamps the row AND restores the rate, in one write',
      updates.length === 1 && updates[0].rate === 32.5 && updates[0].field_type === null,
      JSON.stringify(updates[0]));
  }
  {
    // Everything already resolved — roster name and job class included — so the
    // only reason to write would be the haul handling itself.
    const { updates } = await run([row({
      rate: 0, field_type: 'Haul — To/From Site', haul_type: 'off_site',
      employee: 'Zach Brewer', job_class: 'Operator',
    })]);
    assert('an already-correct haul row is left alone', updates.length === 0,
      JSON.stringify(updates[0] || null));
  }
  {
    // Travel outranks the haul: the commute is not bought by the truck.
    const { updates } = await run([row({ rate: 0, field_type: 'Travel', haul_type: 'off_site' })]);
    assert('travel inside a haul day keeps its own rate and marker',
      updates.length === 1 && updates[0].rate === 32.5 && updates[0].field_type === 'Travel');
  }
  {
    const { updates } = await run([row({ rate: 0, field_type: 'Material', haul_type: null })]);
    assert('an unrelated field type is preserved, not swept up',
      updates.length === 1 && updates[0].field_type === 'Material' && updates[0].rate === 32.5);
  }
  {
    // sub_code IS editable on an injected row, so a supervisor can move a haul
    // row onto a travel code. The rate corrects itself back to standard — and
    // the stamp has to go with it, because rowHaulHours on the division pages
    // subtracts stamped hours from the crew-size and units-per-man-hour
    // denominators. Left behind it keeps a driver out of a figure he now
    // belongs in.
    const { updates } = await run([row({
      rate: 0, field_type: 'Haul — On Site', sub_code: 'Mobilization - Travel',
      haul_type: 'on_site',
    })]);
    assert('a haul row re-coded to travel loses the haul stamp',
      updates.length === 1 && updates[0].field_type === 'Travel',
      JSON.stringify(updates[0]));
    assert('  and is paid at the standard rate again', updates[0].rate === 32.5);
  }
  {
    // The same row without the stale stamp must not be disturbed.
    const { updates } = await run([row({
      rate: 32.5, field_type: 'Travel', sub_code: 'Mobilization - Travel',
      haul_type: 'off_site', employee: 'Zach Brewer', job_class: 'Operator',
    })]);
    assert('an already-correct travel row inside a haul day is left alone',
      updates.length === 0, JSON.stringify(updates[0] || null));
  }

  {
    const { res, updates } = await run([row({ equipment: 'Pickup Truck' })],
      { equipmentTable: [{ name: 'Pickup Truck', unit_cost: 18.75 }] });
    assert('a zeroed row is repaired', updates.length === 1);
    assert('the roster name replaces the login', updates[0].employee === 'Zach Brewer');
    assert('the job class is filled in',         updates[0].job_class === 'Operator');
    assert('the rate is filled in',              updates[0].rate === 32.5);
    assert('the equipment price is filled in',   updates[0].equip_unit_cost === 18.75);
    assert('the response reports the work',      res.body.scanned === 1 && res.body.updated === 1);
  }
  {
    const { updates } = await run([row({ employee: 'Zach Brewer', job_class: 'Operator', rate: 32.5 })]);
    assert('a row already correct is not rewritten', updates.length === 0);
  }
  {
    // job_class is supervisor-editable in the division tab (see
    // INJECTED_EDITABLE_FIELDS) — a deliberate re-categorization must survive.
    const { updates } = await run([row({ job_class: 'Flagger' })]);
    assert('a supervisor-set job class is preserved', updates[0].job_class === 'Flagger');
    assert('but the rate is still corrected',         updates[0].rate === 32.5);
  }
  {
    const { res, updates } = await run([row({ username: 'ghostuser', employee: 'ghostuser' })]);
    assert('an unmatched login is left alone entirely', updates.length === 0);
    assert('and is reported so the roster gap is visible',
      res.body.unresolved.length === 1 && res.body.unresolved[0].username === 'ghostuser');
    // "No match" is two different problems — absent from the list, or in it
    // under another spelling — and the report has to let you tell them apart.
    assert('the report names the division that was searched',
      res.body.unresolved[0].division === 'turf');
    assert('and hands back that list so the spelling can be compared',
      Array.isArray(res.body.rosters.turf) && res.body.rosters.turf.includes('Zach Brewer'));
  }
  {
    const { updates } = await run([row({ equipment: 'Mystery Machine', equip_unit_cost: 55 })]);
    assert('an unresolvable machine keeps the price it has', updates[0].equip_unit_cost === 55);
  }

  // This is also the repair path for travel that was posted at the prevailing
  // rate before the rule existed: re-running it over the range re-prices those
  // rows in place, so nothing has to be un-approved and re-approved.
  {
    const { updates } = await run([row({ field_type: 'Travel', rate: 58 })], { prevailingWage: true });
    assert('a posted travel row is re-priced to the standard rate', updates[0].rate === 32.5);
  }
  {
    const { updates } = await run([row({ sub_code: '19mm - Travel', rate: 58 })], { prevailingWage: true });
    assert('a "… - Travel" sub code is re-priced too', updates[0].rate === 32.5);
  }
  {
    const { updates } = await run([row({ field_type: null, sub_code: 'Mainline', rate: 58, employee: 'Zach Brewer', job_class: 'Operator' })],
      { prevailingWage: true });
    assert('work on a prevailing job keeps the prevailing rate', updates.length === 0);
  }
  {
    const { updates } = await run([row({ field_type: 'Travel', rate: 32.5, employee: 'Zach Brewer', job_class: 'Operator' })],
      { prevailingWage: true });
    assert('a travel row already at the standard rate is not rewritten', updates.length === 0);
  }
  {
    // The same person can submit into more than one division, and each division
    // keeps its own list. Reporting them as one entry sent you to fix a list
    // that was only part of the problem — and the row count did not add up when
    // you re-ran it.
    const { res } = await run([
      row({ row_id: 'ts1-a', division: 'turf',   username: 'ghost', employee: 'ghost' }),
      row({ row_id: 'ts2-a', division: 'paving', username: 'ghost', employee: 'ghost' }),
      row({ row_id: 'ts3-a', division: 'paving', username: 'ghost', employee: 'ghost' }),
    ]);
    assert('one unresolved entry per division, not per person',
      res.body.unresolved.length === 2);
    assert('each carries its own division and count',
      res.body.unresolved.some(u => u.division === 'paving' && u.rows === 2) &&
      res.body.unresolved.some(u => u.division === 'turf'   && u.rows === 1));
    assert('every failing division hands back its list',
      Object.keys(res.body.rosters).sort().join(',') === 'paving,turf');
  }
  {
    const { res } = await run([row()]);   // resolves fine
    assert('a clean run ships no rosters at all',
      Object.keys(res.body.rosters).length === 0);
  }
  {
    const { updates } = await run([row()], { prevailingWage: true });
    assert('a prevailing-wage job backfills the prevailing rate', updates[0].rate === 58);
  }
  {
    const { res } = await run([]);
    assert('an empty range is a clean no-op', res.body.ok && res.body.scanned === 0 && res.body.updated === 0);
  }

  // ?unpriced=1 — what a division tab sends when Manage Lists closes or Reload
  // is pressed. The man approved before his rate was typed in (Rogersphil on
  // Franklin Regional, at $0 on every row) gets the rate; nothing else moves.
  const UNPRICED = { unpriced: '1', division: 'turf' };
  {
    const { res, updates, scans, audits } = await run([row({
      employee: 'Zach Brewer', job_class: 'Operator', rate: 0,
    })], { query: UNPRICED });
    assert('unpriced: a $0 row takes the rate now on the list',
      updates.length === 1 && updates[0].rate === 32.5, JSON.stringify(updates[0] || null));
    assert('  and the run is recorded, marked as the blank fill',
      audits.length === 1 && audits[0].unpriced_only === true && audits[0].division === 'turf'
      && audits[0].updated === 1);
    assert('  and the scan was told to look at that division\'s $0 rows only',
      scans.length === 1 && scans[0].values.includes('turf') && scans[0].values.includes(true)
      && /COALESCE\(dt\.rate, 0\) = 0/.test(scans[0].q)
      && /COALESCE\(dt\.division, 'turf'\)/.test(scans[0].q));
    assert('  and reports what it filled', res.body.updated === 1);
  }
  {
    const { updates } = await run([row({ employee: 'Zach Brewer', rate: 0 })],
      { query: UNPRICED, prevailingWage: true });
    assert('unpriced: a $0 row on a prevailing job takes the prevailing rate',
      updates.length === 1 && updates[0].rate === 58);
  }
  {
    const { updates } = await run([row({ employee: 'Zach Brewer', rate: 0, field_type: 'Travel' })],
      { query: UNPRICED, prevailingWage: true });
    assert('unpriced: a $0 travel row takes the standard rate',
      updates.length === 1 && updates[0].rate === 32.5 && updates[0].field_type === 'Travel');
  }
  {
    // A raise since the work was approved is not a reason to restate it. Only
    // the full Refresh Rates in Payroll, with its warning, does that.
    const { updates } = await run([row({ employee: 'Zach Brewer', job_class: 'Operator', rate: 30 })],
      { query: UNPRICED });
    assert('unpriced: a row that already has a rate keeps it', updates.length === 0,
      JSON.stringify(updates[0] || null));
  }
  {
    const { updates } = await run([row({
      rate: 0, field_type: 'Haul — To/From Site', haul_type: 'off_site', employee: 'Zach Brewer',
    })], { query: UNPRICED });
    assert('unpriced: a stamped haul keeps its $0', updates.length === 0);
  }
  {
    // A haul by the rule but never stamped. The full sweep stamps it and moves
    // the man's prevailing hours; the blank fill must do neither.
    const { updates } = await run([row({
      rate: 0, haul_type: 'off_site', equipment: 'Triaxle Dump', equip_hours: 8,
    })], { query: UNPRICED });
    assert('unpriced: an unstamped haul is left for the full sweep', updates.length === 0,
      JSON.stringify(updates[0] || null));
  }
  {
    // The driver changed his answer: stamped, but no longer a haul. Un-stamping
    // moves his prevailing hours too, so that stays with Payroll's sweep.
    const { updates } = await run([row({ rate: 0, field_type: 'Haul — On Site', haul_type: null })],
      { query: UNPRICED });
    assert('unpriced: a stamped row is never un-stamped by the blank fill', updates.length === 0);
  }
  {
    const { updates } = await run([row({ equipment: 'Pickup Truck', equip_unit_cost: 15, rate: 0 })],
      { query: UNPRICED, equipmentTable: [{ name: 'Pickup Truck', unit_cost: 18.75 }] });
    assert('unpriced: an equipment price already on the row is kept',
      updates.length === 1 && updates[0].equip_unit_cost === 15 && updates[0].rate === 32.5);
  }
  {
    const { updates } = await run([row({ equipment: 'Pickup Truck', equip_unit_cost: 0, rate: 0 })],
      { query: UNPRICED, equipmentTable: [{ name: 'Pickup Truck', unit_cost: 18.75 }] });
    assert('unpriced: a missing equipment price is filled with the rate',
      updates.length === 1 && updates[0].equip_unit_cost === 18.75);
  }
  {
    // Runs on every Manage Lists close, so a run that fills nothing must not
    // leave a line in the audit log each time.
    const { audits } = await run([row({ employee: 'Zach Brewer', job_class: 'Operator', rate: 30 })],
      { query: UNPRICED });
    assert('unpriced: a run that fills nothing writes no audit record', audits.length === 0);
  }
  {
    const { res, updates } = await run([row({ username: 'ghostuser', employee: 'ghostuser' })],
      { query: UNPRICED });
    assert('unpriced: an unmatched login is still left alone and reported',
      updates.length === 0 && res.body.unresolved.length === 1);
  }
  {
    const { scans, audits } = await run([row()]);
    assert('the full sweep is unchanged: no division filter, every rate, audited',
      scans[0].values.includes(null) && scans[0].values.includes(false) && audits.length === 1);
  }
  {
    const { scans } = await run([], { query: { unpriced: '1', division: 'quarry' } });
    assert('a division the sweep does not cover is not passed through',
      scans[0].values.includes(null) && !scans[0].values.includes('quarry'));
  }
  {
    // Non-admins must not be able to rewrite cost data.
    const denied = { statusCode: 200, body: null, setHeader() {},
      status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
    NEXT_AUTH = { companyCode: 'FCT', userId: 2, username: 'field', payrollAdmin: false };
    await handler({ method: 'POST', query: { action: 'refresh-rates' }, body: {} }, denied);
    NEXT_AUTH = null;
    assert('a non-admin is refused', denied.statusCode === 403);
    // The blank fill is the same act on fewer rows, so it is the same gate.
    const denied2 = { ...denied, statusCode: 200 };
    NEXT_AUTH = { companyCode: 'FCT', userId: 2, username: 'field', payrollAdmin: false };
    await handler({ method: 'POST', query: { action: 'refresh-rates', unpriced: '1', division: 'turf' }, body: {} }, denied2);
    NEXT_AUTH = null;
    assert('  and so is the blank fill', denied2.statusCode === 403);
  }
}

(async () => {
  rosterTests();
  await injectionTests();
  await refreshTests();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error('FATAL', err); process.exit(1); });
