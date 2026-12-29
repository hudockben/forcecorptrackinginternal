#!/usr/bin/env node
'use strict';
/**
 * Kiewit's operator rate, the rule alone (api/lib/operator-rate.js), no
 * database: in Kiewit Pinetree and Kiewit Mansio an entry where the employee
 * ran a machine other than a pickup is charged at $75 an hour.
 *
 *   - the rule: who, with what, not travel or a haul; 75 only with labour
 *     hours and only in kiewit and mansio
 *   - the page's copy (_opRate in kiewit-pinetree.html and kiewit-mansio.html)
 *     picks the same rows as the module over a grid
 *   - the schema's backfill (neon-schema.sql) is written with the module's
 *     tests (its SQL regexes) and the same divisions and rate; the SQL test
 *     (test-operator-rate-sql.js) runs both over the same rows
 *   - payroll (api/timesheet-entries.js) and the row API (api/daily-rows.js)
 *     take the module's rule
 *
 * Fails on the code before it: the module does not exist there.
 */
const fs   = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}

let OP;
try { OP = require(path.join(ROOT, 'api/lib/operator-rate.js')); }
catch (err) { assert('api/lib/operator-rate.js exists', false, err.message); console.log(`\n${passed} passed, ${failed} failed`); process.exit(1); }

console.log('\n[the rule]');
const K = 'kiewit';
const on = (row, div = K) => OP.rateFor(Object.assign({ labor_hours: 8 }, row), div);
assert('Kevin on the skid, Kiewit: 75', on({ employee: 'Kevin', equipment: 'Cat 289D Skid - 4471' }) === 75);
assert('…in Mansio: 75', on({ employee: 'Kevin', equipment: 'Cat 289D Skid - 4471' }, 'mansio') === 75);
assert('…in turf, paving, dust or no division: none',
  ['turf', 'paving', 'dust', '', null, undefined].every(d => OP.rateFor({ employee: 'Kevin', equipment: 'Cat 289D Skid', labor_hours: 8 }, d) === null));
assert('in a pickup ("Pickup", "Pick-up", "pick up", "Pickups"): none',
  ['Chevrolet 3500 Pickup - 0042', 'Ford pick-up', 'GMC pick up 2', 'Pickups'].every(e => on({ employee: 'Kevin', equipment: e }) === null));
assert('a name that only holds "pick" (Picker, Pickaxe, F250Pickup run together): a machine',
  ['Picker 9', 'Pickaxe Rack', 'F250Pickup'].every(e => on({ employee: 'Kevin', equipment: e }) === 75));
assert('no machine, or blanks: none', ['', '   ', null, undefined].every(e => on({ employee: 'Kevin', equipment: e }) === null));
assert('no employee, or blanks: none', ['', '  ', null].every(n => on({ employee: n, equipment: 'Cat 289D Skid' }) === null));
assert('travel (sub code, cost code, field type): none',
  on({ employee: 'Kevin', equipment: 'Skid', sub_code: 'Travel' }) === null && on({ employee: 'Kevin', equipment: 'Skid', sub_code: 'Travel Time' }) === null
    && on({ employee: 'Kevin', equipment: 'Skid', cost_code: '01-900 TRAVEL' }) === null && on({ employee: 'Kevin', equipment: 'Skid', field_type: ' Travel ' }) === null);
assert('"Travelling" or "Unravel" are not travel: 75',
  on({ employee: 'Kevin', equipment: 'Skid', sub_code: 'Travelling' }) === 75 && on({ employee: 'Kevin', equipment: 'Skid', sub_code: 'Unravel' }) === 75);
assert('a haul ("Haul — …", "Haul - …"): none; "Hauling", "Haul Off": 75',
  on({ employee: 'Kevin', equipment: 'Tri-Axle', field_type: 'Haul — On Site' }) === null && on({ employee: 'Kevin', equipment: 'Tri-Axle', field_type: ' haul - x' }) === null
    && on({ employee: 'Kevin', equipment: 'Tri-Axle', field_type: 'Hauling' }) === 75 && on({ employee: 'Kevin', equipment: 'Tri-Axle', field_type: 'Haul Off' }) === 75);
assert('no labour hours (a machine\'s own row), or hours as text "0": none; "2.5": 75',
  OP.rateFor({ employee: 'Kevin', equipment: 'Skid', labor_hours: 0 }, K) === null && OP.rateFor({ employee: 'Kevin', equipment: 'Skid', labor_hours: '0' }, K) === null
    && OP.rateFor({ employee: 'Kevin', equipment: 'Skid', labor_hours: '' }, K) === null && OP.rateFor({ employee: 'Kevin', equipment: 'Skid', labor_hours: '2.5' }, K) === 75);
assert('not a row: none', OP.rateFor(null, K) === null && OP.rateFor('x', K) === null && OP.isOperatorRow(undefined) === false);

console.log('\n[the page\'s copy picks the same rows]');
function extractFunction(src, name) {
  const start = src.indexOf(`\nfunction ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
  return src.slice(start + 1, i + 1);
}
const EMP = ['', '  ', 'Kevin', 'Aaron Todd'];
const EQ = ['', ' ', 'Cat 289D Skid - 4471', 'Chevrolet 3500 Pickup - 0042', 'pick-up', 'PICK UPS', 'Picker 9', 'F250Pickup', 'Pickup_2', 'Pickup-2'];
const SUB = ['', 'Rough', 'travel', ' TRAVEL ', 'Travel Time', 'Travelling'];
const CC = ['', 'Grading', '01-900 Travel'];
const FT = ['', null, 'Labor', 'Travel', ' travel ', 'Haul — On Site', 'Haul – x', 'Hauling', 'Haul —'];
for (const file of ['kiewit-pinetree.html', 'kiewit-mansio.html']) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  let pageOp;
  try { pageOp = new Function(`${extractFunction(src, '_opRate')}\nreturn _opRate;`)(); }
  catch (err) { assert(`${file}: has _opRate`, false, err.message); continue; }
  let n = 0, ops = 0; const bad = [];
  for (const employee of EMP) for (const equipment of EQ) for (const sub_code of SUB) for (const cost_code of CC) for (const field_type of FT) {
    const row = { employee, equipment, sub_code, cost_code, field_type };
    const want = OP.isOperatorRow(row) ? 75 : null;
    const got = pageOp(row);
    n++; if (want === 75) ops++;
    if (got !== want) bad.push(JSON.stringify({ row, want, got }));
  }
  assert(`${file}: _opRate picks the module's rows on all ${n} (${ops} at 75)`, bad.length === 0 && ops > 0, bad.slice(0, 3).join(' | '));
  assert(`${file}: the rate is ${OP.OPERATOR_RATE}`, pageOp({ employee: 'Kevin', equipment: 'Skid' }) === OP.OPERATOR_RATE);
}
for (const file of ['tracker.html', 'paving.html']) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  assert(`${file}: no operator rate of its own (the shared table's hook is guarded)`,
    !/\nfunction _opRate\(/.test(src) && /typeof _opRateMark === 'function'/.test(src));
}

console.log('\n[the schema\'s backfill is written with the module\'s tests]');
const schema = fs.readFileSync(path.join(ROOT, 'neon-schema.sql'), 'utf8');
const at = schema.indexOf('INSERT INTO daily_operator_rate_backup');
const block = at < 0 ? '' : schema.slice(schema.lastIndexOf('WITH src AS', at), schema.indexOf(';', at));
assert('the backfill is there', block.length > 0);
// Postgres reads a backslash in a standard string as itself: the regex text
// in the file is the module's SQL regex as Postgres receives it.
for (const [name, re] of [['pickup', OP.SQL_PICKUP_RE], ['travel', OP.SQL_TRAVEL_WORD_RE], ['haul', OP.SQL_HAUL_RE]]) {
  assert(`its ${name} test is the module's (${re})`, block.includes(`'${re}'`), re);
}
assert(`its divisions are the module's (${OP.DIVISIONS.join(', ')})`,
  block.includes(`IN (${OP.DIVISIONS.map(d => `'${d}'`).join(', ')})`));
assert(`it sets ${OP.OPERATOR_RATE}, only on rows with labour hours, and not on one already there`,
  /SET rate = 75\b/.test(schema.slice(at)) && /labor_hours, 0\) > 0/.test(block) && /rate IS DISTINCT FROM 75/.test(block) && OP.OPERATOR_RATE === 75);

console.log('\n[the writers take the module\'s rule]');
const rows = fs.readFileSync(path.join(ROOT, 'api/daily-rows.js'), 'utf8');
const ts = fs.readFileSync(path.join(ROOT, 'api/timesheet-entries.js'), 'utf8');
const dm = fs.readFileSync(path.join(ROOT, 'api/lib/daily-money.js'), 'utf8');
assert('api/daily-rows.js: new rows and both edit statements', /require\('\.\/lib\/operator-rate'\)/.test(rows)
  && (rows.match(/WHEN \$\{opRate\}::numeric IS NOT NULL THEN \$\{opRate\}::numeric/g) || []).length === 2 && /operatorRate\.rateFor\(r, division\)/.test(rows));
assert('api/timesheet-entries.js: the approval and the refresh', /require\('\.\/lib\/operator-rate'\)/.test(ts)
  && (ts.match(/operatorRate\.rateFor\(\{/g) || []).length === 2);
assert('api/lib/daily-money.js: the server\'s pricing', /require\('\.\/operator-rate'\)/.test(dm) && /operatorRate\.isOperatorRow\(row\)/.test(dm));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
