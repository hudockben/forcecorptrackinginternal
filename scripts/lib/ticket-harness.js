'use strict';
/**
 * What the trucking ticket suites share (scripts/test-trucking-ticket-ops-sql.js
 * and scripts/test-trucking-ticket-merge-sql.js): the real handlers
 * (api/trucking.js, api/daily-rows.js, the cron sweep) against a real
 * Postgres, the neon driver swapped for a pool on it; logins at every level;
 * and the job page's own Trucking code lifted from tracker.html, its requests
 * sent to those handlers in an order the test chooses.
 *
 * Invented, round data only: Company A (TSA) and Company B (TSB), Job 100 to
 * 700, Driver A and Driver B, Tri-Axle 1 at 100 an hour, Lowboy 2 at 120,
 * Loader 3 at 80, TR-0001 and up, 10 loads, 5 hours.
 *
 * Required before anything under api/ (it swaps the driver as it loads).
 */
const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..', '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'ticket-suite-secret';
process.env.DATABASE_URL = 'postgresql://stub/neondb';
process.env.CRON_SECRET = 'ticket-suite-cron';
const pool = new Pool({ connectionString: URL_, max: 8 });

// Runs before each statement when set: lands another write at an exact point.
const state = { sqlHook: null };
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') {
    if (state.sqlHook) await state.sqlHook(strings, values[0] || []);
    return c.query(strings, values[0] || []).then(r => r.rows);
  }
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  if (state.sqlHook) await state.sqlHook(text, values);
  return c.query(text, values).then(r => r.rows);
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: () => makeSql(pool) };
  return origLoad.apply(this, arguments);
};

const jwt       = require('jsonwebtoken');
const { sliceSource, requireFn } = require('./fn-source');
const trucking  = require(path.join(ROOT, 'api/trucking.js'));
const dailyRows = require(path.join(ROOT, 'api/daily-rows.js'));
const sweepCron = require(path.join(ROOT, 'api/cron/mathis-actions-sweep.js'));
const poSync    = require(path.join(ROOT, 'api/lib/po-sync.js'));
const E         = require(path.join(ROOT, 'api/lib/blob-entries.js'));
let linked = null;
try { linked = require(path.join(ROOT, 'api/lib/linked-entries.js')); } catch { linked = null; }
const LH = (linked && linked.hooks) || {};
const SQL = makeSql(pool);

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const counts = () => ({ passed, failed });
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const has = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k);

const CO = 'TSA', CO2 = 'TSB';
const VERSION_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}000Z$/;
const isV = v => typeof v === 'string' && VERSION_RE.test(v);
const ROW_MONEY = ['rate', 'equip_unit_cost', 'unit_cost', 'material_cost', 'equip_total_override', 'total_cost'];

// ── Who signs in ─────────────────────────────────────────────────────────
const ALL = { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin', trucking: 'admin', purchase_orders: 'admin', dust: 'admin' };
const PEOPLE = {
  admin:   [CO, 'test.admin',  'admin',  ALL],
  t_sales: [CO, 'test.tsales', 'level1', { turf: 'sales' }],
  p_sales: [CO, 'test.psales', 'level1', { paving: 'sales' }],
  k_sales: [CO, 'test.ksales', 'level1', { kiewit: 'sales' }],
  t_l1:    [CO, 'test.l1',     'level1', { turf: 'level1' }],
  t_l1b:   [CO, 'test.l1b',    'level1', { turf: 'level1' }],
  t_l2:    [CO, 'test.l2',     'level2', { turf: 'level2' }],
  t_l2b:   [CO, 'test.l2b',    'level2', { turf: 'level2' }],
  t_l3:    [CO, 'test.l3',     'level3', { turf: 'level3' }],
  t_l3b:   [CO, 'test.l3b',    'level3', { turf: 'level3' }],
  k_l2:    [CO, 'test.kl2',    'level2', { kiewit: 'level2' }],
  m_l2:    [CO, 'test.ml2',    'level2', { mansio: 'level2' }],
  p_l3:    [CO, 'test.pl3',    'level3', { paving: 'level3' }],
  b_admin: [CO2, 'test.badmin', 'admin', { turf: 'admin' }],
  // Each level in each job division (the ?force=1 checks), and a platform
  // admin, who holds no division role of its own.
  p_l1:    [CO, 'test.pl1',    'level1', { paving: 'level1' }],
  p_l2:    [CO, 'test.pl2',    'level2', { paving: 'level2' }],
  k_l1:    [CO, 'test.kl1',    'level1', { kiewit: 'level1' }],
  k_l3:    [CO, 'test.kl3',    'level3', { kiewit: 'level3' }],
  m_l1:    [CO, 'test.ml1',    'level1', { mansio: 'level1' }],
  m_l3:    [CO, 'test.ml3',    'level3', { mansio: 'level3' }],
  m_sales: [CO, 'test.msales', 'level1', { mansio: 'sales' }],
  plat:    [CO, 'test.plat',   'admin',  null, { platform: true }],
  // Each level in Dust, a division outside the four job divisions, where no
  // login prices; a sales setting there reads as no access.
  d_l1:    [CO, 'test.dl1',    'level1', { dust: 'level1' }],
  d_l2:    [CO, 'test.dl2',    'level2', { dust: 'level2' }],
  d_l3:    [CO, 'test.dl3',    'level3', { dust: 'level3' }],
  d_sales: [CO, 'test.dsales', 'level1', { dust: 'sales' }],
};
const TOKENS = {};
const USER_IDS = {};
const NAMES = {};
const TIER = { admin: 'full', t_l3: 'full', t_l3b: 'full', p_l3: 'full', b_admin: 'full', t_l1: 'keeper', t_l1b: 'keeper',
  t_l2: 'keeper', t_l2b: 'keeper', k_l2: 'keeper', m_l2: 'keeper', t_sales: 'sales', p_sales: 'sales', k_sales: 'sales',
  p_l1: 'keeper', p_l2: 'keeper', k_l1: 'keeper', k_l3: 'full', m_l1: 'keeper', m_l3: 'full', m_sales: 'sales', plat: 'full' };

async function wipe() {
  for (const co of [CO, CO2]) {
    await q('DELETE FROM daily_tracking WHERE company_code = $1', [co]);
    await q('DELETE FROM app_data WHERE key LIKE $1', [co + ':%']);
    await q('DELETE FROM po_deliveries WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM purchase_orders WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM trucking_entries WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM equipment_aliases WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM mathis_actions WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM record_tombstones WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM users WHERE company_code = $1', [co]);
    await q('DELETE FROM companies WHERE code = $1', [co]);
  }
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1 OR key LIKE $2', [CO + ':%', CO2 + ':%']).catch(() => {});
}
const PREFIX = { turf: 'fct_project_', paving: 'fct_paving_project_', kiewit: 'fct_kiewit_project_', mansio: 'fct_mansio_project_' };
const LISTS_KEY = { turf: 'fct_lists', paving: 'fct_paving_lists', kiewit: 'fct_kiewit_lists', mansio: 'fct_mansio_lists' };
async function seedJob(division, id, extra = {}, co = CO) {
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [`${co}:${PREFIX[division]}${id}`, JSON.stringify({ id, 'project-name': 'Test ' + id, name: 'Test ' + id,
      status: 'In Progress', prevailing_wage: false, dailyRows: [], bidItems: [], ...extra })]);
}
const LISTS = {
  employees: [
    { name: 'Driver A', job_class: 'Driver', non_prevailing_rate: 30, prevailing_rate: 50 },
    { name: 'Driver B', job_class: 'Driver', non_prevailing_rate: 40, prevailing_rate: 60 },
  ],
  equipment: [
    { name: 'Tri-Axle 1', unit_cost: 100 }, { name: 'Lowboy 2', unit_cost: 120 }, { name: 'Loader 3', unit_cost: 80 },
  ],
};
async function setUp() {
  await wipe();
  await q(`INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Company A', $2), ($3, 'Company B', '{turf}')`,
    [CO, '{turf,paving,kiewit,mansio,trucking,purchase_orders,dust}', CO2]);
  for (const [key, [co, username, role, roles, more]] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`,
      [username, co, role, roles ? JSON.stringify(roles) : null, Boolean(more && more.platform)]))[0].id;
    USER_IDS[key] = id;
    NAMES[key] = 'Name of ' + username;
    TOKENS[key] = jwt.sign({ userId: id, username, name: NAMES[key], companyCode: co, role, divisionRoles: roles || undefined },
      process.env.JWT_SECRET);
  }
  for (const job of ['job-100', 'job-200', 'job-300', 'job-400']) await seedJob('turf', job);
  await seedJob('turf', 'job-arch', { archived: true, archivedAt: '2026-12-01T00:00:00Z' });
  await seedJob('paving', 'job-500');
  await seedJob('kiewit', 'job-700');
  await seedJob('mansio', 'job-800');
  await seedJob('turf', 'job-100', {}, CO2);
  for (const d of ['turf', 'paving', 'kiewit', 'mansio']) {
    await q(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [`${CO}:${LISTS_KEY[d]}`, JSON.stringify(LISTS)]);
  }
  await q(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [`${CO2}:fct_lists`, JSON.stringify(LISTS)]);
}
/** Every ticket, row, mirror row and side row of both companies gone; jobs, lists and logins kept. */
async function clean() {
  for (const co of [CO, CO2]) {
    await q('DELETE FROM daily_tracking WHERE company_code = $1', [co]);
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [co + ':fct_trucking:%']);
    await q('DELETE FROM trucking_entries WHERE company_code = $1', [co]);
    await q('DELETE FROM record_tombstones WHERE company_code = $1', [co]);
    await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [co]);
    await q('DELETE FROM trucking_entries_cleared WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM po_deliveries WHERE company_code = $1', [co]).catch(() => {});
    await q('DELETE FROM purchase_orders WHERE company_code = $1', [co]).catch(() => {});
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [co + ':fct_purchase_orders%']).catch(() => {});
    await q('DELETE FROM equipment_aliases WHERE company_code = $1', [co]).catch(() => {});
  }
  await q('DELETE FROM blob_write_leases WHERE key LIKE $1 OR key LIKE $2', [CO + ':%', CO2 + ':%']).catch(() => {});
  for (const k of Object.keys(LH)) LH[k] = k === '_breakRow' ? false : null;
  E.hooks._beforeWrite = null;
  state.sqlHook = null;
}

// ── Requests ─────────────────────────────────────────────────────────────
function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
}
async function call(h, method, url, body, opts = {}) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[opts.as || 'admin'], 'x-fct-page-rev': opts.rev || '8',
               referer: 'https://app.example.test/tracker.html', ...(opts.headers || {}) } };
  if (opts.mathis) req[Symbol.for('fct.mathis-call')] = true;
  await h(req, res);
  return res;
}
const truck = (method, url, body, opts) => call(trucking, method, url, body, opts);
const rows = (method, url, body, opts) => call(dailyRows, method, url, body, opts);
let ridN = 0;
const newRid = () => `test-rid-${Date.now().toString(36)}-${++ridN}`;
const mathisRid = (n = 1) => `mathis.${String(n).padStart(32, '0')}.1`;
/** POST /api/trucking: one op (rid made where none given). */
const op = (division, body, opts = {}) => truck('POST', `/api/trucking?division=${division}`,
  Object.assign({ rid: newRid() }, body), opts);
const put = (division, list, opts = {}) => truck('PUT', `/api/trucking?division=${division}${opts.force ? '&force=1' : ''}`,
  { truckingEntries: list }, opts);
const get = (division, opts = {}) => truck('GET', `/api/trucking?division=${division}`, null, opts);

// ── What is stored ───────────────────────────────────────────────────────
const blobKey = (d, co = CO) => `${co}:fct_trucking:${d}`;
async function blobOf(d, co = CO) {
  const r = await q(`SELECT value, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v
                     FROM app_data WHERE key = $1`, [blobKey(d, co)]);
  return r.length ? r[0] : null;
}
const ticketsOf = async (d, co = CO) => { const b = await blobOf(d, co); return b && Array.isArray(b.value) ? b.value : []; };
const ticketOf = async (d, id, co = CO) => (await ticketsOf(d, co)).find(t => t && String(t.id) === String(id)) || null;
const mirrorOf = async (id, co = CO) => (await q('SELECT * FROM trucking_entries WHERE id = $1 AND company_code = $2', [id, co]))[0] || null;
const rowOf = async (rowId, co = CO) => (await q(`SELECT *, to_char(date, 'YYYY-MM-DD') AS day FROM daily_tracking
                                                  WHERE row_id = $1 AND company_code = $2`, [String(rowId), co]))[0] || null;
const rowsOfJob = async (job, co = CO) => q(`SELECT * FROM daily_tracking WHERE project_id = $1 AND company_code = $2 ORDER BY row_id`, [job, co]);
const tombOf = async (kind, scope, id, co = CO) => (await q(`SELECT *, FLOOR(EXTRACT(EPOCH FROM (NOW() - deleted_at)))::int AS age_s FROM record_tombstones
  WHERE company_code = $1 AND kind = $2 AND scope = $3 AND record_id = $4`, [co, kind, scope, String(id)]))[0] || null;
const receiptOf = (d, rid, co = CO) => tombOf('trucking_req', `fct_trucking:${d}`, rid, co);
const notesOf = (d, id, co = CO) => q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'trucking_was'
  AND scope LIKE $2 AND record_id = $3 ORDER BY deleted_at`, [co, `fct_trucking:${d}@%`, String(id)]);
const rejectsOf = (d, co = CO) => q(`SELECT * FROM record_tombstone_rejects WHERE company_code = $1 AND kind = 'trucking_ticket'
  AND scope = $2 ORDER BY id`, [co, `fct_trucking:${d}`]);
const sideCount = async (co = CO) => Number((await q(`SELECT count(*)::int AS n FROM record_tombstones WHERE company_code = $1
  AND kind IN ('trucking_req', 'trucking_was', 'trucking_ticket')`, [co]))[0].n);

/** A list stored as a page's save would leave it (no stamps), written straight to the table. */
async function seedTickets(d, list, co = CO) {
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, date_trunc('milliseconds', NOW()))
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = date_trunc('milliseconds', NOW())`,
    [blobKey(d, co), JSON.stringify(list)]);
}
async function seedMirror(t, d = 'turf', co = CO) {
  await q(`INSERT INTO trucking_entries (id, company_code, division, tr_number, driver, truck_type, project_id, date,
             material_hauled, loads, rate, hours, status, notes, cost_code, sub_code, tr_row_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [t.id, co, d, t.tr_number || null, t.driver || null, t.truck_type || null, t.project_id || null, t.date || null,
      t.material_hauled || null, t.loads || null, t.rate || null, t.hours || null, t.status || 'pending', t.notes || null,
      t.cost_code || null, t.sub_code || null, t.tr_row_id || null]);
}
/** A cost row straight into the table (a truck's own row unless told otherwise). */
async function seedRow(r, co = CO) {
  await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, employee, job_class, equipment,
             equip_unit_cost, equip_hours, quantity, rate, labor_hours, material, cost_code, sub_code, po_num, field_type)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [String(r.row_id), r.project_id, co, r.division || 'turf', r.date || '2026-12-01', r.employee || 'Driver A',
      r.job_class === undefined ? 'Trucking' : r.job_class, r.equipment || 'Tri-Axle 1', r.equip_unit_cost == null ? 100 : r.equip_unit_cost,
      r.equip_hours == null ? 5 : r.equip_hours, r.quantity == null ? 10 : r.quantity, r.rate == null ? 0 : r.rate,
      r.labor_hours == null ? 0 : r.labor_hours, r.material || null, r.cost_code || null, r.sub_code || null, r.po_num || null,
      r.field_type || null]);
}
/** A ticket as the page holds one. */
const ticket = (id, extra = {}) => Object.assign({
  id, tr_number: 'TR-0001', driver: 'Driver A', truck_type: 'Tri-Axle 1', project_id: 'job-100', date: '2026-12-01',
  material_hauled: 'Stone', loads: '10', rate: '100', hours: '5', status: 'pending', notes: '', cost_code: '', sub_code: '',
}, extra);
const strip = (t, keys) => { const o = Object.assign({}, t); for (const k of keys) delete o[k]; return o; };
const STAMP_KEYS = ['_c', '_t', '_l', '_r', '_a', '_ab', '_e'];
const noStamps = t => strip(t, STAMP_KEYS);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') return Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {});
  return v;
}
/** Days or hours back, for stamps and tombstones made old. */
const ago = ms => new Date(Date.now() - ms).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
const HOUR = 3600 * 1000, DAY = 24 * HOUR;

// ── The job page's Trucking code, lifted ─────────────────────────────────
const TRACKER = fs.readFileSync(path.join(ROOT, 'tracker.html'), 'utf8');
function pageSource() {
  const parts = [
    requireFn(TRACKER, '_drOut', 'tracker.html'),
    requireFn(TRACKER, '_syncTRRowField', 'tracker.html'),
    requireFn(TRACKER, 'saveTruckingEntries', 'tracker.html'),
    requireFn(TRACKER, '_trTakeRates', 'tracker.html'),
    sliceSource(TRACKER, 'const defaultDailyRow = () => ({', '\n});', 'defaultDailyRow', ['quantity:']) + '\n});',
  ];
  // The Trucking tab's job change (its change handler), as a function of the
  // ticket and its job before the change.
  const job = sliceSource(TRACKER, "  if (field === 'project_id') {\n    // Remove auto-inserted row from old project", "  } else {\n    _syncTRRowField(tr, field);",
    'the Trucking job change', ['drPost(tr.project_id, row);', 'tr.tr_row_id = row.id;']);
  parts.push(`function __jobChange(tr, oldProj) {\n  const field = 'project_id';\n${job}  }\n}`);
  // The Trucking tab's own input and change listeners, registered on the
  // sandbox's trucking-root.
  const input = sliceSource(TRACKER, "document.getElementById('trucking-root').addEventListener('input', e => {",
    "  _syncTRRowField(tr, field);\n});", 'the Trucking input listener', ['saveTruckingEntries();']);
  const change = sliceSource(TRACKER, "document.getElementById('trucking-root').addEventListener('change', e => {",
    "\n  saveTruckingEntries();\n});", 'the Trucking change listener', ['drPost(tr.project_id, row);', "if (field === 'truck_type') {"]);
  parts.push(input + '  _syncTRRowField(tr, field);\n});');
  parts.push(change + '\n  saveTruckingEntries();\n});');
  // The page's senders, as it sends (its retry and WAL left out).
  parts.push(`
function drPutNow(rowId, row) {
  fetch(API_BASE + '/daily-rows?division=' + DIVISION + '&id=' + encodeURIComponent(rowId),
    { method: 'PUT', body: JSON.stringify({ row: _drOut(row), projectId: row._projectId || null }) });
}
function drPost(projectId, row) {
  fetch(API_BASE + '/daily-rows?division=' + DIVISION, { method: 'POST', body: JSON.stringify({ projectId, row: _drOut(row) }) });
}
function drDelete(rowId) {
  fetch(API_BASE + '/daily-rows?division=' + DIVISION + '&id=' + encodeURIComponent(rowId), { method: 'DELETE' });
}
this.__api = { _drOut, _syncTRRowField, saveTruckingEntries, __jobChange, defaultDailyRow };
`);
  return parts.join('\n\n');
}
const PAGE_SRC = (() => { try { return pageSource(); } catch (err) { console.error('page lift:', err.message); return null; } })();

/**
 * A job page signed in as `as`: its truckingEntries, its jobs' daily rows,
 * its requests queued until flush() sends them (in order, or the last first).
 */
function pageKit({ as = 'admin', division = 'turf', rev = '8', tickets = [], projects = {} } = {}) {
  const queue = [];
  const errors = [];
  const tier = TIER[as];
  const listeners = {};
  const root = { addEventListener(type, fn) { listeners[type] = fn; } };
  const sandbox = {
    console, JSON, Math, Date, String, Number, Object, Array, Map, Set, Promise, parseFloat, encodeURIComponent,
    API_BASE: '/api', DIVISION: division, fctToken: 'x', truckingEntries: tickets,
    perm: { canSeeJobCost: tier === 'full', isSales: tier === 'sales' },
    localStorage: { setItem() {}, getItem() { return null; } }, _fctSetMakingRoom() {},
    _showSaveError: (...a) => errors.push(a), renderDailyTable() {}, _localDateStr: () => '2026-12-01',
    getProj: id => projects[id] || null,
    lists: LISTS, fctUser: { name: NAMES[as], username: (PEOPLE[as] || [])[1] }, fmt: v => String(v),
    cbOptionsFor: () => [], _restoreSubCodeCell() {},
    document: { getElementById: id => (id === 'trucking-root' ? root : null), querySelectorAll: () => [], activeElement: null },
    fetch: (url, init = {}) => new Promise(resolve => queue.push({ url, init, resolve })),
  };
  vm.createContext(sandbox);
  vm.runInContext(PAGE_SRC, sandbox, { filename: 'tracker-lifted.js' });
  const api = sandbox.__api;
  async function route(url, init) {
    const u = new URL(url, 'http://x');
    const body = init.body ? JSON.parse(init.body) : null;
    const h = u.pathname === '/api/trucking' ? trucking : dailyRows;
    return call(h, init.method || 'GET', u.pathname + u.search, body, { as, rev });
  }
  const sent = [];
  async function flush(order = 'fifo') {
    while (queue.length) {
      const batch = queue.splice(0);
      if (order === 'lifo') batch.reverse();
      for (const r of batch) {
        const res = await route(r.url, r.init);
        sent.push({ url: r.url, method: r.init.method, status: res.statusCode, body: res.body });
        r.resolve({ ok: res.statusCode < 300, status: res.statusCode, json: async () => res.body });
      }
      await new Promise(r => setImmediate(r));
    }
  }
  // The tab's own edits: a typed field (input), a pick (change; the job and
  // sub code pickers carry their value in data-cb-value).
  const el = (id, field, value, cbValue) => ({ value: value == null ? '' : String(value),
    dataset: Object.assign({ trId: id, trField: field }, cbValue !== undefined ? { cbValue } : {}),
    closest: () => ({ querySelector: () => null }) });
  const input = (id, field, value) => listeners.input({ target: el(id, field, value) });
  const change = (id, field, value, cbValue) => listeners.change({ target: el(id, field, value, cbValue) });
  return { sandbox, api, flush, queue, sent, errors, input, change, set tickets(v) { sandbox.truckingEntries = v; }, get tickets() { return sandbox.truckingEntries; } };
}
/** A daily row as GET /api/daily-rows gives it to the page. */
async function frontRow(rowId, co = CO) {
  const r = await rowOf(rowId, co);
  if (!r) return null;
  const n = v => (v == null ? '' : String(v));
  return { id: r.row_id, _projectId: r.project_id, timesheet_entry_id: null, date: r.day, field_type: r.field_type || '',
    employee: r.employee || '', cost_code: r.cost_code || '', sub_code: r.sub_code || '', job_class: r.job_class || '',
    rate: n(r.rate), labor_hours: n(r.labor_hours), equipment: r.equipment || '', equip_unit_cost: n(r.equip_unit_cost),
    equip_hours: n(r.equip_hours), material: r.material || '', supplier: r.supplier || '', po_num: r.po_num || '',
    units_purchased: n(r.units_purchased), unit_cost: n(r.unit_cost), material_cost: n(r.material_cost), quantity: n(r.quantity) };
}

async function finish(label) {
  try { await wipe(); } catch { /* best effort */ }
  await pool.end();
  console.log(`\n${label}: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

module.exports = {
  ROOT, pool, SQL, state, q, ok, counts, has, CO, CO2, isV, ROW_MONEY, PEOPLE, TOKENS, USER_IDS, NAMES, TIER,
  trucking, dailyRows, sweepCron, poSync, E, linked, LH,
  wipe, setUp, clean, seedJob, LISTS, call, truck, rows, op, put, get, newRid, mathisRid,
  blobKey, blobOf, ticketsOf, ticketOf, mirrorOf, rowOf, rowsOfJob, tombOf, receiptOf, notesOf, rejectsOf, sideCount,
  seedTickets, seedMirror, seedRow, ticket, strip, noStamps, STAMP_KEYS, same, canon, ago, HOUR, DAY,
  PAGE_SRC, pageKit, frontRow, finish, TRACKER,
};
