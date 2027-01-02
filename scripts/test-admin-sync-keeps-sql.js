#!/usr/bin/env node
'use strict';
/**
 * The admin "Run Sync" (POST /api/admin/sync-db) and the old single ticket
 * list (fct_trucking), against a real Postgres: the real api/admin/sync-db.js
 * and api/data/[key].js, real sign-in tokens, the real authenticate reading
 * each users row.
 *
 *   A1 who may run it: an admin's token and the admin secret, yes; a level 3
 *      token, no (403, in plain words, nothing changed), nor an admin's token
 *      for an account since stood down to level 3; a company admin naming
 *      another company, no; a platform admin, yes, whatever their stored
 *      level (Manage Users' test); a wrong secret is told so
 *   A2 the tickets: with second copies in Turf, Paving, Kiewit Pinetree,
 *      Kiewit Mansio and the Trucking division, their set-aside copies, and
 *      the old Turf list holding one stale ticket (and, again, holding none):
 *      every row of trucking_entries and trucking_entries_cleared byte for
 *      byte as it was, the stale ticket not put back; the answer says tickets
 *      are not rebuilt here
 *   A3 the purchase orders: the old single order list (fct_purchase_orders,
 *      which no page saves) holding a stale copy of an order: the order's
 *      second copy and its deliveries byte for byte as they were
 *   A4 intercompany billing, intercompany companies and the scale entries: an
 *      empty, missing or unreadable list leaves every row (the last answered
 *      "could not be read"); a list of one updates that one and leaves the
 *      rest (nothing deleted)
 *   A5 cost rows and inventory: a non-empty table with an empty, missing or
 *      unreadable list is kept whole and its answer is "could not be read"
 *      (and an empty table with an unreadable list too, never 0); a list
 *      that replaces the table first keeps a copy of every row it takes away
 *      (mirror_rows_cleared), in the same statement, with who ran it; a rerun
 *      over a table that already holds the list copies nothing; Company B's
 *      cost and inventory rows byte for byte through every rebuild of
 *      Company A's, and none of them copied
 *      A5b a save that lands while the sync runs is not undone by the list
 *      the sync read before it
 *      A5c the deploy's driver (lazy queries, transactions): the rebuild runs
 *      under its lock, so two syncs at once leave each table holding its
 *      list once
 *   A6 the answer names each table: synced, kept or "could not be read"
 *   A7 the old ticket list cannot be saved: a PUT or PATCH of fct_trucking at
 *      every level is 403 with the new words, and every division's tickets
 *      stay; it can still be read; the write-through takes no ticket route
 *   A8 the schema: the new copy table through scripts/run-schema.js's split,
 *      twice, before the library section
 *   A9 the sign-in's background sync (api/auth/login.js), which runs at every
 *      sign-in while the projects copy is empty: orders and deliveries byte
 *      for byte, the inventory copy rebuilt only with a copy of each row it
 *      takes away (Company B's left alone), and a rerun copies nothing
 *   A10 admin.html, in a real browser, draws the real answer: a kept table
 *      reads "kept", not 0; a table that could not be read, in amber
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/some_test_db node scripts/test-admin-sync-keeps-sql.js
 *      (schema applied first: auth-schema.sql then neon-schema.sql)
 *
 * Invented, round data only: Company A (SYA), Company B (SYB), Sample Field
 * Job A, Test Driver One, Sample Customer A.
 */
const path   = require('path');
const fs     = require('fs');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET   = 'admin-sync-keeps-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
process.env.ADMIN_SECRET = 'admin-sync-keeps-admin-secret';
const pool = new Pool({ connectionString: URL_, max: 6 });

const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  return c.query(text, values).then(r => r.rows);
};
// What neon() hands the handlers: the plain shim, unless a step swaps in
// another (the deploy's lazy driver; a save that lands mid-sync).
const plainNeon = () => makeSql(pool);
let NEON = plainNeon;
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => NEON() };
  return origLoad.apply(this, arguments);
};
// The driver as deployed (as scripts/test-inventory-entry-ops-sql.js T16 has
// it): a query is lazy until awaited, and sql.transaction runs its list as
// one transaction on one connection, each statement after the one before.
function lazySql() {
  const lazy = (text, params) => {
    let p = null;
    const go = () => (p = p || pool.query(text, params).then(r => r.rows));
    return { _text: text, _params: params, then: (x, y) => go().then(x, y), catch: y => go().catch(y) };
  };
  const sql = (strings, ...vals) => (typeof strings === 'string'
    ? lazy(strings, vals[0] || [])
    : lazy(strings.reduce((t, s, i) => t + s + (i < vals.length ? '$' + (i + 1) : ''), ''), vals));
  sql.transaction = async queries => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const out = [];
      for (const one of queries) out.push((await c.query(one._text, one._params)).rows);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally { c.release(); }
  };
  return sql;
}
// The plain shim, with a step run before each statement (a save landing).
const hookedSql = before => async (strings, ...values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  await before(text);
  return pool.query(text, values).then(r => r.rows);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';

const jwt = require('jsonwebtoken');
let PAGE_REV = '11';
try { PAGE_REV = String(require(path.join(ROOT, 'api/lib/page-rev.js')).MIN_PAGE_REV); } catch { /* none */ }
const syncDb = require(path.join(ROOT, 'api/admin/sync-db.js'));
const data   = require(path.join(ROOT, 'api/data/[key].js'));
const SN     = require(path.join(ROOT, 'api/lib/sync-normalized.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const show = r => `${r.statusCode} ${JSON.stringify(r.body)}`;
const quiet = async fn => {
  const w = console.warn, e = console.error, l = console.log;
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.warn = w; console.error = e; console.log = l; }
};

const CO = 'SYA', CO2 = 'SYB';
const JOB_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];
const LEFT_WORDS = 'The old ticket list cannot be saved here. Tickets are saved from each division\'s Trucking tab.';
const ADMINS_WORDS = 'Only an admin can run the database sync.';
const SECRET_WORDS = 'The admin secret is wrong.';
const SIGN_IN_PASSWORD = 'pw-one';
const TICKETS_WORDS = 'Tickets: not rebuilt here; each ticket save keeps its own copy.';

// ── Who signs in ─────────────────────────────────────────────────────────
const ALL = { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin', trucking: 'admin', dust: 'admin', intercompany: 'admin' };
const PEOPLE = {
  admin:     [CO, 'sya.admin',  'admin',  ALL],
  l3:        [CO, 'sya.l3',     'level3', { turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3', trucking: 'level3' }],
  // Level 3 in Turf, admin in another division: still not an admin (payload.role is the Turf role).
  l3_padmin: [CO, 'sya.l3pa',   'admin',  { turf: 'level3', paving: 'admin' }],
  trk_l1:    [CO, 'sya.trk1',   'level1', { trucking: 'level1' }],
  trk_l2:    [CO, 'sya.trk2',   'level2', { trucking: 'level2' }],
  trk_l3:    [CO, 'sya.trk3',   'level3', { trucking: 'level3' }],
  trk_admin: [CO, 'sya.trka',   'admin',  { trucking: 'admin' }],
  plat:      [CO, 'sya.plat',   'admin',  null, { platform: true }],
  // Platform admins whose stored role is lower: still admins here, as in Manage Users (isCompanyAdmin).
  plat_l1:   [CO, 'sya.platl1', 'level1', { turf: 'level1' }, { platform: true }],
  plat_l3:   [CO, 'sya.platl3', 'level3', { turf: 'level3' }, { platform: true }],
  b_admin:   [CO2, 'syb.admin', 'admin',  ALL],
  // An admin stood down to level 3: the token still says admin, the account no longer does.
  demoted:   [CO, 'sya.demoted', 'level3', { turf: 'level3', trucking: 'level3' }, { token: { role: 'admin', divisionRoles: ALL } }],
  // Signs in through api/auth/login.js (A9).
  signin:    [CO, 'sya.signin', 'level1', { trucking: 'level1' }, { password: SIGN_IN_PASSWORD }],
};
const TOKENS = {};

async function wipe() {
  for (const co of [CO, CO2]) {
    for (const t of ['trucking_entries', 'trucking_entries_cleared', 'intercompany_billing_entries', 'intercompany_companies',
      'scale_manual_entries', 'cost_items', 'inventory_items', 'po_deliveries', 'purchase_orders', 'projects', 'bid_items',
      'employees', 'equipment_list', 'suppliers', 'mirror_rows_cleared', 'record_tombstones']) {
      await q(`DELETE FROM ${t} WHERE company_code = $1`, [co]).catch(() => {});
    }
    await q('DELETE FROM app_data WHERE key LIKE $1', [co + ':%']);
    await q('DELETE FROM users WHERE company_code = $1', [co]);
    await q('DELETE FROM companies WHERE code = $1', [co]);
  }
}
async function setUp() {
  await wipe();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Company A', $2), ($3, 'Company B', $2)`,
    [CO, '{turf,paving,kiewit,mansio,trucking,dust,intercompany}', CO2]);
  for (const [key, [co, username, role, roles, more]] of Object.entries(PEOPLE)) {
    const hash = more && more.password ? require('bcryptjs').hashSync(more.password, 4) : 'x';
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [username, co, hash, role, roles ? JSON.stringify(roles) : null, Boolean(more && more.platform)]))[0].id;
    const signed = Object.assign({ role, divisionRoles: roles || undefined }, (more && more.token) || {});
    TOKENS[key] = jwt.sign({ userId: id, username, companyCode: co, ...signed }, process.env.JWT_SECRET);
  }
}

// ── Requests ─────────────────────────────────────────────────────────────
function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
}
async function run(handler, req) {
  const res = fakeRes();
  try { await quiet(() => handler(req, res)); }
  catch (err) { res.statusCode = 'threw'; res.body = { error: err.message }; }
  return res;
}
const sync = (who, body = {}) => run(syncDb, {
  method: 'POST', query: {}, body,
  headers: who ? { authorization: 'Bearer ' + TOKENS[who] } : {},
});
const dataCall = (who, method, key, body) => run(data, {
  method, query: { key }, body: body === undefined ? {} : body,
  headers: { authorization: 'Bearer ' + TOKENS[who], 'x-fct-page-rev': PAGE_REV },
});
const put = (key, value, co = CO) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [`${co}:${key}`, JSON.stringify(value)]);
const drop = (key, co = CO) => q('DELETE FROM app_data WHERE key = $1', [`${co}:${key}`]);
const blob = async (key, co = CO) => ((await q('SELECT value FROM app_data WHERE key = $1', [`${co}:${key}`]))[0] || {}).value;

// Every row of a table for both companies, as text, in a fixed order: "byte for byte".
async function rowsOf(table, order) {
  return (await q(`SELECT to_jsonb(t)::text AS j FROM ${table} t WHERE company_code IN ($1, $2) ORDER BY ${order}`, [CO, CO2]))
    .map(r => r.j);
}
const ticketRows  = () => rowsOf('trucking_entries', 'company_code, division, id');
const clearedRows = () => rowsOf('trucking_entries_cleared', 'company_code, division, id, cleared_at');
const sameRows = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const copiesOf = (table, co = CO) => q(`SELECT company_code, table_name, entry, reason, cleared_by FROM mirror_rows_cleared
  WHERE company_code = $1 AND table_name = $2 ORDER BY (entry->>'id')::int`, [co, table]).catch(err => ({ error: err.message }));

// ── Seeds ────────────────────────────────────────────────────────────────
const JOB = { turf: 'job-100', paving: 'job-500', kiewit: 'job-700', mansio: 'job-800', trucking: null };
async function seedTicket(co, division, id, extra = {}) {
  const t = Object.assign({ tr_number: 'TR-0001', driver: 'Test Driver One', truck_type: 'Tri-Axle 1', project_id: JOB[division],
    date: '2026-12-10', material_hauled: 'Stone', loads: 10, rate: 100, hours: 5, status: 'pending', notes: '', cost_code: '01',
    sub_code: '100', tr_row_id: null }, extra);
  await q(`INSERT INTO trucking_entries (id, company_code, division, tr_number, driver, truck_type, project_id, date, material_hauled,
             loads, rate, hours, status, notes, cost_code, sub_code, tr_row_id, status_changed_at, status_changed_by,
             created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'2026-12-02T08:00:00Z','test.admin',
             '2026-12-01T08:00:00Z','2026-12-03T08:00:00Z')`,
    [id, co, division, t.tr_number, t.driver, t.truck_type, t.project_id, t.date, t.material_hauled, t.loads, t.rate, t.hours,
     t.status, t.notes, t.cost_code, t.sub_code, t.tr_row_id]);
}
async function seedTickets() {
  await q('DELETE FROM trucking_entries WHERE company_code IN ($1, $2)', [CO, CO2]);
  await q('DELETE FROM trucking_entries_cleared WHERE company_code IN ($1, $2)', [CO, CO2]);
  let n = 1;
  for (const d of [...JOB_DIVISIONS, 'trucking']) {
    await seedTicket(CO, d, `${d}-1`, { tr_number: `TR-000${n++}`, tr_row_id: `r-${d}-1` });
    await seedTicket(CO, d, `${d}-2`, { tr_number: `TR-000${n++}`, rate: 120, truck_type: 'Lowboy 2' });
    await q(`INSERT INTO trucking_entries_cleared (company_code, division, id, entry, list_saved_at, cleared_by, reason, cleared_at)
             VALUES ($1, $2, $3, $4::jsonb, '2026-12-04T08:00:00Z', NULL, 'left-on-write', '2026-12-05T08:00:00Z')`,
      [CO, d, `${d}-kept`, JSON.stringify({ id: `${d}-kept`, division: d, tr_number: 'TR-0090', driver: 'Test Driver One' })]);
  }
  await seedTicket(CO2, 'turf', 'b-turf-1', { tr_number: 'TR-0001' });
}
const OLD_TICKET = { id: 'old-1', tr_number: 'TR-0042', driver: 'Test Driver One', truck_type: 'Tri-Axle 1', project_id: 'job-100',
  date: '2026-06-01', loads: '3', rate: '90', hours: '2', status: 'pending' };

async function seedOrders() {
  await q('DELETE FROM po_deliveries WHERE company_code IN ($1, $2)', [CO, CO2]);
  await q('DELETE FROM purchase_orders WHERE company_code IN ($1, $2)', [CO, CO2]);
  for (const [id, division] of [['sya-po-1', 'turf'], ['sya-po-2', 'paving']]) {
    await q(`INSERT INTO purchase_orders (id, company_code, division, project_id, po_num, supplier, material, cost_code, sub_code,
               total_units, unit_cost, total_cost, status, notes, created_at, updated_at)
             VALUES ($1, $2, $3, 'job-100', $4, 'Sample Supplier A', 'Stone', '01', '100', 100, 10, 1000, 'Partial', NULL,
               '2026-12-01T08:00:00Z', '2026-12-03T08:00:00Z')`, [id, CO, division, 'PO-' + id.slice(-1)]);
    await q(`INSERT INTO po_deliveries (po_id, company_code, delivery_date, units_delivered, unit_cost, delivery_cost, notes,
               line_id, invoice_num, tax, employee, po_row_id, split_id, created_at)
             VALUES ($1, $2, '2026-12-02', 40, 10, 400, NULL, $3, 'INV-1', 12, 'Test Foreman One', $4, 'split-a',
               '2026-12-02T08:00:00Z')`, [id, CO, 'line-' + id, 'row-' + id]);
  }
}
const OLD_ORDERS = [{ id: 'sya-po-1', po_num: 'PO-OLD', supplier: 'Sample Supplier A', material: 'Stone', total_units: 5, unit_cost: 1,
  status: 'Open', deliveries: [{ date: '2026-05-01', units_delivered: 1, unit_cost: 1 }] }];
const orderRows    = () => rowsOf('purchase_orders', 'id');
const deliveryRows = () => rowsOf('po_deliveries', 'po_id, line_id');

async function seedIc() {
  for (const t of ['intercompany_billing_entries', 'intercompany_companies', 'scale_manual_entries']) {
    await q(`DELETE FROM ${t} WHERE company_code IN ($1, $2)`, [CO, CO2]);
  }
  await SN.syncIntercompanyBillingEntries(makeSql(pool), CO, [
    { id: 'ic-1', source: 'dust', source_id: 'dust-row-1', company_name: 'Sample Customer A', actual_date: '2026-12-01', total: 500, division: 'dust' },
    { id: 'ic-2', source: 'trucking', source_id: 'tr-1', company_name: 'Sample Customer A', actual_date: '2026-12-02', total: 300, division: 'trucking' },
  ]);
  await q(`INSERT INTO intercompany_companies (id, company_code, name, divisions, notes, updated_at) VALUES
           ('icc-1', $1, 'Sample Customer A', '{dust}', NULL, '2026-12-03T08:00:00Z'),
           ('icc-2', $1, 'Sample Customer B', '{trucking}', NULL, '2026-12-03T08:00:00Z')`, [CO]);
  await q(`INSERT INTO scale_manual_entries (id, company_code, label, cost_code, sub_code, run_qty, total_cost, created_at) VALUES
           ('sc-1', $1, 'Run A', '01', '100', 10, 1000, '2026-12-01'),
           ('sc-2', $1, 'Run B', '02', '200', 20, 2000, '2026-12-02')`, [CO]);
  await q(`UPDATE intercompany_billing_entries SET updated_at = '2026-12-03T08:00:00Z' WHERE company_code = $1`, [CO]);
}
const icRows    = () => rowsOf('intercompany_billing_entries', 'id');
const iccRows   = () => rowsOf('intercompany_companies', 'id');
const scaleRows = () => rowsOf('scale_manual_entries', 'id');

async function seedCostAndInventory() {
  await q('DELETE FROM cost_items WHERE company_code IN ($1, $2)', [CO, CO2]);
  await q('DELETE FROM inventory_items WHERE company_code IN ($1, $2)', [CO, CO2]);
  await q('DELETE FROM mirror_rows_cleared WHERE company_code IN ($1, $2)', [CO, CO2]).catch(() => {});
  await q(`INSERT INTO cost_items (company_code, cost_code, sub_code, quantity, bid_item_cost, status, description, updated_at) VALUES
           ($1, '01', '100', 10, 1000, 'Active', 'Sample line A', '2026-12-03T08:00:00Z'),
           ($1, '02', '200', 20, 2000, 'At Risk', 'Sample line B', '2026-12-03T08:00:00Z')`, [CO]);
  await q(`INSERT INTO inventory_items (company_code, project_id, infill_type, location, quantity, unit, unit_cost, notes, date_added, updated_at) VALUES
           ($1, 'job-100', 'SBR', 'Yard A', 40, 'bags', 12, NULL, '2026-12-01', '2026-12-03T08:00:00Z'),
           ($1, 'job-100', 'Sand', 'Yard A', 10, 'tons', 30, NULL, '2026-12-02', '2026-12-03T08:00:00Z')`, [CO]);
  // Company B's own rows: a rebuild of Company A's tables must leave them be.
  await q(`INSERT INTO cost_items (company_code, cost_code, sub_code, quantity, bid_item_cost, status, description, updated_at) VALUES
           ($1, '01', '100', 5, 500, 'Active', 'Company B line A', '2026-12-03T08:00:00Z'),
           ($1, '04', '400', 7, 700, 'Complete', 'Company B line B', '2026-12-03T08:00:00Z')`, [CO2]);
  await q(`INSERT INTO inventory_items (company_code, project_id, infill_type, location, quantity, unit, unit_cost, notes, date_added, updated_at) VALUES
           ($1, 'job-b1', 'SBR', 'Yard Z', 9, 'bags', 11, NULL, '2026-12-01', '2026-12-03T08:00:00Z'),
           ($1, 'job-b1', 'Cork', 'Yard Z', 3, 'bags', 20, NULL, '2026-12-02', '2026-12-03T08:00:00Z')`, [CO2]);
}
const costRows = () => rowsOf('cost_items', 'id');
const invRows  = () => rowsOf('inventory_items', 'id');
// Company B's cost and inventory rows alone, whole, and any copy filed under it.
async function companyB() {
  const one = t => q(`SELECT to_jsonb(t)::text AS j FROM ${t} t WHERE company_code = $1 ORDER BY id`, [CO2]).then(r => r.map(x => x.j));
  const copies = await q(`SELECT count(*)::int AS n FROM mirror_rows_cleared
    WHERE company_code = $1 OR (entry->>'company_code') = $1`, [CO2]).catch(() => [{ n: -1 }]);
  return { cost: await one('cost_items'), inv: await one('inventory_items'), copies: copies[0].n };
}
const sameB = (a, b) => a.cost.length === 2 && a.inv.length === 2 && sameRows(a.cost, b.cost) && sameRows(a.inv, b.inv) && b.copies === 0;

// The blobs the sync reads, as a company would have them: current lists, the old ticket list.
async function seedBlobs(opts = {}) {
  const { cost, inv, ic, icc, scale, orders } = opts;
  const oldTickets = Object.prototype.hasOwnProperty.call(opts, 'oldTickets') ? opts.oldTickets : [OLD_TICKET];
  for (const k of ['fct_projects', 'fct_projects_index', 'fct_lists', 'fct_purchase_orders', 'fct_inventory', 'fct_cost_rows',
    'fct_trucking', 'fct_scale_manual', 'fct_intercompany_companies', 'fct_intercompany_billing_entries']) await drop(k);
  await put('fct_project_job-100', { id: 'job-100', 'project-name': 'Sample Field Job A', status: 'In Progress', bidItems: [] });
  if (oldTickets !== undefined) await put('fct_trucking', oldTickets);
  for (const d of JOB_DIVISIONS) await put(`fct_trucking:${d}`, []);
  const opt = (k, v) => v === undefined ? null : put(k, v);
  await opt('fct_cost_rows', cost);
  await opt('fct_inventory', inv);
  await opt('fct_intercompany_billing_entries', ic);
  await opt('fct_intercompany_companies', icc);
  await opt('fct_scale_manual', scale);
  await opt('fct_purchase_orders', orders);
}
async function seedAll(blobs) {
  await seedTickets(); await seedOrders(); await seedIc(); await seedCostAndInventory();
  await seedBlobs(blobs);
}
async function snapshot() {
  return { tickets: await ticketRows(), cleared: await clearedRows(), orders: await orderRows(), deliveries: await deliveryRows(),
    ic: await icRows(), icc: await iccRows(), scale: await scaleRows(), cost: await costRows(), inv: await invRows() };
}
const unchanged = (a, b, keys) => keys.filter(k => !sameRows(a[k], b[k]));

// ── A1 who may run it ────────────────────────────────────────────────────
async function a1() {
  console.log('\nA1 who may run it');
  await seedAll({ cost: [], inv: [], ic: [], icc: [], scale: [] });
  const before = await snapshot();
  let r = await sync('l3');
  ok('a level 3 token: 403, in plain words naming admins',
    r.statusCode === 403 && /admin/i.test(String(r.body && r.body.error)) && !/level3|JWT|adminSecret/.test(String(r.body && r.body.error)), show(r));
  const after = await snapshot();
  ok('  and nothing changed: every table as it was, no sync time written',
    unchanged(before, after, Object.keys(before)).length === 0 && (await blob('fct_last_sync')) === undefined,
    [unchanged(before, after, Object.keys(before)), await blob('fct_last_sync')]);
  r = await sync('l3', { companyCode: CO });
  ok('  naming its own company: 403 still', r.statusCode === 403, show(r));
  r = await sync('demoted');
  ok('a token signed as admin for an account since stood down to level 3: 403, judged on the account as it stands',
    r.statusCode === 403 && r.body && r.body.error === ADMINS_WORDS, show(r));
  r = await sync('l3_padmin');
  ok('level 3 in Turf with admin in another division: 403 (an admin is the company admin, as Manage Users makes one)', r.statusCode === 403, show(r));
  r = await sync('trk_admin', { companyCode: CO2 });
  ok('a company admin naming another company: 403', r.statusCode === 403, show(r));
  r = await sync('admin');
  ok('an admin token: 200, its own company', r.statusCode === 200 && r.body && r.body.ok === true && r.body.companyCode === CO, show(r));
  r = await sync(null, { adminSecret: process.env.ADMIN_SECRET, companyCode: CO.toLowerCase() });
  ok('the admin secret (the Run Sync button): 200', r.statusCode === 200 && r.body && r.body.ok === true && r.body.companyCode === CO, show(r));
  r = await sync('l3', { adminSecret: process.env.ADMIN_SECRET, companyCode: CO });
  ok('a level 3 token with the admin secret: the secret still works, as it always has', r.statusCode === 200 && r.body.companyCode === CO, show(r));
  r = await sync(null, { adminSecret: 'wrong', companyCode: CO });
  ok('a wrong admin secret: 403, saying the secret is wrong', r.statusCode === 403 && r.body && r.body.error === SECRET_WORDS, show(r));
  r = await sync(null, { companyCode: CO });
  ok('no token and no secret: 403, only an admin', r.statusCode === 403 && r.body && r.body.error === ADMINS_WORDS, show(r));
  r = await sync('plat', { companyCode: CO2 });
  ok('a platform admin naming another company: 200', r.statusCode === 200 && r.body.companyCode === CO2, show(r));
  // The same test as Manage Users: a platform admin is an admin whatever level
  // their account stores.
  for (const [who, level] of [['plat_l1', 'level 1'], ['plat_l3', 'level 3']]) {
    r = await sync(who);
    ok(`a platform admin whose stored role is ${level}: 200, its own company`, r.statusCode === 200 && r.body.companyCode === CO, show(r));
    r = await sync(who, { companyCode: CO2 });
    ok(`  and naming another company: 200`, r.statusCode === 200 && r.body.companyCode === CO2, show(r));
  }
}

// ── A2 the tickets ───────────────────────────────────────────────────────
async function a2() {
  console.log('\nA2 the tickets: every division\'s second copy and set-aside copies left alone');
  for (const [label, how] of [['an admin token', () => sync('admin')],
    ['the admin secret', () => sync(null, { adminSecret: process.env.ADMIN_SECRET, companyCode: CO })]]) {
    for (const [what, oldTickets] of [['the old Turf list holding one stale ticket', [OLD_TICKET]],
      ['the old Turf list empty', []], ['no old Turf list', undefined]]) {
      await seedAll({ oldTickets, cost: [], inv: [], ic: [], icc: [], scale: [] });
      const t0 = await ticketRows(), c0 = await clearedRows(), old0 = await blob('fct_trucking');
      const r = await how();
      const t1 = await ticketRows(), c1 = await clearedRows();
      const stale = await q('SELECT id FROM trucking_entries WHERE id = $1', ['old-1']);
      ok(`${label}, ${what}: 200; trucking_entries (${t0.length} rows in Turf, Paving, Kiewit, Mansio, Trucking and Company B) and trucking_entries_cleared (${c0.length}) byte for byte as they were; the stale ticket not put back`,
        r.statusCode === 200 && t0.length === 11 && c0.length === 5 && sameRows(t0, t1) && sameRows(c0, c1) && stale.length === 0,
        [show(r), t1.length, c1.length, stale]);
      if (what.startsWith('the old Turf list holding')) {
        ok(`  ${label}: the answer says tickets are not rebuilt here, and counts no tickets`,
          r.body && JSON.stringify(r.body).includes(TICKETS_WORDS) && !(r.body.stats && 'trucking_entries' in r.body.stats), show(r));
        ok(`  ${label}: the old list itself left as stored`, Array.isArray(old0) && old0.length === 1
          && JSON.stringify(await blob('fct_trucking')) === JSON.stringify(old0));
      }
    }
  }
}

// ── A3 the purchase orders ───────────────────────────────────────────────
async function a3() {
  console.log('\nA3 the purchase orders: not rebuilt from the old single order list');
  await seedAll({ orders: OLD_ORDERS, cost: [], inv: [], ic: [], icc: [], scale: [] });
  const o0 = await orderRows(), d0 = await deliveryRows();
  const r = await sync('admin');
  ok('an admin sync with a stale copy of an order in the old list: the order\'s second copy and its deliveries (line, invoice, tax, split) byte for byte as they were',
    r.statusCode === 200 && o0.length === 2 && d0.length === 2 && sameRows(o0, await orderRows()) && sameRows(d0, await deliveryRows()),
    [show(r), await orderRows(), await deliveryRows()]);
  ok('  the answer says orders are not rebuilt here, and counts none',
    /Purchase orders: not rebuilt here; each order save keeps its own copy\./.test(JSON.stringify(r.body))
    && !('purchase_orders' in (r.body.stats || {})) && !('po_deliveries' in (r.body.stats || {})), show(r));
}

// ── A4 intercompany and scale ────────────────────────────────────────────
async function a4() {
  console.log('\nA4 intercompany billing, intercompany companies, scale entries: nothing deleted');
  for (const [what, v, word] of [['an empty list', [], 'kept'], ['no list', undefined, 'kept'],
    ['a stored value that is not a list', { broken: true }, 'could not be read']]) {
    await seedAll({ cost: [], inv: [], ic: v, icc: v, scale: v });
    const s0 = await snapshot();
    const r = await sync('admin');
    const s1 = await snapshot();
    ok(`${what}: every intercompany billing row (the copy lost dust rows are rebuilt from) kept byte for byte`,
      r.statusCode === 200 && s0.ic.length === 2 && sameRows(s0.ic, s1.ic), [show(r), s1.ic]);
    ok(`${what}: every intercompany company and scale entry kept byte for byte`,
      s0.icc.length === 2 && s0.scale.length === 2 && sameRows(s0.icc, s1.icc) && sameRows(s0.scale, s1.scale), [s1.icc, s1.scale]);
    const t = (r.body && r.body.tables) || {}, st = (r.body && r.body.stats) || {};
    const names = ['intercompany_billing_entries', 'intercompany_companies', 'scale_manual_entries'];
    ok(`${what}: the answer says each was ${word}${word === 'kept' ? '' : ', never 0'}`,
      names.every(k => t[k] === word) && (word === 'kept' || names.every(k => st[k] === word)), show(r));
  }
  await seedAll({ cost: [], inv: [],
    ic: [{ id: 'ic-1', source: 'dust', source_id: 'dust-row-1', company_name: 'Sample Customer A', actual_date: '2026-12-01', total: 650, division: 'dust' }],
    icc: [{ id: 'icc-1', name: 'Sample Customer A (renamed)', divisions: ['dust'] }],
    scale: [{ id: 'sc-1', label: 'Run A (again)', cost_code: '01', sub_code: '100', run_qty: 11, total_cost: 1100 }] });
  const r = await sync('admin');
  const ic = await q('SELECT id, total::float8 AS total FROM intercompany_billing_entries WHERE company_code = $1 ORDER BY id', [CO]);
  const icc = await q('SELECT id, name FROM intercompany_companies WHERE company_code = $1 ORDER BY id', [CO]);
  const sc = await q('SELECT id, label FROM scale_manual_entries WHERE company_code = $1 ORDER BY id', [CO]);
  ok('a list of one: that one updated, the row it leaves out kept (billing)',
    r.statusCode === 200 && JSON.stringify(ic) === JSON.stringify([{ id: 'ic-1', total: 650 }, { id: 'ic-2', total: 300 }]), [show(r), ic]);
  ok('  (intercompany companies)', JSON.stringify(icc) === JSON.stringify([{ id: 'icc-1', name: 'Sample Customer A (renamed)' }, { id: 'icc-2', name: 'Sample Customer B' }]), icc);
  ok('  (scale entries)', JSON.stringify(sc) === JSON.stringify([{ id: 'sc-1', label: 'Run A (again)' }, { id: 'sc-2', label: 'Run B' }]), sc);
  const t = (r.body && r.body.tables) || {};
  ok('  the answer says each was synced, with the count written',
    t.intercompany_billing_entries === 'synced' && t.intercompany_companies === 'synced' && t.scale_manual_entries === 'synced'
    && (r.body.stats || {}).intercompany_billing_entries === 1 && r.body.stats.intercompany_companies === 1 && r.body.stats.scale_manual_entries === 1, show(r));
}

// ── A5 cost rows and inventory ───────────────────────────────────────────
async function a5() {
  console.log('\nA5 cost rows and inventory: an empty or unread list never replaces a full table');
  for (const [what, v] of [['an empty list', []], ['no list', undefined], ['a list that is not one', { broken: true }]]) {
    await seedAll({ cost: v, inv: v, ic: [], icc: [], scale: [] });
    const s0 = await snapshot();
    const r = await sync('admin');
    const s1 = await snapshot();
    ok(`${what}: cost_items and inventory_items (2 rows each, and Company B's 2) kept byte for byte`,
      r.statusCode === 200 && s0.cost.length === 4 && s0.inv.length === 4 && sameRows(s0.cost, s1.cost) && sameRows(s0.inv, s1.inv),
      [show(r), s1.cost, s1.inv]);
    const t = (r.body && r.body.tables) || {}, st = (r.body && r.body.stats) || {};
    ok(`${what}: the answer for each is "could not be read", never 0`,
      t.cost_items === 'could not be read' && t.inventory_items === 'could not be read'
      && st.cost_items === 'could not be read' && st.inventory_items === 'could not be read', show(r));
  }
  // An empty table with an empty list: nothing to keep, nothing to read wrong.
  // Company B's rows are another company's, and count for nothing here.
  await seedAll({ cost: [], inv: [], ic: [], icc: [], scale: [] });
  await q('DELETE FROM cost_items WHERE company_code = $1', [CO]);
  await q('DELETE FROM inventory_items WHERE company_code = $1', [CO]);
  let r = await sync('admin');
  ok('an empty cost table and an empty list: synced, 0 (inventory the same), whatever Company B holds',
    r.statusCode === 200 && (r.body.tables || {}).cost_items === 'synced' && r.body.stats.cost_items === 0
    && r.body.tables.inventory_items === 'synced' && r.body.stats.inventory_items === 0, show(r));
  // An empty table with a stored value that is not a list: that read failed,
  // which is not the same as a company with none.
  await seedAll({ cost: { broken: true }, inv: { broken: true }, ic: [], icc: [], scale: [] });
  await q('DELETE FROM cost_items WHERE company_code = $1', [CO]);
  await q('DELETE FROM inventory_items WHERE company_code = $1', [CO]);
  r = await sync('admin');
  ok('an empty table with a stored value that is not a list: "could not be read" (cost rows and inventory), never 0',
    r.statusCode === 200 && (r.body.tables || {}).cost_items === 'could not be read' && r.body.stats.cost_items === 'could not be read'
    && r.body.tables.inventory_items === 'could not be read' && r.body.stats.inventory_items === 'could not be read', show(r));

  // A list that replaces the table: every row it takes away copied first.
  await seedAll({ ic: [], icc: [], scale: [],
    cost: [{ cost_code: '01', sub_code: '100', quantity: 12, bid_item_cost: 1200, status: 'Active', description: 'Sample line A' }],
    inv: [{ rubber_type: 'SBR', location: 'Yard B', bags_produced: 44, unit: 'bags', unit_cost: 12, project_id: 'job-100', date: '2026-12-04' }] });
  const was = { cost: await q('SELECT to_jsonb(t) AS j FROM cost_items t WHERE company_code = $1 ORDER BY id', [CO]),
    inv: await q('SELECT to_jsonb(t) AS j FROM inventory_items t WHERE company_code = $1 ORDER BY id', [CO]) };
  let b0 = await companyB();
  r = await sync('admin');
  const cost = await q('SELECT cost_code, quantity::float8 AS quantity FROM cost_items WHERE company_code = $1', [CO]);
  const inv = await q('SELECT infill_type, location, quantity::float8 AS quantity FROM inventory_items WHERE company_code = $1', [CO]);
  ok('a list of one: each table now holds that one (synced, 1)',
    r.statusCode === 200 && JSON.stringify(cost) === JSON.stringify([{ cost_code: '01', quantity: 12 }])
    && JSON.stringify(inv) === JSON.stringify([{ infill_type: 'SBR', location: 'Yard B', quantity: 44 }])
    && (r.body.tables || {}).cost_items === 'synced' && r.body.stats.cost_items === 1
    && (r.body.tables || {}).inventory_items === 'synced' && r.body.stats.inventory_items === 1, [show(r), cost, inv]);
  const cc = await copiesOf('cost_items'), ci = await copiesOf('inventory_items');
  ok('  every cost row it took away kept whole first in mirror_rows_cleared (reason admin-sync, by the admin who ran it)',
    Array.isArray(cc) && cc.length === 2 && cc.every(c => c.reason === 'admin-sync' && c.company_code === CO && c.cleared_by === 'sya.admin')
    && JSON.stringify(cc.map(c => c.entry)) === JSON.stringify(was.cost.map(w => w.j)), [cc, was.cost]);
  ok('  every inventory row it took away kept whole first',
    Array.isArray(ci) && ci.length === 2 && ci.every(c => c.reason === 'admin-sync')
    && JSON.stringify(ci.map(c => c.entry)) === JSON.stringify(was.inv.map(w => w.j)), [ci, was.inv]);
  ok('  the answer counts the copies kept', r.body.copied && r.body.copied.cost_items === 2 && r.body.copied.inventory_items === 2, show(r));
  let b1 = await companyB();
  ok('  Company B\'s cost and inventory rows (2 each) byte for byte, and none of them copied', sameB(b0, b1), [b0, b1]);

  // Run again over the same lists: each table already holds its list, so
  // nothing is taken away and nothing more is copied.
  const again0 = { cost: await costRows(), inv: await invRows() };
  r = await sync('admin');
  ok('run again over the same lists: each table byte for byte as it was (synced, 1), nothing more copied',
    r.statusCode === 200 && sameRows(again0.cost, await costRows()) && sameRows(again0.inv, await invRows())
    && (r.body.tables || {}).cost_items === 'synced' && r.body.stats.cost_items === 1
    && r.body.tables.inventory_items === 'synced' && r.body.stats.inventory_items === 1
    && r.body.copied && r.body.copied.cost_items === 0 && r.body.copied.inventory_items === 0
    && (await copiesOf('cost_items')).length === 2 && (await copiesOf('inventory_items')).length === 2,
    [show(r), await costRows(), await invRows()]);

  // The Run Sync button (the admin secret), with lists of two: its copies say
  // so, and a longer list is copied first the same way.
  await seedAll({ ic: [], icc: [], scale: [],
    cost: [{ cost_code: '01', sub_code: '100', quantity: 12, bid_item_cost: 1200, status: 'Active', description: 'Sample line A' },
      { cost_code: '05', sub_code: '500', quantity: 3, bid_item_cost: 300, status: 'On Hold', description: 'Sample line E' }],
    inv: [{ rubber_type: 'SBR', location: 'Yard B', bags_produced: 44, unit: 'bags', unit_cost: 12, project_id: 'job-100', date: '2026-12-04' },
      { rubber_type: 'Cork', location: 'Yard B', bags_produced: 6, unit: 'bags', unit_cost: 25, project_id: 'job-100', date: '2026-12-04' }] });
  b0 = await companyB();
  r = await sync(null, { adminSecret: process.env.ADMIN_SECRET, companyCode: CO });
  const sc = await copiesOf('cost_items'), si = await copiesOf('inventory_items');
  const cost2 = await q('SELECT cost_code, quantity::float8 AS quantity FROM cost_items WHERE company_code = $1 ORDER BY cost_code', [CO]);
  const inv2 = await q('SELECT infill_type, quantity::float8 AS quantity FROM inventory_items WHERE company_code = $1 ORDER BY infill_type', [CO]);
  ok('the admin secret\'s run with lists of two: each table holds the two (synced, 2)',
    r.statusCode === 200 && JSON.stringify(cost2) === JSON.stringify([{ cost_code: '01', quantity: 12 }, { cost_code: '05', quantity: 3 }])
    && JSON.stringify(inv2) === JSON.stringify([{ infill_type: 'Cork', quantity: 6 }, { infill_type: 'SBR', quantity: 44 }])
    && r.body.stats.cost_items === 2 && r.body.stats.inventory_items === 2, [show(r), cost2, inv2]);
  ok('  the 2 rows each took away copied first, and the copies say "admin secret"',
    Array.isArray(sc) && sc.length === 2 && Array.isArray(si) && si.length === 2
    && [...sc, ...si].every(c => c.cleared_by === 'admin secret' && c.reason === 'admin-sync'), [show(r), sc, si]);
  b1 = await companyB();
  ok('  Company B\'s rows byte for byte, none copied', sameB(b0, b1), [b0, b1]);

  // The copy, the delete and the new rows are one statement: a list the
  // table refuses (a status the column does not take) changes nothing.
  await seedAll({ ic: [], icc: [], scale: [], inv: [],
    cost: [{ cost_code: '01', sub_code: '100', quantity: 1, bid_item_cost: 1, status: 'Not A Status' }] });
  const c0 = await costRows();
  r = await sync('admin');
  const c1 = await costRows();
  const cc2 = await copiesOf('cost_items');
  ok('a list the table refuses: the sync fails, every cost row as it was and no copy made (one statement)',
    r.statusCode === 500 && sameRows(c0, c1) && c0.length === 4 && Array.isArray(cc2) && cc2.length === 0, [show(r), c1, cc2]);
}

// ── A5b a save that lands while the sync runs ────────────────────────────
const COST_ONE = [{ cost_code: '01', sub_code: '100', quantity: 12, bid_item_cost: 1200, status: 'Active', description: 'Sample line A' }];
const INV_ONE = [{ rubber_type: 'SBR', location: 'Yard B', bags_produced: 44, unit: 'bags', unit_cost: 12, project_id: 'job-100', date: '2026-12-04' }];
const versionOf = async key => ((await q(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v
  FROM app_data WHERE key = $1`, [`${CO}:${key}`]))[0] || {}).v;
async function a5b() {
  console.log('\nA5b a save that lands while the sync runs is not undone by the list the sync read before it');
  await seedAll({ ic: [], icc: [], scale: [], cost: COST_ONE, inv: INV_ONE });
  const newInv = [
    { rubber_type: 'SBR', location: 'Yard C', bags_produced: 7, unit: 'bags', unit_cost: 12, project_id: 'job-100', date: '2026-12-05' },
    { rubber_type: 'Sand', location: 'Yard C', bags_produced: 3, unit: 'tons', unit_cost: 30, project_id: 'job-100', date: '2026-12-05' }];
  const newCost = [{ cost_code: '03', sub_code: '300', quantity: 5, bid_item_cost: 500, status: 'Active', description: 'Sample line C' }];
  const landed = {};
  // Just before the sync rebuilds a table from the list it read, a save of
  // that list lands, with its own write-through.
  NEON = () => hookedSql(async text => {
    if (/DELETE FROM inventory_items/.test(text) && !landed.inv) {
      landed.inv = true;
      await put('fct_inventory', newInv);
      await SN.syncForKey(makeSql(pool), CO, 'fct_inventory', newInv, await versionOf('fct_inventory'));
    }
    if (/DELETE FROM cost_items/.test(text) && !landed.cost) {
      landed.cost = true;
      await put('fct_cost_rows', newCost);
      await SN.syncForKey(makeSql(pool), CO, 'fct_cost_rows', newCost);
    }
  });
  let r;
  try { r = await sync('admin'); } finally { NEON = plainNeon; }
  const inv = await q('SELECT location, quantity::float8 AS quantity FROM inventory_items WHERE company_code = $1 ORDER BY quantity DESC', [CO]);
  const cost = await q('SELECT cost_code FROM cost_items WHERE company_code = $1', [CO]);
  ok('the inventory copy holds what the save that landed wrote (Yard C x2), not the older list (Yard B)',
    r.statusCode === 200 && landed.inv && JSON.stringify(inv) === JSON.stringify([{ location: 'Yard C', quantity: 7 }, { location: 'Yard C', quantity: 3 }]),
    [show(r), inv]);
  ok('  and the cost copy what its save wrote (03), not the older list (01)',
    landed.cost && JSON.stringify(cost) === JSON.stringify([{ cost_code: '03' }]), cost);
  const t = (r.body && r.body.tables) || {};
  ok('  each answered "kept" (left to the save\'s own sync), with nothing copied away',
    t.inventory_items === 'kept' && t.cost_items === 'kept' && r.body.copied && r.body.copied.inventory_items === 0 && r.body.copied.cost_items === 0,
    show(r));
}

// ── A5c the deploy's driver ──────────────────────────────────────────────
async function a5c() {
  console.log('\nA5c the deploy\'s driver (lazy queries, transactions): the rebuild under its lock');
  await seedAll({ ic: [], icc: [], scale: [], cost: COST_ONE, inv: INV_ONE });
  const b0 = await companyB();
  NEON = () => lazySql();
  let r;
  try { r = await sync('admin'); } finally { NEON = plainNeon; }
  const cost = await q('SELECT cost_code, quantity::float8 AS quantity FROM cost_items WHERE company_code = $1', [CO]);
  const inv = await q('SELECT location, quantity::float8 AS quantity FROM inventory_items WHERE company_code = $1', [CO]);
  ok('an admin sync on the deploy\'s driver: each table holds the list of one (synced, 1), and says so',
    r.statusCode === 200 && JSON.stringify(cost) === JSON.stringify([{ cost_code: '01', quantity: 12 }])
    && JSON.stringify(inv) === JSON.stringify([{ location: 'Yard B', quantity: 44 }])
    && (r.body.tables || {}).cost_items === 'synced' && r.body.stats.cost_items === 1
    && r.body.tables.inventory_items === 'synced' && r.body.stats.inventory_items === 1, [show(r), cost, inv]);
  ok('  the two rows each rebuild took away copied first, and counted',
    r.body.copied && r.body.copied.cost_items === 2 && r.body.copied.inventory_items === 2
    && (await copiesOf('cost_items')).length === 2 && (await copiesOf('inventory_items')).length === 2, show(r));
  const b1 = await companyB();
  ok('  Company B\'s cost and inventory rows byte for byte, none copied', sameB(b0, b1), [b0, b1]);

  // Two rebuilds at once, both held behind another connection's row locks
  // until each is waiting: the second must find the table already holding
  // the list, not add its rows to the first's.
  for (const [table, list, fn] of [['cost_items', COST_ONE, 'syncCostRows'], ['inventory_items', INV_ONE, 'syncInventory']]) {
    await seedAll({ ic: [], icc: [], scale: [], cost: COST_ONE, inv: INV_ONE });
    const key = table === 'cost_items' ? 'fct_cost_rows' : 'fct_inventory';
    const opts = { keep: true, by: 'sya.admin', version: await versionOf(key) };
    const one = () => (fn === 'syncInventory' ? SN.syncInventory(lazySql(), CO, list, null, opts) : SN.syncCostRows(lazySql(), CO, list, opts));
    const c = await pool.connect();
    let out;
    try {
      await c.query('BEGIN');
      await c.query(`SELECT 1 FROM ${table} WHERE company_code = $1 FOR UPDATE`, [CO]);
      const both = Promise.all([one(), one()].map(p => p.catch(err => ({ error: err.message }))));
      for (let i = 0; i < 100; i++) {
        const w = await q(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        if (w[0].n >= 2) break;
        await sleep(50);
      }
      await c.query('COMMIT');
      out = await both;
    } finally { c.release(); }
    const n = (await q(`SELECT count(*)::int AS n FROM ${table} WHERE company_code = $1`, [CO]))[0].n;
    const copies = await copiesOf(table);
    const answers = out.map(a => a && (a.error || a.table));
    ok(`two rebuilds of ${table} at once: the table holds the list once (1 row), and the 2 rows it replaced are copied once`,
      n === 1 && Array.isArray(copies) && copies.length === 2, [n, Array.isArray(copies) ? copies.length : copies, out]);
    ok('  both answer synced, one with the 2 copies and the other with none',
      answers.every(a => a === 'synced') && out.map(a => a.copied).sort().join() === '0,2', out);
  }
}

// ── A6 the answer ────────────────────────────────────────────────────────
async function a6() {
  console.log('\nA6 the answer names each table');
  await seedAll({ cost: [], inv: undefined, ic: [], icc: [], scale: [] });
  const r = await sync(null, { adminSecret: process.env.ADMIN_SECRET, companyCode: CO });
  const t = (r.body && r.body.tables) || {};
  const allowed = new Set(['synced', 'kept', 'could not be read']);
  const named = ['projects', 'bid_items', 'employees', 'equipment', 'suppliers', 'inventory_items', 'cost_items',
    'scale_manual_entries', 'intercompany_companies', 'intercompany_billing_entries'];
  ok('every table the sync writes is named synced, kept or "could not be read"',
    r.statusCode === 200 && named.every(k => allowed.has(t[k])), show(r));
  ok('  and the tickets and orders are named as not rebuilt here',
    Array.isArray(r.body.notes) && r.body.notes.includes(TICKETS_WORDS)
    && r.body.notes.includes('Purchase orders: not rebuilt here; each order save keeps its own copy.'), show(r));
}

// ── A7 the old ticket list ───────────────────────────────────────────────
async function a7() {
  console.log('\nA7 the old ticket list (fct_trucking) cannot be saved, at any level');
  await seedAll({ cost: [], inv: [], ic: [], icc: [], scale: [] });
  await put('fct_trucking', [OLD_TICKET]);
  const old0 = await blob('fct_trucking');
  for (const who of ['trk_l1', 'trk_l2', 'trk_l3', 'trk_admin', 'admin', 'plat']) {
    const t0 = await ticketRows(), c0 = await clearedRows();
    let r = await dataCall(who, 'PUT', 'fct_trucking', { value: [{ id: 'turf-1', tr_number: 'TR-0001', driver: 'Test Driver One' }] });
    const t1 = await ticketRows(), c1 = await clearedRows();
    ok(`${who}: a PUT of one ticket is 403 with the new words; every division's tickets and set-aside copies as they were`,
      r.statusCode === 403 && r.body && r.body.error === LEFT_WORDS && t0.length === 11 && sameRows(t0, t1) && sameRows(c0, c1),
      [show(r), t1.length]);
    r = await dataCall(who, 'PUT', 'fct_trucking', { value: [] });
    ok(`${who}: a PUT of none is 403 too, and the tickets stay`, r.statusCode === 403 && r.body.error === LEFT_WORDS && sameRows(t0, await ticketRows()), show(r));
    r = await dataCall(who, 'PATCH', 'fct_trucking', { fields: { x: 1 } });
    ok(`${who}: a PATCH is 403 too`, r.statusCode === 403 && r.body.error === LEFT_WORDS, show(r));
    ok(`${who}: the old list as stored`, JSON.stringify(await blob('fct_trucking')) === JSON.stringify(old0), await blob('fct_trucking'));
  }
  const r = await dataCall('trk_l1', 'GET', 'fct_trucking');
  ok('it can still be read', r.statusCode === 200 && r.body && Array.isArray(r.body.value) && (r.body.value[0] || {}).id === 'old-1', show(r));
  await seedTickets();
  const t0 = await ticketRows();
  await quiet(() => SN.syncForKey(makeSql(pool), CO, 'fct_trucking', [OLD_TICKET]));
  const t1 = await ticketRows();
  await quiet(() => SN.syncForKey(makeSql(pool), CO, 'fct_trucking', []));
  const t2 = await ticketRows();
  ok('the write-through takes no route for it: a list of one leaves every division\'s rows (11), the old ticket not added',
    t0.length === 11 && sameRows(t0, t1), t1.length);
  ok('  nor does a list of none', sameRows(t0, t2), t2.length);
}

// ── A8 the schema ────────────────────────────────────────────────────────
async function a8() {
  console.log('\nA8 the schema: the copy table, split as scripts/run-schema.js splits it, twice');
  const { statementsIn } = require(path.join(ROOT, 'scripts/run-schema.js'));
  const piece = statementsIn('neon-schema.sql').filter(s => /\bmirror_rows_cleared\b/.test(s));
  const errors = [];
  for (let i = 0; i < 2; i++) for (const s of piece) { try { await q(s); } catch (err) { errors.push(err.message); } }
  ok('its statements come whole through the split, IF NOT EXISTS, no DO block, and run twice with no error',
    piece.length >= 1 && piece.every(s => /IF NOT EXISTS/.test(s) && !/\bDO\b/.test(s)) && errors.length === 0, [piece, errors]);
  const text = fs.readFileSync(path.join(ROOT, 'neon-schema.sql'), 'utf8');
  const at = text.indexOf('CREATE TABLE IF NOT EXISTS mirror_rows_cleared');
  const lib = text.indexOf('CREATE TABLE IF NOT EXISTS mathis_library_docs');
  ok('it sits before the library section', at > 0 && lib > 0 && at < lib, [at, lib]);
  const cols = await q(`SELECT column_name, data_type, is_nullable FROM information_schema.columns
    WHERE table_name = 'mirror_rows_cleared' ORDER BY ordinal_position`);
  ok('its columns: company_code, table_name, entry (jsonb), cleared_at, cleared_by, reason',
    JSON.stringify(cols.map(c => [c.column_name, c.data_type, c.is_nullable])) === JSON.stringify([
      ['company_code', 'text', 'NO'], ['table_name', 'text', 'NO'], ['entry', 'jsonb', 'NO'],
      ['cleared_at', 'timestamp with time zone', 'NO'], ['cleared_by', 'text', 'YES'], ['reason', 'text', 'NO']]), cols);
}

// ── A9 the sign-in's background sync ─────────────────────────────────────
async function a9() {
  console.log('\nA9 the sign-in\'s background sync (api/auth/login.js) keeps what the Run Sync keeps');
  const login = require(path.join(ROOT, 'api/auth/login.js'));
  // A sign-in, then its background sync (not awaited by the sign-in) to its
  // end: it writes the sync time last.
  const signIn = async () => {
    await drop('fct_last_sync');
    const l = console.log;
    console.log = () => {};
    try {
      const r = await run(login, { method: 'POST', query: {}, headers: {},
        body: { companyCode: CO.toLowerCase(), username: 'sya.signin', password: SIGN_IN_PASSWORD } });
      let done = false;
      for (let i = 0; i < 200 && !done; i++) {
        done = (await blob('fct_last_sync')) !== undefined;
        if (!done) await sleep(50);
      }
      return { r, done };
    } finally { console.log = l; }
  };
  const projects = async () => (await q('SELECT count(*)::int AS n FROM projects WHERE company_code = $1', [CO]))[0].n;

  // A company with no Turf job: the projects copy stays empty, so every
  // sign-in runs it. The old order list holds a stale copy of an order.
  await seedAll({ orders: OLD_ORDERS, cost: [], ic: [], icc: [], scale: [], inv: INV_ONE });
  await drop('fct_project_job-100');
  await q('DELETE FROM bid_items WHERE company_code = $1', [CO]);
  await q('DELETE FROM projects WHERE company_code = $1', [CO]);
  const o0 = await orderRows(), d0 = await deliveryRows();
  const was = await q('SELECT to_jsonb(t) AS j FROM inventory_items t WHERE company_code = $1 ORDER BY id', [CO]);
  const b0 = await companyB();
  let s = await signIn();
  ok('a sign-in (Trucking level 1) with the projects copy empty: 200, and its background sync ran to the end',
    s.r.statusCode === 200 && s.done && (await projects()) === 0, [show(s.r), s.done]);
  ok('  the orders and their deliveries (line, invoice, tax, split) byte for byte as they were: not rebuilt from the old order list',
    o0.length === 2 && d0.length === 2 && sameRows(o0, await orderRows()) && sameRows(d0, await deliveryRows()),
    [await orderRows(), await deliveryRows()]);
  const inv = await q('SELECT location, quantity::float8 AS quantity FROM inventory_items WHERE company_code = $1', [CO]);
  const ci = await copiesOf('inventory_items');
  ok('  the inventory copy rebuilt from its list, each of the 2 rows it took away kept whole first (reason sign-in-sync, by who signed in)',
    JSON.stringify(inv) === JSON.stringify([{ location: 'Yard B', quantity: 44 }]) && Array.isArray(ci) && ci.length === 2
    && ci.every(c => c.reason === 'sign-in-sync' && c.cleared_by === 'sya.signin')
    && JSON.stringify(ci.map(c => c.entry)) === JSON.stringify(was.map(w => w.j)), [inv, ci]);
  const b1 = await companyB();
  ok('  Company B\'s inventory (and cost) rows byte for byte, none copied', sameB(b0, b1), [b0, b1]);

  const i1 = await invRows();
  s = await signIn();
  ok('a second sign-in (the projects copy still empty, so it runs again): the inventory copy byte for byte as it was, nothing more copied',
    s.done && (await projects()) === 0 && sameRows(i1, await invRows()) && (await copiesOf('inventory_items')).length === 2,
    [s.done, await invRows(), (await copiesOf('inventory_items')).length]);

  for (const [what, v] of [['empty', []], ['missing', undefined], ['not a list', { broken: true }]]) {
    if (v === undefined) await drop('fct_inventory'); else await put('fct_inventory', v);
    s = await signIn();
    ok(`a sign-in with the inventory list ${what}: the copy kept byte for byte, nothing copied`,
      s.done && sameRows(i1, await invRows()) && (await copiesOf('inventory_items')).length === 2,
      [s.done, await invRows(), (await copiesOf('inventory_items')).length]);
  }
  ok('  and the orders still byte for byte as they were', sameRows(o0, await orderRows()) && sameRows(d0, await deliveryRows()));
}

// ── A10 admin.html in a real browser ─────────────────────────────────────
async function a10() {
  console.log('\nA10 admin.html draws the real answer (a real browser)');
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { console.log('  (skipping: playwright not found; set NODE_PATH)'); return; }
  // Cost rows: an empty list over a full table. Scale entries: no list.
  // Inventory: a list of one over two rows.
  await seedAll({ cost: [], inv: INV_ONE, ic: [], icc: [], scale: undefined });
  const html = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('http://sync.test/**', async route => {
      const req = route.request(), u = new URL(req.url());
      const send = (status, body, type = 'application/json') =>
        route.fulfill({ status, contentType: type, body: typeof body === 'string' ? body : JSON.stringify(body) }).catch(() => {});
      if (u.pathname === '/admin.html') return send(200, html, 'text/html');
      if (u.pathname === '/api/admin/companies') return send(200, { companies: [] });
      if (u.pathname === '/api/admin/users') return send(200, { users: [] });
      if (u.pathname === '/api/admin/sync-db' && req.method() === 'POST') {
        let body = {};
        try { body = JSON.parse(req.postData() || '{}'); } catch { /* none */ }
        const r = await run(syncDb, { method: 'POST', query: {}, headers: {}, body });
        return send(typeof r.statusCode === 'number' ? r.statusCode : 500, r.body);
      }
      return send(404, { error: 'not here' });
    });
    await page.goto('http://sync.test/admin.html');
    await page.fill('#secret-input', process.env.ADMIN_SECRET);
    await page.click('#auth-btn');
    await page.waitForSelector('#main-panel', { state: 'visible', timeout: 5000 }).catch(() => {});
    await page.fill('#sync-company', CO);
    await page.click('#sync-btn');
    await page.waitForFunction(() => document.getElementById('sync-stats').style.display === 'block', null, { timeout: 15000 }).catch(() => {});
    const cards = await page.evaluate(() => [...document.querySelectorAll('#sync-stats-grid > div')].map(d => ({
      text: d.innerText,
      figure: d.firstElementChild ? d.firstElementChild.textContent.trim() : null,
      color: d.firstElementChild ? getComputedStyle(d.firstElementChild).color : null,
    })));
    const card = label => cards.find(c => c.text && c.text.toUpperCase().includes(label.toUpperCase())) || {};
    const panel = await page.evaluate(() => document.getElementById('main-panel').innerText);
    ok('Scale Entries, left as they were with no list: the figure reads "kept", not 0',
      card('Scale Entries').figure === 'kept', JSON.stringify(cards));
    ok('Cost Rows, an empty list over a full table: "could not be read", in amber',
      card('Cost Rows').figure === 'could not be read' && card('Cost Rows').color === 'rgb(251, 191, 36)', JSON.stringify(card('Cost Rows')));
    ok('Inventory Items: 1, synced', card('Inventory Items').figure === '1' && /synced/.test(card('Inventory Items').text), JSON.stringify(card('Inventory Items')));
    ok('the panel no longer says it mirrors all app data, or that it runs after each deploy',
      !/Mirrors all app data/i.test(panel) && !/after each deploy/i.test(panel) && /not rebuilt here/.test(panel), panel.slice(0, 400));
    ok('no page error', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally { await browser.close(); }
}

(async () => {
  try {
    await setUp();
    for (const step of [a1, a2, a3, a4, a5, a5b, a5c, a6, a7, a8, a9, a10]) {
      try { await step(); } catch (err) { ok(`${step.name} ran to the end`, false, err.stack); }
    }
  } finally {
    await wipe().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
