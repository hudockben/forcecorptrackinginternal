#!/usr/bin/env node
'use strict';
/**
 * What a job costs that only level 3 and admin are shown (R4), against a real
 * Postgres: the real api/data/[key].js and api/daily-rows.js, real sign-in
 * tokens, the real requireAuth reading each users row.
 *
 *   inventory, Scale of Economy   below level 3 in the key's division (each
 *   entries, Financials settings  division of the four by its own level,
 *   (fct_[div_]inventory,         checked after the caller's access to it):
 *   fct_[div_]scale_manual,       a read is refused (403, error 'Refused');
 *   fct_[div_]fin_settings)       a batch read leaves them out of `values`
 *                                 and names them under `refused`; a save or
 *                                 a merge of the scale entries or the
 *                                 settings is refused; a merge into the
 *                                 inventory is refused, and a save of it
 *                                 keeps the stored entries whole, taking only
 *                                 an entry's letting go of a deleted Daily
 *                                 Tracking row. Level 3, admin and a
 *                                 platform admin as before.
 *   Cost Tracking's rows          below level 3: each row's id, codes and
 *   (fct_[div_]cost_rows)         status, nothing it is bid at, and
 *                                 `moneyHidden` (single read: true; batch:
 *                                 the keys); a job set Complete, saved back
 *                                 from that, completes its rows (rows with no
 *                                 id included) with their bid figures kept;
 *                                 from a page that does not say it draws no
 *                                 money, refused 409, nothing stored.
 *   every one of those reads      Cache-Control: private, no-store
 *   Scale of Economy units        still read below level 3 (unit labels only)
 *   a Daily Tracking row deleted  by every branch of DELETE /api/daily-rows
 *                                 (one row, a job's, a cost and sub code's, a
 *                                 sub code's): an Inventory entry of that
 *                                 division linked to it lets go of it, every
 *                                 other entry as stored; under a
 *                                 compare-and-set (an inventory save landing
 *                                 between the read and the write is kept); a
 *                                 list that cannot be written in six rounds
 *                                 does not fail the delete
 *
 * The case "a job set Complete from the projection, rows with ids" passes on
 * the code before too (api/lib/job-money-keep.js keepCostRows took a status by
 * id): it is kept as a guard. What fails before is the rest: the reads, the
 * batch's `refused`, the refused saves, the inventory kept, the links let go,
 * the rows with no id completed from the projection.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/fct_test node scripts/test-money-reads-refused-sql.js
 *      Set the database up first — auth-schema.sql THEN neon-schema.sql.
 *      Refuses a database whose name does not look like a test database; it
 *      creates and removes one company of its own.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) {
  console.error(`Refusing to run: "${dbName}" does not look like a test database.`);
  process.exit(1);
}
process.env.JWT_SECRET = process.env.JWT_SECRET || 'money-reads-refused-test-secret';

const CO = 'R15REFUSE';
const pool = new Pool({ connectionString: URL, max: 10 });

// The driver the handlers get: each statement as the neon driver sends it.
// `hook` (when set) is told of each statement after it ran: the races below
// land another save between a handler's read and its write.
let hook = null;
const origLoad = Module._load;
const ROOT = path.resolve(__dirname, '..');
const SYNC = path.resolve(ROOT, 'api/lib/sync-normalized.js');
// The mirror writes, as asked for (key and value).
const mirrored = [];
Module._load = function (request, parent, isMain) {
  if (request === '@neondatabase/serverless') {
    return { neon: () => async (strings, ...values) => {
      let text = '';
      strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
      const rows = (await pool.query(text, values)).rows;
      if (hook) await hook(text, values, rows);
      return rows;
    } };
  }
  let resolved = null;
  try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* not a file */ }
  if (resolved === SYNC) return { syncForKey: async (sql, co, key, value) => { if (co === CO) mirrored.push({ key, value }); } };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
let PAGE_REV = '1';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const H = {
  data: require(path.join(ROOT, 'api/data/[key].js')),
  rows: require(path.join(ROOT, 'api/daily-rows.js')),
};

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const q = (text, values = []) => pool.query(text, values).then(r => r.rows);
const quiet = async fn => {
  const w = console.warn, e = console.error;
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; }
};
// JSON with each object's keys in order: Postgres keeps a jsonb object's keys
// in its own order, so two values are compared by what they hold.
const J = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x));

function fakeRes() {
  return {
    statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
  };
}
async function call(handler, method, query, body, user, rev) {
  const res = fakeRes();
  const headers = { 'x-fct-page-rev': rev || PAGE_REV, authorization: 'Bearer ' + user.token };
  try {
    await quiet(() => handler({ method, query: query || {}, body: body === undefined ? {} : body, headers }, res));
  } catch (err) {
    res.statusCode = 'threw'; res.body = { error: err.message };
  }
  return res;
}

// ── People ───────────────────────────────────────────────────────────────
// roles: a division_roles map, null for a platform admin, or { legacy: role }
// for an account with no map (Turf only, at users.role).
const PEOPLE = {
  T_SALES: { turf: 'sales' }, T_L1: { turf: 'level1' }, T_L2: { turf: 'level2' }, T_L3: { turf: 'level3' }, T_ADMIN: { turf: 'admin' },
  PLAT: null,
  P_SALES: { paving: 'sales' }, P_L2: { paving: 'level2' }, P_L3: { paving: 'level3' },
  K_L1: { kiewit: 'level1' }, K_L3: { kiewit: 'level3' },
  M_L2: { mansio: 'level2' }, M_ADMIN: { mansio: 'admin' },
  // Level 3 in Turf, level 2 in Paving: each division by its own level.
  MIXED: { turf: 'level3', paving: 'level2' },
  // Level 2 in Turf, no role in Paving, and users.role level 3 (below): its
  // Paving reads are refused for want of access, before any level is read.
  T_L2_ROLE3: { turf: 'level2' },
  Q_L2: { quarry: 'level2' },
  LEGACY_L2: { legacy: 'level2' }, LEGACY_L3: { legacy: 'level3' },
};
const U = {};
async function teardown() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  await q(`DELETE FROM users WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM companies WHERE code = $1`, [CO]);
}
async function setup() {
  await teardown();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Money Reads Refused Test', $2)`,
    [CO, ['turf', 'paving', 'kiewit', 'mansio', 'quarry']]);
  for (const [name, spec] of Object.entries(PEOPLE)) {
    const plat = spec === null, legacy = Boolean(spec && spec.legacy);
    const roles = plat || legacy ? null : spec;
    const role = plat ? 'admin' : legacy ? spec.legacy : name === 'T_L2_ROLE3' ? 'level3' : 'level1';
    const username = ('r15ref_' + name).toLowerCase();
    const [row] = await q(
      `INSERT INTO users (username, company_code, password_hash, role, is_platform_admin, division_roles)
       VALUES ($1, $2, 'x', $3, $4, $5::jsonb) RETURNING id`,
      [username, CO, role, plat, roles ? JSON.stringify(roles) : null]);
    U[name] = { id: row.id, token: jwt.sign({ userId: row.id, username, companyCode: CO, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' }) };
  }
}

// ── Stored values ────────────────────────────────────────────────────────
const put = (key, value) => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [CO + ':' + key, JSON.stringify(value)]);
const read = async key => { const r = await q(`SELECT value FROM app_data WHERE key = $1`, [CO + ':' + key]); return r.length ? r[0].value : undefined; };
const row = (rowId, projectId, division, cols) => {
  const c = Object.assign({ date: '2026-12-10', field_type: 'Material', employee: '', cost_code: '01', sub_code: '100', material: 'Infill',
    units_purchased: 10, unit_cost: 4, material_cost: 40 }, cols || {});
  return q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code,
              material, units_purchased, unit_cost, material_cost)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [rowId, projectId, CO, division, c.date, c.field_type, c.employee, c.cost_code, c.sub_code, c.material, c.units_purchased, c.unit_cost, c.material_cost]);
};
const rowIds = async () => new Set((await q(`SELECT row_id FROM daily_tracking WHERE company_code = $1`, [CO])).map(r => r.row_id));

const DIVS = [
  { d: 'turf',   p: 'fct_',        below: 'T_L2', top: 'T_L3' },
  { d: 'paving', p: 'fct_paving_', below: 'P_L2', top: 'P_L3' },
  { d: 'kiewit', p: 'fct_kiewit_', below: 'K_L1', top: 'K_L3' },
  { d: 'mansio', p: 'fct_mansio_', below: 'M_L2', top: 'M_ADMIN' },
];
const INV = (id, extra) => Object.assign({ id, inv_number: 'INV-' + id, project_id: 'job1', inv_row_id: null, date: '2026-12-10',
  rubber_type: 'SBR', bags_produced: '20', unit_cost: '12.5', equipment: 'Loader 1' }, extra || {});
const SCALE = [{ id: 's1', job: 'Old Field', cost_code: '01', sub_code: '100', quantity: '500', total_cost: '45000' }];
const FIN = { bonusPct: 7.5, crewPct: 2 };
const COST_ROWS = () => [
  { id: 101, cost_code: '01', sub_code: '100', quantity: '400', bid_item_cost: '12.5', status: 'Active' },
  { id: 102, cost_code: '01', sub_code: '200', quantity: '90', bid_item_cost: '30', status: 'At Risk' },
  { cost_code: '02', sub_code: '300', quantity: '5', bid_item_cost: '800', status: 'On Hold' },          // no id
];
const SHOWN = ['id', 'cost_code', 'sub_code', 'status'];
const NO_STORE = r => /no-store/.test(String(r.headers['cache-control'] || '')) && /private/.test(String(r.headers['cache-control'] || ''));

async function seed() {
  await q(`DELETE FROM daily_tracking WHERE company_code = $1`, [CO]);
  await q(`DELETE FROM app_data WHERE key LIKE $1`, [CO + ':%']);
  for (const { p } of DIVS) {
    await put(p + 'inventory', [INV('a'), INV('b', { bags_produced: '5' })]);
    await put(p + 'scale_manual', SCALE);
    await put(p + 'fin_settings', FIN);
    await put(p + 'cost_rows', COST_ROWS());
    await put(p + 'soe_units', { '01||100': 'SF' });
  }
  await put('fct_project_job1', { id: 'job1', 'project-name': 'Infill Job', status: 'In Progress' });
  await put('fct_quarry_inventory', { basis: 'tons', openings: [{ id: 'o1', tons: 9 }], adjustments: [] });
}

const dataGet = (user, key) => call(H.data, 'GET', { key }, undefined, user);
const dataPut = (user, key, value, extra, query) => call(H.data, 'PUT', Object.assign({ key }, query || {}), Object.assign({ value }, extra || {}), user);
const dataPatch = (user, key, fields, extra) => call(H.data, 'PATCH', { key }, Object.assign({ fields }, extra || {}), user);
// A change to a stored bonus or job record names the version it was read at
// (G1b), the version a read with versions=1 hands out.
const onVersion = async key => {
  const r = await q(`SELECT ${require(path.join(ROOT, 'api/lib/job-version.js')).VERSION_SQL} AS version FROM app_data WHERE key = $1`, [CO + ':' + key]);
  return { baseVersion: r.length ? r[0].version : null };
};
const batch = (user, keys) => call(H.data, 'GET', { key: '_batch', keys: keys.join(',') }, undefined, user);
const del = (user, division, query) => call(H.rows, 'DELETE', Object.assign({ division }, query), undefined, user);
const refusedShape = (r, saving) => r.statusCode === 403 && r.body && r.body.error === 'Refused'
  && /level 3 and admin only/.test(r.body.detail || '') && (saving ? /not saved/.test(r.body.detail) : !/not saved/.test(r.body.detail))
  && !('value' in r.body);

async function testReads() {
  console.log('\n[GET inventory, scale entries, fin settings: level 3 and admin only, each division by its own level]');
  await seed();
  for (const { p, below, top } of DIVS) {
    for (const [kind, want] of [['inventory', [INV('a'), INV('b', { bags_produced: '5' })]], ['scale_manual', SCALE], ['fin_settings', FIN]]) {
      const key = p + kind;
      let r = await dataGet(U[below], key);
      assert(`${key}, ${below}: 403 Refused, "level 3 and admin only", no value, no-store`, refusedShape(r, false) && NO_STORE(r), show(r));
      r = await dataGet(U[top], key);
      assert(`${key}, ${top}: 200, as stored, no-store`, r.statusCode === 200 && J(r.body.value) === J(want) && NO_STORE(r), show(r));
    }
  }
  for (const who of ['T_SALES', 'T_L1']) {
    const r = await dataGet(U[who], 'fct_inventory');
    assert(`fct_inventory, ${who}: 403 Refused`, refusedShape(r, false), show(r));
  }
  for (const who of ['T_ADMIN', 'PLAT', 'LEGACY_L3']) {
    const r = await dataGet(U[who], 'fct_scale_manual');
    assert(`fct_scale_manual, ${who}: 200, as stored`, r.statusCode === 200 && J(r.body.value) === J(SCALE), show(r));
  }
  let r = await dataGet(U.LEGACY_L2, 'fct_fin_settings');
  assert('an account with no division map, at level 2 (Turf): 403 Refused', refusedShape(r, false), show(r));
  r = await dataGet(U.MIXED, 'fct_inventory');
  assert('level 3 in Turf, level 2 in Paving — Turf\'s inventory: 200', r.statusCode === 200 && Array.isArray(r.body.value) && r.body.value.length === 2, show(r));
  r = await dataGet(U.MIXED, 'fct_paving_inventory');
  assert('…Paving\'s: 403 Refused', refusedShape(r, false), show(r));
  r = await dataGet(U.T_L2_ROLE3, 'fct_paving_fin_settings');
  assert('no role in Paving (users.role level 3): refused for want of access, before its level is read',
    r.statusCode === 403 && r.body && r.body.error !== 'Refused' && /access/.test(r.body.error || ''), show(r));
  r = await dataGet(U.T_L2, 'fct_soe_units');
  assert('Scale of Economy units (labels, no money): still read at level 2', r.statusCode === 200 && J(r.body.value) === J({ '01||100': 'SF' }), show(r));
  r = await dataGet(U.T_SALES, 'fct_soe_units');
  assert('…and by sales', r.statusCode === 200 && r.body.value && r.body.value['01||100'] === 'SF', show(r));
  r = await dataGet(U.Q_L2, 'fct_quarry_inventory');
  assert('the quarry\'s own inventory (another list) is not caught: quarry level 2 reads it', r.statusCode === 200 && r.body.value && r.body.value.basis === 'tons', show(r));

  console.log('\n[GET cost rows: id, codes and status below level 3]');
  for (const { p, below, top } of DIVS) {
    const key = p + 'cost_rows';
    r = await dataGet(U[below], key);
    const v = (r.body && r.body.value) || [];
    assert(`${key}, ${below}: 200, three rows, each only id, codes and status, moneyHidden, no-store`,
      r.statusCode === 200 && v.length === 3 && v.every(x => Object.keys(x).every(k => SHOWN.includes(k))) && r.body.moneyHidden === true && NO_STORE(r), show(r));
    assert('…the ids, codes and statuses as stored, in order',
      J(v) === J(COST_ROWS().map(x => { const o = {}; SHOWN.forEach(k => { if (k in x) o[k] = x[k]; }); return o; })), J(v));
    r = await dataGet(U[top], key);
    assert(`${key}, ${top}: the rows as stored, no moneyHidden, no-store`,
      r.statusCode === 200 && J(r.body.value) === J(COST_ROWS()) && !('moneyHidden' in r.body) && NO_STORE(r), show(r));
  }
  r = await dataGet(U.T_SALES, 'fct_cost_rows');
  assert('fct_cost_rows, sales: id, codes and status', r.statusCode === 200 && r.body.moneyHidden === true && !J(r.body.value).includes('bid_item_cost'), show(r));
  assert('the stored rows keep their bid figures', J(await read('fct_cost_rows')) === J(COST_ROWS()));

  console.log('\n[GET _batch: left out and named under `refused`]');
  const keys = ['fct_inventory', 'fct_scale_manual', 'fct_fin_settings', 'fct_cost_rows', 'fct_soe_units', 'fct_project_job1', 'fct_paving_inventory'];
  r = await batch(U.T_L2, keys);
  const vals = (r.body && r.body.values) || {};
  assert('level 2 in Turf: 200; values has the units, the job and the cost rows', r.statusCode === 200
    && vals.fct_soe_units && vals.fct_project_job1 && Array.isArray(vals.fct_cost_rows), show(r));
  assert('…no inventory, scale entries or fin settings among the values', !('fct_inventory' in vals) && !('fct_scale_manual' in vals) && !('fct_fin_settings' in vals), J(Object.keys(vals)));
  assert('…`refused` names them, and Paving\'s inventory (no access)',
    J([...(r.body.refused || [])].sort()) === J(['fct_fin_settings', 'fct_inventory', 'fct_paving_inventory', 'fct_scale_manual']), J(r.body.refused));
  assert('…the cost rows as id, codes and status, `moneyHidden` naming them',
    vals.fct_cost_rows.length === 3 && vals.fct_cost_rows.every(x => Object.keys(x).every(k => SHOWN.includes(k))) && J(r.body.moneyHidden) === J(['fct_cost_rows']), show(r));
  assert('…no-store', NO_STORE(r), J(r.headers));
  r = await batch(U.T_L3, keys);
  const v3 = (r.body && r.body.values) || {};
  assert('level 3 in Turf: every Turf key as stored', r.statusCode === 200 && J(v3.fct_inventory) === J([INV('a'), INV('b', { bags_produced: '5' })])
    && J(v3.fct_scale_manual) === J(SCALE) && J(v3.fct_fin_settings) === J(FIN) && J(v3.fct_cost_rows) === J(COST_ROWS()), show(r));
  assert('…`refused` only Paving\'s inventory (no access), no moneyHidden', J(r.body.refused) === J(['fct_paving_inventory']) && !('moneyHidden' in r.body), show(r));
  r = await batch(U.T_L2, ['fct_project_job1']);
  assert('a batch of nothing refused: { values } alone, as before', r.statusCode === 200 && J(Object.keys(r.body)) === J(['values']) && r.body.values.fct_project_job1, show(r));
  r = await batch(U.T_L2, ['fct_inventory']);
  assert('a batch of only refused keys: no values, the key named', r.statusCode === 200 && J(r.body.values) === '{}' && J(r.body.refused) === J(['fct_inventory']), show(r));
}

async function testWrites() {
  console.log('\n[PUT and PATCH of scale entries and fin settings: refused below level 3]');
  await seed();
  let r = await dataPut(U.T_L2, 'fct_scale_manual', []);
  assert('fct_scale_manual emptied by level 2: 403 Refused, "not saved"', refusedShape(r, true), show(r));
  r = await dataPut(U.T_L2, 'fct_scale_manual', null);
  assert('…nulled: 403', refusedShape(r, true), show(r));
  r = await dataPut(U.T_SALES, 'fct_scale_manual', [{ id: 's9', total_cost: '1' }], {}, { force: '1' });
  assert('…by sales, with force=1: 403', refusedShape(r, true), show(r));
  assert('…stored unchanged', J(await read('fct_scale_manual')) === J(SCALE), J(await read('fct_scale_manual')));
  r = await dataPut(U.P_L2, 'fct_paving_fin_settings', { bonusPct: 0 });
  assert('fct_paving_fin_settings by Paving level 2: 403, stored unchanged', refusedShape(r, true) && J(await read('fct_paving_fin_settings')) === J(FIN), show(r));
  r = await dataPatch(U.K_L1, 'fct_kiewit_fin_settings', { bonusPct: 0 });
  assert('a merge into fct_kiewit_fin_settings by Kiewit level 1: 403, stored unchanged', refusedShape(r, true) && J(await read('fct_kiewit_fin_settings')) === J(FIN), show(r));
  r = await dataPatch(U.T_L2, 'fct_inventory', { 0: {} });
  assert('a merge into fct_inventory by level 2: 403', refusedShape(r, true), show(r));
  // G5 changed this save, which a page of build 5 made naming no version:
  // the scale entries are a list, and from G5 a whole save of a list is
  // taken only from a page of build 8 (MIN_LIST_REV), on the version it read
  // (naming none, only where there is no list yet). Level 3 is still the
  // level that saves them (test-g5-gate-sql.js).
  r = await call(H.data, 'PUT', { key: 'fct_scale_manual' }, Object.assign({ value: [...SCALE, { id: 's2', total_cost: '9' }] }, await onVersion('fct_scale_manual')), U.T_L3, '8');
  assert('level 3: the scale entries saved as sent (from build 8, on the version read)', r.statusCode === 200 && ((await read('fct_scale_manual')) || []).length === 2, show(r));
  r = await dataPatch(U.K_L3, 'fct_kiewit_fin_settings', { bonusPct: 9 }, await onVersion('fct_kiewit_fin_settings'));
  assert('Kiewit level 3: merged', r.statusCode === 200 && (await read('fct_kiewit_fin_settings')).bonusPct === 9, show(r));
  r = await dataPut(U.M_ADMIN, 'fct_mansio_fin_settings', { bonusPct: 1 }, await onVersion('fct_mansio_fin_settings'));
  assert('Mansio admin: saved', r.statusCode === 200 && (await read('fct_mansio_fin_settings')).bonusPct === 1, show(r));

  console.log('\n[PUT inventory below level 3: the stored entries kept, a deleted row let go of]');
  await seed();
  const stored = [
    INV('i1', { inv_row_id: 'r1' }),              // its row deleted
    INV('i2', { inv_row_id: 'r2' }),              // its row still there
    INV('i3', { inv_row_id: 'r3' }),              // its row deleted, but the save keeps the link
    INV('i4'),
  ];
  await put('fct_inventory', stored);
  await row('r2', 'job1', 'turf');
  const sent = [
    INV('i1', { inv_row_id: null, bags_produced: '999', unit_cost: '0' }),
    INV('i2', { inv_row_id: null }),
    INV('i3', { inv_row_id: 'r3' }),
    INV('i5', { bags_produced: '7' }),
  ];
  mirrored.length = 0;
  r = await dataPut(U.T_L2, 'fct_inventory', sent);
  const after = await read('fct_inventory');
  assert('level 2: 200 ok', r.statusCode === 200 && r.body.ok === true, show(r));
  assert('…the entry whose row is gone lets go of it, nothing else of it changed',
    J(after[0]) === J(Object.assign({}, stored[0], { inv_row_id: null })), J(after[0]));
  assert('…the entry whose row is still there keeps its link', after[1].inv_row_id === 'r2', J(after[1]));
  assert('…the entry the save still links keeps its link', after[2].inv_row_id === 'r3', J(after[2]));
  assert('…the entry the save left out is kept, the one it added is not', after.length === 4 && after[3].id === 'i4' && !after.some(e => e.id === 'i5'), J(after));
  assert('…the mirror written from what was stored', mirrored.some(m => m.key === 'fct_inventory' && J(m.value) === J(after)), J(mirrored));
  r = await dataPut(U.T_L2, 'fct_inventory', []);
  assert('an empty list from level 2: 200, stored unchanged (no wipe, no refusal shown)', r.statusCode === 200 && ((await read('fct_inventory')) || []).length === 4, show(r));
  r = await dataPut(U.T_SALES, 'fct_inventory', [], {}, { force: '1' });
  assert('…from sales, with force=1: the same', r.statusCode === 200 && ((await read('fct_inventory')) || []).length === 4, show(r));
  r = await dataPut(U.T_L1, 'fct_inventory', null);
  assert('…null from level 1: the same', r.statusCode === 200 && ((await read('fct_inventory')) || []).length === 4, show(r));
  await q(`DELETE FROM app_data WHERE key = $1`, [CO + ':fct_paving_inventory']);
  r = await dataPut(U.P_L2, 'fct_paving_inventory', [INV('n1')]);
  assert('nothing stored, a save from Paving level 2: 200, nothing stored', r.statusCode === 200 && (await read('fct_paving_inventory')) === undefined, show(r));
  await put('fct_paving_inventory', [INV('p1', { inv_row_id: 'pr1' }), INV('p2', { inv_row_id: 'r2' })]);
  r = await dataPut(U.P_L2, 'fct_paving_inventory', [INV('p1', { inv_row_id: null }), INV('p2', { inv_row_id: null })]);
  const pv = await read('fct_paving_inventory');
  assert('Paving level 2: a link to a row gone from Paving let go of; one to a row of that id in Turf counts as gone in Paving',
    r.statusCode === 200 && pv[0].inv_row_id === null && pv[1].inv_row_id === null, J(pv));
  r = await dataPut(U.T_L3, 'fct_inventory', [INV('x1')]);
  // The stamps of each write (_t, _l: api/lib/blob-entries.js) aside.
  const inv3 = ((await read('fct_inventory')) || []).map(e => Object.fromEntries(Object.entries(e).filter(([k]) => !k.startsWith('_'))));
  assert('level 3: saved as sent', r.statusCode === 200 && J(inv3) === J([INV('x1')]), show(r) + ' ' + J(inv3));
}

async function testUnlinkOnDelete() {
  console.log('\n[DELETE /api/daily-rows: every branch lets the inventory go of the rows it deleted]');
  const setLinks = async () => {
    await seed();
    await row('d1', 'job1', 'turf', { cost_code: '01', sub_code: '100' });
    await row('d2', 'job1', 'turf', { cost_code: '01', sub_code: '200' });
    await row('d3', 'job2', 'turf', { cost_code: '02', sub_code: '100' });
    await row('d4', 'job2', 'turf', { cost_code: '03', sub_code: '300' });
    await row('k1', 'kjob', 'kiewit');
    await row('m1', 'mjob', 'mansio');
    await put('fct_inventory', [INV('e1', { inv_row_id: 'd1' }), INV('e2', { inv_row_id: 'd2' }), INV('e3', { inv_row_id: 'd3', project_id: 'job2' }),
      INV('e4', { inv_row_id: 'd4', project_id: 'job2' }), INV('e5')]);
    // Another division's list, linked to a Turf row's id: not Turf's to change.
    await put('fct_paving_inventory', [INV('pe1', { inv_row_id: 'd1' })]);
    await put('fct_kiewit_inventory', [INV('ke1', { inv_row_id: 'k1' })]);
    await put('fct_mansio_inventory', [INV('me1', { inv_row_id: 'm1' })]);
  };
  const links = async key => Object.fromEntries(((await read(key)) || []).map(e => [e.id, e.inv_row_id]));

  await setLinks();
  mirrored.length = 0;
  let r = await del(U.T_L2, 'turf', { id: 'd1' });
  let l = await links('fct_inventory');
  assert('one row (level 2): 200, the row gone', r.statusCode === 200 && !(await rowIds()).has('d1'), show(r));
  assert('…the entry linked to it lets go; every other link as stored', J(l) === J({ e1: null, e2: 'd2', e3: 'd3', e4: 'd4', e5: null }), J(l));
  assert('…nothing else of the entry changed', J((await read('fct_inventory'))[0]) === J(INV('e1', { inv_row_id: null })));
  assert('…Paving\'s list untouched', (await links('fct_paving_inventory')).pe1 === 'd1');
  assert('…Turf\'s mirror written', mirrored.some(m => m.key === 'fct_inventory'), J(mirrored.map(m => m.key)));

  await setLinks();
  r = await del(U.T_L3, 'turf', { projectId: 'job2' });
  l = await links('fct_inventory');
  assert('a job\'s rows: the entries linked to them let go', r.statusCode === 200 && J(l) === J({ e1: 'd1', e2: 'd2', e3: null, e4: null, e5: null }), show(r) + ' ' + J(l));

  await setLinks();
  r = await del(U.T_L3, 'turf', { costCode: '01', subCode: '200' });
  l = await links('fct_inventory');
  assert('a cost and sub code\'s rows: the entry linked to them lets go', r.statusCode === 200 && J(l) === J({ e1: 'd1', e2: null, e3: 'd3', e4: 'd4', e5: null }), show(r) + ' ' + J(l));

  await setLinks();
  r = await del(U.T_L3, 'turf', { subCode: '100' });
  l = await links('fct_inventory');
  assert('a sub code\'s rows (two jobs): the entries linked to them let go', r.statusCode === 200 && J(l) === J({ e1: null, e2: 'd2', e3: null, e4: 'd4', e5: null }), show(r) + ' ' + J(l));

  await setLinks();
  // One row takes level 2 and up in its division (as the row's own remove).
  r = await del(U.K_L1, 'kiewit', { id: 'k1' });
  assert('Kiewit level 1: one row refused (403), the row and the entry\'s link kept', r.statusCode === 403 && (await rowIds()).has('k1')
    && (await links('fct_kiewit_inventory')).ke1 === 'k1', show(r));
  r = await del(U.K_L3, 'kiewit', { id: 'k1' });
  assert('Kiewit: the entry of its own list linked to the row lets go', r.statusCode === 200 && (await links('fct_kiewit_inventory')).ke1 === null, show(r));
  r = await del(U.M_L2, 'mansio', { id: 'm1' });
  assert('Mansio level 2: the same', r.statusCode === 200 && (await links('fct_mansio_inventory')).me1 === null, show(r));

  await setLinks();
  r = await del(U.T_L2, 'turf', { id: 'nosuchrow' });
  assert('a row that is not there: 200, every link as stored', r.statusCode === 200 && J(await links('fct_inventory')) === J({ e1: 'd1', e2: 'd2', e3: 'd3', e4: 'd4', e5: null }), show(r));

  console.log('\n[the same, an inventory save landing between the read and the write]');
  await setLinks();
  const invKey = CO + ':fct_inventory';
  const casRead = (text, values) => /SELECT value, updated_at::text AS t FROM app_data/.test(text) && values[0] === invKey;
  let rounds = 0;
  hook = async (text, values) => {
    if (!casRead(text, values)) return;
    rounds++;
    if (rounds > 1) return;
    // Level 3 saves the list whole meanwhile: an entry added, another edited.
    const now = (await pool.query(`SELECT value FROM app_data WHERE key = $1`, [invKey])).rows[0].value;
    now.push(INV('e9', { bags_produced: '1' }));
    now[4].bags_produced = '77';
    await pool.query(`UPDATE app_data SET value = $2::jsonb, updated_at = clock_timestamp() + interval '1 millisecond' WHERE key = $1`, [invKey, JSON.stringify(now)]);
  };
  r = await del(U.T_L2, 'turf', { id: 'd2' });
  hook = null;
  const inv = await read('fct_inventory');
  assert('the delete: 200', r.statusCode === 200, show(r));
  assert('…read again after the other save (a second round)', rounds === 2, `rounds ${rounds}`);
  assert('…the other save kept (its new entry and its edit)', inv.some(e => e.id === 'e9') && inv.find(e => e.id === 'e5').bags_produced === '77', J(inv));
  assert('…and the link let go', inv.find(e => e.id === 'e2').inv_row_id === null, J(inv));

  console.log('\n[the same, the list saved by others in every round]');
  await setLinks();
  hook = async (text, values) => {
    if (!casRead(text, values)) return;
    await pool.query(`UPDATE app_data SET updated_at = clock_timestamp() + interval '1 millisecond' WHERE key = $1`, [invKey]);
  };
  r = await del(U.T_L2, 'turf', { id: 'd1' });
  hook = null;
  assert('the delete still answers ok, the row gone (the link left: logged)', r.statusCode === 200 && !(await rowIds()).has('d1')
    && (await links('fct_inventory')).e1 === 'd1', show(r));
}

async function testCostRowSaves() {
  console.log('\n[cost rows saved back from what level 2 reads: a job set Complete]');
  await seed();
  // What level 2 reads (id, codes and status), built here, not read: the
  // read's own shape is checked above, and a save of it is what is checked
  // here, whatever the read before this change sent.
  const shown = COST_ROWS().map(x => { const o = {}; SHOWN.forEach(k => { if (k in x) o[k] = x[k]; }); return o; });
  // As updateProjectField does: rows on the job's codes set Complete.
  shown[0].status = 'Complete';
  let r = await dataPut(U.T_L2, 'fct_cost_rows', shown, { costFree: true });
  let st = await read('fct_cost_rows');
  assert('(guard; passes before too) a row with an id: Complete, its bid figures as stored',
    r.statusCode === 200 && st[0].status === 'Complete' && st[0].quantity === '400' && st[0].bid_item_cost === '12.5', show(r) + ' ' + J(st));
  shown[2].status = 'Complete';
  r = await dataPut(U.T_L2, 'fct_cost_rows', shown, { costFree: true });
  st = await read('fct_cost_rows');
  assert('a row with no id: Complete, its bid figures as stored', r.statusCode === 200 && st[2].status === 'Complete'
    && st[2].quantity === '5' && st[2].bid_item_cost === '800' && st[2].cost_code === '02', J(st));
  assert('…the other rows as stored', J(st[1]) === J(COST_ROWS()[1]) && st.length === 3, J(st));

  await seed();
  r = await dataGet(U.P_L2, 'fct_paving_cost_rows');
  const old = r.body.value.map(x => Object.assign({}, x, { status: 'Complete' }));
  r = await dataPut(U.P_L2, 'fct_paving_cost_rows', old);
  assert('from a page that does not say it draws no money (build 2): 409 Reload, nothing stored',
    r.statusCode === 409 && r.body.error === 'Reload' && J(await read('fct_paving_cost_rows')) === J(COST_ROWS()), show(r));
  r = await dataPut(U.T_L3, 'fct_cost_rows', [{ id: 101, cost_code: '01', sub_code: '100', quantity: '1', bid_item_cost: '2', status: 'Active' }]);
  assert('level 3: saved as sent', r.statusCode === 200 && ((await read('fct_cost_rows')) || []).length === 1 && (await read('fct_cost_rows'))[0].bid_item_cost === '2', show(r));
}

(async () => {
  try {
    await setup();
    await testReads();
    await testWrites();
    await testUnlinkOnDelete();
    await testCostRowSaves();
  } catch (err) {
    failed++;
    console.error('  ✗ crashed:', err && err.stack || err);
  } finally {
    hook = null;
    try { await teardown(); } catch (err) { console.error('teardown:', err.message); }
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
