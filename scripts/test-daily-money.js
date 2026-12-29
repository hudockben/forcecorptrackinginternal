#!/usr/bin/env node
'use strict';
/**
 * Daily-row money below level 3, the rules alone (api/lib/daily-money.js), no
 * database.
 *
 *   - autoRate / rateOut are each job page's own dailyRowAutoRate and
 *     dailyRateOut: lifted from tracker.html, paving.html and
 *     kiewit-pinetree.html (and kiewit-mansio.html) and run over one fixture
 *     set (travel in any case and with spaces, the haul field types and ones
 *     that only look like them, prevailing wage on and off and read truthy,
 *     an employee not on the list, a list of names only, a Trucking-class
 *     employee, rates as text and blank), over the lists as each page's
 *     loadLists hands them to that code (a name alone read as an employee
 *     at 0 both ways);
 *   - the phone form's rule (submitMobileEntry's empRateMap): a Trucking-class
 *     employee's labour row of 8 hours is priced at his rate, not 0, as the
 *     form prices it; the form's rate agrees with the server's on every
 *     plain row; travel and a haul are priced the Daily Tracking way (the
 *     owner's call, Dec. 4);
 *   - a new row's rules in order: a row the job still carries, a copy (named,
 *     or a twin: the same day and the fields that set a price, an exact one
 *     first; else, whatever the hours, the newest's prices, no overrides; a
 *     labour row never from a row with no labour hours), priced (no labour hours → rate 0; a truck's
 *     own row → its entry's rate, any other row an entry names priced as
 *     any other; a machine on the list → its price; purchase-order money as
 *     sent; no overrides);
 *   - a stored row's candidates, and who is a keeper.
 *
 * Fails on the code before it: the module does not exist there.
 */
const fs   = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const M = require(path.join(ROOT, 'api/lib/daily-money.js'));

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}

// The helper test-job-save-races.js uses: a function's whole text.
function extractFunction(src, name) {
  const start = src.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error(`${name} not found`);
  let k = src.indexOf('(', start);
  for (let par = 0; k < src.length; k++) {
    if (src[k] === '(') par++;
    else if (src[k] === ')' && --par === 0) break;
  }
  let depth = 0;
  for (let j = src.indexOf('{', k); j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`${name} is not closed`);
}
function extractConst(src, name) {
  const m = new RegExp(`const ${name}\\s*=`).exec(src);
  if (!m) throw new Error(`${name} not found`);
  const end = src.slice(m.index).search(/;[ \t]*\r?\n/);
  return src.slice(m.index, m.index + end + 1);
}

/**
 * A page's own pricing, run against `lists` as its loadLists hands them on
 * (the page's own employee migration, lifted and run on a copy):
 * { auto(p, row), out(row, auto), mobileMap(proj) }.
 */
function pageRules(file) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const mig = /lists\.employees = lists\.employees\.map\(e => typeof e === 'string'[^;]*;/.exec(src);
  if (!mig) throw new Error(`${file}: loadLists' employee migration not found`);
  const loaded = lists => new Function('lists', `${mig[0]}\nreturn lists;`)(Object.assign({}, lists, {
    employees: Array.isArray(lists.employees) ? lists.employees.slice() : [] }));
  const code = [
    extractConst(src, 'TRAVEL_SUB_CODE'), extractConst(src, 'TRAVEL_RATE'), extractConst(src, 'HAUL_FIELD_TYPE_RE'),
    // Kiewit's operator rate, on the pages that have it (Pinetree, Mansio).
    ...(/\nfunction _opRate\(/.test(src) ? [extractFunction(src, '_opRate')] : []),
    extractFunction(src, 'dailyRowAutoRate'), extractFunction(src, 'dailyRateOut'),
  ].join('\n');
  // The phone form's employee map, as submitMobileEntry builds it.
  const mob = extractFunction(src, 'submitMobileEntry');
  const a = mob.indexOf('const isPW'), b = mob.indexOf('const newRows');
  if (a < 0 || b < a) throw new Error(`${file}: submitMobileEntry's employee map not found`);
  const mobileBody = mob.slice(a, b);
  if (!/empRateMap\[e\.name\]/.test(mobileBody)) throw new Error(`${file}: the employee map is not keyed by name`);
  return raw => {
    const lists = loaded(raw);
    const f = new Function('lists', `${code}\nreturn { auto: dailyRowAutoRate, out: dailyRateOut };`)(lists);
    f.mobileMap = new Function('lists', 'proj', `${mobileBody}\nreturn empRateMap;`).bind(null, lists);
    return f;
  };
}
const PAGES = ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html']
  .filter(f => fs.existsSync(path.join(ROOT, f)));
// Each page's division, as the server is told it.
const DIVISION = { 'tracker.html': 'turf', 'paving.html': 'paving', 'kiewit-pinetree.html': 'kiewit', 'kiewit-mansio.html': 'mansio' };

// ── The fixtures ─────────────────────────────────────────────────────────
const LISTS = {
  employees: [
    { name: 'Ann',  non_prevailing_rate: 31,      prevailing_rate: 52.5, job_class: 'Laborer' },
    { name: 'Bo',   non_prevailing_rate: '28.50', prevailing_rate: '',   job_class: 'Operator' },
    { name: 'Dale', non_prevailing_rate: 30,      prevailing_rate: 45,   job_class: 'Trucking' },
    { name: 'Zed',  non_prevailing_rate: 0,       prevailing_rate: 0 },
    'Cy',
  ],
  equipment: [{ name: 'Excavator 320', unit_cost: 85 }, { name: 'Skid Steer', unit_cost: '55.5' }, { name: 'Free Roller' }, 'Rake'],
};
const NAMES_ONLY = { employees: ['Ann', 'Bo', 'Dale'], equipment: ['Excavator 320'] };
const EMPLOYEES = ['Ann', 'Bo', 'Dale', 'Zed', 'Cy', '', 'Walk-in', ' Ann'];
const SUB_CODES = ['', 'Topsoil', 'travel', 'Travel', ' TRAVEL ', 'Travel Time'];
const FIELD_TYPES = ['', 'Labor', 'Haul — On Site', 'Haul – To/From Site', ' haul - x', 'Haul Off', 'Haul —', 'Hauling'];
const PREVAILING = [true, false, 'yes', 0, undefined];
// Machines and the codes that tell travel, for Kiewit's operator rate: a
// machine, pickups by their name, a word that only holds "pick", none.
const EQUIPMENT = ['', '  ', 'Excavator 320', 'Cat 305 Mini Excavator - 1234', 'Ford F-250 Pickup - 0042', 'pick-up 3', 'PICK UPS', 'Picker 9'];
const COST_CODES = ['', 'Travel Time', 'Grading'];
const OP_FIELD_TYPES = ['', 'Labor', 'Travel', ' travel ', 'Haul — On Site', 'Hauling'];

// ── Each page's own rate rule ────────────────────────────────────────────
console.log('\n[autoRate and rateOut: each job page\'s dailyRowAutoRate and dailyRateOut]');
for (const file of PAGES) {
  for (const [label, lists] of [['the list', LISTS], ['a list of names only', NAMES_ONLY], ['no list', { employees: [], equipment: [] }]]) {
    const page = pageRules(file)(lists);
    let cases = 0, bad = [];
    for (const employee of EMPLOYEES) for (const sub_code of SUB_CODES) for (const field_type of FIELD_TYPES) for (const pw of PREVAILING) {
      const row = { employee, sub_code, field_type };
      const p = { prevailing_wage: pw };
      const wantAuto = page.auto(p, row);
      const wantOut = wantAuto == null ? null : page.out(row, wantAuto);
      // What the server stores for what the page writes: the number the cell holds.
      const stored = wantOut == null ? null : (parseFloat(wantOut) || 0);
      const gotAuto = M.autoRate(row, lists, pw);
      const gotOut = M.rateOut(row, lists, pw);
      cases++;
      if (gotAuto !== wantAuto || gotOut !== stored) bad.push(JSON.stringify({ row, pw, wantAuto, gotAuto, stored, gotOut }));
    }
    assert(`${file}, ${label}: the same rate on all ${cases} rows`, bad.length === 0, bad.slice(0, 3).join(' | '));
  }
}
// The same over machines and travel codes, each page against its own
// division on the server: Kiewit's operator rate on Pinetree and Mansio,
// nowhere else.
console.log('\n[autoRate with a machine: Kiewit\'s operator rate, each page against its division]');
for (const file of PAGES) {
  const division = DIVISION[file];
  for (const [label, lists] of [['the list', LISTS], ['no list', { employees: [], equipment: [] }]]) {
    const page = pageRules(file)(lists);
    let cases = 0, ops = 0; const bad = [];
    for (const employee of EMPLOYEES) for (const equipment of EQUIPMENT) for (const sub_code of ['', 'Topsoil', 'travel']) for (const cost_code of COST_CODES)
    for (const field_type of OP_FIELD_TYPES) for (const pw of [true, false]) {
      const row = { employee, equipment, sub_code, cost_code, field_type };
      const p = { prevailing_wage: pw };
      const wantAuto = page.auto(p, row);
      const wantOut = wantAuto == null ? null : page.out(row, wantAuto);
      const stored = wantOut == null ? null : (parseFloat(wantOut) || 0);
      const gotAuto = M.autoRate(row, lists, pw, division);
      const gotOut = M.rateOut(row, lists, pw, division);
      cases++; if (wantAuto === 75) ops++;
      if (gotAuto !== wantAuto || gotOut !== stored) bad.push(JSON.stringify({ row, pw, wantAuto, gotAuto, stored, gotOut }));
    }
    const kiewit = division === 'kiewit' || division === 'mansio';
    assert(`${file}, ${label}: the same rate on all ${cases} rows with machines (${ops} at 75)`, bad.length === 0, bad.slice(0, 3).join(' | '));
    assert(`${file}, ${label}: ${kiewit ? 'operator rows at 75' : 'no row at 75'}`, kiewit ? ops > 0 : ops === 0, ops);
  }
}
{
  const K = 'kiewit';
  const r = (row, div = K, pw = false) => M.rateOut(row, LISTS, pw, div);
  assert('Kiewit: Ann ($31) on an excavator → 75', r({ employee: 'Ann', equipment: 'Excavator 320' }) === 75);
  assert('Kiewit: Ann on a prevailing-wage job ($52.50) on an excavator → 75', r({ employee: 'Ann', equipment: 'Excavator 320' }, K, true) === 75);
  assert('Mansio: the same → 75', r({ employee: 'Ann', equipment: 'Excavator 320' }, 'mansio') === 75);
  assert('Kiewit: someone not on the list on an excavator → 75', r({ employee: 'Walk-in', equipment: 'Excavator 320' }) === 75);
  assert('Kiewit: Ann in a pickup → her own 31', r({ employee: 'Ann', equipment: 'Ford F-250 Pickup - 0042' }) === 31);
  assert('Kiewit: Ann with no machine → her own 31', r({ employee: 'Ann', equipment: '' }) === 31);
  assert('Kiewit: travel on an excavator → 45', r({ employee: 'Ann', equipment: 'Excavator 320', sub_code: 'travel' }) === 45);
  assert('Kiewit: a haul on an excavator → 0', r({ employee: 'Ann', equipment: 'Excavator 320', field_type: 'Haul — On Site' }) === 0);
  assert('Kiewit: no employee on an excavator → no rate', r({ employee: '', equipment: 'Excavator 320' }) === null);
  assert('turf, paving and no division: Ann on an excavator → her own 31', r({ employee: 'Ann', equipment: 'Excavator 320' }, 'turf') === 31
    && r({ employee: 'Ann', equipment: 'Excavator 320' }, 'paving') === 31 && r({ employee: 'Ann', equipment: 'Excavator 320' }, null) === 31);
  const n = M.priceNewRow({ id: 'k1', employee: 'Ann', labor_hours: '8', rate: '60', equipment: 'Excavator 320' }, { lists: LISTS, prevailing: false, division: K });
  assert('Kiewit: a keeper\'s new operator row → 75', n.rate === 75, JSON.stringify(n));
  const n0 = M.priceNewRow({ id: 'k2', employee: 'Ann', labor_hours: '', equipment: 'Excavator 320', equip_hours: '4' }, { lists: LISTS, prevailing: false, division: K });
  assert('Kiewit: a machine\'s own row (no labour hours) → rate 0', n0.rate === 0, JSON.stringify(n0));
  assert('Kiewit: a stored row\'s candidate → 75', M.putCandidates({ employee: 'Ann', equipment: 'Excavator 320' }, { lists: LISTS, prevailing: false, division: K }).candRate === 75);
}
{
  const page = pageRules('tracker.html')(LISTS);
  // (control) the fixture reaches every branch of the page's rule
  const outs = new Set();
  for (const employee of EMPLOYEES) for (const sub_code of SUB_CODES) for (const field_type of FIELD_TYPES) {
    const a = page.auto({ prevailing_wage: true }, { employee, sub_code, field_type });
    outs.add(a == null ? 'null' : a === 45 ? 'travel' : a === 0 && /^haul/i.test(field_type.trim()) ? 'haul' : 'employee');
  }
  assert('(control) the fixtures reach travel, haul, an employee and no rate', ['null', 'travel', 'haul', 'employee'].every(k => outs.has(k)), [...outs].join(','));
  assert('a Trucking-class employee on a plain row: his rate (30), not 0', M.rateOut({ employee: 'Dale', job_class: 'Trucking' }, LISTS, false) === 30);
  assert('travel on a haul: 0 (the haul wins in what is written)', M.rateOut({ employee: 'Ann', sub_code: 'travel', field_type: 'Haul — On Site' }, LISTS, false) === 0);
  assert('an employee whose rate is blank: 0 written', M.rateOut({ employee: 'Bo' }, LISTS, true) === 0);
  assert('an employee not on the list: no rate (null)', M.rateOut({ employee: 'Walk-in' }, LISTS, false) === null);
  assert('a name alone on the list (Cy): 0, as the page reads it, and on the list',
    M.rateOut({ employee: 'Cy' }, LISTS, false) === 0 && M.autoRate({ employee: 'Cy' }, LISTS, true) === 0
      && page.auto({ prevailing_wage: false }, { employee: 'Cy' }) === 0 && M.putCandidates({ employee: 'Cy' }, { lists: LISTS }).empOnList,
    `${M.rateOut({ employee: 'Cy' }, LISTS, false)} / page ${page.auto({ prevailing_wage: false }, { employee: 'Cy' })}`);
  assert('a list rate past what a row holds: no rate', M.rateOut({ employee: 'X' }, { employees: [{ name: 'X', non_prevailing_rate: 1e12 }] }, false) === null);
}

// ── The phone form ───────────────────────────────────────────────────────
console.log('\n[the phone form\'s rule (submitMobileEntry), for a labour row]');
for (const file of PAGES) {
  const page = pageRules(file)(LISTS);
  for (const pw of [true, false]) {
    const map = page.mobileMap({ prevailing_wage: pw });
    const formRate = emp => (map[emp] || {}).rate || 0;
    const dale = { id: 'm1', employee: 'Dale', job_class: 'Trucking', labor_hours: 8, sub_code: 'Topsoil', field_type: 'Labor' };
    const got = M.priceNewRow(dale, { lists: LISTS, prevailing: pw }).rate;
    assert(`${file}, prevailing ${pw}: a Trucking-class driver's 8 h labour row → his rate (${formRate('Dale')}), as the form, not 0`,
      got === formRate('Dale') && got > 0, `server ${got}, form ${formRate('Dale')}`);
    const bad = [];
    for (const employee of ['Ann', 'Bo', 'Dale', 'Zed', 'Cy', 'Walk-in']) {
      const row = { id: 'x', employee, labor_hours: 8, sub_code: 'Topsoil', field_type: 'Labor' };
      const server = M.priceNewRow(row, { lists: LISTS, prevailing: pw }).rate;
      if (server !== formRate(employee)) bad.push(`${employee}: server ${server}, form ${formRate(employee)}`);
    }
    assert(`${file}, prevailing ${pw}: the form's rate on every plain labour row`, bad.length === 0, bad.join(' | '));
  }
}
{
  const page = pageRules('tracker.html')(LISTS);
  const map = page.mobileMap({ prevailing_wage: false });
  const travel = M.priceNewRow({ id: 't', employee: 'Ann', labor_hours: 8, sub_code: 'travel' }, { lists: LISTS, prevailing: false }).rate;
  const haul = M.priceNewRow({ id: 'h', employee: 'Ann', labor_hours: 8, field_type: 'Haul — On Site' }, { lists: LISTS, prevailing: false }).rate;
  assert('a phone row on travel: 45, where the form charged his wage (Dec. 4)', travel === 45 && map.Ann.rate === 31, `${travel} vs ${map.Ann.rate}`);
  assert('a phone row on a haul: 0, where the form charged his wage (Dec. 4)', haul === 0 && map.Ann.rate === 31, `${haul} vs ${map.Ann.rate}`);
}

// ── A new row ────────────────────────────────────────────────────────────
console.log('\n[a keeper\'s new row: the first rule that applies]');
{
  const base = { lists: LISTS, prevailing: false };
  let r = M.priceNewRow({ id: 'n1', employee: 'Ann', labor_hours: '8', rate: '999', equipment: 'Excavator 320', equip_unit_cost: '999',
    unit_cost: '9', material_cost: '99', equip_total_override: '500', total_cost: '700' }, base);
  assert('priced: rate and machine from the list, money sent not taken, no overrides',
    r.rate === 31 && r.equip_unit_cost === 85 && r.unit_cost === 0 && r.material_cost === 0 && r.equip_total_override === null && r.total_cost === null, JSON.stringify(r));
  r = M.priceNewRow({ id: 'n2', employee: 'Ann', labor_hours: '', equipment: 'Excavator 320', equip_hours: '4' }, base);
  assert('no labour hours (a machine\'s own row): rate 0, the machine priced', r.rate === 0 && r.equip_unit_cost === 85, JSON.stringify(r));
  r = M.priceNewRow({ id: 'n3', employee: 'Walk-in', labor_hours: '8', equipment: 'Rented Lift', equip_hours: '2' }, base);
  assert('an employee and a machine not on the list: 0 and 0', r.rate === 0 && r.equip_unit_cost === 0, JSON.stringify(r));
  r = M.priceNewRow({ id: 'n4', equipment: 'Skid Steer' }, base);
  assert('a machine priced as text: 55.5', r.equip_unit_cost === 55.5, JSON.stringify(r));
  r = M.priceNewRow({ id: 'n5', equipment: 'Free Roller' }, base);
  assert('a machine on the list with no price: 0', r.equip_unit_cost === 0, JSON.stringify(r));
  r = M.priceNewRow({ id: 'n6', po_num: 'PO-7', units_purchased: '4', unit_cost: '12.5', material_cost: '50', field_type: 'Material' }, base);
  assert('a row naming a purchase order: its material money as sent', r.unit_cost === 12.5 && r.material_cost === 50, JSON.stringify(r));
  r = M.priceNewRow({ id: 'n7', po_num: '  ', unit_cost: '12.5', material_cost: '50' }, base);
  assert('a blank PO #: no material money', r.unit_cost === 0 && r.material_cost === 0, JSON.stringify(r));
  r = M.priceNewRow({ id: 'L1', equipment: 'Tri-Axle 12', equip_unit_cost: '0', job_class: 'Trucking', employee: 'Dale' },
    Object.assign({}, base, { links: new Map([['L1', 100]]) }));
  assert('a truck\'s row its entry links: the entry\'s rate (100), rate 0 (no labour hours)', r.equip_unit_cost === 100 && r.rate === 0, JSON.stringify(r));
  r = M.priceNewRow({ id: 'L2', employee: 'Ann', job_class: 'Laborer', labor_hours: '8', equipment: 'Excavator 320' },
    Object.assign({}, base, { links: new Map([['L2', 1]]) }));
  assert('a labour row an entry names: priced as any other (31, 85), not the entry\'s rate', r.rate === 31 && r.equip_unit_cost === 85, JSON.stringify(r));
  r = M.priceNewRow({ id: 'L3', job_class: 'Operator', equipment: 'Excavator 320', equip_hours: '4' },
    Object.assign({}, base, { links: new Map([['L3', 1]]) }));
  assert('a machine\'s own row (another job class) an entry names: the list\'s 85', r.equip_unit_cost === 85, JSON.stringify(r));
  r = M.priceNewRow({ id: 'n8', employee: 'Ann', labor_hours: 8, prevailing: true }, { lists: LISTS, prevailing: true });
  assert('a prevailing-wage job: the prevailing rate (52.5)', r.rate === 52.5, JSON.stringify(r));

  const stored = { row_id: 's1', date: '2026-12-10', field_type: 'Labor', employee: 'Ann', cost_code: 'Sod', sub_code: 'Lay', job_class: 'Laborer',
    labor_hours: '8.0000', equipment: 'Excavator 320', equip_hours: '2.0000', material: null, supplier: null, po_num: null,
    units_purchased: '0.0000', quantity: '120.0000', rate: '60.0000', equip_unit_cost: '90.0000', unit_cost: '3.0000',
    equip_total_override: null, total_cost_override: '900.0000' };
  const copy = { id: 'c1', date: '2026-12-10', field_type: 'Labor', employee: 'Ann', cost_code: 'Sod', sub_code: 'Lay', job_class: 'Laborer',
    labor_hours: '8', equipment: 'Excavator 320', equip_hours: '2', material: '', supplier: '', po_num: '', units_purchased: '', quantity: '120',
    rate: '1', equip_unit_cost: '1', unit_cost: '1', material_cost: '' };
  r = M.priceNewRow(Object.assign({}, copy, { copyOf: 's1' }), Object.assign({}, base, { sources: new Map([['s1', stored]]) }));
  assert('a copy naming its source: the source\'s money, the material cost 0',
    r.rate === 60 && r.equip_unit_cost === 90 && r.unit_cost === 3 && r.material_cost === 0 && r.total_cost === 900 && r.equip_total_override === null, JSON.stringify(r));
  r = M.priceNewRow(copy, Object.assign({}, base, { twins: [stored] }));
  assert('a copy from a tab that does not name it: its twin\'s money', r.rate === 60 && r.equip_unit_cost === 90 && r.total_cost === 900, JSON.stringify(r));
  const newer = Object.assign({}, stored, { row_id: 's2', rate: '61.0000' });
  r = M.priceNewRow(copy, Object.assign({}, base, { twins: [newer, stored] }));
  assert('…of two twins, the newest (the first read)', r.rate === 61, JSON.stringify(r));
  r = M.priceNewRow(Object.assign({}, copy, { labor_hours: '9', quantity: '121' }), Object.assign({}, base, { twins: [stored] }));
  assert('a copy whose hours and quantity differ (its source\'s edit still on its way): its twin\'s prices, no overrides',
    r.rate === 60 && r.equip_unit_cost === 90 && r.unit_cost === 3 && r.material_cost === 0 && r.total_cost === null && r.equip_total_override === null, JSON.stringify(r));
  const otherHours = Object.assign({}, stored, { row_id: 's3', rate: '62.0000', labor_hours: '4.0000' });
  r = M.priceNewRow(copy, Object.assign({}, base, { twins: [otherHours, stored] }));
  assert('…of two twins, the one with the same hours first, though older', r.rate === 60, JSON.stringify(r));
  r = M.priceNewRow(Object.assign({}, copy, { labor_hours: '7' }), Object.assign({}, base, { twins: [otherHours, stored] }));
  assert('…and of two whose hours both differ, the newest', r.rate === 62, JSON.stringify(r));
  r = M.priceNewRow(Object.assign({}, copy, { employee: 'Bo' }), Object.assign({}, base, { twins: [stored] }));
  assert('a row that differs in a field that sets a price (the employee) is no twin: priced', r.rate === 28.5 && r.equip_unit_cost === 85, JSON.stringify(r));
  r = M.priceNewRow(Object.assign({}, copy, { sub_code: 'Edge' }), Object.assign({}, base, { twins: [stored] }));
  assert('…nor one on another sub code', r.rate === 31, JSON.stringify(r));
  // The phone form's own row for an operator's second machine: no labour hours, rate 0.
  const machineOnly = Object.assign({}, stored, { row_id: 's4', labor_hours: '0.0000', rate: '0.0000', total_cost_override: null });
  r = M.priceNewRow(Object.assign({}, copy, { labor_hours: '4' }), Object.assign({}, base, { twins: [machineOnly] }));
  assert('…nor, for a labour row, a row with no labour hours (its rate 0): priced (31)', r.rate === 31 && r.equip_unit_cost === 85, JSON.stringify(r));
  r = M.priceNewRow(Object.assign({}, copy, { labor_hours: '' }), Object.assign({}, base, { twins: [stored] }));
  assert('(control) a row with no labour hours like a labour row: its prices (60 / 90), no overrides',
    r.rate === 60 && r.equip_unit_cost === 90 && r.total_cost === null, JSON.stringify(r));
  r = M.priceNewRow(Object.assign({}, copy, { labor_hours: '0', equip_hours: '3' }), Object.assign({}, base, { twins: [machineOnly] }));
  assert('(control) a row with no labour hours like one with none: its prices (90)', r.rate === 0 && r.equip_unit_cost === 90, JSON.stringify(r));
  r = M.priceNewRow(Object.assign({}, copy, { date: '2026-12-11' }), Object.assign({}, base, { twins: [stored] }));
  assert('…nor one of another day', r.rate === 31, JSON.stringify(r));
  r = M.priceNewRow(Object.assign({}, copy, { id: 's1' }), Object.assign({}, base, { twins: [stored] }));
  assert('…nor the row itself', r.rate === 31, JSON.stringify(r));
  r = M.priceNewRow(Object.assign({}, copy, { copyOf: 'gone' }), Object.assign({}, base, { sources: new Map(), twins: [stored] }));
  assert('a named source not found: its twin, else priced', r.rate === 60, JSON.stringify(r));
  r = M.priceNewRow(Object.assign({}, copy, { id: 'e1', copyOf: 's1' }), Object.assign({}, base, {
    embedded: new Map([['e1', { id: 'e1', rate: '33', equip_unit_cost: '77', unit_cost: '4', material_cost: '40', equip_total_override: '', total_cost: '250' }]]),
    sources: new Map([['s1', stored]]) }));
  assert('a row the job still carries: that row\'s money, before anything else',
    r.rate === 33 && r.equip_unit_cost === 77 && r.unit_cost === 4 && r.material_cost === 40 && r.equip_total_override === null && r.total_cost === 250, JSON.stringify(r));
  assert('exactTwinOf: blank text and null are the same, numbers to 4 places', M.exactTwinOf(
    { date: '2026-12-10', employee: '', labor_hours: '8.00004', quantity: '' },
    { date: new Date('2026-12-10T00:00:00Z'), employee: null, labor_hours: '8.0000', quantity: '0.0000' }));
}

// ── A stored row's candidates, and who keeps ─────────────────────────────
console.log('\n[a keeper\'s change of a stored row: the candidates]');
{
  const ctx = { lists: LISTS, prevailing: false };
  let c = M.putCandidates({ employee: 'Dale', equipment: 'Skid Steer' }, ctx);
  assert('Dale on Skid Steer: rate 30, on the list, machine 55.5', c.candRate === 30 && c.empOnList && c.eqOnList && c.eqPrice === 55.5, JSON.stringify(c));
  c = M.putCandidates({ employee: 'Walk-in', equipment: 'Rented Lift' }, ctx);
  assert('not on the list: no rate, no machine price', c.candRate === null && !c.empOnList && !c.eqOnList, JSON.stringify(c));
  c = M.putCandidates({ employee: 'Walk-in', sub_code: 'travel' }, ctx);
  assert('travel with an employee not on the list: 45, the employee still not on it', c.candRate === 45 && !c.empOnList, JSON.stringify(c));
  c = M.putCandidates({ employee: 'Ann', field_type: 'Haul — On Site' }, ctx);
  assert('a haul: 0', c.candRate === 0, JSON.stringify(c));
  assert('keeper: below level 3', M.isKeeper(false, {}) && M.isKeeper(false, { costFree: false }));
  assert('keeper: a row that says costFree, whoever sends it', M.isKeeper(true, { costFree: true }));
  assert('not a keeper: level 3 and admin, a row without costFree (or with "true" as text)',
    !M.isKeeper(true, {}) && !M.isKeeper(true, { costFree: 'true' }));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
