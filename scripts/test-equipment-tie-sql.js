#!/usr/bin/env node
'use strict';
/**
 * Tying past hours under a generic name to machines, job by job, over a real
 * Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-equipment-tie-sql.js
 *
 * Before the register, several machines were entered under one generic name
 * ("Pickup", "Lowboy", "Tri Axle Dump"). The admin calls the foremen and
 * picks, for each job a name was logged on, the machine it was
 * (api/equipment-rename.js, actions ties / pick / applyTies). Checked here:
 *
 *   - what can be tied: each name that is not a register machine, job by job,
 *     with its dates, days, hours, hauls, who logged it and the job's name;
 *   - picks saved one by one, cleared, refused for a division the admin
 *     cannot open or a job division that is not one;
 *   - applying moves each picked job's daily rows, Trucking-tab hauls (tab
 *     and table) and timesheets (machines, truck, split rows by the job each
 *     posts to) onto the machine, keeps their rates, leaves other jobs and
 *     other names alone, and skips a pick of a machine not in the register;
 *   - a tab still open saves the machine on a tied job, and the generic name
 *     on any other; a later rename of the machine follows;
 *   - applying is refused over a newer batch; a job tied already is skipped;
 *   - undo, newest first, puts back what the tie moved, keeps edits made
 *     since and entries made since, and gives the picks back.
 *
 * Only this test's rows (company TESTEQTIE) are written, and they are taken off.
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
const CO = 'TESTEQTIE';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : ''}`); }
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
  allowedDivisions: ['turf', 'paving', 'kiewit', 'quarry'] };
const AUTH = path.resolve(__dirname, '../api/lib/auth.js');
const realAuth = require(AUTH);
const authStub = Object.assign({}, realAuth, {
  requireAuth: async () => PAYLOAD,
  requireDivision: async req => ({ payload: PAYLOAD, division: (req.query && req.query.division) || 'turf' }),
  hasDivisionAccess: (p, d) => (PAYLOAD.allowedDivisions || []).includes(d),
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
const renameHandler = require(path.resolve(__dirname, '../api/equipment-rename.js'));
const dailyHandler = require(path.resolve(__dirname, '../api/daily-rows.js'));
const truckingHandler = require(path.resolve(__dirname, '../api/trucking.js'));
const R = require(path.resolve(__dirname, '../api/lib/equipment-rename.js'));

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
const call = (method, body) => run(renameHandler, method, {}, body);
const sqlTag = neonShim();

const q = (text, params) => db.query(text, params || []).then(r => r.rows);
const val = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:${key}`]); return r.length ? r[0].value : undefined; };
const seed = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 day')
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [`${CO}:${key}`, JSON.stringify(value)]);

async function cleanup() {
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${CO}:%`]);
  for (const t of ['equipment_rename_backup', 'equipment_aliases', 'equipment_job_aliases', 'equipment_tie_picks', 'equipment_units',
                   'daily_tracking', 'trucking_entries', 'timesheet_entries', 'users']) {
    try { await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]); } catch { /* table absent here */ }
  }
  await q(`DELETE FROM equipment_rename_batches WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}

const M = {
  ford: 'Ford F-250 Pickup - 1111', chevy: 'Chevy 2500 Pickup - 2222', mack: 'Mack Granite Tri-Axle - 4321',
  cat: 'Cat 315 Excavator - 1234', kenworth: 'Kenworth T880 Lowboy - 5555',
};
let userId = null;
const daily = (division, job, equipment, date, hours, employee, rowId) => q(`
  INSERT INTO daily_tracking (company_code, division, project_id, row_id, date, employee, equipment, equip_hours, equip_unit_cost, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 25, NOW() - interval '1 day') RETURNING id`, [CO, division, job, rowId, date, employee, equipment, hours]);
const entry = (division, job, used, truck, split) => q(`
  INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date, division, job_id, job_label, equipment_used, truck_unit, proposed_split)
  VALUES ($1, $2, 'tester', 'daily', '2026-10-01', $3, $4, 'Job', $5::jsonb, $6, $7::jsonb) RETURNING id`,
  [CO, userId, division, job, used ? JSON.stringify(used) : null, truck, split ? JSON.stringify(split) : null]).then(r => r[0].id);
const getEntry = id => q(`SELECT equipment_used, truck_unit, proposed_split FROM timesheet_entries WHERE id = $1`, [id]).then(r => r[0]);
const rowsBy = () => q(`SELECT row_id, division, project_id, equipment, equip_unit_cost::float8 AS uc FROM daily_tracking WHERE company_code = $1 ORDER BY row_id`, [CO])
  .then(rs => Object.fromEntries(rs.map(r => [r.row_id, r])));
const hauls = () => q(`SELECT id, truck_type FROM trucking_entries WHERE company_code = $1 ORDER BY id`, [CO]).then(rs => Object.fromEntries(rs.map(r => [r.id, r.truck_type])));
const tab = async () => Object.fromEntries(((await val('fct_trucking:turf')) || []).map(e => [e.id, e.truck_type]));
// What a page shows and sends back with Apply: every pick saved.
const shown = () => q(`SELECT division, old_norm AS k, job_id AS job, to_name AS "to" FROM equipment_tie_picks WHERE company_code = $1`, [CO]);
const applyTies = async extra => call('POST', { action: 'applyTies', picks: await shown(), ...extra });
const nameOf = (res, d, n) => (res.body.names[d] || []).find(g => g.name.toLowerCase().trim() === n.toLowerCase());
const jobOf = (g, j) => g && g.jobs.find(x => x.job === j);

const TRUCKING = [
  { id: 't1', tr_number: '1', driver: 'Jim', truck_type: 'Tri Axle Dump', project_id: '101', date: '2026-10-01', loads: '4', hours: '6' },
  { id: 't2', tr_number: '2', driver: 'Jim', truck_type: 'Tri Axle Dump', project_id: '102', date: '2026-10-03', loads: '2', hours: '3' },
  { id: 't3', tr_number: '3', driver: 'Sam', truck_type: 'Lowboy', project_id: '101', date: '2026-10-02', loads: '1', hours: '2' },
];

(async () => {
  await db.connect();
  await cleanup();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Tie test', '{turf,paving,kiewit,quarry}')`, [CO]);
  userId = (await q(`INSERT INTO users (username, company_code, password_hash, role) VALUES ('tie_tester_${Date.now()}', $1, 'x', 'admin') RETURNING id`, [CO]))[0].id;
  for (const [k, n, type, home] of [['V1111', M.ford, 'Pickup', 'Turf'], ['V2222', M.chevy, 'Pickup', 'Paving'], ['V4321', M.mack, 'Tri-Axle', 'Trucking'],
    ['V1234', M.cat, 'Excavator', 'Turf'], ['V5555', M.kenworth, 'Lowboy', 'Turf']]) {
    await q(`INSERT INTO equipment_units (company_code, unit_key, name, type, home_division) VALUES ($1, $2, $3, $4, $5)`, [CO, k, n, type, home]);
  }
  await seed('fct_project_101', { id: '101', 'project-name': 'Smith Park', 'job-number': '2601' });
  await seed('fct_project_102', { id: '102', name: 'Oak Street' });
  await seed('fct_paving_project_201', { id: '201', 'project-name': 'Route 9 Mill', 'job-number': 'P-77' });
  await seed('fct_projects_index', { _ts: 1, projects: ['101', '102'] });
  await seed('fct_paving_projects_index', { _ts: 1, projects: ['201'] });
  await daily('turf', '101', 'Pickup', '2026-10-01', 8, 'Bob', 'r1');
  await daily('turf', '101', 'pickup ', '2026-10-02', 6, 'Al', 'r2');
  await daily('turf', '102', 'Pickup', '2026-10-05', 4, 'Bob', 'r3');
  await daily('turf', '101', 'Lowboy', '2026-10-02', 3, 'Sam', 'r4');
  await daily('turf', '101', M.cat, '2026-10-02', 5, 'Bob', 'r5');
  await daily('paving', '201', 'Pickup', '2026-10-07', 5, 'Ed', 'r6');
  await seed('fct_trucking:turf', [...TRUCKING, { truck_type: 'Tri Axle Dump', project_id: '101', loads: '1' }]);
  for (const t of TRUCKING) {
    await q(`INSERT INTO trucking_entries (id, company_code, division, tr_number, driver, truck_type, project_id, date, loads, hours)
             VALUES ($1, $2, 'turf', $3, $4, $5, $6, $7, $8, $9)`, [t.id, CO, t.tr_number, t.driver, t.truck_type, t.project_id, t.date, t.loads, t.hours]);
  }
  const e1 = await entry('turf', '101', [{ name: 'Pickup', hours: 8 }, { name: 'Laser', hours: 1 }], 'Tri Axle Dump', [
    { equipment: 'Pickup', hours: 5 }, { equipment: 'Pickup', hours: 2, dest: { division: 'turf', job_id: '102', job_label: 'Oak Street' } },
    { equipment: 'Pickup', hours: 1, dest: { division: 'paving', job_id: '201', job_label: 'Route 9 Mill' } }]);
  const e2 = await entry('turf', '102', [{ name: 'Pickup', hours: 4 }], null, null);
  const e3 = await entry('paving', '201', [{ name: 'Pickup', hours: 5 }], null, null);
  const e4 = await entry('turf', '101', [{ name: M.ford, hours: 2 }, { name: 'PICKUP', hours: 3 }], null, null);
  const e5 = await entry('turf', '101', [{ name: 'Pickup', hours: 4 }], null, [{ equipment: 'Pickup', hours: 4, cost_code: '01' }]);

  console.log('\nWhat can be tied');
  let r = await call('POST', { action: 'ties' });
  assert('answers 200 with the job divisions and the register to pick from', r.code === 200 && r.body.divisions.map(d => d.key).join() === 'turf,paving,kiewit'
    && r.body.machines.length === 5 && r.body.machines.some(m => m.name === M.ford && m.type === 'Pickup'), r.body);
  const firstLast = r.body.lastBatchId;
  let pk = nameOf(r, 'turf', 'Pickup');
  assert('Turf: Pickup, Lowboy, Tri Axle Dump; never a register machine', (r.body.names.turf || []).map(g => g.name.trim()).sort().join('|') === 'Lowboy|Pickup|Tri Axle Dump', r.body.names.turf);
  let j101 = jobOf(pk, '101');
  assert('Pickup on Smith Park: both spellings, 14 hrs, 2 rows over 2 days, Bob and Al, its name and number', j101 && j101.hours === 14 && j101.rows === 2 && j101.days === 2
    && j101.first === '2026-10-01' && j101.last === '2026-10-02' && j101.people.sort().join() === 'Al,Bob' && j101.label === 'Smith Park · 2601', j101);
  assert('... and on Oak Street 4 hrs; the name\'s total 18', jobOf(pk, '102').hours === 4 && jobOf(pk, '102').label === 'Oak Street' && pk.hours === 18, pk);
  const tri = nameOf(r, 'turf', 'Tri Axle Dump');
  assert('Tri Axle Dump: its hauls by job (loads, hours, drivers)', jobOf(tri, '101').hauls === 1 && jobOf(tri, '101').loads === 4 && jobOf(tri, '101').truckHours === 6
    && jobOf(tri, '101').people.join() === 'Jim' && jobOf(tri, '102').hauls === 1, tri);
  const lb = nameOf(r, 'turf', 'Lowboy');
  assert('Lowboy: its daily hours and its haul on the same job together', jobOf(lb, '101').hours === 3 && jobOf(lb, '101').hauls === 1, lb);
  assert('Paving: Pickup on Route 9 Mill', jobOf(nameOf(r, 'paving', 'Pickup'), '201').hours === 5 && jobOf(nameOf(r, 'paving', 'Pickup'), '201').label === 'Route 9 Mill · P-77', r.body.names.paving);

  console.log('\nPicks');
  const pick = (division, name, job, to) => call('POST', { action: 'pick', division, name, job, to });
  r = await pick('turf', 'Pickup', '101', 'ford f-250 pickup - 1111');
  assert('a pick saved', r.code === 200 && r.body.ok, r.body);
  await pick('turf', 'Tri Axle Dump', '101', M.mack);
  await pick('turf', 'Lowboy', '101', 'Some Rental Lowboy');
  await pick('turf', 'Pickup', '102', M.chevy);
  r = await pick('turf', 'Pickup', '102', '');
  assert('a pick cleared', r.code === 200 && (await q(`SELECT 1 FROM equipment_tie_picks WHERE company_code=$1 AND job_id='102'`, [CO])).length === 0, r.body);
  await pick('paving', 'Pickup', '201', M.chevy);
  r = await pick('quarry', 'Loader', '1', M.cat);
  assert('the quarry has no jobs: refused', r.code === 400, r);
  PAYLOAD.allowedDivisions = ['turf', 'kiewit'];
  r = await pick('paving', 'Pickup', '201', M.ford);
  assert('a division the admin cannot open: refused', r.code === 403, r);
  r = await call('POST', { action: 'ties' });
  assert('... and not shown', !r.body.names.paving && r.body.divisions.map(d => d.key).join() === 'turf,kiewit', r.body.divisions);
  r = await applyTies({ divisions: ['paving'], expectLastBatchId: firstLast });
  assert('... nor applied', r.code === 403, r);
  PAYLOAD.allowedDivisions = ['turf', 'paving', 'kiewit', 'quarry'];
  r = await call('POST', { action: 'ties' });
  assert('picks show on their jobs', jobOf(nameOf(r, 'turf', 'Pickup'), '101').pick === 'ford f-250 pickup - 1111'
    && jobOf(nameOf(r, 'paving', 'Pickup'), '201').pick === M.chevy && jobOf(nameOf(r, 'turf', 'Pickup'), '102').pick === null, r.body.names);

  console.log('\nApply');
  r = await call('POST', { action: 'applyTies' });
  assert('refused without the read it was made from', r.code === 400, r);
  r = await applyTies({ expectLastBatchId: '999999' });
  assert('refused over a newer batch', r.code === 409 && r.body.stale, r);
  const before = await rowsBy();
  r = await call('POST', { action: 'applyTies', expectLastBatchId: firstLast, picks: (await shown()).filter(p => p.job !== '201') });
  assert('refused when the page does not show every pick saved (another admin\'s)', r.code === 409 && r.body.stale && /picks changed/.test(r.body.error), r.body);
  r = await call('POST', { action: 'applyTies', expectLastBatchId: firstLast, picks: (await shown()).map(p => (p.job === '201' ? { ...p, to: M.ford } : p)) });
  assert('... or shows one picked otherwise', r.code === 409 && r.body.stale, r.body);
  r = await applyTies({ expectLastBatchId: firstLast });
  assert('applied: 3 ties, the Lowboy pick skipped (not in the register)', r.code === 200 && r.body.applied && r.body.tied === 3
    && r.body.skipped.length === 1 && r.body.skipped[0].name === 'Lowboy' && /not in the register/.test(r.body.skipped[0].why), r.body);
  const tie1 = r.body.batchId;
  assert('counts by place', r.body.counts['turf.tie.daily_rows'] === 2 && r.body.counts['paving.tie.daily_rows'] === 1
    && r.body.counts['turf.tie.trucking_table'] === 1 && r.body.counts['turf.tie.trucking_tab'] === 1, r.body.counts);
  let rows = await rowsBy();
  assert('Smith Park\'s Pickup rows are the Ford now, at their own rate', rows.r1.equipment === M.ford && rows.r2.equipment === M.ford && rows.r1.uc === 25, rows);
  assert('Oak Street\'s Pickup, the Lowboy and the excavator untouched', rows.r3.equipment === 'Pickup' && rows.r4.equipment === 'Lowboy' && rows.r5.equipment === M.cat, rows);
  assert('Paving\'s Pickup on Route 9 is the Chevy', rows.r6.equipment === M.chevy, rows);
  let h = await hauls(), tb = await tab();
  assert('the Trucking table: Smith Park\'s tri-axle is the Mack; the rest untouched', h.t1 === M.mack && h.t2 === 'Tri Axle Dump' && h.t3 === 'Lowboy', h);
  assert('the Trucking tab the same, its other fields kept', tb.t1 === M.mack && tb.t2 === 'Tri Axle Dump' && tb.t3 === 'Lowboy'
    && (await val('fct_trucking:turf'))[0].loads === '4' && (await val('fct_trucking:turf')).length === 4, await val('fct_trucking:turf'));
  assert('a tab entry with no id is left alone (an undo could not find it)', (await val('fct_trucking:turf'))[3].truck_type === 'Tri Axle Dump', await val('fct_trucking:turf'));
  let t1 = await getEntry(e1);
  assert('a timesheet on Smith Park: its Pickup is the Ford, hours kept, Laser left; its truck the Mack', JSON.stringify(t1.equipment_used) === JSON.stringify([{ name: M.ford, hours: 8 }, { name: 'Laser', hours: 1 }])
    && t1.truck_unit === M.mack, t1);
  assert('... its split rows by the job each posts to: Smith Park the Ford, Oak Street left, Route 9 the Chevy', t1.proposed_split[0].equipment === M.ford
    && t1.proposed_split[1].equipment === 'Pickup' && t1.proposed_split[2].equipment === M.chevy && t1.proposed_split[2].dest.job_id === '201', t1.proposed_split);
  assert('a timesheet on Oak Street left; Paving\'s on Route 9 the Chevy', (await getEntry(e2)).equipment_used[0].name === 'Pickup' && (await getEntry(e3)).equipment_used[0].name === M.chevy);
  assert('a timesheet holding the Ford and "PICKUP": both the Ford', JSON.stringify((await getEntry(e4)).equipment_used.map(x => x.name)) === JSON.stringify([M.ford, M.ford]));
  const ja = await q(`SELECT division, job_id, old_norm, new_name FROM equipment_job_aliases WHERE company_code=$1 ORDER BY division, job_id, old_norm`, [CO]);
  assert('the job aliases left behind', ja.map(a => `${a.division}/${a.job_id}/${a.old_norm}=${a.new_name}`).join('|')
    === `paving/201/pickup=${M.chevy}|turf/101/pickup=${M.ford}|turf/101/tri axle dump=${M.mack}`, ja);
  const picksLeft = await q(`SELECT old_norm, job_id FROM equipment_tie_picks WHERE company_code=$1`, [CO]);
  assert('the applied picks are cleared; the skipped one stays', picksLeft.length === 1 && picksLeft[0].old_norm === 'lowboy', picksLeft);
  assert('open job pages are told to read again', (await val('fct_projects_index'))._ts > 1 && (await val('fct_paving_projects_index'))._ts > 1);
  r = await call('GET');
  const hist = r.body.history.find(b => b.id === tie1);
  assert('History: the tie, by division; it is the one Undo takes', hist && hist.kind === 'tie' && hist.ties.turf === 2 && hist.ties.paving === 1 && r.body.undoable === tie1, r.body);
  r = await call('POST', { action: 'ties' });
  pk = nameOf(r, 'turf', 'Pickup');
  assert('the read shows Smith Park tied to the Ford by this batch; Oak Street still 4 hrs to tie', jobOf(pk, '101').tied === M.ford && jobOf(pk, '101').tiedBatch === tie1
    && jobOf(pk, '101').hours === 0 && jobOf(pk, '102').hours === 4 && pk.hours === 4, pk);
  const afterTie = r.body.lastBatchId;
  assert('the read gives the newest batch to apply over', afterTie === tie1, afterTie);

  console.log('\nA tab still open');
  r = await run(dailyHandler, 'POST', { division: 'turf' }, { projectId: '101', rows: [
    { id: 'n1', date: '2026-10-09', field_type: 'equipment', equipment: 'Pickup', equip_hours: 2 }] });
  r = await run(dailyHandler, 'POST', { division: 'turf' }, { projectId: '102', rows: [
    { id: 'n2', date: '2026-10-09', field_type: 'equipment', equipment: 'Pickup', equip_hours: 2 }] });
  rows = await rowsBy();
  assert('a daily row posted as "Pickup" on Smith Park saves the Ford; on Oak Street, Pickup', rows.n1.equipment === M.ford && rows.n2.equipment === 'Pickup', rows);
  r = await run(dailyHandler, 'PUT', { division: 'turf', id: 'n2' }, { projectId: '101', row: { date: '2026-10-09', field_type: 'equipment', equipment: 'PICKUP', equip_hours: 2 } });
  rows = await rowsBy();
  assert('an upserted row by its job', r.code === 200 && rows.n2.equipment === M.ford, { r, n2: rows.n2 });
  r = await run(truckingHandler, 'PUT', { division: 'turf' }, { truckingEntries: [...TRUCKING,
    { id: 't9', tr_number: '9', driver: 'Jim', truck_type: 'tri axle dump', project_id: '101', date: '2026-10-09', loads: '1', hours: '1' }] });
  h = await hauls(); tb = await tab();
  assert('the Trucking tab saved from before the tie: Smith Park\'s tri-axles the Mack, Oak Street\'s left', r.code === 200 && tb.t1 === M.mack && tb.t9 === M.mack
    && tb.t2 === 'Tri Axle Dump' && h.t1 === M.mack && h.t9 === M.mack && h.t2 === 'Tri Axle Dump', { r: r.body, tb, h });
  const ent = { division: 'turf', job_id: '101', equipment_used: [{ name: 'Pickup', hours: 3 }], truck_unit: 'Tri Axle Dump' };
  await R.renameEntry(sqlTag, CO, ent);
  const ent2 = { division: 'turf', job_id: '102', equipment_used: [{ name: 'Pickup', hours: 3 }], truck_unit: 'Tri Axle Dump' };
  await R.renameEntry(sqlTag, CO, ent2);
  assert('a timesheet filed on Smith Park: the Ford and the Mack; on Oak Street as sent', ent.equipment_used[0].name === M.ford && ent.truck_unit === M.mack
    && ent2.equipment_used[0].name === 'Pickup' && ent2.truck_unit === 'Tri Axle Dump', { ent, ent2 });
  const split = await R.renameSplitRows(sqlTag, CO, [{ equipment: 'Pickup' }, { equipment: 'Pickup', dest: { division: 'turf', job_id: '102' } },
    { equipment: 'Pickup', dest: { division: 'paving', job_id: '201' } }], 'turf', '101');
  assert('split rows by the job each posts to', split.map(s => s.equipment).join('|') === `${M.ford}|Pickup|${M.chevy}`, split);
  await q(`INSERT INTO equipment_aliases (company_code, division, old_norm, old_name, new_name) VALUES ($1, 'turf', $2, $3, 'Ford F-250 Pickup - 1111 (renamed)')`,
    [CO, R.normName(M.ford), M.ford]);
  const chained = await R.renameRecords(sqlTag, CO, 'turf', [{ equipment: 'Pickup' }], 'equipment', '101');
  assert('a machine renamed after its tie: the generic name follows to the new name', chained[0].equipment === 'Ford F-250 Pickup - 1111 (renamed)', chained);
  await q(`DELETE FROM equipment_aliases WHERE company_code = $1`, [CO]);
  const none = await R.renameRecords(sqlTag, CO, 'turf', [{ equipment: 'Pickup' }], 'equipment');
  assert('records with no job named are left to the name aliases', none[0].equipment === 'Pickup', none);

  console.log('\nA job tied already');
  await pick('turf', 'Pickup', '101', M.chevy);
  r = await applyTies({ expectLastBatchId: afterTie });
  assert('skipped, with the way to change it', r.code === 400 && r.body.skipped.some(s => s.job === '101' && /already tied to Ford/.test(s.why)), r.body);
  await pick('turf', 'Pickup', '101', '');
  await pick('turf', M.cat, '101', M.ford);
  r = await applyTies({ expectLastBatchId: afterTie });
  assert('a register machine\'s own entries are never moved onto another', r.code === 400
    && r.body.skipped.some(s => s.name === M.cat && /is a machine in the register/.test(s.why)) && (await rowsBy()).r5.equipment === M.cat, r.body);
  await pick('turf', M.cat, '101', '');

  console.log('\nA second tie, and undo newest first');
  await pick('turf', 'Pickup', '102', M.kenworth);
  r = await applyTies({ divisions: ['turf'], expectLastBatchId: afterTie });
  assert('Oak Street tied too', r.code === 200 && r.body.tied === 1, r.body);
  const tie2 = r.body.batchId;
  rows = await rowsBy();
  assert('... its rows, and the Oak Street split row on the Smith Park timesheet', rows.r3.equipment === M.kenworth
    && (await getEntry(e1)).proposed_split[1].equipment === M.kenworth && (await getEntry(e2)).equipment_used[0].name === M.kenworth, rows.r3);
  r = await call('POST', { action: 'undo', batchId: tie1 });
  assert('the older tie cannot come off first', r.code === 409 && /newer/.test(r.body.error), r.body);
  r = await call('POST', { action: 'undo', batchId: tie2 });
  assert('the newer one comes off', r.code === 200 && r.body.undone === tie2, r.body);
  rows = await rowsBy();
  assert('... Oak Street back to Pickup, Smith Park still the Ford', rows.r3.equipment === 'Pickup' && rows.r1.equipment === M.ford
    && (await getEntry(e1)).proposed_split[1].equipment === 'Pickup' && (await getEntry(e2)).equipment_used[0].name === 'Pickup', rows);
  assert('... its pick back to change', (await q(`SELECT to_name FROM equipment_tie_picks WHERE company_code=$1 AND job_id='102'`, [CO]))[0].to_name === M.kenworth);
  await pick('turf', 'Pickup', '102', '');

  console.log('\nUndo the first tie');
  await q(`UPDATE daily_tracking SET equipment = 'Laser' WHERE company_code = $1 AND row_id = 'r2'`, [CO]);
  // A Ford line added at the front since, and the tied split row's hours changed.
  await q(`UPDATE timesheet_entries SET equipment_used = $2::jsonb, proposed_split = $3::jsonb WHERE id = $1`, [e5,
    JSON.stringify([{ name: M.ford, hours: 2 }, { name: M.ford, hours: 4 }]), JSON.stringify([{ equipment: M.ford, hours: 5, cost_code: '01' }])]);
  PAYLOAD.allowedDivisions = ['turf'];
  r = await call('POST', { action: 'undo', batchId: tie1 });
  assert('refused to an admin who cannot open Paving, which it reached', r.code === 403, r);
  PAYLOAD.allowedDivisions = ['turf', 'paving', 'kiewit', 'quarry'];
  r = await call('POST', { action: 'undo', batchId: tie1 });
  assert('undone', r.code === 200 && r.body.undone === tie1, r.body);
  rows = await rowsBy();
  assert('Smith Park\'s row back to "Pickup"; one edited since kept; one entered since stays the Ford', rows.r1.equipment === 'Pickup'
    && rows.r2.equipment === 'Laser' && rows.n1.equipment === M.ford, rows);
  assert('Paving\'s row back', rows.r6.equipment === 'Pickup', rows.r6);
  h = await hauls(); tb = await tab();
  assert('the Trucking table and tab back by entry; a haul entered since stays the Mack', h.t1 === 'Tri Axle Dump' && tb.t1 === 'Tri Axle Dump'
    && h.t9 === M.mack && tb.t9 === M.mack && tb.t2 === 'Tri Axle Dump', { h, tb });
  t1 = await getEntry(e1);
  assert('the Smith Park timesheet back: machine, truck, split rows', JSON.stringify(t1.equipment_used) === JSON.stringify([{ name: 'Pickup', hours: 8 }, { name: 'Laser', hours: 1 }])
    && t1.truck_unit === 'Tri Axle Dump' && t1.proposed_split.map(s => s.equipment).join('|') === 'Pickup|Pickup|Pickup', t1);
  assert('the one that held the Ford and "PICKUP": the Ford stays, PICKUP comes back as it was typed', JSON.stringify((await getEntry(e4)).equipment_used.map(x => x.name)) === JSON.stringify([M.ford, 'PICKUP']));
  assert('Paving\'s timesheet back', (await getEntry(e3)).equipment_used[0].name === 'Pickup');
  const t5 = await getEntry(e5);
  assert('a line added since keeps the Ford; the tied line goes back; a split row changed since keeps the Ford',
    JSON.stringify(t5.equipment_used) === JSON.stringify([{ name: M.ford, hours: 2 }, { name: 'Pickup', hours: 4 }]) && t5.proposed_split[0].equipment === M.ford, t5);
  assert('the job aliases gone', (await q(`SELECT 1 FROM equipment_job_aliases WHERE company_code=$1`, [CO])).length === 0);
  const back = await q(`SELECT division, job_id, to_name FROM equipment_tie_picks WHERE company_code=$1 ORDER BY division, job_id, old_norm`, [CO]);
  assert('the picks back to change (and the skipped one still there)', back.map(b => `${b.division}/${b.job_id}=${b.to_name}`).join('|')
    === `paving/201=${M.chevy}|turf/101=Some Rental Lowboy|turf/101=${M.ford}|turf/101=${M.mack}`, back);
  r = await call('POST', { action: 'undo', batchId: tie1 });
  assert('undoing it again is refused', r.code === 409, r.body);
  const fresh = await R.renameRecords(sqlTag, CO, 'turf', [{ equipment: 'Pickup' }], 'equipment', '101');
  assert('a tab saving "Pickup" on Smith Park now keeps Pickup', fresh[0].equipment === 'Pickup', fresh);
  r = await call('GET');
  assert('nothing left to undo', r.body.undoable === null, r.body.undoable);

  console.log('\nA name that differs only by a space Postgres keeps');
  await daily('turf', '103', 'Pickup', '2026-10-08', 2, 'Bob', 'r7');
  await daily('turf', '103', 'Pickup\u00a0', '2026-10-08', 1, 'Bob', 'r8');
  r = await call('POST', { action: 'ties' });
  const odd = (r.body.names.turf || []).filter(g => jobOf(g, '103') && g.k !== 'pickup');
  if (odd.length) {
    await call('POST', { action: 'pick', division: 'turf', name: odd[0].name, k: odd[0].k, job: '103', to: M.chevy });
    await pick('turf', 'Pickup', '103', M.ford);
    const p103 = await q(`SELECT old_norm, to_name FROM equipment_tie_picks WHERE company_code = $1 AND job_id = '103' ORDER BY to_name`, [CO]);
    assert('each group\'s pick is its own', p103.length === 2 && p103[0].to_name === M.chevy && p103[0].old_norm === odd[0].k && p103[1].old_norm === 'pickup', p103);
  } else {
    assert('(this Postgres folds that space: one group, nothing to tell apart)', true);
  }
  r = await call('POST', { action: 'pick', division: 'turf', name: 'Pickup', job: ' 101 ', to: M.ford });
  assert('a job id is kept exactly, not trimmed', r.code === 200 && r.body.pick.job === ' 101 ', r.body);
  await call('POST', { action: 'pick', division: 'turf', name: 'Pickup', job: ' 101 ', to: '' });

  console.log('\nTies follow a rename of their machine');
  r = await call('GET');
  r = await applyTies({ expectLastBatchId: r.body.lastBatchId });
  assert('the picks applied again', r.code === 200 && r.body.applied, r.body);
  if (odd.length) {
    const r103 = await rowsBy();
    assert('... each group to its own machine', r103.r7.equipment === M.ford && r103.r8.equipment === M.chevy, [r103.r7, r103.r8]);
  }
  await pick('turf', 'Pickup', '102', M.ford);
  const renamedFord = 'Ford F-250 Super Duty Pickup - 1111';
  const map = { turf: { [R.normName(M.ford)]: renamedFord } };
  const last = (await q(`SELECT MAX(id)::text AS id FROM equipment_rename_batches WHERE company_code = $1`, [CO]))[0].id;
  const st2 = R.buildApplyStatements(CO, map, { kind: 'rename', divisions: ['turf'], originals: { turf: { [R.normName(M.ford)]: M.ford } },
    expectLastBatchId: last, appliedBy: 'tester', held: R.heldForScheduler(R.emptyHolding(), {}), now: 7 });
  await sqlTag.transaction(st2.map(x => sqlTag(x.text, x.params)));
  const ja2 = await q(`SELECT job_id, new_name FROM equipment_job_aliases WHERE company_code = $1 AND division = 'turf' AND old_norm = 'pickup'`, [CO]);
  assert('the jobs tied to the Ford now name its new name', ja2.length >= 1 && ja2.every(a => a.new_name === renamedFord), ja2);
  assert('... and so does a pick waiting to be applied', (await q(`SELECT to_name FROM equipment_tie_picks WHERE company_code = $1 AND job_id = '102'`, [CO]))[0].to_name === renamedFord);
  await q(`INSERT INTO equipment_units (company_code, unit_key, name, type) VALUES ($1, 'OTHERFORD', $2, 'Pickup')`, [CO, M.ford]);
  await q(`DELETE FROM equipment_aliases WHERE company_code = $1`, [CO]);
  const later = await R.renameRecords(sqlTag, CO, 'turf', [{ equipment: 'Pickup' }], 'equipment', '101');
  assert('a tab saving "Pickup" on the job gets the renamed machine, even once its old name is another machine\'s', later[0].equipment === renamedFord, later);

  console.log('\nStatements stay in shape');
  const st = R.buildTieStatements(CO, { turf: [{ k: 'pickup', j: '101', v: M.ford, name: 'Pickup' }] }, { expectLastBatchId: null, now: 5 });
  assert('lock, the check, the batch first; the job pages stamped last', st[0].label === 'lock' && st[1].label === 'unchanged' && st[2].label === 'batch'
    && st[st.length - 1].label === 'turf.job_index_stamp', st.map(s => s.label));
  assert('every place backed up before it changes', st.filter(s => /\.tie\./.test(s.label) && !/backup|aliases|picks_applied/.test(s.label))
    .every(s => st[st.indexOf(s) - 1].label === `${s.label}.backup`), st.map(s => s.label));

  await cleanup();
  await db.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async err => {
  console.error(err);
  try { await cleanup(); await db.end(); } catch { /* already closed */ }
  process.exit(1);
});
