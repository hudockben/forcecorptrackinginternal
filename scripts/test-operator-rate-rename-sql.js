#!/usr/bin/env node
'use strict';
/**
 * Kiewit's operator rate (api/lib/operator-rate.js) follows a machine
 * renamed into or out of being a pickup, over a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-operator-rate-rename-sql.js
 *
 * In Kiewit Pinetree and Mansio an employee on a machine other than a pickup
 * is charged $75 an hour. Renaming a machine so that its name says Pickup
 * (the register sheet's Type changed from Service Truck to Pickup) turns its
 * entries into pickup entries, and the other way round. Checked here, through
 * the real handler (api/equipment-rename.js), in the rename's own transaction:
 *
 *   - a rename that makes a machine a pickup puts its entries at 75 back: to
 *     the rate kept when 75 was set (daily_operator_rate_backup), else to the
 *     employee's own rate from the division's list, by the job's prevailing
 *     wage; an employee not on the list stays at 75; travel, a haul, an
 *     entry with no labour hours and one at a rate other than 75 are left;
 *   - a rename that makes a pickup a machine sets its entries to 75, the rate
 *     kept first; a machine renamed to another machine is left;
 *   - Turf, and another company's machine of the same name, are left;
 *   - the rename's counts are of records renamed, not re-rated;
 *   - Undo turns each the other way again;
 *   - a tie of a generic name to a pickup on one job, and its undo, the same;
 *   - the deploy's step (neon-schema.sql) puts back a kept entry that is no
 *     longer an operator's, and leaves the rest;
 *   - the preview says what a rename does to the rate in Kiewit.
 *
 * Only this test's rows (companies TESTOPREN, TESTOPREN2) are written, and
 * they are taken off.
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { Client } = require('pg');

const url = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_eqren_test';
const dbName = (url.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
const CO = 'TESTOPREN';
const CO2 = 'TESTOPREN2';
let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : ''}`); }
}
const db = new Client({ connectionString: url });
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
  divisionRoles: { turf: 'admin', kiewit: 'admin', mansio: 'admin' } };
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
const seed = (co, key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 day')
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [`${co}:${key}`, JSON.stringify(value)]);

async function cleanup() {
  for (const co of [CO, CO2]) {
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [co + ':%']);
    await q(`DELETE FROM daily_operator_rate_backup WHERE company_code = $1`, [co]);
    for (const t of ['equipment_rename_backup', 'equipment_aliases', 'equipment_job_aliases', 'equipment_tie_picks', 'equipment_units',
                     'equipment_list', 'daily_tracking', 'trucking_entries', 'timesheet_entries']) {
      try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [co]); } catch { /* table absent here */ }
    }
    await q(`DELETE FROM equipment_rename_batches WHERE company_code = $1`, [co]);
    await q(`DELETE FROM companies WHERE code = $1`, [co]);
  }
}

const NEW = {
  chevy: 'Chevrolet 3500 Pickup - 2913',       // was "Service Truck": a pickup now
  ford: 'Ford F-250 Service Truck - 0007',      // was "Pickup 7": a machine now
  cat: 'Cat 315 Excavator - 1234',              // was "Excavator 1": a machine still
  tie: 'Chevrolet 3500 Pickup - 1764',          // a register pickup a generic name is tied to
};
const SHEET = [
  { sheetRow: 2, make: 'Chevrolet', model: '3500', type: 'Pickup', vin: '1GC4KYC89FF112913',
    current: { kiewit: 'Service Truck', mansio: 'Service Truck', turf: 'Service Truck' } },
  { sheetRow: 3, make: 'Ford', model: 'F-250', type: 'Service Truck', vin: '1FTF250SERVIC0007', current: { kiewit: 'Pickup 7' } },
  { sheetRow: 4, make: 'Cat', model: '315', type: 'Excavator', vin: '1CAT315EXC0001234', current: { kiewit: 'Excavator 1' } },
];

const row = (co, division, job, rowId, employee, equipment, labor, rate, extra) => {
  const e = extra || {};
  return q(`INSERT INTO daily_tracking (company_code, division, project_id, row_id, date, employee, equipment, labor_hours, rate,
              sub_code, cost_code, field_type, equip_hours, equip_unit_cost, updated_at)
            VALUES ($1, $2, $3, $4, '2027-01-12', $5, $6, $7, $8, $9, $10, $11, 2, 30, NOW() - interval '1 day')`,
  [co, division, job, rowId, employee, equipment, labor, rate, e.sub_code || null, e.cost_code || null, e.field_type || null]);
};
const kept = (co, division, rowId, oldRate) => q(`INSERT INTO daily_operator_rate_backup (row_id, company_code, division, old_rate) VALUES ($1, $2, $3, $4)`,
  [rowId, co, division, oldRate]);
const rates = async co => Object.fromEntries((await q(`SELECT row_id, rate::float8 AS rate, equipment FROM daily_tracking WHERE company_code = $1`, [co]))
  .map(r => [r.row_id, r]));
const backups = async co => Object.fromEntries((await q(`SELECT row_id, old_rate::float8 AS old_rate FROM daily_operator_rate_backup WHERE company_code = $1`, [co]))
  .map(r => [r.row_id, r.old_rate]));
const lastBatch = async () => (await q(`SELECT MAX(id)::text AS id FROM equipment_rename_batches WHERE company_code = $1`, [CO]))[0].id;

(async () => {
  await db.connect();
  await cleanup();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Operator rate rename test', '{turf,kiewit,mansio}')`, [CO]);
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Another company', '{kiewit}')`, [CO2]);

  // Lists: Ann $60 standard / $80 prevailing, Bob $50, "Walkin" a name alone.
  await seed(CO, 'fct_kiewit_lists', {
    employees: [{ name: 'Ann', non_prevailing_rate: 60, prevailing_rate: '80.00' }, { name: 'Bob', non_prevailing_rate: '50', prevailing_rate: 70 }, 'Walkin'],
    equipment: ['Service Truck', 'Pickup 7', 'Excavator 1', 'Crew Truck'],
  });
  await seed(CO, 'fct_mansio_lists', { employees: [{ name: 'Ann', non_prevailing_rate: 66, prevailing_rate: 88 }], equipment: ['Service Truck'] });
  await seed(CO, 'fct_lists', { employees: [{ name: 'Ann', non_prevailing_rate: 40 }], equipment: ['Service Truck'] });
  await seed(CO, 'fct_kiewit_project_kj1', { id: 'kj1', name: 'KJ1', prevailing_wage: false });
  await seed(CO, 'fct_kiewit_project_kj2', { id: 'kj2', name: 'KJ2', prevailing_wage: true });
  await seed(CO, 'fct_kiewit_project_kj3', { id: 'kj3', name: 'KJ3' });
  await seed(CO, 'fct_kiewit_projects_index', { _ts: 1, projects: ['kj1', 'kj2', 'kj3'] });
  await seed(CO, 'fct_mansio_project_mj1', { id: 'mj1', name: 'MJ1' });
  await seed(CO, 'fct_mansio_projects_index', { _ts: 1, projects: ['mj1'] });
  await seed(CO, 'fct_project_tj1', { id: 'tj1', name: 'TJ1' });
  await seed(CO, 'fct_projects_index', { _ts: 1, projects: ['tj1'] });
  await seed(CO2, 'fct_kiewit_lists', { employees: [{ name: 'Ann', non_prevailing_rate: 60 }], equipment: ['Service Truck'] });

  // The Service Truck's entries (a pickup after the rename).
  await row(CO, 'kiewit', 'kj1', 'k-kept', 'Ann', 'Service Truck', 8, 75);   // set to 75 by the backfill, 60 kept
  await kept(CO, 'kiewit', 'k-kept', 60);
  await row(CO, 'kiewit', 'kj2', 'k-prev', 'Ann', 'service  truck', 8, 75);  // saved at 75 from the start, a prevailing job
  await row(CO, 'kiewit', 'kj1', 'k-bob', 'Bob', 'Service Truck', 4, 75);
  await row(CO, 'kiewit', 'kj1', 'k-walk', 'Walkin', 'Service Truck', 4, 75);
  await row(CO, 'kiewit', 'kj1', 'k-stranger', 'Stranger', 'Service Truck', 4, 75);
  await row(CO, 'kiewit', 'kj1', 'k-travel', 'Ann', 'Service Truck', 0.5, 45, { sub_code: 'Travel' });
  await row(CO, 'kiewit', 'kj1', 'k-typed', 'Ann', 'Service Truck', 3, 70);
  await row(CO, 'kiewit', 'kj1', 'k-nolabor', '', 'Service Truck', 0, 0);
  await row(CO, 'kiewit', 'kj1', 'k-haul', 'Ann', 'Service Truck', 3, 0, { field_type: 'Haul — Stone' });
  await row(CO, 'kiewit', 'kj1', 'ts901-a', 'Ann', 'Service Truck', 8, 75);  // a payroll row
  // Pickup 7's entry (a machine after the rename), the Excavator's (a machine still).
  await row(CO, 'kiewit', 'kj1', 'k-pick7', 'Ann', 'Pickup 7', 6, 60);
  await row(CO, 'kiewit', 'kj1', 'k-exc', 'Ann', 'Excavator 1', 8, 75);
  await kept(CO, 'kiewit', 'k-exc', 62);
  // Mansio, Turf, another company.
  await row(CO, 'mansio', 'mj1', 'm-st', 'Ann', 'Service Truck', 8, 75);
  await row(CO, 'turf', 'tj1', 't-st', 'Ann', 'Service Truck', 8, 75);
  await row(CO2, 'kiewit', 'kj1', 'o-st', 'Ann', 'Service Truck', 8, 75);
  // A generic name, tied later on one job to a register pickup.
  await row(CO, 'kiewit', 'kj3', 'k-crew', 'Ann', 'Crew Truck', 8, 75);
  await row(CO, 'kiewit', 'kj1', 'k-crew-other', 'Ann', 'Crew Truck', 8, 75);

  console.log('\nThe preview says what the rename does to the rate in Kiewit');
  let r = await call('POST', { action: 'preview', rows: SHEET, divisions: ['kiewit', 'mansio', 'turf'] });
  const warns = ((r.body && r.body.warnings) || []);
  const warn = JSON.stringify(warns);
  const said = (d, re) => warns.some(w => (w.divisions || []).includes(d) && re.test(w.message || ''));
  assert('preview answers', r.code === 200 && r.body.ok !== false, r.body);
  assert('Service Truck → pickup: its Pinetree entries go back from the $75 operator rate',
    said('kiewit', /Chevrolet 3500 Pickup - 2913.*Pinetree entries at the \$75 operator rate would go back to each employee's own rate/), warn);
  assert('…and its Mansio entries', said('mansio', /Mansio entries at the \$75 operator rate would go back/), warn);
  assert('Pickup 7 → machine: its Pinetree entries would go to the $75 operator rate',
    said('kiewit', /Pickup 7.*Pinetree entries with an employee would go to the \$75 operator rate/), warn);
  assert('Turf\'s warning says nothing of the operator rate', !warns.some(w => (w.divisions || []).includes('turf') && /operator rate/.test(w.message || '')), warn);

  console.log('\nThe rename: Service Truck becomes a pickup, Pickup 7 a machine');
  r = await call('POST', { action: 'apply', rows: SHEET, divisions: ['kiewit', 'mansio', 'turf'], expectLastBatchId: null });
  assert('the rename is applied', r.code === 200 && r.body.ok && r.body.batchId, r.body);
  const renameBatch = r.body.batchId;
  assert('its counts are of records renamed: nothing re-rated is counted', !Object.keys(r.body.counts || {}).some(k => /operator/.test(k)), r.body.counts);
  let R = await rates(CO), B = await backups(CO);
  assert('the entries are renamed', R['k-kept'].equipment === NEW.chevy && R['k-prev'].equipment === NEW.chevy && R['k-pick7'].equipment === NEW.ford
    && R['m-st'].equipment === NEW.chevy && R['t-st'].equipment === NEW.chevy, R);
  assert('set to 75 by the backfill: back to the rate kept (60), and the kept rate goes', R['k-kept'].rate === 60 && !('k-kept' in B), { r: R['k-kept'], B });
  assert('saved at 75 on a prevailing job: Ann\'s prevailing rate from the list (80)', R['k-prev'].rate === 80, R['k-prev']);
  assert('Bob on a standard job: his standard rate (50)', R['k-bob'].rate === 50, R['k-bob']);
  assert('a name alone on the list: 0, as the page fills it', R['k-walk'].rate === 0, R['k-walk']);
  assert('an employee not on the list stays at 75: nothing to price him from', R['k-stranger'].rate === 75, R['k-stranger']);
  assert('travel keeps 45, a haul 0, no labour hours 0', R['k-travel'].rate === 45 && R['k-haul'].rate === 0 && R['k-nolabor'].rate === 0, R);
  assert('an entry at a rate other than 75 is left (70)', R['k-typed'].rate === 70, R['k-typed']);
  assert('a payroll row is put back the same way (60)', R['ts901-a'].rate === 60, R['ts901-a']);
  assert('Pickup 7, a machine now: its entry at 75, its 60 kept', R['k-pick7'].rate === 75 && B['k-pick7'] === 60, { r: R['k-pick7'], B });
  assert('the Excavator, a machine still: 75, its kept rate untouched', R['k-exc'].rate === 75 && B['k-exc'] === 62, { r: R['k-exc'], B });
  assert('Mansio: Ann\'s Mansio rate (66)', R['m-st'].rate === 66, R['m-st']);
  assert('Turf has no operator rate: left at 75', R['t-st'].rate === 75, R['t-st']);
  const other = await rates(CO2);
  assert('another company\'s Service Truck is not renamed or re-rated', other['o-st'].equipment === 'Service Truck' && other['o-st'].rate === 75, other);

  console.log('\nUndo: each the other way again');
  r = await call('POST', { action: 'undo', batchId: renameBatch });
  assert('the rename is undone', r.code === 200 && r.body.ok, r.body);
  R = await rates(CO); B = await backups(CO);
  assert('the entries have their old names', R['k-kept'].equipment === 'Service Truck' && R['k-pick7'].equipment === 'Pickup 7', R);
  assert('Service Truck a machine again: its entries at 75, each rate kept (60, 80, 50, 0)',
    R['k-kept'].rate === 75 && R['k-prev'].rate === 75 && R['k-bob'].rate === 75 && R['k-walk'].rate === 75
    && B['k-kept'] === 60 && B['k-prev'] === 80 && B['k-bob'] === 50 && B['k-walk'] === 0, { R, B });
  assert('…the one typed at 70 too, its 70 kept (an operator\'s entry is 75)', R['k-typed'].rate === 75 && B['k-typed'] === 70, { r: R['k-typed'], B });
  assert('the stranger stays at 75, nothing kept', R['k-stranger'].rate === 75 && !('k-stranger' in B), B);
  assert('travel, haul, no labour hours still left', R['k-travel'].rate === 45 && R['k-haul'].rate === 0 && R['k-nolabor'].rate === 0, R);
  assert('Pickup 7 a pickup again: back to its kept 60, the kept rate gone', R['k-pick7'].rate === 60 && !('k-pick7' in B), { r: R['k-pick7'], B });
  assert('Mansio at 75 again (66 kept), Turf left', R['m-st'].rate === 75 && B['m-st'] === 66 && R['t-st'].rate === 75, { R, B });

  console.log('\nA tie: "Crew Truck" on one job tied to a register pickup, then undone');
  await q(`INSERT INTO equipment_units (company_code, unit_key, name, type, home_division) VALUES ($1, 'V1764', $2, 'Pickup', 'Kiewit')
           ON CONFLICT DO NOTHING`, [CO, NEW.tie]);
  r = await call('POST', { action: 'ties' });
  assert('Crew Truck can be tied', r.code === 200 && JSON.stringify(r.body).includes('Crew Truck'), r.body);
  r = await call('POST', { action: 'pick', division: 'kiewit', name: 'Crew Truck', job: 'kj3', to: NEW.tie });
  assert('the pick is saved', r.code === 200 && r.body.ok !== false, r.body);
  const picks = await q(`SELECT division, old_norm AS k, job_id AS job, to_name AS "to" FROM equipment_tie_picks WHERE company_code = $1`, [CO]);
  r = await call('POST', { action: 'applyTies', picks, expectLastBatchId: await lastBatch() });
  assert('the tie is applied', r.code === 200 && r.body.ok && r.body.batchId, r.body);
  const tieBatch = r.body.batchId;
  R = await rates(CO); B = await backups(CO);
  assert('the tied job\'s entry is the pickup now, at Ann\'s own 60', R['k-crew'].equipment === NEW.tie && R['k-crew'].rate === 60, R['k-crew']);
  assert('the other job\'s Crew Truck is left, at 75', R['k-crew-other'].equipment === 'Crew Truck' && R['k-crew-other'].rate === 75, R['k-crew-other']);
  r = await call('POST', { action: 'undo', batchId: tieBatch });
  assert('the tie is undone', r.code === 200 && r.body.ok, r.body);
  R = await rates(CO); B = await backups(CO);
  assert('Crew Truck again: 75, its 60 kept', R['k-crew'].equipment === 'Crew Truck' && R['k-crew'].rate === 75 && B['k-crew'] === 60, { r: R['k-crew'], B });

  console.log('\nThe deploy\'s step (neon-schema.sql): a kept entry no longer an operator\'s goes back');
  const schema = fs.readFileSync(path.resolve(__dirname, '../neon-schema.sql'), 'utf8')
    .split('\n').filter(l => !l.trim().startsWith('--')).join('\n').split(';').map(s => s.trim());
  const back = schema.find(s => s.startsWith('WITH back AS') && /daily_operator_rate_backup/.test(s));
  assert('neon-schema.sql has the step', !!back);
  // k-kept loses its machine (75, 60 kept); k-bob stays an operator's (75, 50 kept);
  // k-stranger is no operator's but has nothing kept; o-st (another company) is kept
  // for a row that is no longer an operator's.
  await q(`UPDATE daily_tracking SET equipment = NULL WHERE company_code = $1 AND row_id IN ('k-kept', 'k-stranger')`, [CO]);
  await q(`UPDATE daily_tracking SET equipment = 'Ford F-150 Pickup - 0001' WHERE company_code = $1 AND row_id = 'o-st'`, [CO2]);
  await kept(CO2, 'kiewit', 'o-st', 58);
  await q(back);
  R = await rates(CO); B = await backups(CO);
  const O = await rates(CO2), OB = await backups(CO2);
  assert('an entry no longer an operator\'s goes back to its kept 60, the kept rate gone', R['k-kept'].rate === 60 && !('k-kept' in B), { r: R['k-kept'], B });
  assert('an operator\'s entry is left at 75, its rate still kept', R['k-bob'].rate === 75 && B['k-bob'] === 50, { r: R['k-bob'], B });
  assert('one with nothing kept is left at 75', R['k-stranger'].rate === 75, R['k-stranger']);
  assert('every company\'s: the other company\'s pickup entry back to its 58', O['o-st'].rate === 58 && !('o-st' in OB), { O, OB });
  await q(back);
  const R2 = await rates(CO);
  assert('run again, it changes nothing', JSON.stringify(R2) === JSON.stringify(R), { R, R2 });

  await cleanup();
  await db.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async e => {
  console.error(e);
  try { await cleanup(); await db.end(); } catch (_) { /* closed */ }
  process.exit(1);
});
