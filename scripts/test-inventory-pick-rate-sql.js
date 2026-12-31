#!/usr/bin/env node
'use strict';
/**
 * An Infill Inventory pick writes the prevailing-wage rate (PR 670 Q3), over
 * a real PostgreSQL, through the real handler (POST /api/data/fct_inventory).
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-inventory-pick-rate-sql.js
 *
 * The Turf tab's employee pick fills in the employee's STANDARD rate on every
 * job, and its one-entry save (build 11) told the server to write only the
 * name to the cost row. So a hand picked on a prevailing-wage job was costed
 * at the standard rate on the entry, and the cost row kept whatever rate and
 * class it had before, often the last employee's. Q3: a pick writes class,
 * rate and machine cost to the cost row, and the rate follows Daily Tracking's
 * prevailing-wage rule (api/lib/daily-money.js rateOut).
 *
 * The rate is the server's, so a tab already open (build 11) gets it in the
 * answer it already takes in (the entry and the row); nothing there changes.
 *
 * Where the list has no rate for the job's side (no prevailing rate on a
 * prevailing-wage job), the rule has nothing to say: the rate stays as it was,
 * never blanked to a $0 labour cost.
 *
 * A rate of 0 on the list is no rate either, and a name on the list with no
 * rates at all says nothing. The rule reads the cost row's own codes too: a
 * pick on a row coded Travel takes the travel rate, whatever the list says.
 *
 * Invented data only: Company A, Job 100 (standard), Job PW (prevailing wage),
 * Driver A (30 standard / 50 prevailing), Driver B (40 / 60), Driver C (35
 * standard, no prevailing rate on the list), Driver D (on the list by name
 * only), Driver E (33 standard, prevailing 0).
 */
const path = require('path');
const H = require('./lib/ticket-harness');
const { q, ok, CO, newRid, rowOf } = H;
const dataKey = require(path.join(H.ROOT, 'api/data/[key].js'));

const INV = 'fct_inventory';
const op = (body, opts = {}) => H.call(dataKey, 'POST', `/api/data/${INV}?key=${INV}`, Object.assign({ rid: newRid() }, body),
  Object.assign({ as: 'admin', rev: '11' }, opts));
async function entryOf(id) {
  const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:${INV}`]);
  const list = r.length && Array.isArray(r[0].value) ? r[0].value : [];
  return list.find(e => e && String(e.id) === String(id)) || null;
}
async function seedList(list) {
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, date_trunc('milliseconds', NOW()))
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = date_trunc('milliseconds', NOW())`,
    [`${CO}:${INV}`, JSON.stringify(list)]);
}
const entry = (id, extra = {}) => Object.assign({
  id, inv_number: 'INV-0001', project_id: 'job-100', inv_row_id: null, date: '2026-12-01', employee: 'Driver A',
  job_class: 'Driver', rate: '30', hours: '4', rubber_type: 'Black', bags_produced: '10', total_poundage: '20000',
  equipment: 'Loader 3', equip_unit_cost: '80', equip_hours: '2', material: '', supplier: '', po_num: '',
  units_purchased: '', unit_cost: '',
}, extra);
const seedInvRow = (rowId, extra = {}) => H.seedRow(Object.assign({ row_id: rowId, project_id: 'job-100', employee: 'Driver A',
  job_class: 'Old Class', equipment: 'Loader 3', equip_unit_cost: 80, equip_hours: 2, quantity: 10, rate: 30, labor_hours: 4,
  material: 'Black Rubber Infill' }, extra));
const num = v => Number(v);
// What the build 11 tab sends on an employee pick: the name, the class and the
// STANDARD rate it filled in, and rowFields naming the name alone.
const pick = (id, emp, cls, rate) => op({ op: 'set', id, fields: { employee: emp, job_class: cls, rate }, rowFields: ['employee'] });

async function clean() {
  await H.clean();
  await q('DELETE FROM app_data WHERE key = $1', [`${CO}:${INV}`]);
  await q('DELETE FROM inventory_items WHERE company_code = $1', [CO]);
}

(async () => {
  await H.setUp();
  await H.seedJob('turf', 'job-pw', { prevailing_wage: true });

  console.log('\nP1 an employee picked on a prevailing-wage job takes the prevailing rate, entry and cost row');
  await clean();
  await seedInvRow('r-1', { project_id: 'job-pw' });
  await seedList([entry('E1', { project_id: 'job-pw', inv_row_id: 'r-1' })]);
  let r = await pick('E1', 'Driver B', 'Driver', '40');
  let e = await entryOf('E1'), row = await rowOf('r-1');
  ok('the entry takes Driver B\'s prevailing 60, not the standard 40 the tab filled in',
    r.statusCode === 200 && e.employee === 'Driver B' && e.rate === '60', [r.statusCode, r.body, e]);
  ok('…and its cost row the name, the class and the same 60 (it kept 30 and "Old Class" before)',
    row.employee === 'Driver B' && row.job_class === 'Driver' && num(row.rate) === 60, row);
  ok('…and the answer the open tab takes in says so: the entry at 60, the row at 60',
    r.body && r.body.entry && r.body.entry.rate === '60' && r.body.row && num(r.body.row.rate) === 60, r.body);

  console.log('\nP2 the same pick on a standard job takes the standard rate, and the row follows it too');
  await clean();
  await seedInvRow('r-2');
  await seedList([entry('E2', { inv_row_id: 'r-2' })]);
  r = await pick('E2', 'Driver B', 'Driver', '40');
  e = await entryOf('E2'); row = await rowOf('r-2');
  ok('entry 40, cost row 40 and class Driver', r.statusCode === 200 && e.rate === '40' && num(row.rate) === 40 && row.job_class === 'Driver',
    [r.body, e, row]);

  console.log('\nP3 a machine pick writes its unit cost to the cost row');
  r = await op({ op: 'set', id: 'E2', fields: { equipment: 'Tri-Axle 1', equip_unit_cost: '100' }, rowFields: ['equipment'] });
  row = await rowOf('r-2');
  ok('the row takes Tri-Axle 1 at 100 (it kept 80 before)', r.statusCode === 200 && row.equipment === 'Tri-Axle 1' && num(row.equip_unit_cost) === 100, row);

  console.log('\nP4 a job change moves a filled-in rate with the job, and keeps a typed one');
  await clean();
  await seedInvRow('r-4a');
  await seedInvRow('r-4b');
  await seedList([entry('E4a', { employee: 'Driver B', rate: '40', inv_row_id: 'r-4a' }),
    entry('E4b', { inv_number: 'INV-0002', employee: 'Driver B', rate: '33', inv_row_id: 'r-4b' })]);
  r = await op({ op: 'set', id: 'E4a', fields: { project_id: 'job-pw' } });
  e = await entryOf('E4a');
  let moved = e && e.inv_row_id ? await rowOf(e.inv_row_id) : null;
  ok('the standard 40 the pick filled in becomes the prevailing 60 on job PW, on the new cost row too',
    r.statusCode === 200 && e.rate === '60' && moved && moved.project_id === 'job-pw' && num(moved.rate) === 60, [r.body, e, moved]);
  r = await op({ op: 'set', id: 'E4a', fields: { project_id: 'job-100' } });
  e = await entryOf('E4a');
  moved = e && e.inv_row_id ? await rowOf(e.inv_row_id) : null;
  ok('…and back to 40 on standard Job 100', r.statusCode === 200 && e.rate === '40' && moved && num(moved.rate) === 40, [e, moved]);
  r = await op({ op: 'set', id: 'E4b', fields: { project_id: 'job-pw' } });
  e = await entryOf('E4b');
  moved = e && e.inv_row_id ? await rowOf(e.inv_row_id) : null;
  ok('a rate typed in (33) stays as it is', r.statusCode === 200 && e.rate === '33' && moved && num(moved.rate) === 33, [e, moved]);

  console.log('\nP5 a new entry on a prevailing-wage job');
  await clean();
  r = await op({ op: 'add', entry: Object.assign(entry('N1', { project_id: 'job-pw', rate: '30' }), { id: 'N1' }) });
  e = await entryOf('N1');
  row = e && e.inv_row_id ? await rowOf(e.inv_row_id) : null;
  ok('Driver A at the standard 30 the tab filled in: 50, entry and row', r.statusCode === 200 && e.rate === '50' && row && num(row.rate) === 50,
    [r.statusCode, r.body, e, row]);
  r = await op({ op: 'add', entry: Object.assign(entry('N2', { inv_number: '', project_id: 'job-pw', rate: '33' }), { id: 'N2' }) });
  e = await entryOf('N2');
  ok('a typed 33 stays', r.statusCode === 200 && e.rate === '33', [r.body, e]);

  console.log('\nP6 an employee the list does not have: the rate the tab filled in, on the row as well');
  await clean();
  await seedInvRow('r-6', { project_id: 'job-pw' });
  await seedList([entry('E6', { project_id: 'job-pw', inv_row_id: 'r-6' })]);
  r = await pick('E6', 'Driver Z', 'Laborer', '25');
  e = await entryOf('E6'); row = await rowOf('r-6');
  ok('entry 25, row 25 and class Laborer', r.statusCode === 200 && e.rate === '25' && num(row.rate) === 25 && row.job_class === 'Laborer',
    [r.body, e, row]);

  console.log('\nP7 the rule\'s read failing refuses the change, and writes nothing');
  await clean();
  await seedInvRow('r-7', { project_id: 'job-pw' });
  await seedList([entry('E7', { project_id: 'job-pw', inv_row_id: 'r-7' })]);
  H.state.sqlHook = (text, values) => {
    if ((values || []).includes(`${CO}:fct_lists`)) throw new Error('lists unavailable');
  };
  let refused;
  try { refused = await pick('E7', 'Driver B', 'Driver', '40'); } catch (err) { refused = { statusCode: 0, error: err }; }
  H.state.sqlHook = null;
  e = await entryOf('E7'); row = await rowOf('r-7');
  ok('not saved: the entry keeps Driver A at 30 and the row its 30 (never a rate made up from nothing)',
    refused.statusCode !== 200 && e.employee === 'Driver A' && e.rate === '30' && num(row.rate) === 30 && row.employee === 'Driver A',
    [refused.statusCode, refused.body, e, row]);

  console.log('\nP8 an employee whose list has no prevailing rate: the rate stays, never blanked to $0');
  await clean();
  const lists = (await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_lists`]))[0].value;
  const withC = Object.assign({}, lists, { employees: lists.employees.filter(x => x.name !== 'Driver C')
    .concat({ name: 'Driver C', job_class: 'Driver', non_prevailing_rate: 35, prevailing_rate: '' }) });
  await q('UPDATE app_data SET value = $2::jsonb WHERE key = $1', [`${CO}:fct_lists`, JSON.stringify(withC)]);
  await seedInvRow('r-8a');
  await seedInvRow('r-8b', { project_id: 'job-pw' });
  await seedList([entry('E8a', { employee: 'Driver C', rate: '35', inv_row_id: 'r-8a' }),
    entry('E8b', { inv_number: 'INV-0002', project_id: 'job-pw', inv_row_id: 'r-8b' })]);
  r = await op({ op: 'set', id: 'E8a', fields: { project_id: 'job-pw' } });
  e = await entryOf('E8a');
  moved = e && e.inv_row_id ? await rowOf(e.inv_row_id) : null;
  ok('moved onto prevailing-wage Job PW, Driver C keeps the standard 35 the list has (entry and new cost row), not $0',
    r.statusCode === 200 && e.rate === '35' && moved && moved.project_id === 'job-pw' && num(moved.rate) === 35, [r.statusCode, e, moved]);
  r = await pick('E8b', 'Driver C', 'Driver', '35');
  e = await entryOf('E8b'); row = await rowOf('r-8b');
  ok('picked on Job PW: the 35 the tab filled in, on the entry and the cost row',
    r.statusCode === 200 && e.rate === '35' && num(row.rate) === 35 && row.employee === 'Driver C', [r.statusCode, e, row]);
  r = await op({ op: 'add', entry: Object.assign(entry('N8', { inv_number: '', project_id: 'job-pw', employee: 'Driver C', rate: '35' }), { id: 'N8' }) });
  e = await entryOf('N8');
  row = e && e.inv_row_id ? await rowOf(e.inv_row_id) : null;
  ok('a new entry for Driver C on Job PW: 35 too', r.statusCode === 200 && e.rate === '35' && row && num(row.rate) === 35, [r.statusCode, e, row]);

  // A prevailing rate of 0 on the list, and a name on the list with no rates.
  const withDE = Object.assign({}, withC, { employees: withC.employees.filter(x => x.name !== 'Driver D' && x.name !== 'Driver E')
    .concat({ name: 'Driver D' }, { name: 'Driver E', job_class: 'Driver', non_prevailing_rate: 33, prevailing_rate: 0 }) });
  await q('UPDATE app_data SET value = $2::jsonb WHERE key = $1', [`${CO}:fct_lists`, JSON.stringify(withDE)]);
  await seedInvRow('r-8c', { project_id: 'job-pw' });
  await seedInvRow('r-8d');
  await seedList([entry('E8c', { project_id: 'job-pw', inv_row_id: 'r-8c' }), entry('E8d', { inv_number: 'INV-0002', inv_row_id: 'r-8d' })]);
  r = await pick('E8c', 'Driver E', 'Driver', '33');
  e = await entryOf('E8c'); row = await rowOf('r-8c');
  ok('Driver E, whose list has a prevailing rate of 0, picked on Job PW: the 33 the tab filled in, not $0',
    r.statusCode === 200 && e.rate === '33' && num(row.rate) === 33 && row.employee === 'Driver E', [r.statusCode, e, row]);
  r = await pick('E8d', 'Driver D', 'Driver', '28');
  e = await entryOf('E8d'); row = await rowOf('r-8d');
  ok('Driver D, on the list by name only, picked on Job 100: the 28 the tab sent, not $0',
    r.statusCode === 200 && e.rate === '28' && num(row.rate) === 28 && row.employee === 'Driver D', [r.statusCode, e, row]);

  console.log('\nP9 a pick on a cost row coded Travel takes the travel rate, not the list\'s');
  await seedInvRow('r-9a', { project_id: 'job-pw', sub_code: 'Travel' });
  await seedInvRow('r-9b', { project_id: 'job-pw', sub_code: 'Travel' });
  await seedList([entry('E9a', { project_id: 'job-pw', inv_row_id: 'r-9a' }), entry('E9b', { inv_number: 'INV-0002', project_id: 'job-pw', inv_row_id: 'r-9b' })]);
  r = await pick('E9a', 'Driver B', 'Driver', '40');
  e = await entryOf('E9a'); row = await rowOf('r-9a');
  ok('Driver B on Job PW, on a row coded Travel: 45 (the travel rate), not the prevailing 60, entry and cost row',
    r.statusCode === 200 && e.rate === '45' && num(row.rate) === 45 && row.employee === 'Driver B', [r.statusCode, e, row]);
  r = await pick('E9b', 'Driver C', 'Driver', '35');
  e = await entryOf('E9b'); row = await rowOf('r-9b');
  ok('  Driver C, whose list has no prevailing rate: 45 too, as the row is travel whatever the list says',
    r.statusCode === 200 && e.rate === '45' && num(row.rate) === 45 && row.employee === 'Driver C', [r.statusCode, e, row]);
  await q('UPDATE app_data SET value = $2::jsonb WHERE key = $1', [`${CO}:fct_lists`, JSON.stringify(lists)]);

  await H.finish('inventory pick rate');
})().catch(async err => { console.error(err); try { await H.pool.end(); } catch { /* closing */ } process.exit(1); });
