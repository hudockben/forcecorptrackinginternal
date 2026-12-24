#!/usr/bin/env node
'use strict';
/**
 * Daily Tracking's change feed, field edit, and delete that can be undone,
 * against a real Postgres (api/lib/daily-row-ops.js through api/daily-rows.js).
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-daily-row-ops-sql.js
 *      (schema applied first: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handler, with the neon driver swapped for a pool on
 * this database; orders through api/lib/po-sync.js as purchasing and Mathis
 * save them:
 *
 *   1  the feed: rows changed and deleted since a version, and the time of the read
 *   2  the feed at each level; one job; present and deleted; the overlap; too many; a bad cursor
 *   3  rows an order took away are in the feed's `gone` for their job
 *   4  a GET without the new parameters answers as it always did, at every level (guard)
 *   5  the field edit at level 2 stores the field and moves the version
 *   6  the field edit's money: priced by the server below level 3, as named at level 3
 *   7  the field edit on a version: a write in between refuses it
 *   8  the field edit never puts a row back
 *   9  the field edit of a row payroll approved
 *  10  the delete with everything that goes with it, and the job page's two writes
 *  11  the Undo: a row, a Daily Tracking delivery, a delivery raised on an order,
 *      a delivery Mathis brought back first, two Undos at once, level 2, refusals
 *  12  the delete's refusals and parts left to finish
 *  13  receipts: sent again, at a lower level, by another login, at once; the sweep
 *  14  a delete whose tombstone fails deletes nothing
 *  15  who may use each path, the division first
 *  16  defaults: division in the query, job divisions only, unknown actions, archived jobs
 *  17  another company's rows are never reached
 *
 * Invented, round data only: companies TST and TSU, jobs job-a, job-b and
 * the like, "Test Worker One" at $40 an hour, PO-0100 and up, "Test Sod".
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'daily-row-ops-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
process.env.CRON_SECRET = 'daily-row-ops-cron';
const pool = new Pool({ connectionString: URL_, max: 8 });

// Runs before each statement when set: lands a second write at an exact
// point inside the first.
let sqlHook = null;
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') {
    if (sqlHook) await sqlHook(strings, values[0] || []);
    return c.query(strings, values[0] || []).then(r => r.rows);
  }
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  if (sqlHook) await sqlHook(text, values);
  return c.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};

const jwt       = require('jsonwebtoken');
const poSync    = require(path.join(ROOT, 'api/lib/po-sync.js'));
const dailyRows = require(path.join(ROOT, 'api/daily-rows.js'));
const sweepCron = require(path.join(ROOT, 'api/cron/mathis-actions-sweep.js'));
let rowOps = null;
try { rowOps = require(path.join(ROOT, 'api/lib/daily-row-ops.js')); } catch { rowOps = null; }
const opsHooks = (rowOps && rowOps.hooks) || {};
const SQL = makeSql(pool);

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);

const CO = 'TST', CO2 = 'TSU';
const VERSION_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const isV = v => typeof v === 'string' && VERSION_RE.test(v);
const MONEY = ['rate', 'equip_unit_cost', 'unit_cost', 'material_cost', 'equip_total_override', 'total_cost'];
const PEOPLE_KEYS = ['employee', 'job_class', 'labor_hours', 'equipment', 'equip_hours', 'num_laborers'];
const hasAny = (o, keys) => Boolean(o) && keys.some(k => Object.prototype.hasOwnProperty.call(o, k));
const PAYROLL_EDIT = 'This row comes from payroll; un-approve it in payroll to change it.';
const TOO_LARGE_TEXT = 'A number in this change is too large to store on a daily entry.';
const PAYROLL_DELETE = 'This row was auto-injected from a payroll-approved timesheet and cannot be deleted from the division tab. Un-approve the timesheet entry in payroll.html instead.';
const ALREADY_RESTORED = 'This entry is already back on the job. Nothing was changed.';
const NOT_BACK = 'This entry cannot be brought back.';
// Every key anywhere in an answer (a money key nested in a part counts too).
const keysIn = (v, out = new Set()) => {
  if (Array.isArray(v)) v.forEach(x => keysIn(x, out));
  else if (v && typeof v === 'object') Object.keys(v).forEach(k => { out.add(k); keysIn(v[k], out); });
  return out;
};

// ── Who signs in ─────────────────────────────────────────────────────────
const ALL = { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin', trucking: 'admin', purchase_orders: 'admin' };
const PEOPLE = {
  admin:   [CO, 'test.admin',  'admin',  ALL],
  t_sales: [CO, 'test.sales',  'level1', { turf: 'sales' }],
  t_l1:    [CO, 'test.l1',     'level1', { turf: 'level1' }],
  t_l2:    [CO, 'test.l2',     'level2', { turf: 'level2' }],
  t_l3:    [CO, 'test.l3',     'level3', { turf: 'level3' }],
  t_l3b:   [CO, 'test.l3b',    'level3', { turf: 'level3' }],
  k_l1:    [CO, 'test.kl1',    'level1', { kiewit: 'level1' }],
  p_admin: [CO, 'test.padmin', 'admin',  { paving: 'admin' }],
  p_sales: [CO, 'test.psales', 'level1', { paving: 'sales' }],
  k_sales: [CO, 'test.ksales', 'level1', { kiewit: 'sales' }],
  plat:    [CO, 'test.plat',   'admin',  null, true],
  demote:  [CO, 'test.demote', 'level3', { turf: 'level3' }],
  u_admin: [CO2, 'test.other', 'admin',  { turf: 'admin' }],
};
const TOKENS = {};
const USER_IDS = {};

async function wipe() {
  for (const co of [CO, CO2]) {
    await q('DELETE FROM daily_tracking WHERE company_code = $1', [co]);
    await q('DELETE FROM app_data WHERE key LIKE $1', [co + ':%']);
    await q('DELETE FROM po_deliveries WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM purchase_orders WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM trucking_entries WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM inventory_items WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_actions WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM record_tombstones WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM users WHERE company_code = $1', [co]);
    await q('DELETE FROM companies WHERE code = $1', [co]);
  }
}
const PREFIX = { turf: 'fct_project_', paving: 'fct_paving_project_', kiewit: 'fct_kiewit_project_', mansio: 'fct_mansio_project_' };
async function seedJob(division, id, extra = {}, co = CO) {
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [`${co}:${PREFIX[division]}${id}`, JSON.stringify({ id, 'project-name': 'Test ' + id, name: 'Test ' + id,
      status: 'In Progress', prevailing_wage: false, dailyRows: [], ...extra })]);
}
const LISTS = {
  employees: [
    { name: 'Test Worker One', job_class: 'Laborer', non_prevailing_rate: 40, prevailing_rate: 60 },
    { name: 'Test Worker Two', job_class: 'Laborer', non_prevailing_rate: 50, prevailing_rate: 70 },
  ],
  equipment: [{ name: 'Test Loader', unit_cost: 100 }, { name: 'Test Roller', unit_cost: 80 }],
};
async function setUp() {
  await wipe();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Test Co', $2), ($3, 'Test Co Two', '{turf}')`,
    [CO, '{turf,paving,kiewit,mansio,trucking,purchase_orders}', CO2]);
  for (const [key, [co, username, role, roles, platform]] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`,
      [username, co, role, roles ? JSON.stringify(roles) : null, Boolean(platform)]))[0].id;
    USER_IDS[key] = id;
    TOKENS[key] = jwt.sign({ userId: id, username, name: username, companyCode: co, role, divisionRoles: roles || undefined },
      process.env.JWT_SECRET);
  }
  for (const job of ['job-a', 'job-b', 'job-c', 'job-d', 'job-e', 'job-f']) await seedJob('turf', job);
  await seedJob('turf', 'job-p', { prevailing_wage: true });
  await seedJob('turf', 'job-arch', { archived: true, archivedAt: '2026-12-01T00:00:00Z' });
  await seedJob('turf', 'job-later');
  await seedJob('kiewit', 'job-k');
  await seedJob('paving', 'job-pv');
  await seedJob('turf', 'job-u', {}, CO2);
  for (const key of ['fct_lists', 'fct_kiewit_lists']) {
    await q(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [`${CO}:${key}`, JSON.stringify(LISTS)]);
  }
}

// ── Requests ─────────────────────────────────────────────────────────────
function fakeRes() {
  return { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
}
async function call(h, method, url, body, opts = {}) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[opts.as || 'admin'], 'x-fct-page-rev': '8',
               referer: 'https://app.example.test/tracker.html', ...(opts.headers || {}) } };
  // The mark the action layer puts on its own in-process requests.
  if (opts.mathis) req[Symbol.for('fct.mathis-call')] = true;
  await h(req, res);
  return res;
}
const rows = (method, url, body, opts) => call(dailyRows, method, url, body, opts);
let ridN = 0;
const newRid = () => `test-rid-${Date.now().toString(36)}-${++ridN}`;
const feed = (cursor, { as = 'admin', division = 'turf', projectId } = {}) =>
  rows('GET', `/api/daily-rows?division=${division}&changedSince=${encodeURIComponent(cursor)}${projectId ? '&projectId=' + projectId : ''}`, null, { as });
const asOfRead = ({ as = 'admin', division = 'turf', projectId } = {}) =>
  rows('GET', `/api/daily-rows?division=${division}&asOf=1${projectId ? '&projectId=' + projectId : ''}`, null, { as });
const patch = (id, fields, { as = 'admin', division = 'turf', rid = newRid(), expect, mathis } = {}) =>
  rows('PATCH', `/api/daily-rows?division=${division}&id=${encodeURIComponent(id)}`,
    { rid, fields, ...(expect ? { expect: { version: expect } } : {}) }, { as, mathis });
const remove = (id, { as = 'admin', division = 'turf', rid = newRid(), expect } = {}) =>
  rows('POST', `/api/daily-rows?division=${division}&action=remove`, { rid, id, ...(expect ? { expect: { version: expect } } : {}) }, { as });
const restore = (id, of, { as = 'admin', division = 'turf', rid = newRid() } = {}) =>
  rows('POST', `/api/daily-rows?division=${division}&action=restore`, { rid, id, of }, { as });
const delRow = (id, { division = 'turf', as = 'admin' } = {}) => rows('DELETE', `/api/daily-rows?division=${division}&id=${encodeURIComponent(id)}`, null, { as });

const ROWDEF = { job: 'job-a', division: 'turf', co: CO, type: null, employee: 'Test Worker One', cost: 'Labor', sub: 'Install',
  cls: 'Laborer', hours: 8, rate: 40, equipment: null, eqHours: 0, eqCost: 0, material: null, supplier: null, po: null,
  units: 0, unitCost: 0, matCost: 0, qty: 10, ago: 0 };
async function sqlRow(id, over = {}) {
  const o = { ...ROWDEF, ...over };
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, employee, cost_code, sub_code,
             job_class, labor_hours, rate, equipment, equip_hours, equip_unit_cost, material, supplier, po_num, units_purchased,
             unit_cost, material_cost, quantity, created_at, updated_at)
           VALUES ($1, $2, $3, $4, '2026-12-01', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21,
                   '2026-12-01T08:00:00Z', NOW() - make_interval(secs => $22::float8))`,
    [id, o.job, o.co, o.division, o.type, o.employee, o.cost, o.sub, o.cls, o.hours, o.rate, o.equipment, o.eqHours, o.eqCost,
      o.material, o.supplier, o.po, o.units, o.unitCost, o.matCost, o.qty, o.ago]);
}
const rowById = async (id, co = CO) => (await q('SELECT * FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [co, String(id)]))[0] || null;
const anyRow = async id => (await q('SELECT * FROM daily_tracking WHERE row_id = $1', [String(id)]))[0] || null;
const ver = async (id, co = CO) => ((await q(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v
  FROM daily_tracking WHERE company_code = $1 AND row_id = $2`, [co, String(id)]))[0] || {}).v || null;
const num = v => (v == null ? null : Number(v));
async function tombOf(id, { co = CO, scope = 'turf' } = {}) {
  return (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND scope = $2 AND record_id = $3`,
    [co, scope, String(id)]))[0] || null;
}
async function receiptOf(rid, { co = CO, division = 'turf' } = {}) {
  return (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_req' AND scope = $2 AND record_id = $3`,
    [co, 'daily-rows:' + division, rid]))[0] || null;
}
const lineTomb = async (orderId, lineId) => (await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'po_line' AND record_id = $2`,
  [CO, `${orderId}:${lineId}`]))[0] || null;
const nowVersion = async () => (await q(`SELECT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v`))[0].v;

// ── Orders, tickets and inventory ────────────────────────────────────────
const POKEY = (division = 'turf') => `${CO}:fct_purchase_orders:${division}`;
const LINE = (id, over = {}) => ({ id, date: '2026-12-01', qty: 10, unit_cost: 5, invoice_num: 'INV-' + id, ...over });
async function orderOf(id, division = 'turf') {
  const { list } = await poSync.readPOBlob(SQL, POKEY(division));
  return list.find(p => p && p.id === id) || null;
}
const lineOf = (order, lid) => (order && (order.lines || []).find(l => l && String(l.id) === String(lid))) || null;
async function makeOrder(id, number, lines, { job = 'job-a', division = 'turf' } = {}) {
  const po = { id, po_number: number, project_id: job, cost_code: 'Materials', sub_code: 'Sod', title: 'Test Sod',
    supplier: 'Test Supplier', status: 'ordered', date_created: '2026-12-01', lines };
  const out = await poSync.upsertPO(SQL, { companyCode: CO, division, po, username: 'test.admin', userId: USER_IDS.admin, via: 'po-save' });
  if (!out || !out.ok) throw new Error('could not save order ' + id + ': ' + JSON.stringify(out));
  return orderOf(id, division);
}
// Mathis's delivery restore, as its card's knobs call po-sync (preview.js
// buildDeliveryRestore): the delivery from its tombstone, on the order as read.
async function mathisRestoreLine(orderId, lineId, seed) {
  const order = await orderOf(orderId);
  const t = await lineTomb(orderId, lineId);
  const line = Object.assign({}, t.snapshot, { po_row_id: null });
  delete line.charged_to;
  const after = JSON.parse(JSON.stringify(order));
  after.lines = (after.lines || []).concat([line]);
  const projection = { fields: ['po_number', 'project_id', 'cost_code', 'sub_code', 'title', 'supplier', 'status'], lines: [lineId] };
  return poSync.upsertPO(SQL, { companyCode: CO, division: 'turf', po: after, deletedLineIds: [], editedLineIds: [lineId], editedFields: [],
    editedLineFields: { [lineId]: poSync.LINE_KEYS.slice() }, username: 'test.admin', userId: USER_IDS.admin, via: 'mathis',
    expectOrder: { projection, print: poSync.orderFingerprint(order, projection) }, restore: { lineIds: [lineId] }, rowSeed: seed });
}
const rowsOfOrder = async num => q(`SELECT row_id FROM daily_tracking WHERE company_code = $1 AND po_num = $2 ORDER BY row_id`, [CO, num]);
const deliveriesOf = async (orderId, lineId) => q(`SELECT * FROM po_deliveries WHERE company_code = $1 AND po_id = $2 AND line_id = $3`, [CO, orderId, lineId]);

async function setList(key, list) {
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [key, JSON.stringify(list)]);
}
const listOf = async key => ((await q('SELECT value FROM app_data WHERE key = $1', [key]))[0] || {}).value || [];
const TRUCK = `${CO}:fct_trucking:turf`;
const INV = `${CO}:fct_inventory`;
async function addTicket(id, rowId, { job = 'job-a', rate = '100' } = {}) {
  const list = (await listOf(TRUCK)).filter(e => e.id !== id);
  list.push({ id, project_id: job, tr_row_id: rowId, rate, driver: 'Test Driver', truck_type: 'Test Truck', date: '2026-12-01' });
  await setList(TRUCK, list);
  await q(`INSERT INTO trucking_entries (id, company_code, project_id, rate, tr_row_id, division, date)
           VALUES ($1, $2, $3, $4, $5, 'turf', '2026-12-01') ON CONFLICT (id) DO UPDATE SET tr_row_id = EXCLUDED.tr_row_id`,
    [id, CO, job, Number(rate), rowId]);
}
async function addInventory(id, rowId, { job = 'job-a' } = {}) {
  const list = (await listOf(INV)).filter(e => e.id !== id);
  list.push({ id, project_id: job, inv_row_id: rowId, rubber_type: 'Test Rubber', bags_produced: 10, date: '2026-12-01' });
  await setList(INV, list);
}
const ticketOf = async id => (await listOf(TRUCK)).find(e => e.id === id) || null;
const ticketMirror = async id => (await q('SELECT tr_row_id FROM trucking_entries WHERE company_code = $1 AND id = $2', [CO, id]))[0] || null;
const inventoryOf = async id => (await listOf(INV)).find(e => e.id === id) || null;

// One scenario: a throw is a failure of that scenario, and the next one runs.
async function section(title, fn) {
  console.log('\n' + title);
  const p0 = passed, f0 = failed;
  try { await fn(); }
  catch (err) { failed++; console.log('  ✗ threw: ' + (err && err.stack || err)); }
  finally { sqlHook = null; opsHooks._beforeWrite = null; opsHooks._breakTombstone = false; }
  console.log(`  (${passed - p0} passed, ${failed - f0} failed)`);
}
const quietly = async fn => {
  const e = console.error, w = console.warn;
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = e; console.warn = w; }
};

(async () => {
  await setUp();

  await section('[1] the feed: rows changed and deleted since a version', async () => {
    await sqlRow('fd-1', { ago: 3600 });
    await sqlRow('fd-2', { ago: 3600 });
    await sqlRow('fd-3', { ago: 3600 });
    const first = await asOfRead({ projectId: 'job-a' });
    const cursor = first.body && first.body.asOf;
    ok('asOf=1 answers the time of the read and each row\'s version', first.statusCode === 200 && isV(cursor)
      && first.body.rows.length >= 3 && first.body.rows.every(r => isV(r.version)), first.body && { asOf: first.body.asOf, n: (first.body.rows || []).length, r0: first.body.rows && first.body.rows[0] });
    const changed = await rows('PUT', '/api/daily-rows?division=turf&id=fd-1', { projectId: 'job-a', row: { id: 'fd-1', date: '2026-12-01',
      employee: 'Test Worker One', cost_code: 'Labor', sub_code: 'Install', job_class: 'Laborer', labor_hours: '6', rate: '40', quantity: '10' } });
    const gone = await delRow('fd-2');
    ok('(a row changed and a row deleted after it)', changed.statusCode === 200 && gone.statusCode === 200, [changed.body, gone.body]);
    const f = await feed(cursor || '2026-12-01T00:00:00.000000Z', { projectId: 'job-a' });
    const ids = (f.body && f.body.rows || []).map(r => r.id);
    const r1 = (f.body && f.body.rows || []).find(r => r.id === 'fd-1');
    ok('rows: the changed row, with its version and as stored', f.statusCode === 200 && r1 && isV(r1.version) && r1.labor_hours === '6.0000'
      && r1.version === await ver('fd-1'), f.body);
    ok('…not a row untouched since before the cursor', !ids.includes('fd-3'), ids);
    ok('gone: the deleted row', Array.isArray(f.body.gone) && f.body.gone.includes('fd-2') && !f.body.gone.includes('fd-1'), f.body.gone);
    ok('asOf: later than the cursor', isV(f.body.asOf) && f.body.asOf > cursor, [cursor, f.body.asOf]);
    const all = await feed(cursor);
    ok('the whole division: the same two', all.statusCode === 200 && all.body.rows.some(r => r.id === 'fd-1') && all.body.gone.includes('fd-2'), all.body);
    const again = await feed(f.body.asOf, { projectId: 'job-a' });
    ok('read again from its asOf: the same, within the two minutes read again (a late commit is not missed)',
      again.body.rows.some(r => r.id === 'fd-1') && again.body.gone.includes('fd-2'), again.body);
  });

  await section('[2] the feed at each level; one job; present and deleted; the overlap; too many; a bad cursor', async () => {
    const cursor = await nowVersion();
    await sqlRow('ft-1', { job: 'job-b', rate: 40, hours: 8 });
    await sqlRow('ft-2', { job: 'job-c' });
    await sqlRow('ft-3', { job: 'job-c', ago: 3600 });
    await delRow('ft-3');
    await sqlRow('ft-k1', { job: 'job-k', division: 'kiewit' });
    const l3 = await feed(cursor, { as: 't_l3', projectId: 'job-b' });
    const l3r = l3.body.rows.find(r => r.id === 'ft-1');
    ok('level 3: the money as stored, no moneyHidden', l3.statusCode === 200 && l3r && l3r.rate === '40.0000' && !l3.body.moneyHidden, l3.body);
    const l2 = await feed(cursor, { as: 't_l2', projectId: 'job-b' });
    const l2r = l2.body.rows.find(r => r.id === 'ft-1');
    ok('level 2: no money, its "no price on file" flags, moneyHidden', l2.statusCode === 200 && l2r && !hasAny(l2r, MONEY)
      && l2r.noPrice && l2.body.moneyHidden === true && l2r.employee === 'Test Worker One', l2.body);
    const s = await feed(cursor, { as: 't_sales', projectId: 'job-b' });
    const sr = s.body.rows.find(r => r.id === 'ft-1');
    ok('sales: no money and nobody who worked', s.statusCode === 200 && sr && !hasAny(sr, MONEY) && !hasAny(sr, PEOPLE_KEYS), s.body);
    const k = await feed(cursor, { as: 'k_l1', division: 'kiewit' });
    const kr = k.body.rows.find(r => r.id === 'ft-k1');
    ok('Kiewit level 1: no money', k.statusCode === 200 && kr && !hasAny(kr, MONEY) && k.body.moneyHidden === true, k.body);
    const b = await feed(cursor, { projectId: 'job-b' });
    ok('one job: its rows only, and only its deleted rows', b.body.rows.every(r => r._projectId === 'job-b')
      && !b.body.rows.some(r => r.id === 'ft-2') && !b.body.gone.includes('ft-3'), b.body);
    const c = await feed(cursor, { projectId: 'job-c' });
    ok('…the other job: its row and its deleted row', c.body.rows.some(r => r.id === 'ft-2') && c.body.gone.includes('ft-3'), c.body);
    // A row there again while its tombstone stands: the row, never also gone.
    await sqlRow('ft-4', { job: 'job-c' });
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
             VALUES ($1, 'daily_row', 'turf', 'ft-4', 'turf', 'deleted', '{"project_id":"job-c"}'::jsonb, 'test.admin', 'daily-delete')`, [CO]);
    const c2 = await feed(cursor, { projectId: 'job-c' });
    ok('a row there and tombstoned: in rows only', c2.body.rows.some(r => r.id === 'ft-4') && !c2.body.gone.includes('ft-4'), c2.body);
    await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND record_id = 'ft-4'`, [CO]);
    // The overlap: 90 s before the cursor is read again, 150 s is not.
    await sqlRow('ft-5', { job: 'job-d' });
    await sqlRow('ft-6', { job: 'job-d' });
    await q(`UPDATE daily_tracking SET updated_at = $2::timestamptz - interval '90 seconds' WHERE company_code = $1 AND row_id = 'ft-5'`, [CO, cursor]);
    await q(`UPDATE daily_tracking SET updated_at = $2::timestamptz - interval '150 seconds' WHERE company_code = $1 AND row_id = 'ft-6'`, [CO, cursor]);
    const d = await feed(cursor, { projectId: 'job-d' });
    ok('a row written 90 s before the cursor is in it; 150 s before is not', d.body.rows.some(r => r.id === 'ft-5') && !d.body.rows.some(r => r.id === 'ft-6'), d.body.rows.map(r => r.id));
    // 2,001 rows of one job: too many to send.
    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, labor_hours, rate, quantity)
             SELECT 'ft-many-' || g, 'job-e', $1, 'turf', '2026-12-01', 'Test Worker One', 1, 40, 1 FROM generate_series(1, 2001) g`, [CO]);
    const many = await feed(cursor, { projectId: 'job-e' });
    ok('2,001 rows: { tooMany, asOf } and nothing else', many.statusCode === 200 && many.body.tooMany === true && isV(many.body.asOf)
      && !many.body.rows && !many.body.gone, Object.keys(many.body || {}));
    await q(`DELETE FROM daily_tracking WHERE company_code = $1 AND project_id = 'job-e'`, [CO]);
    const two = await feed(cursor, { projectId: 'job-e' });
    ok('…none: an empty answer with its asOf', two.body.rows.length === 0 && two.body.gone.length === 0 && isV(two.body.asOf), two.body);
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, via)
             SELECT $1, 'daily_row', 'turf', 'ft-gone-' || g, 'turf', 'deleted', '{"project_id":"job-f"}'::jsonb, 'daily-delete'
             FROM generate_series(1, 2001) g`, [CO]);
    const manyGone = await feed(cursor, { projectId: 'job-f' });
    ok('2,001 deleted ids: tooMany too', manyGone.body.tooMany === true && isV(manyGone.body.asOf), Object.keys(manyGone.body || {}));
    await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND record_id LIKE 'ft-gone-%'`, [CO]);
    for (const bad of ['2026-12-01', 'yesterday', '2026-13-01T00:00:00.000000Z', '']) {
      const r = await feed(bad);
      ok(`a cursor this server never gave ("${bad}"): 400`, r.statusCode === 400, [r.statusCode, r.body]);
    }
    // A receipt is never a deleted row.
    const rr = await patch('ft-2', { quantity: 12 });
    const g = await feed(cursor);
    ok('a request\'s receipt is never in gone', rr.statusCode === 200 && !g.body.gone.some(id => /test-rid/.test(id)), g.body.gone.slice(0, 5));
  });

  await section('[3] rows an order took away are in gone for their job', async () => {
    const cursor = await nowVersion();
    await sqlRow('or-1', { job: 'job-b', type: 'Material', po: 'PO-0300', cost: 'Materials', sub: 'Sod' });
    await sqlRow('or-2', { job: 'job-b', po: 'PO-0301', cost: 'Materials', sub: 'Sod' });
    // An order's rows, as po-sync deletes them (its parent the order)...
    const n = await poSync.deleteOrderRows(SQL, { companyCode: CO, division: 'turf', rowIds: ['or-1'], jobs: ['job-b'], poNums: ['PO-0300'],
      tomb: { by: 'test.admin', via: 'po-delete', parentId: 'po-300' } });
    // ...and as the full-list save's orphan sweep does (purchase-orders.js
    // _syncPOs: no parent).
    await q(`WITH d AS (DELETE FROM daily_tracking WHERE company_code = $1 AND row_id = 'or-2'
                        RETURNING row_id, division, po_num, to_jsonb(daily_tracking.*) AS snap)
             INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, po_number, snapshot, deleted_by, via)
             SELECT $1, 'daily_row', d.division, d.row_id, d.division, 'deleted', d.po_num, d.snap, 'test.admin', 'po-put' FROM d`, [CO]);
    const t1 = await tombOf('or-1'), t2 = await tombOf('or-2');
    ok('(one with its order as parent, one with none)', n === 1 && t1 && t1.parent_id === 'po-300' && t2 && t2.parent_id === null, [n, t1 && t1.parent_id, t2 && t2.parent_id]);
    const f = await feed(cursor, { projectId: 'job-b' });
    ok('both are in gone for their job (read by the job the row was on, not the parent)', f.body.gone.includes('or-1') && f.body.gone.includes('or-2'), f.body.gone);
    const other = await feed(cursor, { projectId: 'job-c' });
    ok('…and not for another job', !other.body.gone.includes('or-1') && !other.body.gone.includes('or-2'), other.body.gone);
  });

  await section('[4] a GET without the new parameters answers as it always did, at every level (guard)', async () => {
    await sqlRow('gd-1', { job: 'job-c' });
    for (const as of ['admin', 't_l3', 't_l2', 't_sales', 'k_l1']) {
      const division = as === 'k_l1' ? 'kiewit' : 'turf';
      for (const qs of ['', '&projectId=job-c', '&since=2026-11-01', '&projectId=job-c&since=2026-11-01']) {
        const plain = await rows('GET', `/api/daily-rows?division=${division}${qs}`, null, { as });
        const withAsOf = await rows('GET', `/api/daily-rows?division=${division}${qs}&asOf=1`, null, { as });
        const keys = Object.keys(plain.body || {}).sort().join(',');
        const below = as !== 'admin' && as !== 't_l3';
        const strip = b => JSON.stringify((b.rows || []).map(r => { const c = Object.assign({}, r); delete c.version; return c; }));
        ok(`${as}${qs || ' (no filter)'}: keys ${below ? 'hasMore,moneyHidden,rows' : 'hasMore,rows'}, no version, no asOf; the asOf read the same rows`,
          plain.statusCode === 200 && keys === (below ? 'hasMore,moneyHidden,rows' : 'hasMore,rows')
            && !(plain.body.rows || []).some(r => 'version' in r)
            && withAsOf.statusCode === 200 && strip(withAsOf.body) === strip(plain.body) && withAsOf.body.hasMore === plain.body.hasMore,
          [keys, plain.statusCode, withAsOf.statusCode]);
      }
    }
    const t = await rows('GET', '/api/daily-rows?division=turf&trucking=1&asOf=1', null, {});
    ok('with trucking=1, asOf is not read (the payroll trucking answer as it was)', t.statusCode === 200 && !('asOf' in t.body), Object.keys(t.body || {}));
  });

  await section('[5] the field edit at level 2 stores the field and moves the version', async () => {
    await sqlRow('pt-1', { ago: 60 });
    const v0 = await ver('pt-1');
    const rid = newRid();
    const r = await patch('pt-1', { labor_hours: 6 }, { as: 't_l2', rid, expect: v0 });
    const row = await rowById('pt-1');
    ok('200, the hours stored', r.statusCode === 200 && r.body.ok === true && num(row.labor_hours) === 6, [r.statusCode, r.body]);
    ok('a new version, later than the one read, as stored', isV(r.body.version) && r.body.version > v0 && r.body.version === await ver('pt-1'), [v0, r.body.version]);
    ok('the answer: the row without its money (level 2), its rate kept as stored', r.body.row && r.body.row.labor_hours === '6.0000'
      && !hasAny(r.body.row, MONEY) && num(row.rate) === 40, r.body.row);
    const rc = await receiptOf(rid);
    ok('its receipt: the login, the request, what it did', rc && rc.deleted_by === 'test.l2' && rc.snapshot.op === 'patch'
      && rc.snapshot.id === 'pt-1' && rc.snapshot.results && rc.snapshot.results.version === r.body.version, rc && rc.snapshot);
    ok('the other fields untouched', row.employee === 'Test Worker One' && num(row.quantity) === 10 && row.sub_code === 'Install', row);
  });

  await section('[6] the field edit\'s money: the server prices below level 3; level 3 names it', async () => {
    await sqlRow('pr-1', { job: 'job-p', rate: 60 });
    const a = await patch('pr-1', { employee: 'Test Worker Two' }, { as: 't_l2' });
    ok('level 2, a new employee on a prevailing-wage job: the list\'s prevailing rate', a.statusCode === 200 && num((await rowById('pr-1')).rate) === 70, [a.statusCode, a.body]);
    ok('…and no money in the answer', a.body.row && !hasAny(a.body.row, MONEY) && JSON.stringify(a.body).indexOf('"rate"') === -1, a.body);
    await sqlRow('pr-2', { job: 'job-a', rate: 40 });
    await patch('pr-2', { employee: 'Test Worker Two' }, { as: 't_l2' });
    ok('…on a job without it: the list\'s other rate', num((await rowById('pr-2')).rate) === 50);
    const before = await ver('pr-2');
    for (const [k, v] of [['total_cost', 500], ['equip_total_override', 500], ['rate', 99], ['unit_cost', 3], ['material_cost', 30], ['equip_unit_cost', 9], ['po_num', 'PO-0100']]) {
      const rid = newRid();
      const r = await patch('pr-2', { quantity: 11, [k]: v }, { as: 't_l2', rid });
      ok(`level 2 naming ${k}: 403, nothing written, no receipt`, r.statusCode === 403 && await ver('pr-2') === before && !(await receiptOf(rid)), [r.statusCode, r.body]);
    }
    const po0 = await patch('pr-2', { po_num: '' }, { as: 't_l2' });
    ok('…a PO # even unchanged (blank): 403', po0.statusCode === 403, po0.body);
    for (const as of ['t_l2', 't_l3', 'admin']) {
      for (const k of ['total_cost_override', 'num_laborers']) {
        const r = await patch('pr-2', { [k]: 5 }, { as });
        ok(`${as} naming ${k}: 400, named`, r.statusCode === 400 && JSON.stringify(r.body).includes(k) && await ver('pr-2') === before, [r.statusCode, r.body]);
      }
    }
    for (const k of ['total_cost', 'equip_total_override']) {
      const r = await patch('pr-2', { [k]: 5 }, { as: 't_l3' });
      ok(`level 3 naming ${k}: 400 (no edit writes it), nothing written`, r.statusCode === 400 && await ver('pr-2') === before, [r.statusCode, r.body]);
    }
    for (const k of ['id', 'row_id', 'project_id', 'division', 'timesheet_entry_id', 'created_at', 'updated_at', 'notes', 'noPrice', 'costFree']) {
      const r = await patch('pr-2', { [k]: 'x' }, { as: 't_l3' });
      ok(`${k}: 400`, r.statusCode === 400, [r.statusCode, r.body]);
    }
    const blank = await patch('pr-2', { date: '' }, { as: 't_l3' });
    const empty = await patch('pr-2', {}, { as: 't_l3' });
    const bad = await patch('pr-2', { labor_hours: 'eight' }, { as: 't_l3' });
    ok('a blank date, no fields, a number that is not one: 400 each', blank.statusCode === 400 && empty.statusCode === 400 && bad.statusCode === 400,
      [blank.statusCode, empty.statusCode, bad.statusCode]);
    // Level 3: money named stored as sent; money not named follows the rules.
    await sqlRow('pr-3', { job: 'job-a', rate: 40 });
    const n1 = await patch('pr-3', { rate: 55 }, { as: 't_l3' });
    ok('level 3 naming the rate: stored as sent, answered', n1.statusCode === 200 && num((await rowById('pr-3')).rate) === 55 && n1.body.row.rate === '55.0000', n1.body);
    await patch('pr-3', { employee: 'Test Worker Two' }, { as: 't_l3' });
    ok('level 3 changing the employee, no rate named: the list\'s rate, as the page would fill it', num((await rowById('pr-3')).rate) === 50);
    await patch('pr-3', { employee: 'Test Worker One', rate: 45 }, { as: 't_l3' });
    ok('…with a rate named: the rate named', num((await rowById('pr-3')).rate) === 45);
    await patch('pr-3', { labor_hours: 7 }, { as: 't_l3' });
    ok('…an edit that changes no input of a price: the price kept', num((await rowById('pr-3')).rate) === 45);
    // A machine, a material, a truck.
    await sqlRow('pr-4', { employee: null, cls: null, hours: 0, rate: 0, equipment: 'Test Loader', eqHours: 4, eqCost: 100 });
    await patch('pr-4', { equipment: 'Test Roller' }, { as: 't_l2' });
    ok('level 2 changing the machine: the list\'s price for it', num((await rowById('pr-4')).equip_unit_cost) === 80);
    await sqlRow('pr-5', { employee: null, cls: null, hours: 0, rate: 0, material: 'Test Sod', units: 10, unitCost: 5, matCost: 50, cost: 'Materials', sub: 'Sod' });
    await patch('pr-5', { units_purchased: 20 }, { as: 't_l2' });
    ok('level 2 changing the units: the material cost from its unit cost', num((await rowById('pr-5')).material_cost) === 100);
    await patch('pr-5', { unit_cost: 6 }, { as: 't_l3' });
    ok('level 3 changing the unit cost alone: the material cost follows', num((await rowById('pr-5')).material_cost) === 120);
    await sqlRow('pr-6', { employee: 'Test Driver', cls: 'Trucking', hours: 0, rate: 0, equipment: 'Test Truck', eqHours: 4, eqCost: 0 });
    await addTicket('tr-pr6', 'pr-6', { rate: '100' });
    await patch('pr-6', { equip_hours: 5 }, { as: 't_l2' });
    ok('a truck\'s row: its ticket\'s rate', num((await rowById('pr-6')).equip_unit_cost) === 100, await rowById('pr-6'));
    const keeper = await patch('pr-6', { equip_hours: 6 }, { as: 't_l2' });
    ok('a level 2 edit answers which prices are missing (noPrice), as the PUT does', keeper.statusCode === 200 && keeper.body.noPrice && keeper.body.noPrice['pr-6'], keeper.body);
  });

  await section('[7] the field edit on a version: a write in between refuses it', async () => {
    await sqlRow('ex-1', { ago: 60 });
    const v0 = await ver('ex-1');
    opsHooks._beforeWrite = async () => {
      opsHooks._beforeWrite = null;
      await q(`UPDATE daily_tracking SET quantity = 99, updated_at = NOW() WHERE company_code = $1 AND row_id = 'ex-1'`, [CO]);
    };
    const rid = newRid();
    const r = await patch('ex-1', { labor_hours: 5 }, { as: 't_l2', rid, expect: v0 });
    const row = await rowById('ex-1');
    ok('409 Conflict, stale, with the row as stored now and its version', r.statusCode === 409 && r.body.error === 'Conflict' && r.body.status === 'stale'
      && r.body.row && r.body.row.quantity === '99.0000' && r.body.version === await ver('ex-1') && !hasAny(r.body.row, MONEY), r.body);
    ok('nothing written by the edit, no receipt', num(row.labor_hours) === 8 && num(row.quantity) === 99 && !(await receiptOf(rid)), row);
    const stale = await patch('ex-1', { labor_hours: 5 }, { as: 't_l2', expect: v0 });
    ok('a version long gone: the same 409', stale.statusCode === 409 && stale.body.status === 'stale', stale.body);
    opsHooks._beforeWrite = async () => {
      opsHooks._beforeWrite = null;
      await q(`UPDATE daily_tracking SET quantity = 77, updated_at = NOW() WHERE company_code = $1 AND row_id = 'ex-1'`, [CO]);
    };
    const r2 = await patch('ex-1', { labor_hours: 5 }, { as: 't_l2' });
    const row2 = await rowById('ex-1');
    ok('without expect: it lands over it, the other write\'s field kept', r2.statusCode === 200 && num(row2.labor_hours) === 5 && num(row2.quantity) === 77, [r2.body, row2]);
  });

  await section('[8] the field edit never puts a row back', async () => {
    await sqlRow('nr-1');
    await delRow('nr-1');
    const r = await patch('nr-1', { labor_hours: 3 });
    ok('a deleted row: 409 Deleted, still gone', r.statusCode === 409 && r.body.error === 'Conflict' && r.body.status === 'Deleted' && !(await anyRow('nr-1')), r.body);
    const n = await patch('nr-never', { labor_hours: 3 });
    ok('a row that never was: 404, none made', n.statusCode === 404 && !(await anyRow('nr-never')), n.body);
  });

  await section('[9] the field edit of a row payroll approved', async () => {
    await sqlRow('ts900-1-0-test', { job: 'job-a' });
    const r = await patch('ts900-1-0-test', { sub_code: 'Edging', quantity: 12 }, { as: 't_l3' });
    const row = await rowById('ts900-1-0-test');
    ok('its sub code and quantity land', r.statusCode === 200 && row.sub_code === 'Edging' && num(row.quantity) === 12, r.body);
    const v = await ver('ts900-1-0-test');
    const h = await patch('ts900-1-0-test', { labor_hours: 4 }, { as: 't_l3' });
    ok('its hours: 403 in payroll\'s words, nothing written', h.statusCode === 403 && h.body.error === PAYROLL_EDIT && await ver('ts900-1-0-test') === v, h.body);
    const d = await remove('ts900-1-0-test');
    ok('a delete of it: refused in the DELETE\'s payroll words, still there', d.statusCode === 409 && d.body.error === PAYROLL_DELETE && Boolean(await rowById('ts900-1-0-test')), d.body);
  });

  await section('[10] the delete with everything that goes with it, and the job page\'s two writes', async () => {
    const order = await makeOrder('po-100', 'PO-0100', [LINE('ln-1')]);
    const R = String(lineOf(order, 'ln-1').po_row_id);
    await addTicket('tr-1', R);
    await addInventory('inv-1', R);
    ok('(an order\'s delivery, its row, a ticket and an inventory entry linked to it)', Boolean(await rowById(R)) && (await deliveriesOf('po-100', 'ln-1')).length === 1, R);
    const rid = newRid();
    const r = await remove(R, { as: 'admin', rid });
    ok('one call: ok, each part done, when', r.statusCode === 200 && r.body.status === 'ok' && r.body.parts
      && r.body.parts.delivery === 'done' && r.body.parts.ticket === 'done' && r.body.parts.inventory === 'done' && isV(r.body.deletedAt), r.body);
    const t = await tombOf(R);
    ok('the row gone, with its tombstone (what it was linked to, its job readable)', !(await anyRow(R)) && t && t.via === 'daily-remove'
      && t.snapshot._links && t.snapshot._links.rid === rid && t.snapshot.project_id === 'job-a'
      && t.snapshot._links.lines.length === 1 && t.snapshot._links.lines[0].orderId === 'po-100' && t.snapshot._links.lines[0].raised === true
      && t.snapshot._links.ticket.id === 'tr-1' && t.snapshot._links.inventory.id === 'inv-1', t && t.snapshot);
    const after = await orderOf('po-100');
    const lt = await lineTomb('po-100', 'ln-1');
    ok('the delivery gone from its order, with its own tombstone (its job and codes)', !lineOf(after, 'ln-1') && lt && lt.via === 'daily-remove'
      && lt.parent_id === 'po-100' && lt.deleted_by === 'test.admin' && lt.snapshot.charged_to && lt.snapshot.charged_to.project_id === 'job-a', [after && after.lines, lt]);
    ok('…and from po_deliveries', (await deliveriesOf('po-100', 'ln-1')).length === 0);
    ok('the ticket and the inventory entry let go of it (the ticket\'s mirror too)', (await ticketOf('tr-1')).tr_row_id === null
      && (await ticketMirror('tr-1')).tr_row_id === null && (await inventoryOf('inv-1')).inv_row_id === null);
    const rc = await receiptOf(rid);
    ok('its receipt, with what was done', rc && rc.snapshot.op === 'remove' && rc.snapshot.results.parts.delivery === 'done', rc && rc.snapshot);
    ok('the answer carries the order as it is now (for the page to take on)', r.body.po && r.body.po.orders && r.body.po.orders[0].id === 'po-100', r.body.po);
    // The job page (build 8) deletes such a row with two writes: the row,
    // then the order without the delivery. The second failing leaves the
    // delivery on the order with no row: the split the composite closes.
    const o2 = await makeOrder('po-101', 'PO-0101', [LINE('ln-2')]);
    const R2 = String(lineOf(o2, 'ln-2').po_row_id);
    const d = await delRow(R2);
    // (the order's save fails here, and is never sent)
    const split = await orderOf('po-101');
    ok('the page\'s two writes, the second failing: the row gone, the delivery still on the order with no row (the split)',
      d.statusCode === 200 && !(await anyRow(R2)) && lineOf(split, 'ln-2') && lineOf(split, 'ln-2').po_row_id == null
        && (await deliveriesOf('po-101', 'ln-2')).length === 1, split && split.lines);
  });

  await section('[11] the Undo', async () => {
    // A row with no order.
    await sqlRow('un-1');
    await addTicket('tr-u1', 'un-1');
    await addInventory('inv-u1', 'un-1');
    const was = await rowById('un-1');
    const rm = newRid();
    const r1 = await remove('un-1', { as: 't_l3', rid: rm });
    ok('(deleted with its links)', r1.statusCode === 200 && !(await anyRow('un-1')) && (await ticketOf('tr-u1')).tr_row_id === null, r1.body);
    const rs = newRid();
    const b1 = await restore('un-1', rm, { as: 't_l3', rid: rs });
    const back = await rowById('un-1');
    ok('the remover\'s Undo: ok, the row back as it was', b1.statusCode === 200 && b1.body.status === 'ok' && back
      && back.employee === 'Test Worker One' && num(back.rate) === 40 && back.project_id === 'job-a', [b1.statusCode, b1.body]);
    ok('…its creation time kept, a fresh serial id, a new version', back && new Date(back.created_at).getTime() === new Date(was.created_at).getTime()
      && Number(back.id) !== Number(was.id) && isV(b1.body.version) && b1.body.version === await ver('un-1'), [was.created_at, back && back.created_at, was.id, back && back.id]);
    ok('…its tombstone lifted, the ticket and the inventory entry pointing at it again', !(await tombOf('un-1'))
      && (await ticketOf('tr-u1')).tr_row_id === 'un-1' && (await ticketMirror('tr-u1')).tr_row_id === 'un-1'
      && (await inventoryOf('inv-u1')).inv_row_id === 'un-1' && b1.body.parts.ticket === 'linked' && b1.body.parts.inventory === 'linked', b1.body.parts);
    ok('…its receipt', (await receiptOf(rs)) && (await receiptOf(rs)).snapshot.of === rm);
    const again = await restore('un-1', rm, { as: 't_l3' });
    ok('another Undo of the same delete afterwards: alreadyRestored, no receipt', again.statusCode === 200 && again.body.status === 'alreadyRestored', again.body);
    ok('…saying so in plain words, with nothing of the row', again.body.detail === ALREADY_RESTORED && !('row' in again.body), again.body);

    // A Daily Tracking delivery (a row naming an order's number).
    await makeOrder('po-102', 'PO-0102', [], { job: 'job-a' });
    const post = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-a', row: { id: 'un-2', date: '2026-12-01',
      field_type: 'Material', cost_code: 'Materials', sub_code: 'Sod', material: 'Test Sod', supplier: 'Test Supplier', po_num: 'PO-0102',
      units_purchased: '10', unit_cost: '5', material_cost: '50', quantity: '0' } });
    ok('(a row naming PO-0102: a Daily Tracking delivery on it)', post.statusCode === 200 && lineOf(await orderOf('po-102'), 'dr-un-2'), (await orderOf('po-102')).lines);
    const rm2 = newRid();
    await remove('un-2', { rid: rm2 });
    ok('(deleted: its Daily Tracking line went)', !lineOf(await orderOf('po-102'), 'dr-un-2'));
    const b2 = await restore('un-2', rm2);
    ok('its Undo: the row back, its Daily Tracking line recorded again', b2.statusCode === 200 && Boolean(await rowById('un-2'))
      && lineOf(await orderOf('po-102'), 'dr-un-2'), [b2.body, (await orderOf('po-102')).lines]);

    // A row a delivery raised on an order.
    const o3 = await makeOrder('po-103', 'PO-0103', [LINE('ln-3')]);
    const R3 = String(lineOf(o3, 'ln-3').po_row_id);
    await addTicket('tr-3', R3);
    const rm3 = newRid();
    await remove(R3, { rid: rm3, as: 't_l3' });
    const rs3 = newRid();
    const b3 = await restore(R3, rm3, { rid: rs3, as: 't_l3' });
    const newId = poSync.derivedRowId(rs3, 'po-103', 'ln-3');
    const o3b = await orderOf('po-103');
    ok('a raised delivery\'s row: the delivery back on its order, with a new row (the old id stays deleted)', b3.statusCode === 200
      && b3.body.status === 'ok' && b3.body.id === newId && b3.body.was === R3 && lineOf(o3b, 'ln-3') && String(lineOf(o3b, 'ln-3').po_row_id) === newId
      && Boolean(await rowById(newId)) && !(await anyRow(R3)) && Boolean(await tombOf(R3)), [b3.body, o3b && o3b.lines]);
    ok('…exactly one row for that delivery on the job; its tombstone lifted; in po_deliveries again',
      (await rowsOfOrder('PO-0103')).length === 1 && !(await lineTomb('po-103', 'ln-3')) && (await deliveriesOf('po-103', 'ln-3')).length === 1,
      await rowsOfOrder('PO-0103'));
    ok('…the ticket pointing at the new row', (await ticketOf('tr-3')).tr_row_id === newId && b3.body.parts.ticket === 'linked', [await ticketOf('tr-3'), b3.body.parts]);
    const b3again = await restore(R3, rm3, { as: 't_l3' });
    ok('another Undo of it: alreadyBack, still one row', b3again.statusCode === 200 && b3again.body.status === 'alreadyBack' && (await rowsOfOrder('PO-0103')).length === 1, b3again.body);

    // Mathis brought the delivery back first.
    const o4 = await makeOrder('po-104', 'PO-0104', [LINE('ln-4')]);
    const R4 = String(lineOf(o4, 'ln-4').po_row_id);
    const rm4 = newRid();
    await remove(R4, { rid: rm4 });
    const m4 = await mathisRestoreLine('po-104', 'ln-4', 'mathis-seed-0004');
    ok('(Mathis\'s delivery restore brings it back first)', m4.ok && lineOf(await orderOf('po-104'), 'ln-4') && (await rowsOfOrder('PO-0104')).length === 1, m4);
    const rs4 = newRid();
    const b4 = await restore(R4, rm4, { rid: rs4 });
    ok('the remover\'s Undo then: alreadyBack, nothing written, no receipt, one row for the delivery', b4.statusCode === 200 && b4.body.status === 'alreadyBack'
      && !(await receiptOf(rs4)) && (await rowsOfOrder('PO-0104')).length === 1, [b4.body, await rowsOfOrder('PO-0104')]);
    // ...and Mathis's landing between the Undo's read and its write.
    const o5 = await makeOrder('po-105', 'PO-0105', [LINE('ln-5')]);
    const R5 = String(lineOf(o5, 'ln-5').po_row_id);
    const rm5 = newRid();
    await remove(R5, { rid: rm5 });
    opsHooks._beforeWrite = async () => { opsHooks._beforeWrite = null; await mathisRestoreLine('po-105', 'ln-5', 'mathis-seed-0005'); };
    const rs5 = newRid();
    const b5 = await restore(R5, rm5, { rid: rs5 });
    ok('Mathis\'s restore landing between the Undo\'s read and its write: alreadyBack, no receipt, one row', b5.statusCode === 200
      && b5.body.status === 'alreadyBack' && !(await receiptOf(rs5)) && (await rowsOfOrder('PO-0105')).length === 1
      && (lineOf(await orderOf('po-105'), 'ln-5') || {}).po_row_id === poSync.derivedRowId('mathis-seed-0005', 'po-105', 'ln-5'), [b5.body, await rowsOfOrder('PO-0105')]);

    // Two Undos of the same delete at once.
    await makeOrder('po-106', 'PO-0106', [], { job: 'job-a' });
    await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-a', row: { id: 'un-6', date: '2026-12-01', field_type: 'Material',
      cost_code: 'Materials', sub_code: 'Sod', material: 'Test Sod', po_num: 'PO-0106', units_purchased: '10', unit_cost: '5', material_cost: '50' } });
    await addTicket('tr-6', 'un-6');
    const rm6 = newRid();
    await remove('un-6', { rid: rm6 });
    const rsA = newRid(), rsB = newRid();
    let inner = null;
    let truckWrites = 0, orderWrites = 0;
    opsHooks._beforeWrite = async () => {
      opsHooks._beforeWrite = null;
      inner = await restore('un-6', rm6, { rid: rsB });
      sqlHook = async (text, values) => {
        if (/UPDATE app_data/.test(text) && values.includes(TRUCK)) truckWrites++;
        if (/app_data/.test(text) && /UPDATE|INSERT/.test(text) && values.includes(POKEY())) orderWrites++;
      };
    };
    const outer = await restore('un-6', rm6, { rid: rsA });
    sqlHook = null;
    ok('two Undos at once: one restores, the other answers alreadyRestored', inner && inner.body.status === 'ok' && outer.body.status === 'alreadyRestored', [inner && inner.body, outer.body]);
    ok('…one receipt; no second re-link, no second order sync', Boolean(await receiptOf(rsB)) && !(await receiptOf(rsA)) && truckWrites === 0 && orderWrites === 0
      && (await ticketOf('tr-6')).tr_row_id === 'un-6' && (await q(`SELECT count(*)::int AS n FROM daily_tracking WHERE row_id = 'un-6'`))[0].n === 1, [truckWrites, orderWrites]);
    // ...and at once for real, from two connections.
    await sqlRow('un-6b');
    const rm6b = newRid();
    await remove('un-6b', { rid: rm6b });
    const [c1, c2] = await Promise.all([restore('un-6b', rm6b), restore('un-6b', rm6b)]);
    const statuses = [c1.body.status, c2.body.status].sort().join(',');
    ok('two at once from two connections: one ok, one alreadyRestored, the row there once', statuses === 'alreadyRestored,ok'
      && (await q(`SELECT count(*)::int AS n FROM daily_tracking WHERE row_id = 'un-6b'`))[0].n === 1, [c1.body, c2.body]);

    // An Undo held between its two reads (the row: not there; then its
    // tombstone) while another send of the Undo lands: the other's statement
    // puts the row in and lifts the tombstone, so this one finds neither. It
    // reads again and says the row is back, never 'cannot be brought back'.
    const holdAtTomb = (id, during) => {
      sqlHook = async (text, values) => {
        if (/SELECT record_id, via, snapshot, deleted_by, po_number/.test(text) && values.includes(id)) {
          sqlHook = null;
          await during();
        }
      };
    };
    const countOf = async id => (await q('SELECT count(*)::int AS n FROM daily_tracking WHERE row_id = $1', [id]))[0].n;
    await sqlRow('un-6c');
    await addTicket('tr-6c', 'un-6c');
    const rm6c = newRid(), rs6cA = newRid(), rs6cB = newRid();
    await remove('un-6c', { rid: rm6c });
    let first6c = null;
    holdAtTomb('un-6c', async () => { first6c = await restore('un-6c', rm6c, { rid: rs6cA }); });
    const second6c = await restore('un-6c', rm6c, { rid: rs6cB });
    sqlHook = null;
    ok('another Undo landing between an Undo\'s row read and its tombstone read: that one answers alreadyRestored, in plain words',
      first6c && first6c.body.status === 'ok' && second6c.statusCode === 200 && second6c.body.status === 'alreadyRestored'
        && second6c.body.detail === ALREADY_RESTORED && second6c.body.id === 'un-6c', [first6c && first6c.body, second6c.statusCode, second6c.body]);
    ok('…no receipt of its own, nothing of the row in it, the row there once, the ticket on it', !(await receiptOf(rs6cB)) && Boolean(await receiptOf(rs6cA))
      && !('row' in second6c.body) && (await countOf('un-6c')) === 1 && (await ticketOf('tr-6c')).tr_row_id === 'un-6c', [second6c.body, await countOf('un-6c')]);
    // The same Undo sent twice (one rid), the second held there.
    await sqlRow('un-6d');
    const rm6d = newRid(), rs6d = newRid();
    await remove('un-6d', { rid: rm6d });
    let first6d = null;
    holdAtTomb('un-6d', async () => { first6d = await restore('un-6d', rm6d, { rid: rs6d }); });
    const second6d = await restore('un-6d', rm6d, { rid: rs6d });
    sqlHook = null;
    ok('the same Undo sent twice, the second held between its reads: the first one\'s answer, replayed',
      first6d && first6d.body.status === 'ok' && second6d.statusCode === 200 && second6d.body.status === 'ok' && second6d.body.replayed === true
        && second6d.body.id === 'un-6d' && isV(second6d.body.version) && second6d.body.version === first6d.body.version, [first6d && first6d.body, second6d.statusCode, second6d.body]);
    ok('…one receipt, the row there once', Boolean(await receiptOf(rs6d)) && (await countOf('un-6d')) === 1);
    // ...at level 2: the replay shows no money and no inventory entry.
    await sqlRow('un-6e');
    await addInventory('inv-6e', 'un-6e');
    const rm6e = newRid(), rs6e = newRid(), rs6e2 = newRid();
    await remove('un-6e', { rid: rm6e, as: 't_l2' });
    let first6e = null;
    holdAtTomb('un-6e', async () => { first6e = await restore('un-6e', rm6e, { rid: rs6e, as: 't_l2' }); });
    const second6e = await restore('un-6e', rm6e, { rid: rs6e, as: 't_l2' });
    sqlHook = null;
    const keys6e = keysIn(second6e.body);
    ok('…at level 2: replayed with the row but no money anywhere, and no inventory part', first6e && first6e.body.status === 'ok'
      && second6e.statusCode === 200 && second6e.body.replayed === true && second6e.body.row && second6e.body.row.id === 'un-6e'
      && !MONEY.some(k => keys6e.has(k)) && !keys6e.has('inventory') && JSON.stringify(second6e.body).indexOf('inventory') === -1
      && (await inventoryOf('inv-6e')).inv_row_id === 'un-6e', [first6e && first6e.body, second6e.body]);
    const third6e = await restore('un-6e', rm6e, { rid: rs6e2, as: 't_l2' });
    ok('…and a level 2\'s other Undo of it: alreadyRestored with no row, no money', third6e.statusCode === 200 && third6e.body.status === 'alreadyRestored'
      && !('row' in third6e.body) && !MONEY.some(k => keysIn(third6e.body).has(k)), third6e.body);
    // The id written again by another way between the reads (no Undo of this
    // remove): refused as on the job, never the other way's row undone.
    await sqlRow('un-6f');
    const rm6f = newRid(), rs6f = newRid();
    await remove('un-6f', { rid: rm6f });
    holdAtTomb('un-6f', async () => {
      await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = 'un-6f'`, [CO]);
      await sqlRow('un-6f', { hours: 3 });
    });
    const r6f = await restore('un-6f', rm6f, { rid: rs6f });
    sqlHook = null;
    ok('the id written again by another way between the reads: refused as on the job, in words; nothing written, no receipt',
      r6f.statusCode === 409 && r6f.body.error === 'Refused' && /nothing to bring back/.test(r6f.body.detail) && r6f.body.detail !== NOT_BACK
        && !(await receiptOf(rs6f)) && (await countOf('un-6f')) === 1 && num((await rowById('un-6f')).labor_hours) === 3, [r6f.statusCode, r6f.body]);
    // Neither there when read again: it cannot be brought back (as before).
    await sqlRow('un-6g');
    const rm6g = newRid(), rs6g = newRid();
    await remove('un-6g', { rid: rm6g });
    holdAtTomb('un-6g', async () => {
      await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = 'un-6g'`, [CO]);
    });
    const r6g = await restore('un-6g', rm6g, { rid: rs6g });
    sqlHook = null;
    ok('the tombstone gone between the reads and no row: cannot be brought back, in words, nothing written', r6g.statusCode === 409
      && r6g.body.error === 'Refused' && r6g.body.detail === NOT_BACK && !(await receiptOf(rs6g)) && !(await anyRow('un-6g')), [r6g.statusCode, r6g.body]);

    // Level 2.
    await sqlRow('un-7');
    await addInventory('inv-u7', 'un-7');
    await addTicket('tr-u7', 'un-7');
    const rm7 = newRid();
    const d7 = await remove('un-7', { rid: rm7, as: 't_l2' });
    ok('a level 2\'s delete: no inventory part', d7.statusCode === 200 && d7.body.parts && !('inventory' in d7.body.parts)
      && JSON.stringify(d7.body).indexOf('inventory') === -1 && (await inventoryOf('inv-u7')).inv_row_id === null, d7.body);
    const b7 = await restore('un-7', rm7, { as: 't_l2' });
    ok('its Undo: no inventory part, no money, though the entry points at the row again', b7.statusCode === 200 && b7.body.status === 'ok'
      && !('inventory' in b7.body.parts) && JSON.stringify(b7.body).indexOf('inventory') === -1 && !hasAny(b7.body.row, MONEY)
      && (await inventoryOf('inv-u7')).inv_row_id === 'un-7' && b7.body.parts.ticket === 'linked', b7.body);

    // Refusals: nothing written, no receipt.
    const refusedWith = async (label, id, of, opts, words) => {
      const rid = newRid();
      const r = await restore(id, of, { ...opts, rid });
      ok(label, r.statusCode === 409 && r.body.error === 'Refused' && (!words || r.body.detail === words || (words instanceof RegExp && words.test(r.body.detail)))
        && !(await receiptOf(rid)), [r.statusCode, r.body]);
      return r;
    };
    await sqlRow('un-8');
    const rm8 = newRid();
    await remove('un-8', { rid: rm8 });
    await sqlRow('un-8');   // back on the job by some other way
    await refusedWith('the row on the job already (not by an Undo): refused', 'un-8', rm8, {}, /nothing to bring back/);
    await sqlRow('un-9');
    const rm9 = newRid();
    await remove('un-9', { rid: rm9 });
    await q(`DELETE FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = 'un-9'`, [CO]);
    await refusedWith('no tombstone: refused, nothing put back', 'un-9', rm9, {});
    ok('…(still not there)', !(await anyRow('un-9')));
    const renewed = [
      ['a delete of the row since (DELETE ?id)', async id => { await sqlRow(id); await delRow(id); }],
      ['its order\'s delete of it since (po-sync)', async id => {
        await sqlRow(id, { type: 'Material', po: 'PO-0999', cost: 'Materials', sub: 'Sod' });
        await poSync.deleteOrderRows(SQL, { companyCode: CO, division: 'turf', rowIds: [id], jobs: ['job-a'], poNums: ['PO-0999'],
          tomb: { by: 'test.admin', via: 'po-delete', parentId: 'po-x' } });
      }],
      ['a bulk delete since', async id => { await sqlRow(id, { job: 'job-f' }); await rows('DELETE', '/api/daily-rows?division=turf&projectId=job-f', null, {}); }],
      ['a job delete since', async id => { await q(`UPDATE record_tombstones SET via = 'job-delete', snapshot = snapshot - '_links' WHERE company_code = $1 AND record_id = $2`, [CO, id]); }],
      ['payroll since', async id => { await q(`UPDATE record_tombstones SET via = 'payroll-unapprove', snapshot = snapshot - '_links' WHERE company_code = $1 AND record_id = $2`, [CO, id]); }],
    ];
    let k = 0;
    for (const [label, renew] of renewed) {
      const id = 'un-10-' + (++k);
      await sqlRow(id, { job: label.includes('bulk') ? 'job-f' : 'job-a' });
      const rm = newRid();
      await remove(id, { rid: rm });
      await renew(id);
      await refusedWith(`a tombstone from ${label}: refused`, id, rm, {}, /deleted again/);
      ok('…(still gone)', !(await anyRow(id)));
    }
    await sqlRow('un-11');
    const rm11 = newRid();
    await remove('un-11', { rid: rm11, as: 't_l3' });
    await refusedWith('another login\'s delete: refused', 'un-11', rm11, { as: 't_l3b' }, /Only whoever deleted/);
    await sqlRow('un-12');
    const rm12 = newRid();
    await remove('un-12', { rid: rm12 });
    await q(`UPDATE record_tombstones SET deleted_at = NOW() - interval '25 hours' WHERE company_code = $1 AND kind = 'daily_req' AND record_id = $2`, [CO, rm12]);
    await refusedWith('a delete 25 hours old: refused', 'un-12', rm12, {}, /more than 24 hours/);
    const prid = newRid();
    await sqlRow('un-13');
    await patch('un-13', { quantity: 3 }, { rid: prid });
    const rm13 = newRid();
    await remove('un-13', { rid: rm13 });
    await refusedWith('`of` naming another request (a field edit): refused', 'un-13', prid, {}, /Only whoever deleted/);
    await refusedWith('`of` naming another row\'s delete: refused', 'un-13', rm12, {}, /Only whoever deleted/);
    await sqlRow('un-14', { job: 'job-later' });
    const rm14 = newRid();
    await remove('un-14', { rid: rm14 });
    await seedJob('turf', 'job-later', { archived: true, archivedAt: '2026-12-02T00:00:00Z' });
    await refusedWith('its job archived since: refused, in words', 'un-14', rm14, {}, /archived/);
    await seedJob('turf', 'job-later');
    // The order a delivery was on, deleted since.
    const o15 = await makeOrder('po-115', 'PO-0115', [LINE('ln-15')]);
    const R15 = String(lineOf(o15, 'ln-15').po_row_id);
    const rm15 = newRid();
    await remove(R15, { rid: rm15 });
    await poSync.mutatePOBlob(SQL, POKEY(), list => poSync.withTombstones(list.filter(p => p.id !== 'po-115'),
      { companyCode: CO, put: [poSync.orderTomb(list.find(p => p.id === 'po-115'), { division: 'turf', by: 'test.admin', via: 'po-delete' })] }));
    await refusedWith('a delivery\'s row whose order was deleted since: refused (restore the order first)', R15, rm15, {}, /Restore the order first/);
    ok('…nothing raised', (await rowsOfOrder('PO-0115')).length === 0);
  });

  await section('[12] the delete\'s refusals and parts left to finish', async () => {
    await sqlRow('cp-1');
    for (const as of ['t_l1', 't_sales']) {
      const rid = newRid();
      const r = await remove('cp-1', { as, rid });
      ok(`${as}: 403, nothing deleted, no receipt`, r.statusCode === 403 && Boolean(await rowById('cp-1')) && !(await receiptOf(rid)), r.body);
    }
    const o = await makeOrder('po-110', 'PO-0110', [LINE('ln-10')]);
    const R10 = String(lineOf(o, 'ln-10').po_row_id);
    await remove(R10);
    const o10 = await orderOf('po-110');
    ok('an order\'s last delivery: the order left with none, none in po_deliveries', o10 && (o10.lines || []).length === 0
      && (await q('SELECT count(*)::int AS n FROM po_deliveries WHERE company_code = $1 AND po_id = $2', [CO, 'po-110']))[0].n === 0, o10);
    // The order's list busy for every attempt.
    const busy = async (text, values) => {
      if (/UPDATE app_data/.test(text) && /updated_at = \$\d+::timestamptz/.test(text) && values.includes(POKEY())) {
        await pool.query(`UPDATE app_data SET updated_at = updated_at + interval '1 millisecond' WHERE key = $1`, [POKEY()]);
      }
    };
    const o11 = await makeOrder('po-111', 'PO-0111', [LINE('ln-11')]);
    const R11 = String(lineOf(o11, 'ln-11').po_row_id);
    sqlHook = busy;
    const l = await quietly(() => remove(R11));
    sqlHook = null;
    ok('the order busy six times: the row gone, the delivery part left', l.statusCode === 200 && l.body.status === 'ok' && l.body.parts.delivery === 'left'
      && !(await anyRow(R11)) && Boolean(lineOf(await orderOf('po-111'), 'ln-11')), l.body);
    const again = await remove(R11);
    ok('sent again (a new rid): alreadyGone, and the delivery taken off', again.statusCode === 200 && again.body.status === 'alreadyGone'
      && again.body.parts.delivery === 'done' && !lineOf(await orderOf('po-111'), 'ln-11') && Boolean(await lineTomb('po-111', 'ln-11')), again.body);
    // Left, then two saves of the order, then sent again.
    const o12 = await makeOrder('po-112', 'PO-0112', [LINE('ln-12')]);
    const R12 = String(lineOf(o12, 'ln-12').po_row_id);
    sqlHook = busy;
    const l12 = await quietly(() => remove(R12));
    sqlHook = null;
    ok('(left)', l12.body.parts && l12.body.parts.delivery === 'left', l12.body);
    const save = async note => {
      const cur = await orderOf('po-112');
      const po = JSON.parse(JSON.stringify(cur));
      po.notes = note;
      return poSync.upsertPO(SQL, { companyCode: CO, division: 'turf', po, editedFields: ['notes'], username: 'test.admin', userId: USER_IDS.admin, via: 'po-save' });
    };
    await quietly(() => save('Test note one'));
    const mid = lineOf(await orderOf('po-112'), 'ln-12');
    ok('(a save of the order: the delivery let go of the deleted row)', mid && mid.po_row_id == null, mid);
    await quietly(() => save('Test note two'));
    const late = lineOf(await orderOf('po-112'), 'ln-12');
    const N12 = late && late.po_row_id ? String(late.po_row_id) : null;
    ok('(a second save: a new row raised for it)', Boolean(N12) && N12 !== R12 && Boolean(await rowById(N12)), late);
    const fin = await remove(R12);
    const nt = N12 ? await tombOf(N12) : null;
    ok('sent again: the delivery gone by its line id, its new row deleted with a tombstone, none in po_deliveries',
      fin.statusCode === 200 && fin.body.status === 'alreadyGone' && !lineOf(await orderOf('po-112'), 'ln-12')
        && !(N12 && await anyRow(N12)) && nt && nt.via === 'daily-remove' && nt.parent_id === 'po-112'
        && (await deliveriesOf('po-112', 'ln-12')).length === 0 && (await rowsOfOrder('PO-0112')).length === 0, [fin.body, nt]);
    await sqlRow('cp-2', { rate: 40 });
    await addInventory('inv-cp2', 'cp-2');
    const l2 = await remove('cp-2', { as: 't_l2' });
    ok('level 2: no inventory part, no money', l2.statusCode === 200 && !('inventory' in l2.body.parts) && JSON.stringify(l2.body).indexOf('inventory') === -1
      && !JSON.stringify(l2.body).includes('"rate"'), l2.body);
    // Not there: nothing to do.
    const rid = newRid();
    const none = await remove('cp-never', { rid });
    ok('a row that is not there, with no tombstone: alreadyGone, nothing written, no receipt', none.statusCode === 200 && none.body.status === 'alreadyGone'
      && !(await tombOf('cp-never')) && !(await receiptOf(rid)), none.body);
    await sqlRow('cp-3');
    await addTicket('tr-cp3', 'cp-3');
    await delRow('cp-3');
    await addTicket('tr-cp3', 'cp-3');
    const other = await remove('cp-3');
    ok('a row another path deleted: alreadyGone, nothing of it touched', other.statusCode === 200 && other.body.status === 'alreadyGone'
      && !other.body.parts && (await ticketOf('tr-cp3')).tr_row_id === 'cp-3' && (await tombOf('cp-3')).via === 'daily-delete', other.body);
  });

  await section('[13] receipts: sent again, at a lower level, by another login, at once; the sweep', async () => {
    await sqlRow('rc-1');
    const rid = newRid();
    const a = await patch('rc-1', { rate: 44 }, { as: 't_l3', rid });
    const v = await ver('rc-1');
    const b = await patch('rc-1', { rate: 44 }, { as: 't_l3', rid });
    ok('the same rid again: answered from its receipt, applied once', a.statusCode === 200 && b.statusCode === 200 && b.body.replayed === true
      && b.body.version === a.body.version && await ver('rc-1') === v && b.body.row.rate === '44.0000', [a.body, b.body]);
    const other = await patch('rc-1', { rate: 44 }, { as: 't_l3b', rid });
    ok('another login\'s rid: 409 Refused', other.statusCode === 409 && other.body.error === 'Refused' && await ver('rc-1') === v, other.body);
    const diff = await patch('rc-1', { rate: 45 }, { as: 't_l3', rid });
    ok('the rid with another request: 409 Refused, nothing written', diff.statusCode === 409 && diff.body.error === 'Refused' && num((await rowById('rc-1')).rate) === 44, diff.body);
    // Two at once, from two connections.
    await sqlRow('rc-2');
    const both = newRid();
    const [x, y] = await Promise.all([patch('rc-2', { quantity: 21 }, { rid: both }), patch('rc-2', { quantity: 21 }, { rid: both })]);
    const n = (await q(`SELECT count(*)::int AS n FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_req' AND record_id = $2`, [CO, both]))[0].n;
    ok('two sends at once: both answered, one applied and one replayed, one receipt', x.statusCode === 200 && y.statusCode === 200
      && [x.body.replayed, y.body.replayed].filter(Boolean).length === 1 && n === 1 && num((await rowById('rc-2')).quantity) === 21, [x.body, y.body, n]);
    // Nothing changed: no receipt.
    const nr = newRid();
    await patch('rc-2', { quantity: 22 }, { rid: nr, expect: '2026-01-01T00:00:00.000000Z' });
    ok('a request that changed nothing (an old version) leaves no receipt', !(await receiptOf(nr)));
    // A login lowered from level 3 to level 2 replays its own requests.
    await sqlRow('rc-3', { rate: 40 });
    await addInventory('inv-rc3', 'rc-3');
    const d1 = newRid(), d2 = newRid(), d3 = newRid();
    const p1 = await patch('rc-3', { rate: 41 }, { as: 'demote', rid: d1 });
    const p2 = await remove('rc-3', { as: 'demote', rid: d2 });
    const p3 = await restore('rc-3', d2, { as: 'demote', rid: d3 });
    ok('(at level 3: the rate, the inventory part)', p1.body.row && p1.body.row.rate === '41.0000' && p2.body.parts.inventory === 'done'
      && p3.body.parts.inventory === 'linked' && p3.body.row.rate === '41.0000', [p1.body, p2.body, p3.body]);
    await q(`UPDATE users SET role = 'level2', division_roles = $2 WHERE id = $1`, [USER_IDS.demote, JSON.stringify({ turf: 'level2' })]);
    const r1 = await patch('rc-3', { rate: 41 }, { as: 'demote', rid: d1 });
    const r2 = await remove('rc-3', { as: 'demote', rid: d2 });
    const r3 = await restore('rc-3', d2, { as: 'demote', rid: d3 });
    ok('lowered to level 2, its replays: no money', r1.statusCode === 200 && r1.body.replayed && !hasAny(r1.body.row, MONEY)
      && r3.body.replayed && !hasAny(r3.body.row, MONEY), [r1.body, r3.body]);
    ok('…and no inventory part, in the delete\'s or the Undo\'s', r2.body.replayed && !('inventory' in r2.body.parts) && !('inventory' in r3.body.parts)
      && JSON.stringify([r2.body, r3.body]).indexOf('inventory') === -1, [r2.body, r3.body]);
    // A page sending a Mathis card's rid.
    const mrid = 'mathis.' + 'a'.repeat(32);
    const page = await patch('rc-2', { quantity: 23 }, { rid: mrid });
    ok('a page sending a "mathis." rid: 400, nothing written', page.statusCode === 400 && num((await rowById('rc-2')).quantity) === 21, page.body);
    const card = await patch('rc-2', { quantity: 23 }, { rid: mrid, mathis: true });
    ok('…the action layer\'s own request may', card.statusCode === 200 && (await receiptOf(mrid)).via === 'mathis', card.body);
    const noRid = await rows('PATCH', '/api/daily-rows?division=turf&id=rc-2', { fields: { quantity: 24 } }, {});
    ok('no rid: 400, nothing written', noRid.statusCode === 400 && num((await rowById('rc-2')).quantity) === 23, [noRid.statusCode, noRid.body]);
    for (const badRid of [null, '', 'x'.repeat(201), 'has space', 'semi;colon', 42]) {
      const r = await patch('rc-2', { quantity: 24 }, { rid: badRid });
      ok(`rid ${JSON.stringify(badRid && badRid.length > 20 ? badRid.slice(0, 8) + '…' : badRid)}: 400`, r.statusCode === 400 && num((await rowById('rc-2')).quantity) === 23, r.body);
    }
    // The sweep.
    const mk = async (rid, hours) => q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via, deleted_at)
      VALUES ($1, 'daily_req', 'daily-rows:turf', $2, 'turf', 'applied', '{"op":"patch"}'::jsonb, 'test.admin', 'page', NOW() - make_interval(mins => $3::int))`, [CO, rid, hours]);
    await mk('sw-47h', 47 * 60);
    await mk('sw-48h', 48 * 60 + 1);
    const card32 = 'b'.repeat(32);
    await mk('mathis.' + card32, 49 * 60);
    await q(`INSERT INTO mathis_actions (id, company_code, user_id, username, source_text, kind, verb, division, status, card, expires_at)
             VALUES ($1, $2, $3, 'test.admin', 'test', 'daily.row.delete', 'delete', 'turf', 'interrupted', '{}'::jsonb, NOW())`,
      [card32, CO, USER_IDS.admin]);
    const sw = await call(sweepCron, 'GET', '/api/cron/mathis-actions-sweep', null, { headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } });
    ok('the sweep: a page\'s receipt kept at 47 hours, gone at 48 and a minute', sw.statusCode === 200 && Number(sw.body.dailyReceiptsSwept) >= 1
      && Boolean(await receiptOf('sw-47h')) && !(await receiptOf('sw-48h')), sw.body);
    ok('…a Mathis card\'s kept while the card is interrupted', Boolean(await receiptOf('mathis.' + card32)));
    await q(`UPDATE mathis_actions SET status = 'done', finished_at = NOW() - interval '3 days' WHERE id = $1`, [card32]);
    await call(sweepCron, 'GET', '/api/cron/mathis-actions-sweep', null, { headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } });
    ok('…and swept 2 days after the card finished', !(await receiptOf('mathis.' + card32)));
  });

  await section('[14] a delete whose tombstone fails deletes nothing', async () => {
    await sqlRow('bt-1');
    opsHooks._breakTombstone = true;
    const rid = newRid();
    const r = await quietly(() => remove('bt-1', { rid }));
    opsHooks._breakTombstone = false;
    ok('an error answered, the row still there, no tombstone, no receipt', r.statusCode === 503 && Boolean(await rowById('bt-1'))
      && !(await tombOf('bt-1')) && !(await receiptOf(rid)), [r.statusCode, r.body]);
  });

  await section('[15] who may use each path, the division first', async () => {
    await sqlRow('lv-1');
    const cursor = '2026-01-01T00:00:00.000000Z';
    for (const as of ['t_sales', 't_l1', 't_l2', 't_l3', 'admin', 'plat']) {
      const f = await feed(cursor, { as, projectId: 'job-a' });
      ok(`feed, ${as}: 200`, f.statusCode === 200 && Array.isArray(f.body.rows), [f.statusCode]);
    }
    const expectPatch = { t_sales: 403, t_l1: 403, t_l2: 200, t_l3: 200, admin: 200, plat: 200 };
    for (const [as, code] of Object.entries(expectPatch)) {
      const r = await patch('lv-1', { quantity: 30 + Object.keys(expectPatch).indexOf(as) }, { as });
      ok(`PATCH, ${as}: ${code}`, r.statusCode === code, [r.statusCode, r.body]);
    }
    const l2r = await patch('lv-1', { rate: 1 }, { as: 't_l2' });
    ok('PATCH, level 2 naming a price: 403', l2r.statusCode === 403, l2r.body);
    for (const [as, code] of Object.entries({ t_sales: 403, t_l1: 403 })) {
      const r = await remove('lv-1', { as });
      const u = await restore('lv-1', 'test-rid-none', { as });
      ok(`remove and Undo, ${as}: ${code}`, r.statusCode === code && u.statusCode === code && Boolean(await rowById('lv-1')), [r.statusCode, u.statusCode]);
    }
    for (const as of ['t_l2', 't_l3', 'plat']) {
      const id = 'lv-' + as;
      await sqlRow(id);
      const rm = newRid();
      const r = await remove(id, { as, rid: rm });
      const u = await restore(id, rm, { as });
      ok(`remove and its own Undo, ${as}: ok`, r.statusCode === 200 && u.statusCode === 200 && u.body.status === 'ok' && Boolean(await rowById(id)), [r.body, u.body]);
    }
    // Paving sales: job identity only; a sales setting in Kiewit: no access.
    await sqlRow('lv-pv', { job: 'job-pv', division: 'paving' });
    const pf = await feed(cursor, { as: 'p_sales', division: 'paving' });
    const pr = (pf.body.rows || []).find(r => r.id === 'lv-pv');
    ok('feed, Paving sales: no money and nobody who worked', pf.statusCode === 200 && pr && !hasAny(pr, MONEY) && !hasAny(pr, PEOPLE_KEYS), pf.body);
    const pp = await patch('lv-pv', { quantity: 3 }, { as: 'p_sales', division: 'paving' });
    const pd = await remove('lv-pv', { as: 'p_sales', division: 'paving' });
    ok('PATCH and remove, Paving sales: 403, the row untouched', pp.statusCode === 403 && pd.statusCode === 403 && num((await rowById('lv-pv')).quantity) === 10, [pp.body, pd.body]);
    await sqlRow('lv-k', { job: 'job-k', division: 'kiewit' });
    for (const [label, fn] of [
      ['feed', () => feed(cursor, { as: 'k_sales', division: 'kiewit' })],
      ['asOf', () => asOfRead({ as: 'k_sales', division: 'kiewit' })],
      ['PATCH', () => patch('lv-k', { quantity: 3 }, { as: 'k_sales', division: 'kiewit' })],
      ['remove', () => remove('lv-k', { as: 'k_sales', division: 'kiewit' })],
    ]) {
      const r = await fn();
      ok(`${label}, a sales setting in Kiewit: no access (403)`, r.statusCode === 403 && Boolean(await rowById('lv-k')), [r.statusCode, r.body]);
    }
    for (const [label, fn] of [
      ['feed', () => feed(cursor, { as: 'p_admin' })],
      ['PATCH', () => patch('lv-1', { quantity: 40 }, { as: 'p_admin' })],
      ['remove', () => remove('lv-1', { as: 'p_admin' })],
      ['Undo', () => restore('lv-1', 'test-rid-none', { as: 'p_admin' })],
    ]) {
      const r = await fn();
      ok(`${label}: an admin with no Turf role is refused Turf (403 before anything)`, r.statusCode === 403 && r.body.error === 'You do not have access to this division', r.body);
    }
  });

  await section('[16] defaults: division in the query, job divisions only, unknown actions, archived jobs', async () => {
    await sqlRow('df-1');
    const v = await ver('df-1');
    const noDiv = [
      ['feed', () => rows('GET', '/api/daily-rows?changedSince=2026-01-01T00:00:00.000000Z', null, {})],
      ['asOf', () => rows('GET', '/api/daily-rows?asOf=1', null, {})],
      ['PATCH', () => rows('PATCH', '/api/daily-rows?id=df-1', { rid: newRid(), fields: { quantity: 1 } }, {})],
      ['remove', () => rows('POST', '/api/daily-rows?action=remove', { rid: newRid(), id: 'df-1' }, {})],
      ['Undo', () => rows('POST', '/api/daily-rows?action=restore', { rid: newRid(), id: 'df-1', of: 'test-rid-none' }, {})],
    ];
    for (const [label, fn] of noDiv) {
      const r = await fn();
      ok(`${label} with no division: 400`, r.statusCode === 400, [r.statusCode, r.body]);
    }
    const bodyOnly = [
      ['PATCH', () => rows('PATCH', '/api/daily-rows?id=df-1', { division: 'turf', rid: newRid(), fields: { quantity: 1 } }, {})],
      ['remove', () => rows('POST', '/api/daily-rows?action=remove', { division: 'turf', rid: newRid(), id: 'df-1' }, {})],
      ['Undo', () => rows('POST', '/api/daily-rows?action=restore', { division: 'turf', rid: newRid(), id: 'df-1', of: 'test-rid-none' }, {})],
    ];
    for (const [label, fn] of bodyOnly) {
      const r = await fn();
      ok(`${label} with the division in the body only: 400`, r.statusCode === 400, [r.statusCode, r.body]);
    }
    ok('…nothing written', await ver('df-1') === v && Boolean(await rowById('df-1')));
    for (const [label, fn] of [
      ['PATCH', () => patch('df-1', { quantity: 1 }, { division: 'trucking' })],
      ['remove', () => remove('df-1', { division: 'trucking' })],
      ['Undo', () => restore('df-1', 'test-rid-none', { division: 'trucking' })],
    ]) {
      const r = await fn();
      ok(`${label} in trucking: 400 Not a job division`, r.statusCode === 400 && r.body.error === 'Not a job division', r.body);
    }
    const unk = await rows('POST', '/api/daily-rows?division=turf&action=purge', { rid: newRid(), id: 'df-1' }, {});
    const blank = await rows('POST', '/api/daily-rows?division=turf&action=', { rid: newRid(), id: 'df-1' }, {});
    ok('an unknown action: 400, nothing deleted', unk.statusCode === 400 && unk.body.error === 'Unknown action' && blank.statusCode === 400 && Boolean(await rowById('df-1')), [unk.body, blank.body]);
    const plain = await rows('POST', '/api/daily-rows?division=turf', { row: { id: 'df-x' } }, {});
    ok('a POST without action: as it was (projectId is required)', plain.statusCode === 400 && plain.body.error === 'projectId is required', plain.body);
    await sqlRow('df-2', { job: 'job-arch' });
    const pa = await patch('df-2', { quantity: 2 });
    const ra = await remove('df-2');
    ok('an archived job\'s row: PATCH and remove refused in words, nothing written', pa.statusCode === 409 && pa.body.error === 'Refused'
      && /archived/.test(pa.body.detail) && ra.statusCode === 409 && ra.body.error === 'Refused' && Boolean(await rowById('df-2')), [pa.body, ra.body]);
    await sqlRow('df-3', { job: 'job-nowhere' });
    const pn = await patch('df-3', { quantity: 2 });
    const rn = await remove('df-3');
    ok('a job no longer on the job list: refused in words', pn.statusCode === 409 && /no longer on the job list/.test(pn.body.detail)
      && rn.statusCode === 409 && Boolean(await rowById('df-3')), [pn.body, rn.body]);
    const old = await rows('GET', '/api/daily-rows?division=turf&projectId=job-a', null, {});
    ok('the plain GET still answers (no division default changed)', old.statusCode === 200 && Array.isArray(old.body.rows));
  });

  await section('[17] another company\'s rows are never reached', async () => {
    await sqlRow('xc-1', { co: CO2, job: 'job-u' });
    const v = await ver('xc-1', CO2);
    const p = await patch('xc-1', { quantity: 5 });
    ok('PATCH of its id: 404, nothing written', p.statusCode === 404 && await ver('xc-1', CO2) === v, p.body);
    const rid = newRid();
    const r = await remove('xc-1', { rid });
    ok('remove: alreadyGone, no tombstone in either company, no receipt, the row untouched', r.statusCode === 200 && r.body.status === 'alreadyGone'
      && !(await tombOf('xc-1')) && !(await tombOf('xc-1', { co: CO2 })) && !(await receiptOf(rid)) && Boolean(await rowById('xc-1', CO2)), r.body);
    const u = await restore('xc-1', rid);
    ok('Undo: refused', u.statusCode === 409 && u.body.error === 'Refused' && Boolean(await rowById('xc-1', CO2)), u.body);
    const f = await feed('2026-01-01T00:00:00.000000Z');
    ok('the feed: not in rows, not in gone', !f.body.rows.some(x => x.id === 'xc-1') && !f.body.gone.includes('xc-1'), f.body.gone);
    // An id taken by the other company since the delete.
    await sqlRow('xc-2');
    const rm = newRid();
    await remove('xc-2', { rid: rm });
    await sqlRow('xc-2', { co: CO2, job: 'job-u', qty: 7 });
    const rs = newRid();
    const t = await restore('xc-2', rm, { rid: rs });
    ok('an Undo whose id is another company\'s row now: refused in words, no receipt, that row untouched', t.statusCode === 409
      && t.body.error === 'Refused' && /another record/.test(t.body.detail) && !(await receiptOf(rs))
      && num((await rowById('xc-2', CO2)).quantity) === 7 && Boolean(await tombOf('xc-2')), t.body);
    const theirs = await call(dailyRows, 'GET', '/api/daily-rows?division=turf&changedSince=2026-01-01T00:00:00.000000Z', null, { as: 'u_admin' });
    ok('…and the other company\'s feed does not list this company\'s deletes', theirs.statusCode === 200 && !theirs.body.gone.includes('xc-2')
      && theirs.body.rows.some(x => x.id === 'xc-2'), theirs.body);
  });

  await section('[18] a division the query names that is none of the divisions', async () => {
    await sqlRow('dn-1');
    await sqlRow('dn-2');
    const v = await ver('dn-1');
    for (const [label, fn] of [
      ['PATCH', () => rows('PATCH', '/api/daily-rows?division=bogus&id=dn-1', { rid: newRid(), fields: { quantity: 3 } }, {})],
      ['remove', () => rows('POST', '/api/daily-rows?division=nosuchdivision&action=remove', { rid: newRid(), id: 'dn-2' }, {})],
      ['Undo', () => rows('POST', '/api/daily-rows?division=nosuchdivision&action=restore', { rid: newRid(), id: 'dn-2', of: 'test-rid-none' }, {})],
      ['feed', () => rows('GET', '/api/daily-rows?division=zzz&changedSince=2026-01-01T00:00:00.000000Z', null, {})],
      ['asOf', () => rows('GET', '/api/daily-rows?division=zzz&asOf=1', null, {})],
    ]) {
      const r = await fn();
      ok(`${label} naming an unknown division: 400 "Unknown division", not Turf's rows`, r.statusCode === 400 && r.body.error === 'Unknown division', [r.statusCode, r.body]);
    }
    ok('…Turf\'s rows untouched', await ver('dn-1') === v && Boolean(await rowById('dn-2')) && !(await tombOf('dn-2')));
    const caps = await rows('PATCH', '/api/daily-rows?division=Turf&id=dn-1', { rid: newRid(), fields: { quantity: 4 } }, {});
    ok('a division written in capitals is still that division (guard)', caps.statusCode === 200 && num((await rowById('dn-1')).quantity) === 4, caps.body);
  });

  await section('[19] a remove sent again for an old id leaves a delivery brought back since', async () => {
    // Mathis's delivery restore brings it back, with a new row.
    const o1 = await makeOrder('po-191', 'PO-0191', [LINE('ln-191')]);
    const X1 = String(lineOf(o1, 'ln-191').po_row_id);
    await remove(X1, { as: 't_l3' });
    const m1 = await mathisRestoreLine('po-191', 'ln-191', 'mathis-seed-0191');
    const Y1 = String((lineOf(await orderOf('po-191'), 'ln-191') || {}).po_row_id);
    ok('(the delivery back on its order with a new row)', m1.ok && Boolean(await rowById(Y1)), m1);
    const again = await remove(X1, { as: 't_l2' });
    ok('a level 2\'s remove of the old id: alreadyGone, the delivery and its new row left as they are',
      again.statusCode === 200 && again.body.status === 'alreadyGone' && again.body.parts && again.body.parts.delivery === 'none'
        && String((lineOf(await orderOf('po-191'), 'ln-191') || {}).po_row_id) === Y1 && Boolean(await rowById(Y1)) && !(await tombOf(Y1)),
      [again.body, (await orderOf('po-191')).lines]);
    // The remover's own Undo brings it back; another login then removes the old id.
    const o2 = await makeOrder('po-192', 'PO-0192', [LINE('ln-192')]);
    const X2 = String(lineOf(o2, 'ln-192').po_row_id);
    const rm2 = newRid();
    await remove(X2, { as: 't_l3', rid: rm2 });
    const u2 = await restore(X2, rm2, { as: 't_l3' });
    const Y2 = u2.body && u2.body.id;
    ok('(the Undo: the delivery back with a new row)', u2.statusCode === 200 && u2.body.status === 'ok' && Boolean(Y2 && await rowById(Y2)), u2.body);
    const late = await remove(X2, { as: 't_l3b' });
    ok('another login\'s remove of the old id: the delivery and the Undo\'s row stay', late.statusCode === 200
      && Boolean(lineOf(await orderOf('po-192'), 'ln-192')) && Boolean(await rowById(Y2)) && (await rowsOfOrder('PO-0192')).length === 1,
      [late.body, (await orderOf('po-192')).lines]);
  });

  await section('[20] a send that stopped after its write: the same rid sent again finishes it', async () => {
    // The remove: its delete landed, its parts never ran.
    await makeOrder('po-201', 'PO-0201', [], { job: 'job-a' });
    await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-a', row: { id: 'st-1', date: '2026-12-01', field_type: 'Material',
      cost_code: 'Materials', sub_code: 'Sod', material: 'Test Sod', po_num: 'PO-0201', units_purchased: '10', unit_cost: '5', material_cost: '50' } });
    await addTicket('tr-st1', 'st-1');
    ok('(a Daily Tracking delivery with a ticket)', Boolean(lineOf(await orderOf('po-201'), 'dr-st-1')) && (await ticketOf('tr-st1')).tr_row_id === 'st-1');
    const rid = newRid();
    const orig = poSync.syncRowsToOrders;
    let hung = false;
    poSync.syncRowsToOrders = async () => { hung = true; return new Promise(() => {}); };
    const first = remove('st-1', { as: 't_l3', rid });
    for (let i = 0; i < 400 && !hung; i++) await new Promise(r => setTimeout(r, 5));
    poSync.syncRowsToOrders = orig;
    void first;
    ok('(the first send deleted the row and stopped at its parts)', hung && !(await anyRow('st-1')) && (await receiptOf(rid)).snapshot.results.pending === true,
      (await receiptOf(rid) || {}).snapshot);
    const again = await remove('st-1', { as: 't_l3', rid });
    ok('the same rid again: replayed, with its parts done', again.statusCode === 200 && again.body.replayed === true && again.body.status === 'ok'
      && again.body.parts && again.body.parts.delivery === 'done' && again.body.parts.ticket === 'done', again.body);
    ok('…the delivery off its order, the ticket let go, the receipt settled', !lineOf(await orderOf('po-201'), 'dr-st-1')
      && (await ticketOf('tr-st1')).tr_row_id === null && !(await receiptOf(rid)).snapshot.results.pending, [(await orderOf('po-201')).lines, (await receiptOf(rid)).snapshot]);

    // The Undo: its row back, its re-links never ran.
    await sqlRow('st-2');
    await addTicket('tr-st2', 'st-2');
    const rm = newRid();
    await remove('st-2', { as: 't_l3', rid: rm });
    const rs = newRid();
    let hit = false;
    sqlHook = (text, values) => {
      if (/SELECT value, (?:updated_at::text AS t|to_char\(updated_at)[^]*FROM app_data/.test(text) && values[0] === TRUCK) { hit = true; return new Promise(() => {}); }
      return undefined;
    };
    const firstUndo = restore('st-2', rm, { as: 't_l3', rid: rs });
    for (let i = 0; i < 400 && !hit; i++) await new Promise(r => setTimeout(r, 5));
    sqlHook = null;
    void firstUndo;
    ok('(the first Undo put the row back and stopped before the re-link)', hit && Boolean(await rowById('st-2')) && (await ticketOf('tr-st2')).tr_row_id === null);
    const again2 = await restore('st-2', rm, { as: 't_l3', rid: rs });
    ok('the same rid again: replayed, the ticket pointing at the row again', again2.statusCode === 200 && again2.body.replayed === true
      && again2.body.parts && again2.body.parts.ticket === 'linked' && (await ticketOf('tr-st2')).tr_row_id === 'st-2'
      && !(await receiptOf(rs)).snapshot.results.pending, [again2.body, await ticketOf('tr-st2')]);

    // A delivery's Undo that stopped after its order took the delivery back.
    const o3 = await makeOrder('po-203', 'PO-0203', [LINE('ln-203')]);
    const X3 = String(lineOf(o3, 'ln-203').po_row_id);
    await addTicket('tr-st3', X3);
    const rm3 = newRid();
    await remove(X3, { as: 't_l3', rid: rm3 });
    const rs3 = newRid();
    const Y3 = poSync.derivedRowId(rs3, 'po-203', 'ln-203');
    let hit3 = false;
    sqlHook = (text, values) => {
      if (/SELECT value, (?:updated_at::text AS t|to_char\(updated_at)[^]*FROM app_data/.test(text) && values[0] === TRUCK) { hit3 = true; return new Promise(() => {}); }
      return undefined;
    };
    const firstD = restore(X3, rm3, { as: 't_l3', rid: rs3 });
    for (let i = 0; i < 400 && !hit3; i++) await new Promise(r => setTimeout(r, 5));
    sqlHook = null;
    void firstD;
    ok('(the delivery back on its order with its row, the ticket not yet re-linked, no receipt)', hit3 && Boolean(await rowById(Y3))
      && (await ticketOf('tr-st3')).tr_row_id === null && !(await receiptOf(rs3)));
    const again3 = await restore(X3, rm3, { as: 't_l3', rid: rs3 });
    ok('the same rid again: ok, the row it raised, the ticket re-linked, a receipt; still one row', again3.statusCode === 200
      && again3.body.status === 'ok' && again3.body.id === Y3 && (await ticketOf('tr-st3')).tr_row_id === Y3 && Boolean(await receiptOf(rs3))
      && (await rowsOfOrder('PO-0203')).length === 1, [again3.body, await rowsOfOrder('PO-0203')]);

    // Two sends of one remove, the second reading after the first's delete.
    await sqlRow('st-4');
    const rid4 = newRid();
    let inner = null, armed = true;
    sqlHook = async text => {
      if (armed && /FROM daily_tracking d\s+WHERE d\.row_id/.test(text)) {
        armed = false;
        inner = await remove('st-4', { rid: rid4 });
      }
    };
    const outer = await remove('st-4', { rid: rid4 });
    sqlHook = null;
    ok('two sends of one rid, the second reading the row gone: ok and ok replayed, not alreadyGone', inner && inner.body.status === 'ok'
      && outer.statusCode === 200 && outer.body.status === 'ok' && outer.body.replayed === true, [inner && inner.body, outer.body]);
  });

  await section('[21] an Undo after a delivery part left to finish', async () => {
    const leftRemove = async (orderId, num, lid) => {
      const o = await makeOrder(orderId, num, [LINE(lid)]);
      const X = String(lineOf(o, lid).po_row_id);
      const orig = poSync.syncRowsToOrders;
      poSync.syncRowsToOrders = async () => ({ ok: false, orders: [] });
      const rm = newRid();
      const r = await quietly(() => remove(X, { as: 't_l3', rid: rm }));
      poSync.syncRowsToOrders = orig;
      return { X, rm, r };
    };
    const a = await leftRemove('po-211', 'PO-0211', 'ln-211');
    ok('(the row gone, its delivery left on the order naming it)', a.r.body.parts.delivery === 'left' && !(await anyRow(a.X))
      && String(lineOf(await orderOf('po-211'), 'ln-211').po_row_id) === a.X, a.r.body);
    const ua = await restore(a.X, a.rm, { as: 't_l3' });
    ok('its Undo: the row back under its own id, the delivery still naming it, one row for the order', ua.statusCode === 200
      && ua.body.status === 'ok' && ua.body.id === a.X && Boolean(await rowById(a.X)) && !(await tombOf(a.X))
      && String(lineOf(await orderOf('po-211'), 'ln-211').po_row_id) === a.X && (await rowsOfOrder('PO-0211')).length === 1,
      [ua.body, await rowsOfOrder('PO-0211')]);
    // Left, then a save of the order let go of the deleted row.
    const b = await leftRemove('po-212', 'PO-0212', 'ln-212');
    const cur = await orderOf('po-212');
    const po = JSON.parse(JSON.stringify(cur));
    po.notes = 'Test note';
    await quietly(() => poSync.upsertPO(SQL, { companyCode: CO, division: 'turf', po, editedFields: ['notes'], username: 'test.admin', userId: USER_IDS.admin, via: 'po-save' }));
    ok('(a save of the order: the delivery names no row)', lineOf(await orderOf('po-212'), 'ln-212').po_row_id == null);
    const ub = await restore(b.X, b.rm, { as: 't_l3' });
    const nb = String((lineOf(await orderOf('po-212'), 'ln-212') || {}).po_row_id || '');
    ok('its Undo: the delivery given a row again, one row for the order', ub.statusCode === 200 && ub.body.status === 'ok'
      && nb && ub.body.id === nb && Boolean(await rowById(nb)) && (await rowsOfOrder('PO-0212')).length === 1, [ub.body, await rowsOfOrder('PO-0212')]);
  });

  await section('[22] an Undo into a sub code or a job level 3 cleared since', async () => {
    const tryUndo = async (id, sub, clear) => {
      await sqlRow(id, { sub });
      const rm = newRid();
      await remove(id, { as: 't_l2', rid: rm });
      await clear();
      const rid = newRid();
      const r = await restore(id, rm, { as: 't_l2', rid });
      return { r, rid };
    };
    const a = await tryUndo('cl-1', 'Clear-A', () => rows('DELETE', '/api/daily-rows?division=turf&costCode=Labor&subCode=Clear-A', null, { as: 't_l3' }));
    ok('after level 3 deleted the cost and sub code\'s rows: refused in words, not back, no receipt', a.r.statusCode === 409 && a.r.body.error === 'Refused'
      && /sub code were deleted/.test(a.r.body.detail) && !(await anyRow('cl-1')) && !(await receiptOf(a.rid)), a.r.body);
    const b = await tryUndo('cl-2', 'Clear-B', () => rows('DELETE', '/api/daily-rows?division=turf&subCode=Clear-B', null, { as: 't_l3' }));
    ok('…after its sub code\'s rows were: the same', b.r.statusCode === 409 && /sub code were deleted/.test(b.r.body.detail) && !(await anyRow('cl-2')), b.r.body);
    await seedJob('turf', 'job-clr');
    await sqlRow('cl-3', { job: 'job-clr' });
    const rm3 = newRid();
    await remove('cl-3', { as: 't_l2', rid: rm3 });
    await rows('DELETE', '/api/daily-rows?division=turf&projectId=job-clr', null, { as: 't_l3' });
    const c = await restore('cl-3', rm3, { as: 't_l2' });
    ok('…after the job\'s rows were: refused', c.statusCode === 409 && /job's daily entries were deleted/.test(c.body.detail) && !(await anyRow('cl-3')), c.body);
    // A code cleared before the remove does not stand in the way (guard).
    await rows('DELETE', '/api/daily-rows?division=turf&subCode=Clear-D', null, { as: 't_l3' });
    await new Promise(r => setTimeout(r, 20));
    await sqlRow('cl-4', { sub: 'Clear-D' });
    const rm4 = newRid();
    await remove('cl-4', { as: 't_l2', rid: rm4 });
    const d = await restore('cl-4', rm4, { as: 't_l2' });
    ok('a sub code cleared before the remove: the Undo goes ahead (guard)', d.statusCode === 200 && d.body.status === 'ok' && Boolean(await rowById('cl-4')), d.body);
    const mk = await q(`SELECT count(*)::int AS n FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_code'`, [CO]);
    await q(`UPDATE record_tombstones SET deleted_at = NOW() - interval '49 hours' WHERE company_code = $1 AND kind = 'daily_code'`, [CO]);
    const sw = await call(sweepCron, 'GET', '/api/cron/mathis-actions-sweep', null, { headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } });
    const left = await q(`SELECT count(*)::int AS n FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_code'`, [CO]);
    ok('the markers swept after 2 days', mk[0].n >= 4 && left[0].n === 0 && Number(sw.body.dailyMarkersSwept) >= 4, [mk, left, sw.body]);
  });

  await section('[23] what a level 2 is told, and who an Undo belongs to', async () => {
    // A unit cost level 2 is not sent is not found from where units overflow.
    await sqlRow('ov-1', { type: 'Material', cost: 'Materials', sub: 'Sod', units: 10, unitCost: 37.5, matCost: 375 });
    const big = await patch('ov-1', { units_purchased: 1000000 }, { as: 't_l2' });
    ok('level 2: units of 1,000,000 or more refused, 400 in the plain too-large words, nothing written', big.statusCode === 400
      && big.body.detail === TOO_LARGE_TEXT && num((await rowById('ov-1')).units_purchased) === 10, big.body);
    const huge = await patch('ov-1', { units_purchased: 1e10 }, { as: 't_l2' });
    ok('level 2: units of 10,000,000,000: the same words, not "must be a number"', huge.statusCode === 400 && huge.body.detail === TOO_LARGE_TEXT
      && num((await rowById('ov-1')).units_purchased) === 10, huge.body);
    const edge = await patch('ov-1', { units_purchased: 999999.99995 }, { as: 't_l2' });
    ok('level 2: 999,999.99995 (stored as 1,000,000.0000) refused the same way, nothing written', edge.statusCode === 400
      && edge.body.detail === TOO_LARGE_TEXT && num((await rowById('ov-1')).units_purchased) === 10, edge.body);
    const fine = await patch('ov-1', { units_purchased: 999999 }, { as: 't_l2' });
    ok('…999,999: written, priced by the server', fine.statusCode === 200 && num((await rowById('ov-1')).material_cost) === 37499962.5, fine.body);
    await sqlRow('ov-2', { type: 'Material', cost: 'Materials', sub: 'Sod', units: 10, unitCost: 20000, matCost: 200000 });
    const over = await quietly(() => patch('ov-2', { units_purchased: 999999 }, { as: 't_l2' }));
    ok('…a cost too large for its column: 400 in plain words, no database text, nothing written', over.statusCode === 400
      && !/numeric|overflow/i.test(JSON.stringify(over.body)) && num((await rowById('ov-2')).units_purchased) === 10, [over.statusCode, over.body]);
    const l3 = await patch('ov-1', { units_purchased: 1000000 }, { as: 't_l3' });
    ok('level 3 (who sees the unit cost): 1,000,000 written (guard)', l3.statusCode === 200 && num((await rowById('ov-1')).units_purchased) === 1000000, l3.body);
    // Whether a removed row was linked to inventory is not told by a replay.
    await sqlRow('iv-1');
    await addInventory('inv-iv1', 'iv-1');
    await sqlRow('iv-2');
    await remove('iv-1', { as: 'admin' });
    await remove('iv-2', { as: 'admin' });
    const ra = newRid(), rb = newRid();
    await remove('iv-1', { as: 't_l2', rid: ra });
    await remove('iv-2', { as: 't_l2', rid: rb });
    const a2 = await remove('iv-1', { as: 't_l2', rid: ra });
    const b2 = await remove('iv-2', { as: 't_l2', rid: rb });
    ok('level 2 sending a remove twice: the same answer for a row an inventory entry named and one none did',
      a2.statusCode === 200 && b2.statusCode === 200 && Boolean(a2.body.replayed) === Boolean(b2.body.replayed) && !(await receiptOf(ra)),
      [a2.body, b2.body]);
    // An account made later under the same username.
    const mkUser = async name => (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
      VALUES ($1, $2, 'x', 'level3', $3) RETURNING id`, [name, CO, JSON.stringify({ turf: 'level3' })]))[0].id;
    const sign = (id, name) => jwt.sign({ userId: id, username: name, name, companyCode: CO, role: 'level3', divisionRoles: { turf: 'level3' } },
      process.env.JWT_SECRET);
    const firstId = await mkUser('test.reused');
    TOKENS.reused_a = sign(firstId, 'test.reused');
    await sqlRow('ru-1');
    const rmr = newRid();
    const gone = await remove('ru-1', { as: 'reused_a', rid: rmr });
    await q('DELETE FROM users WHERE id = $1', [firstId]);
    const secondId = await mkUser('test.reused');
    TOKENS.reused_b = sign(secondId, 'test.reused');
    const undo = await restore('ru-1', rmr, { as: 'reused_b' });
    const rep = await remove('ru-1', { as: 'reused_b', rid: rmr });
    ok('a new account under a deleted one\'s username: its Undo refused, its receipt not replayed', gone.statusCode === 200
      && undo.statusCode === 409 && /Only whoever deleted/.test(undo.body.detail) && rep.statusCode === 409 && rep.body.error === 'Refused'
      && !(await anyRow('ru-1')), [undo.body, rep.body]);
  });

  await section('[24] guards the suite lacked: a later remove, a stale remove, a delivery\'s field edit, the feed\'s company, the number bound', async () => {
    await sqlRow('gx-1');
    const rm1 = newRid();
    await remove('gx-1', { as: 't_l3', rid: rm1 });
    await restore('gx-1', rm1, { as: 't_l3' });
    await remove('gx-1', { as: 't_l3b' });
    const old = await restore('gx-1', rm1, { as: 't_l3' });
    ok('an old Undo after another login removed the row again: refused (deleted again), not back', old.statusCode === 409
      && /deleted again/.test(old.body.detail) && !(await anyRow('gx-1')) && Boolean(await tombOf('gx-1')), old.body);
    await sqlRow('gd-2', { ago: 60 });
    const v0 = await ver('gd-2');
    await q(`UPDATE daily_tracking SET quantity = 11, updated_at = NOW() WHERE company_code = $1 AND row_id = 'gd-2'`, [CO]);
    const st = await remove('gd-2', { expect: v0 });
    ok('a remove on an old version: 409 stale, the row kept', st.statusCode === 409 && st.body.status === 'stale' && Boolean(await rowById('gd-2')), st.body);
    await makeOrder('po-904', 'PO-0904', [], { job: 'job-a' });
    await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-a', row: { id: 'gd-4', date: '2026-12-01', field_type: 'Material',
      cost_code: 'Materials', sub_code: 'Sod', material: 'Test Sod', po_num: 'PO-0904', units_purchased: '10', unit_cost: '5', material_cost: '50' } });
    const pu = await patch('gd-4', { units_purchased: 12 });
    ok('a field edit of a Daily Tracking delivery\'s units: its line on the order moves with it', pu.statusCode === 200 && Boolean(pu.body.po)
      && num((lineOf(await orderOf('po-904'), 'dr-gd-4') || {}).qty) === 12, [pu.body.po, (await orderOf('po-904')).lines]);
    const cur = (await asOfRead()).body.asOf;
    await sqlRow('gd-x', { co: CO2, job: 'job-u' });
    await rows('DELETE', '/api/daily-rows?division=turf&id=gd-x', null, { as: 'u_admin' });
    const f = await feed(cur);
    ok('the feed\'s gone: not another company\'s delete of an id this company never had', f.statusCode === 200 && !f.body.gone.includes('gd-x'), f.body.gone);
    await sqlRow('gd-6', { type: 'Material', po: 'PO-0906' });
    await remove('gd-6', { as: 't_l3' });
    const late = await rows('PUT', '/api/daily-rows?division=turf&id=gd-6', { projectId: 'job-a', row: { id: 'gd-6', date: '2026-12-01', quantity: '12' } }, {});
    ok('an old tab\'s save of a row removed here with a PO # typed on it: "This cost row was removed", no order named',
      late.statusCode === 409 && late.body.error === 'This cost row was removed' && !(await anyRow('gd-6')), late.body);
    await sqlRow('gd-5');
    const hb = await patch('gd-5', { labor_hours: 5e10 });
    ok('a number at the column\'s limit: 400 in the plain too-large words, not the database\'s 500', hb.statusCode === 400 && hb.body.detail === TOO_LARGE_TEXT, hb.body);
    const nn = await patch('gd-5', { labor_hours: 'abc' });
    ok('(guard) a value that is not a number: "labor_hours must be a number."', nn.statusCode === 400 && nn.body.detail === 'labor_hours must be a number.', nn.body);
  });

  await section('[25] receipts kept: a finished card\'s within 2 days, and a remove that finished a part left', async () => {
    const card = 'c'.repeat(32);
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via, deleted_at)
             VALUES ($1, 'daily_req', 'daily-rows:turf', $2, 'turf', 'applied', '{"op":"patch"}'::jsonb, 'test.admin', 'mathis', NOW() - interval '49 hours')`,
      [CO, 'mathis.' + card]);
    await q(`INSERT INTO mathis_actions (id, company_code, user_id, username, source_text, kind, verb, division, status, card, expires_at, finished_at)
             VALUES ($1, $2, $3, 'test.admin', 'test', 'daily.row.delete', 'delete', 'turf', 'done', '{}'::jsonb, NOW(), NOW() - interval '1 day')`,
      [card, CO, USER_IDS.admin]);
    await call(sweepCron, 'GET', '/api/cron/mathis-actions-sweep', null, { headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } });
    ok('a card finished a day ago: its receipt kept', Boolean(await receiptOf('mathis.' + card)));
    const o = await makeOrder('po-251', 'PO-0251', [LINE('ln-251')]);
    const X = String(lineOf(o, 'ln-251').po_row_id);
    const orig = poSync.syncRowsToOrders;
    poSync.syncRowsToOrders = async () => ({ ok: false, orders: [] });
    await quietly(() => remove(X, { as: 't_l3' }));
    poSync.syncRowsToOrders = orig;
    const rid = newRid();
    const fin = await remove(X, { as: 't_l3', rid });
    const rc = await receiptOf(rid);
    ok('a remove sent again that finished the part left: its receipt kept, saying so', fin.body.status === 'alreadyGone'
      && fin.body.parts.delivery === 'done' && rc && rc.snapshot.results.status === 'alreadyGone' && rc.snapshot.results.parts.delivery === 'done', [fin.body, rc]);
  });

  await wipe();
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async e => { console.error(e); try { await wipe(); await pool.end(); } catch { /* */ } process.exit(1); });
