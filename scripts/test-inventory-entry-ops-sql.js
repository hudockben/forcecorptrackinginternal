'use strict';
/**
 * PR 6 G6: the inventory entry endpoint (POST /api/data/fct_inventory and
 * the other divisions' keys) and the merge of old tabs' whole inventory saves.
 *
 *   T1  ops write the entry and its cost row in one statement, then Turf's mirror
 *   T2  cost-row parity per path: a set against the page's _syncINVRowField
 *       (sent through the real daily-row PUT), a job change against the page's
 *       job-change post (through the real POST), the non-prevailing rate; no
 *       link, no row; a link to a deleted row cleared, nothing inserted
 *   T3  a row naming PO-0001: an add records the delivery, a set of bags
 *       changes it, a job change moves it, a remove takes it off
 *   T4  levels: sales, level 1 and level 2 refused 403; Paving, Kiewit and
 *       Mansio keys at level 3 take the same ops
 *   T5  old tabs (G4 T8-T14, T25, T30 on the inventory)
 *   T6  guard: below level 3 kept (inventoryKept); with no endpoint write a
 *       level 3 save stores what it stored before, apart from the two
 *       exceptions; baseUpdatedAt still checked; the mirror follows, also when
 *       the last entry goes; GET sends no _r/_a/_ab from an op, the infill
 *       dataset no _ keys
 *   T7  receipts, expect, the Undo's limits, the sweep
 *   T8  the mirror's order: syncs run late do not undo a later write's
 *   T9  a number too large for its column: 400 in words, nothing written
 *   T10 an add naming PO-0001 stopped after its statement, finished by its retry
 *   T11 a list saved before this change, and the last entry deleted: each
 *       stays deleted against an old tab holding it, whoever added it
 *   T12 GET and the batch read send no stamp of who added an entry or of
 *       its Undo (_a, _ab, _r)
 *   T13 two tabs adding at once: two numbers
 *   T14 the answer's entry carries the version written as its _l; a rid
 *       beginning "mathis." from a page is refused
 *   T15 refusals and guards: an Undo onto a job archived since, or whose
 *       row was deleted again; a payroll row never deleted; a row deleted
 *       while an op wrote it swept again
 *   T16 two syncs of the mirror on the same version at once: its rows once
 *   T17 an empty copy over a list another login added to while the save
 *       ran: 409, both kept (the PUT's own check read the list before)
 *   T18 an entry a whole save removes with its tombstone takes its cost row,
 *       as an op's remove does: an old tab's [] over an entry it never saw
 *       (delete wins), the last entry, ?force=1 (never a payroll row); the
 *       answer's rowsDeleted
 *   T19 below level 3 the list and its rows are kept; Paving and Kiewit
 *       level 3 take the rows
 *   T20 an entry removed with no tombstone keeps its row, and a later copy
 *       brings it back linked to it
 *   T21 an op moving the entry to a new row while the save runs: the save
 *       goes round and deletes neither row
 *   T22 a save landing between the list write and the row delete: the row
 *       still goes; a delete that fails twice leaves the row, logged, and
 *       the save still lands
 *   T23 after the delete: a ticket lets go of the row, the order loses its
 *       delivery
 *   T24 the page's own delete (deleteINV) in either arrival order: one
 *       tombstone, both 200, the order's line off once, and the DELETE's
 *       answer carries the order as it now stands
 *   T25 a copy that dates its read nowhere removes an entry stored before
 *       the stamps: its row stays; an emptied list still takes it
 *   T26 the row delete ran but its answer was lost: the try again counts the
 *       row, and the ticket and the order follow
 *   T27 a removed entry's row posted after the save: it never lands
 *   T28 the take checked: a line raised on the order is detached; a row an
 *       entry still on the list links stays
 *   T29 the take's order step failed (logged), and then a tab still holding
 *       the row deletes it with its ✕ (POST ?action=remove): the delivery
 *       leaves the order then, and the answer carries the order
 *   T30 a set's rowFields (PR 6 G7 fix, money F3; PR 670 Q3): a pick sends
 *       what it fills in for the entry; the row takes the fields named, and
 *       a pick's class, rate (the list's, by the job's prevailing wage) and
 *       machine cost too (scripts/test-inventory-pick-rate-sql.js); absent,
 *       every field; not an array of entry fields, or on another op: 400,
 *       nothing written; part of the request's print (a rid's replay)
 *   T31 an old tab's job move (builds 5 to 10: its own DELETE of the old
 *       row, a POST of the new one, the whole list) leaves exactly one cost
 *       row, on the new job, in both arrival orders: with its DELETE landing
 *       (level 3), and with its DELETE lost, where the whole save takes the
 *       old row (a copy in its tombstone, its id in rowsDeleted), and with
 *       the old row's own POST landing after the save (skipped: the save
 *       marks it removed); a tab signed in below level 3 (demoted since)
 *       moves nothing: its DELETE is refused (403), the entry and its row
 *       stay together on the job (its POST of the new row still lands on
 *       the new job, linked by no entry: a known limit, for the owner). A
 *       pre-build-5 tab's link kept by the server counts as cut; a row
 *       taken that is a delivery on an order, and linked by a ticket, takes
 *       its order line with it and the ticket lets go of it
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-inventory-entry-ops-sql.js
 *      (schema applied first: auth-schema.sql then neon-schema.sql)
 *
 * Invented, round data only (scripts/lib/ticket-harness.js).
 */

const path = require('path');
const vm = require('vm');
const H = require('./lib/ticket-harness');
const { q, ok, CO, CO2, rows, newRid, mathisRid, same, noStamps, rowOf, frontRow, ago, HOUR, DAY, LH } = H;
const { sliceSource, requireFn } = require('./lib/fn-source');
const dataKey = require(path.join(H.ROOT, 'api/data/[key].js'));

const has = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k);
const INV = 'fct_inventory';
const data = (method, key, body, opts) => H.call(dataKey, method, `/api/data/${key}?key=${key}`, body, opts);
/** One op (a rid made where none given). */
const op = (body, opts = {}) => data('POST', opts.key || INV, Object.assign({ rid: newRid() }, body), opts)
  .catch(err => ({ statusCode: 0, body: null, error: err }));
const put = (list, opts = {}) => data('PUT', opts.key || INV, Object.assign({ value: list }, opts.extra || {}), opts);
const get = (opts = {}) => data('GET', opts.key || INV, null, opts);

async function blobOf(key = INV, co = CO) {
  const r = await q(`SELECT value, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v,
                     updated_at FROM app_data WHERE key = $1`, [`${co}:${key}`]);
  return r.length ? r[0] : null;
}
const entriesOf = async (key = INV, co = CO) => { const b = await blobOf(key, co); return b && Array.isArray(b.value) ? b.value : []; };
const entryOf = async (id, key = INV, co = CO) => (await entriesOf(key, co)).find(e => e && String(e.id) === String(id)) || null;
const receiptOf = (rid, key = INV) => H.tombOf('inventory_req', key, rid);
const rejectsOf = (key = INV) => q(`SELECT * FROM record_tombstone_rejects WHERE company_code = $1 AND kind = 'inventory_entry'
  AND scope = $2 ORDER BY id`, [CO, key]);
const notesOf = (id, key = INV) => q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'inventory_was'
  AND scope LIKE $2 AND record_id = $3 ORDER BY deleted_at`, [CO, `${key}@%`, String(id)]);
const mirror = (co = CO) => q('SELECT * FROM inventory_items WHERE company_code = $1 ORDER BY infill_type, quantity', [co]);
const sideCount = async () => Number((await q(`SELECT count(*)::int AS n FROM record_tombstones WHERE company_code = $1
  AND kind IN ('inventory_req', 'inventory_was', 'inventory_entry')`, [CO]))[0].n);
const rowCount = async () => Number((await q('SELECT count(*)::int AS n FROM daily_tracking WHERE company_code = $1', [CO]))[0].n);

/** A list stored as a page's save would leave it, written straight to the table. */
async function seedList(list, key = INV, co = CO) {
  await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, date_trunc('milliseconds', NOW()))
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = date_trunc('milliseconds', NOW())`,
    [`${co}:${key}`, JSON.stringify(list)]);
}
/** An entry as the tab holds one. */
const entry = (id, extra = {}) => Object.assign({
  id, inv_number: 'INV-0001', project_id: 'job-100', inv_row_id: null, date: '2026-12-01', employee: 'Driver A',
  job_class: 'Driver', rate: '30', hours: '4', rubber_type: 'Black', bags_produced: '10', total_poundage: '20000',
  equipment: 'Loader 3', equip_unit_cost: '80', equip_hours: '2', material: '', supplier: 'Supplier A', po_num: '',
  units_purchased: '5', unit_cost: '100',
}, extra);
/** What an add sends: the page's fields only. */
const sendable = e => { const o = Object.assign({}, e); delete o.id; delete o.inv_number; delete o.inv_row_id; return o; };
/** A cost row as an entry's own, straight into the table. */
const seedInvRow = (rowId, extra = {}) => H.seedRow(Object.assign({ row_id: rowId, project_id: 'job-100', employee: 'Driver A',
  job_class: 'Driver', equipment: 'Loader 3', equip_unit_cost: 80, equip_hours: 2, quantity: 10, rate: 30, labor_hours: 4,
  material: 'Black Rubber Infill' }, extra));
// A row's stored columns, its own id and times left out (the parity checks).
const COLS = ['project_id', 'division', 'day', 'field_type', 'employee', 'cost_code', 'sub_code', 'job_class', 'rate', 'labor_hours',
  'equipment', 'equip_unit_cost', 'equip_hours', 'material', 'supplier', 'po_num', 'units_purchased', 'unit_cost', 'material_cost',
  'quantity', 'equip_total_override', 'total_cost_override', 'num_laborers', 'timesheet_entry_id'];
const cols = r => (r ? COLS.reduce((o, k) => { o[k] = r[k] == null ? null : String(r[k]); return o; }, {}) : null);

async function cleanInv() {
  await H.clean();
  for (const co of [CO, CO2]) {
    await q(`DELETE FROM app_data WHERE key LIKE $1`, [`${co}:fct_%inventory`]);
    await q('DELETE FROM inventory_items WHERE company_code = $1', [co]);
  }
}

// ── The Infill Inventory tab, lifted ─────────────────────────────────────
function invPageSource() {
  const T = H.TRACKER;
  const parts = [
    requireFn(T, '_drOut', 'tracker.html'),
    requireFn(T, '_syncINVRowField', 'tracker.html'),
    requireFn(T, 'saveInventoryEntries', 'tracker.html'),
    requireFn(T, 'nextINVNumber', 'tracker.html'),
    requireFn(T, 'addINV', 'tracker.html'),
    requireFn(T, 'deleteINV', 'tracker.html'),
    sliceSource(T, 'const defaultDailyRow = () => ({', '\n});', 'defaultDailyRow', ['quantity:']) + '\n});',
  ];
  // The tab's job change (its change listener), as a function of the entry and its job before.
  const job = sliceSource(T, "  if (field === 'project_id') {\n    // Remove old linked daily row", "  } else {\n    _syncINVRowField(entry, field);",
    'the Inventory job change', ['drPost(entry.project_id, row);', 'entry.inv_row_id = row.id;']);
  parts.push(`function __invJobChange(entry, oldProj) {\n  const field = 'project_id';\n${job}  }\n}`);
  parts.push(`
function apiPut(key, value) { return fetch(API_BASE + '/data/' + key, { method: 'PUT', body: JSON.stringify({ value }) }); }
function drPutNow(rowId, row) {
  fetch(API_BASE + '/daily-rows?division=turf&id=' + encodeURIComponent(rowId),
    { method: 'PUT', body: JSON.stringify({ row: _drOut(row), projectId: row._projectId || null }) });
}
function drPost(projectId, row) {
  fetch(API_BASE + '/daily-rows?division=turf', { method: 'POST', body: JSON.stringify({ projectId, row: _drOut(row) }) });
}
function drDelete(rowId) {
  fetch(API_BASE + '/daily-rows?division=turf&id=' + encodeURIComponent(rowId), { method: 'DELETE' });
}
this.__api = { _syncINVRowField, saveInventoryEntries, addINV, deleteINV, __invJobChange, nextINVNumber };
`);
  return parts.join('\n\n');
}
const INV_SRC = invPageSource();
let uidN = 0;

/** A tab on the Infill Inventory tab, signed in as `as`: its entries, its jobs' rows, its requests queued until flush(). */
function invKit({ as = 'admin', rev = '8', entries = [], projects = {} } = {}) {
  const queue = [];
  const sandbox = {
    console, JSON, Math, Date, String, Number, Object, Array, Map, Set, Promise, parseFloat, parseInt, encodeURIComponent,
    API_BASE: '/api', fctToken: 'x', inventoryEntries: entries, _inventoryLoaded: true, _FCT_CACHE_SCOPE: '',
    perm: { canSeeJobCost: true, isSales: false }, localStorage: { setItem() {}, getItem() { return null; } }, _fctSetMakingRoom() {},
    _unloadedSaveRefused() {}, renderDailyTable() {}, renderInventoryTab() {}, saveProjectIndex() {}, _projectsLoaded: false,
    _localDateStr: () => '2026-12-01', uid: () => `u-${++uidN}`, getProj: id => projects[id] || null,
    fetch: (url, init = {}) => new Promise(resolve => queue.push({ url, init, resolve })),
  };
  vm.createContext(sandbox);
  vm.runInContext(INV_SRC, sandbox, { filename: 'tracker-inventory-lifted.js' });
  const api = sandbox.__api;
  async function route(url, init) {
    const u = new URL(url, 'http://x');
    const body = init.body ? JSON.parse(init.body) : null;
    if (u.pathname.startsWith('/api/data/')) return data(init.method || 'GET', u.pathname.slice('/api/data/'.length), body, { as, rev });
    return H.call(H.dailyRows, init.method || 'GET', u.pathname + u.search, body, { as, rev });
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
  const find = id => sandbox.inventoryEntries.find(e => String(e.id) === String(id));
  // The tab's input listener's end: the field set, its row synced, the list saved.
  const edit = (id, field, value) => { const e = find(id); e[field] = value; api._syncINVRowField(e, field); api.saveInventoryEntries(); };
  const jobChange = (id, job) => { const e = find(id); const old = e.project_id; e.project_id = job; api.__invJobChange(e, old); api.saveInventoryEntries(); };
  const lastPut = () => sent.filter(s => s.method === 'PUT' && /\/api\/data\//.test(s.url)).pop() || { status: 0, body: null };
  return { sandbox, api, flush, queue, sent, edit, jobChange, find, lastPut, get entries() { return sandbox.inventoryEntries; } };
}
/** A tab open now, its list as GET gave it. */
async function oldTab(as = 'admin', { rev = '8', projects = {} } = {}) {
  const g = await get({ as, rev });
  return invKit({ as, rev, entries: JSON.parse(JSON.stringify(g.body.value || [])), projects });
}
async function save(kit) {
  kit.api.saveInventoryEntries();
  await kit.flush();
  return kit.lastPut();
}

// ── T1 ───────────────────────────────────────────────────────────────────
async function t1() {
  console.log('\nT1 an op writes the entry and its cost row in one statement, then the mirror');
  await cleanInv();
  const a = await op({ op: 'add', entry: Object.assign(sendable(entry('E1')), { id: 'E1' }) }, { as: 'admin' });
  const e = await entryOf('E1');
  const row = e && e.inv_row_id ? await rowOf(e.inv_row_id) : null;
  ok('an add with a job: 200, the entry stored with its number and a link to a new row', a.statusCode === 200 && e && e.inv_number === 'INV-0001'
    && /^inv-/.test(String(e.inv_row_id)) && row && row.project_id === 'job-100', [a.statusCode, a.body, e]);
  ok('…stamped _c, _t, _e and _l, answered with them, never _r/_a/_ab', e && ['_c', '_t', '_e', '_l'].every(k => has(e, k))
    && a.body && a.body.entry && ['_c', '_t', '_e'].every(k => has(a.body.entry, k)) && !has(a.body.entry, '_r') && a.body.version === e._t, [e, a.body]);
  ok('…its row as the page posts it (bags as units and quantity, units x unit cost)', row && row.units_purchased === '10.0000'
    && row.quantity === '10.0000' && row.material_cost === '500.0000' && row.material === 'Black Rubber Infill' && row.rate === '30.0000'
    && row.labor_hours === '4.0000', row);
  const m = await mirror();
  ok('Turf\'s mirror has the entry', m.length === 1 && m[0].infill_type === 'Black' && m[0].quantity === '10.0000', m);
  // One statement: its row part made to fail, nothing of it lands.
  const before = await blobOf();
  LH._breakRow = true;
  const b = await op({ op: 'add', entry: Object.assign(sendable(entry('E2')), { id: 'E2' }) }, { as: 'admin' });
  LH._breakRow = false;
  ok('its row part failing: nothing written (no entry, no row, no receipt)', b.statusCode === 503 && !(await entryOf('E2'))
    && (await blobOf()).v === before.v && (await rowCount()) === 1 && !(await receiptOf(b.body && b.body.rid)), [b.statusCode, b.body]);
  const s = await op({ op: 'set', id: 'E1', fields: { hours: '6' } }, { as: 'admin' });
  ok('a set: the entry and its row', s.statusCode === 200 && (await entryOf('E1')).hours === '6'
    && (await rowOf(e.inv_row_id)).labor_hours === '6.0000', [s.statusCode, s.body]);
  const n = await notesOf('E1');
  ok('a history note per write (inventory_was)', n.length === 2 && n[1].snapshot.before.hours === '4' && n[1].snapshot.after.hours === '6', n);
}

// ── T2 ───────────────────────────────────────────────────────────────────
async function t2() {
  console.log('\nT2 cost-row parity per path, against the page');
  await cleanInv();
  // Twins: S changed by the endpoint, P by the page's own function and the real daily-row PUT.
  await seedInvRow('r-S');
  await seedInvRow('r-P');
  await seedList([entry('S', { inv_row_id: 'r-S' }), entry('P', { inv_number: 'INV-0002', inv_row_id: 'r-P' })]);
  const cases = [
    ['units purchased', { units_purchased: '7' }],
    ['unit cost', { unit_cost: '120' }],
    ['bags produced', { bags_produced: '12' }],
    ['rubber type', { rubber_type: 'Green' }],
    ['an employee with their job class and non-prevailing rate', { employee: 'Driver B', job_class: 'Driver', rate: '40' }],
    ['hours', { hours: '6' }],
    ['equipment and its unit cost', { equipment: 'Tri-Axle 1', equip_unit_cost: '100' }],
    ['machine hours', { equip_hours: '3' }],
    ['supplier and material', { supplier: 'Supplier B', material: 'Test Sand' }],
    ['the date', { date: '2026-12-05' }],
  ];
  for (const [label, fields] of cases) {
    const s = await op({ op: 'set', id: 'S', fields }, { as: 'admin' });
    const kit = invKit({ entries: await entriesOf(), projects: { 'job-100': { dailyRows: [await frontRow('r-P')] } } });
    for (const [f, v] of Object.entries(fields)) kit.edit('P', f, v);
    await kit.flush();
    const rs = cols(await rowOf('r-S')), rp = cols(await rowOf('r-P'));
    ok(`set (${label}): the row as the page's own sync leaves it`, s.statusCode === 200 && same(rs, rp), [s.statusCode, s.body, rs, rp]);
  }
  // The job change: twins again, each moved to job-200.
  await cleanInv();
  await seedInvRow('r-S');
  await seedInvRow('r-P');
  const two = { employee: 'Driver B', rate: '40', bags_produced: '12', units_purchased: '6', unit_cost: '110', po_num: '' };
  await seedList([entry('S', Object.assign({ inv_row_id: 'r-S' }, two)), entry('P', Object.assign({ inv_number: 'INV-0002', inv_row_id: 'r-P' }, two))]);
  const jc = await op({ op: 'set', id: 'S', fields: { project_id: 'job-200' } }, { as: 'admin' });
  const kit = invKit({ entries: await entriesOf(), projects: { 'job-100': { dailyRows: [await frontRow('r-P')] }, 'job-200': { dailyRows: [] } } });
  kit.jobChange('P', 'job-200');
  await kit.flush();
  const S = await entryOf('S'), P = await entryOf('P');
  const ns = cols(await rowOf(S.inv_row_id)), np = cols(await rowOf(P.inv_row_id));
  ok('a job change: the new row as the page\'s post leaves it (bags as units, units x unit cost, the rate as sent)', jc.statusCode === 200
    && ns && same(ns, np) && ns.units_purchased === '12.0000' && ns.material_cost === '660.0000' && ns.rate === '40.0000', [jc.body, ns, np]);
  const t = await H.tombOf('daily_row', 'turf', 'r-S');
  ok('…the old row deleted with its tombstone (inventory-job-change), as the page deletes it', !(await rowOf('r-S')) && !(await rowOf('r-P'))
    && t && t.via === 'inventory-job-change' && jc.body.deleted && jc.body.deleted[0] === 'r-S', [t, jc.body]);
  // No link: no row. A link to a deleted row: cleared, nothing inserted.
  await cleanInv();
  await seedList([entry('N'), entry('D', { inv_number: 'INV-0002', inv_row_id: 'r-gone' })]);
  await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
           VALUES ($1, 'daily_row', 'turf', 'r-gone', 'turf', 'deleted', '{}'::jsonb, 'test.admin', 'daily-delete')`, [CO]);
  const n = await op({ op: 'set', id: 'N', fields: { bags_produced: '20' } }, { as: 'admin' });
  ok('a set on an entry with a job and no link writes no row', n.statusCode === 200 && (await rowCount()) === 0 && (await entryOf('N')).bags_produced === '20', n.body);
  const d = await op({ op: 'set', id: 'D', fields: { hours: '9' } }, { as: 'admin' });
  ok('a link to a deleted row is cleared, nothing inserted', d.statusCode === 200 && (await entryOf('D')).inv_row_id === null
    && (await rowCount()) === 0 && !(await rowOf('r-gone')), [d.body, await entryOf('D')]);
}

// ── T3 ───────────────────────────────────────────────────────────────────
async function seedOrder() {
  const po = { id: 'po-1', po_number: 'PO-0001', project_id: 'job-100', cost_code: 'Materials', sub_code: 'Infill', title: 'Test Infill',
    supplier: 'Supplier A', status: 'ordered', date_created: '2026-12-01', lines: [] };
  return H.poSync.upsertPO(H.SQL, { companyCode: CO, division: 'turf', po, username: 'test.admin', userId: H.USER_IDS.admin, via: 'po-save' });
}
const orderOf = async () => (await H.poSync.readPOBlob(H.SQL, `${CO}:fct_purchase_orders:turf`)).list.find(p => p.id === 'po-1');
const lineOf = async rowId => ((await orderOf()).lines || []).find(l => String(l.po_row_id) === String(rowId)) || null;

async function t3() {
  console.log('\nT3 an entry\'s row naming PO-0001: the order follows each write');
  await cleanInv();
  const made = await seedOrder();
  ok('(the order)', made && made.ok, made);
  const a = await op({ op: 'add', entry: Object.assign(sendable(entry('O', { po_num: 'PO-0001', units_purchased: '10' })), { id: 'O' }) }, { as: 'admin' });
  const r1 = (await entryOf('O')).inv_row_id;
  const l1 = await lineOf(r1);
  ok('an add with a job: the delivery is on the order (its bags as the quantity)', a.statusCode === 200 && Boolean(l1) && Number(l1.qty) === 10,
    [a.body, (await orderOf()).lines]);
  const s = await op({ op: 'set', id: 'O', fields: { bags_produced: '12' } }, { as: 'admin' });
  const l2 = await lineOf(r1);
  ok('a set of bags: the delivery changes with it', s.statusCode === 200 && l2 && Number(l2.qty) === 12, [l1, l2]);
  const j = await op({ op: 'set', id: 'O', fields: { project_id: 'job-200' } }, { as: 'admin' });
  const r2 = (await entryOf('O')).inv_row_id;
  ok('a job change: the old row\'s delivery leaves the order', j.statusCode === 200 && r2 !== r1 && !(await lineOf(r1)), [j.body, (await orderOf()).lines]);
  await op({ op: 'set', id: 'O', fields: { project_id: 'job-100' } }, { as: 'admin' });
  const r3 = (await entryOf('O')).inv_row_id;
  ok('…and moving back, the new row\'s delivery is on it', Boolean(await lineOf(r3)), (await orderOf()).lines);
  const rm = await op({ op: 'remove', id: 'O' }, { as: 'admin' });
  ok('a remove takes it off', rm.statusCode === 200 && !(await lineOf(r3)) && !(await rowOf(r3)), [rm.body, (await orderOf()).lines]);
}

// ── T4 ───────────────────────────────────────────────────────────────────
async function t4() {
  console.log('\nT4 levels');
  await cleanInv();
  await seedList([entry('L')]);
  for (const as of ['t_sales', 't_l1', 't_l2']) {
    const before = await sideCount();
    const r = await op({ op: 'add', entry: { project_id: 'job-100', bags_produced: '1' } }, { as });
    const s = await op({ op: 'set', id: 'L', fields: { hours: '1' } }, { as });
    ok(`${as}: add and set refused 403, in words, nothing written`, r.statusCode === 403 && s.statusCode === 403
      && same(Object.keys(r.body).sort(), ['detail', 'error']) && /level 3 and admin only/.test(r.body.detail)
      && (await sideCount()) === before && (await entriesOf()).length === 1 && (await rowCount()) === 0, [r.statusCode, r.body]);
    const g = await get({ as });
    ok(`${as}: GET still 403`, g.statusCode === 403, g.body);
  }
  const m2 = await op({ rid: mathisRid(31), op: 'set', id: 'L', fields: { hours: '2' } }, { as: 't_l2', mathis: true });
  const m3 = await op({ rid: mathisRid(32), op: 'set', id: 'L', fields: { hours: '3' } }, { as: 't_l3', mathis: true });
  ok('a Mathis rid: level 2 refused 403, level 3 200', m2.statusCode === 403 && m3.statusCode === 200 && (await entryOf('L')).hours === '3', [m2.body, m3.body]);
  const forged = await op({ rid: mathisRid(33), op: 'set', id: 'L', fields: { hours: '4' } }, { as: 'admin' });
  ok('a Mathis rid from a page: 400', forged.statusCode === 400, forged.body);
  await H.seedJob('mansio', 'job-900');
  for (const [key, as, job, division] of [['fct_paving_inventory', 'p_l3', 'job-500', 'paving'], ['fct_kiewit_inventory', 'admin', 'job-700', 'kiewit'],
    ['fct_mansio_inventory', 'admin', 'job-900', 'mansio']]) {
    const a = await op({ op: 'add', entry: { id: 'K1', project_id: job, bags_produced: '3', unit_cost: '100', units_purchased: '3' } }, { as, key });
    const e = await entryOf('K1', key);
    const row = e && e.inv_row_id ? await rowOf(e.inv_row_id) : null;
    const s = await op({ op: 'set', id: 'K1', fields: { bags_produced: '4' } }, { as, key });
    const rm = await op({ op: 'remove', id: 'K1' }, { as, key });
    ok(`${key} at level 3: add (its row on ${division}), set, remove`, a.statusCode === 200 && row && row.division === division
      && s.statusCode === 200 && rm.statusCode === 200 && !(await entryOf('K1', key)) && !(await rowOf(e.inv_row_id)), [a.body, s.body, rm.body]);
  }
  const k2 = await op({ op: 'add', entry: { project_id: 'job-700' } }, { as: 'k_l2', key: 'fct_kiewit_inventory' });
  const ks = await op({ op: 'add', entry: { project_id: 'job-700' } }, { as: 'k_sales', key: 'fct_kiewit_inventory' });
  ok('Kiewit level 2 and Kiewit sales: 403', k2.statusCode === 403 && ks.statusCode === 403, [k2.body, ks.body]);
  ok('Turf\'s mirror never takes the other divisions\' entries', (await mirror()).every(m => m.infill_type === 'Black'), await mirror());
  const own = await op({ op: 'set', id: 'L', fields: { inv_row_id: 'r-x' } }, { as: 'admin' });
  const own2 = await op({ op: 'set', id: 'L', fields: { _c: 'x' } }, { as: 'admin' });
  const odd = await op({ op: 'set', id: 'L', fields: { notes_x: 'x' } }, { as: 'admin' });
  ok('the link, a stamp or an unknown field in `fields`: 400', own.statusCode === 400 && own2.statusCode === 400 && odd.statusCode === 400,
    [own.body, own2.body, odd.body]);
  const arch = await op({ op: 'add', entry: { id: 'A1', project_id: 'job-arch' } }, { as: 'admin' });
  const gone = await op({ op: 'add', entry: { id: 'A2', project_id: 'job-none' } }, { as: 'admin' });
  ok('an add on an archived job, or one not on the list: refused with words, nothing written', arch.statusCode === 409 && gone.statusCode === 409
    && !(await entryOf('A1')) && !(await entryOf('A2')) && typeof arch.body.detail === 'string', [arch.body, gone.body]);
}

// ── T5 ───────────────────────────────────────────────────────────────────
async function t5() {
  console.log('\nT5 old tabs (G4 T8-T14, T25, T30 on the inventory)');
  // T8 an old tab does not undo an endpoint's newer change.
  await cleanInv();
  await put([entry('A', { project_id: '' }), entry('Z', { inv_number: 'INV-0002', project_id: '' })], { as: 'admin' });
  let tab = await oldTab('t_l3');
  const set = await op({ op: 'set', id: 'A', fields: { hours: '8' } }, { as: 'admin' });
  tab.edit('A', 'bags_produced', '12');
  await tab.flush();
  let a = await entryOf('A');
  ok('T8: A keeps the endpoint\'s hours and takes the old tab\'s bags, nothing logged', set.statusCode === 200 && a.hours === '8'
    && a.bags_produced === '12' && (await rejectsOf()).length === 0, [a, await rejectsOf()]);
  // T9, T10: deleted stays deleted; an edit of it logged.
  await cleanInv();
  await put([entry('A', { project_id: '' }), entry('B', { inv_number: 'INV-0002', project_id: '' })], { as: 'admin' });
  tab = await oldTab('admin');
  const tab2 = await oldTab('t_l3');
  const rm = await op({ op: 'remove', id: 'B' }, { as: 'admin' });
  let s = await save(tab);
  ok('T9: an old tab\'s save holding B unchanged: B stays deleted, nothing logged', rm.statusCode === 200 && s.status === 200
    && !(await entryOf('B')) && (await rejectsOf()).length === 0, [s, await rejectsOf()]);
  tab2.edit('B', 'supplier', 'Supplier B');
  await tab2.flush();
  const rj = await rejectsOf();
  ok('T10: an old tab\'s edit of B: B stays deleted, the edit in the reject log', !(await entryOf('B')) && rj.length === 1
    && rj[0].record_id === 'B' && rj[0].answer === 'deleted' && JSON.stringify(rj[0].payload).includes('Supplier B'), rj);
  // T11 an add the tab never saw is kept.
  await cleanInv();
  await put([entry('A', { project_id: '' })], { as: 'admin' });
  tab = await oldTab('admin');
  const add = await op({ op: 'add', entry: { id: 'N', project_id: '', bags_produced: '2' } }, { as: 't_l3' });
  tab.edit('A', 'hours', '5');
  await tab.flush();
  ok('T11: another login\'s add the tab never saw is kept; the tab\'s edit taken', add.statusCode === 200 && Boolean(await entryOf('N'))
    && (await entryOf('A')).hours === '5', await entriesOf());
  // T12 an add then a delete, on an old tab.
  tab.api.addINV();
  await tab.flush();
  const added = tab.entries[tab.entries.length - 1];
  ok('T12: the tab\'s own add lands', Boolean(await entryOf(added.id)), await entriesOf());
  tab.api.deleteINV(added.id);
  await tab.flush();
  ok('…and its delete of it: gone, N kept', !(await entryOf(added.id)) && Boolean(await entryOf('N')), await entriesOf());
  // T13 a focused stale tab: two logins, and one.
  for (const [label, other] of [['two logins', 't_l3'], ['one login', 'admin']]) {
    await cleanInv();
    await put([entry('X', { project_id: '' }), entry('Y', { inv_number: 'INV-0002', project_id: '' })], { as: 'admin' });
    const stale = await oldTab('admin');
    const fresh = await oldTab(other);
    fresh.api.deleteINV('Y');
    await fresh.flush();
    stale.edit('X', 'hours', '7');
    await stale.flush();
    stale.edit('X', 'hours', '8');
    await stale.flush();
    ok(`T13 (${label}): a stale tab saving again and again does not bring back Y`, !(await entryOf('Y')) && (await entryOf('X')).hours === '8',
      await entriesOf());
  }
  // T14 a job change on an old tab: its new link stored, whichever request lands first.
  for (const order of ['fifo', 'lifo']) {
    await cleanInv();
    await seedInvRow('r-j');
    await put([entry('J', { inv_row_id: 'r-j' })], { as: 'admin' });
    tab = await oldTab('admin', { projects: { 'job-100': { dailyRows: [await frontRow('r-j')] }, 'job-200': { dailyRows: [] } } });
    tab.jobChange('J', 'job-200');
    await tab.flush(order);
    const j = await entryOf('J');
    const nr = j && j.inv_row_id ? await rowOf(j.inv_row_id) : null;
    ok(`T14 (${order}): the job change's new inv_row_id stored, its row on job-200, the old row gone`, j && j.project_id === 'job-200'
      && String(j.inv_row_id) === String(tab.find('J').inv_row_id) && nr && nr.project_id === 'job-200' && !(await rowOf('r-j')), [j, nr]);
  }
  // T25 an old marker and no endpoint write: the copy is taken.
  await cleanInv();
  const v72 = ago(72 * HOUR);
  await seedList([entry('X', { project_id: '', _t: v72, _l: v72 })]);
  const old = await oldTab('admin');
  const other = await oldTab('t_l3');
  other.find('X').supplier = 'From the other tab';
  await save(other);
  old.find('X').bags_produced = '20';
  old.find('X').supplier = 'From the old tab';
  s = await save(old);
  const x = await entryOf('X');
  ok('T25: the old copy\'s edits taken (the later save wins), nothing logged', s.status === 200 && x.bags_produced === '20'
    && x.supplier === 'From the old tab' && (await rejectsOf()).length === 0, [s, x]);
  // T30 a link an Undo put back stays; a stale link to a deleted row stays cut.
  await cleanInv();
  await seedInvRow('r-l');
  await put([entry('L', { inv_row_id: 'r-l' }), entry('Z', { inv_number: 'INV-0002', project_id: '' })], { as: 'admin' });
  const rid = newRid();
  const rr = await rows('POST', '/api/daily-rows?division=turf&action=remove', { rid, id: 'r-l' }, { as: 'admin' });
  const between = await oldTab('admin');
  ok('(the row deleted through the daily-row remove, the entry let go of it)', rr.statusCode === 200 && !(await entryOf('L')).inv_row_id, rr.body);
  const back = await rows('POST', '/api/daily-rows?division=turf&action=restore', { rid: newRid(), id: 'r-l', of: rid }, { as: 'admin' });
  ok('(its Undo puts the row back and relinks the entry through the store)', back.statusCode === 200 && (await entryOf('L')).inv_row_id === 'r-l'
    && back.body.parts && back.body.parts.inventory === 'linked' && has(await entryOf('L'), '_e'), back.body);
  between.find('L').supplier = 'Read between';
  s = await save(between);
  ok('T30: an old tab read between the delete and the Undo saves another field: the link stays', s.status === 200
    && (await entryOf('L')).inv_row_id === 'r-l' && (await entryOf('L')).supplier === 'Read between', [s, await entryOf('L')]);
  await seedInvRow('r-m');
  await put([noStamps(await entryOf('L')), entry('M', { inv_number: 'INV-0003', inv_row_id: 'r-m' })], { as: 'admin' });
  const stale = await oldTab('admin');
  const del = await rows('DELETE', '/api/daily-rows?division=turf&id=r-m', null, { as: 'admin' });
  stale.find('M').supplier = 'Stale';
  await save(stale);
  ok('…a stale tab holding the link to a deleted row: the cut stays', del.statusCode === 200 && !(await entryOf('M')).inv_row_id
    && !(await rowOf('r-m')), await entryOf('M'));
}

// ── T6 ───────────────────────────────────────────────────────────────────
async function t6() {
  console.log('\nT6 the whole save as before (guard)');
  await cleanInv();
  const list = [entry('A', { project_id: '' }), entry('B', { inv_number: 'INV-0002', project_id: '' })];
  await put(list, { as: 'admin' });
  const kept = await put([entry('A', { project_id: '', hours: '99' })], { as: 't_l2' });
  ok('below level 3: answered inventoryKept, the stored entries kept whole', kept.statusCode === 200 && same(kept.body, { ok: true, inventoryKept: true })
    && same((await entriesOf()).map(noStamps), list), [kept.body, await entriesOf()]);
  const sent = [entry('B', { inv_number: 'INV-0002', project_id: '', hours: '6' }), entry('A', { project_id: '', supplier: 'Supplier C' }),
    entry('C', { inv_number: 'INV-0003', project_id: '' })];
  const s = await put(sent, { as: 'admin' });
  ok('level 3: stored as sent (stamps aside), in its order, answered { ok: true }', s.statusCode === 200 && same(s.body, { ok: true })
    && same((await entriesOf()).map(noStamps), sent), [s.body, (await entriesOf()).map(noStamps)]);
  const m = await mirror();
  ok('Turf\'s mirror follows the save', m.length === 3, m);
  // The two exceptions (as G4 T15).
  const tabC = await oldTab('admin');
  const cut = await oldTab('t_l3');
  cut.api.deleteINV('C');
  await cut.flush();
  await save(tabC);
  ok('exception 1: an entry removed by a tab that saw it stays deleted against a stale tab holding it', !(await entryOf('C')));
  const tabN = await oldTab('t_l3');
  const other = await oldTab('admin');
  other.api.addINV();
  await other.flush();
  const nId = other.entries[other.entries.length - 1].id;
  await save(tabN);
  ok('exception 2: another login\'s add the saving tab never saw is kept', Boolean(await entryOf(nId)), await entriesOf());
  // baseUpdatedAt still checked first.
  const stale = await put(await entriesOf(), { as: 'admin', extra: { baseUpdatedAt: '2026-01-01T00:00:00.000Z' } });
  ok('a stale baseUpdatedAt: 409 as before, with its words', stale.statusCode === 409 && stale.body.error === 'Conflict'
    && stale.body.detail === '"fct_inventory" changed since it was read. Re-read and retry.', stale.body);
  const b = await blobOf();
  const fresh = await put(await entriesOf(), { as: 'admin', extra: { baseUpdatedAt: new Date(b.updated_at).toISOString() } });
  ok('a matching one: saved', fresh.statusCode === 200, fresh.body);
  // The last entry removed: the mirror empties.
  await cleanInv();
  await put([entry('A', { project_id: '' })], { as: 'admin' });
  ok('(one entry mirrored)', (await mirror()).length === 1);
  const last = await put([], { as: 'admin' });
  ok('the last entry removed by a whole save: the mirror is empty', last.statusCode === 200 && (await entriesOf()).length === 0
    && (await mirror()).length === 0, [last.body, await mirror()]);
  // What GET and the infill dataset send.
  await put([entry('G', { project_id: '' })], { as: 'admin' });
  await op({ op: 'set', id: 'G', fields: { hours: '2' } }, { as: 'admin' });
  const rmG = newRid();
  await op({ rid: rmG, op: 'remove', id: 'G' }, { as: 'admin' });
  const back = await op({ op: 'restore', id: 'G', of: rmG }, { as: 'admin' });
  ok('an Undo\'s answer sends _c, _t, _e, never _r', back.statusCode === 200 && back.body.entry && has(back.body.entry, '_t') && !has(back.body.entry, '_r'), back.body);
  const inf = require('../api/lib/mathis-data/jobs').datasets.find(d => d.key === 'infill_entries');
  const ir = inf ? await inf.load({ sql: H.SQL, companyCode: CO, tier: 'full' }, { divisions: ['turf'] }).catch(err => ({ rows: [], err })) : { rows: [] };
  ok('the infill dataset reads the entry, no row of it carrying a key starting with _', ir.rows.length === (await entriesOf()).length && ir.rows.length > 0
    && ir.rows.every(r => Object.keys(r).every(k => !k.startsWith('_'))), ir);
}

// ── T7 ───────────────────────────────────────────────────────────────────
async function t7() {
  console.log('\nT7 receipts, expect, the Undo\'s limits, the sweep');
  await cleanInv();
  await seedInvRow('r-u');
  await put([entry('U', { inv_row_id: 'r-u' }), entry('V', { inv_number: 'INV-0002', project_id: '' })], { as: 'admin' });
  const rid = newRid();
  const s1 = await op({ rid, op: 'set', id: 'V', fields: { hours: '1' } }, { as: 'admin' });
  const s2 = await op({ rid, op: 'set', id: 'V', fields: { hours: '1' } }, { as: 'admin' });
  const s3 = await op({ rid, op: 'set', id: 'V', fields: { hours: '2' } }, { as: 'admin' });
  const s4 = await op({ rid, op: 'set', id: 'V', fields: { hours: '1' } }, { as: 't_l3' });
  ok('the same rid again: replayed; for another change or another login: 409', s1.statusCode === 200 && s2.statusCode === 200 && s2.body.replayed === true
    && s3.statusCode === 409 && s4.statusCode === 409 && (await entryOf('V')).hours === '1', [s2.body, s3.body, s4.body]);
  ok('…its receipt applied (inventory_req)', (await receiptOf(rid) || {}).reason === 'applied');
  const read = await entryOf('V');
  await op({ op: 'set', id: 'V', fields: { supplier: 'Supplier B' } }, { as: 'admin' });
  const ex = await op({ rid: mathisRid(41), op: 'set', id: 'V', fields: { hours: '3' }, expect: read }, { as: 'admin', mathis: true });
  const exOk = await op({ rid: mathisRid(42), op: 'set', id: 'V', fields: { hours: '3' }, expect: await entryOf('V') }, { as: 'admin', mathis: true });
  const exPage = await op({ op: 'set', id: 'V', fields: { hours: '4' }, expect: await entryOf('V') }, { as: 'admin' });
  ok('expect: a stale one 409 Conflict with the entry as it is; a current one applied; from a page 400', ex.statusCode === 409
    && ex.body.error === 'Conflict' && ex.body.entry && ex.body.entry.supplier === 'Supplier B' && exOk.statusCode === 200
    && exPage.statusCode === 400, [ex.body, exOk.body, exPage.body]);
  // The Undo: the remover's own, within 24 hours, while its row's tombstone stands.
  const rm = newRid();
  const r = await op({ rid: rm, op: 'remove', id: 'U' }, { as: 'admin' });
  const t = await H.tombOf('inventory_entry', INV, 'U');
  ok('a remove: the entry and its row gone, each with a tombstone', r.statusCode === 200 && !(await entryOf('U')) && !(await rowOf('r-u'))
    && t && t.via === 'inventory-remove' && t.snapshot.entry && t.snapshot.row && (await H.tombOf('daily_row', 'turf', 'r-u')), [r.body, t]);
  const other = await op({ op: 'restore', id: 'U', of: rm }, { as: 't_l3' });
  const wrongOf = await op({ op: 'restore', id: 'U', of: 'test-rid-other' }, { as: 'admin' });
  ok('another login\'s Undo, or one naming another delete: refused', other.statusCode === 409 && wrongOf.statusCode === 409, [other.body, wrongOf.body]);
  await q(`UPDATE record_tombstones SET deleted_at = NOW() - interval '25 hours' WHERE company_code = $1 AND kind = 'inventory_entry' AND record_id = 'U'`, [CO]);
  const late = await op({ op: 'restore', id: 'U', of: rm }, { as: 'admin' });
  ok('after 24 hours: refused', late.statusCode === 409 && /24 hours/.test(late.body.detail), late.body);
  await q(`UPDATE record_tombstones SET deleted_at = NOW() WHERE company_code = $1 AND kind = 'inventory_entry' AND record_id = 'U'`, [CO]);
  const back = await op({ op: 'restore', id: 'U', of: rm }, { as: 'admin' });
  const u = await entryOf('U');
  ok('the remover\'s Undo: the entry back with its row and link, both tombstones lifted', back.statusCode === 200 && u && u.inv_row_id === 'r-u'
    && Boolean(await rowOf('r-u')) && !(await H.tombOf('inventory_entry', INV, 'U')) && !(await H.tombOf('daily_row', 'turf', 'r-u')), [back.body, u]);
  const again = await op({ op: 'restore', id: 'U', of: rm }, { as: 'admin' });
  ok('an Undo of an entry that is there: refused', again.statusCode === 409, again.body);
  const addAgain = await op({ op: 'add', entry: { id: 'V' } }, { as: 'admin' });
  ok('an add of an id in the list: 409', addAgain.statusCode === 409, addAgain.body);
  const rmV = await op({ op: 'remove', id: 'V' }, { as: 'admin' });
  const addGone = await op({ op: 'add', entry: { id: 'V' } }, { as: 'admin' });
  const next = await op({ op: 'add', entry: { id: 'W', project_id: '' } }, { as: 'admin' });
  ok('an add of a removed id: 409; a new entry numbered past the removed ones', rmV.statusCode === 200 && addGone.statusCode === 409
    && next.statusCode === 200 && (await entryOf('W')).inv_number === 'INV-0003', [addGone.body, await entryOf('W')]);
  // The sweep.
  await cleanInv();
  const ins = (kind, scope, id, age, via = 'op') => q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_at, deleted_by, via)
    VALUES ($1, $2, $3, $4, 'turf', 'applied', '{}'::jsonb, NOW() - $5::interval, 'test.admin', $6)`, [CO, kind, scope, id, age, via]);
  await ins('inventory_req', INV, 'old-receipt', '3 days');
  await ins('inventory_req', INV, 'new-receipt', '1 hour');
  await ins('inventory_was', `${INV}@2026-12-01T00:00:00.000000Z`, 'old-note', '49 hours');
  await ins('inventory_was', `${INV}@2026-12-02T00:00:00.000000Z`, 'new-note', '1 hour');
  await ins('inventory_entry', INV, 'old-tomb', '31 days', 'inventory-remove');
  await ins('inventory_entry', INV, 'new-tomb', '29 days', 'inventory-remove');
  const card = 'b'.repeat(32);
  await ins('inventory_req', INV, `mathis.${card}.1`, '3 days', 'mathis');
  await q(`INSERT INTO mathis_actions (id, company_code, user_id, username, source_text, kind, verb, division, status, card, expires_at)
           VALUES ($1, $2, $3, 'test.admin', 'Change an entry', 'inventory_entry', 'edit', 'turf', 'interrupted', '{}'::jsonb, NOW() + interval '1 day')`,
    [card, CO, H.USER_IDS.admin]).catch(err => console.log('    (mathis_actions seed: ' + err.message + ')'));
  const fake = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  await H.sweepCron({ method: 'GET', query: {}, headers: { authorization: 'Bearer ' + process.env.CRON_SECRET } }, fake);
  const left = async id => Boolean((await q('SELECT 1 FROM record_tombstones WHERE company_code = $1 AND record_id = $2', [CO, id])).length);
  ok('the cron answers', fake.statusCode === 200, fake.body);
  ok('a 3-day-old inventory_req receipt and a 49-hour-old inventory_was note swept', !(await left('old-receipt')) && !(await left('old-note')), fake.body);
  ok('a fresh receipt and note kept, and a live Mathis card\'s', (await left('new-receipt')) && (await left('new-note')) && (await left(`mathis.${card}.1`)));
  ok('inventory_entry tombstones swept after 30 days, kept before', !(await left('old-tomb')) && (await left('new-tomb')), fake.body);
}

// ── T8 ───────────────────────────────────────────────────────────────────
async function t8() {
  console.log('\nT8 the mirror\'s order: a late sync does not undo a later write\'s');
  await cleanInv();
  await put([entry('M', { project_id: '', bags_produced: '1' })], { as: 'admin' });
  let release;
  const held = new Promise(r => { release = r; });
  let first = true;
  LH._beforeSync = async () => { if (first) { first = false; await held; } };
  const p1 = op({ op: 'set', id: 'M', fields: { bags_produced: '2' } }, { as: 'admin' });
  for (let i = 0; i < 50 && first; i++) await new Promise(r => setTimeout(r, 20));
  const v1 = (await entryOf('M')).bags_produced;
  const r2 = await op({ op: 'set', id: 'M', fields: { bags_produced: '3' } }, { as: 'admin' });
  release();
  const r1 = await p1;
  LH._beforeSync = null;
  const m = await mirror();
  ok('(v1 landed, its sync held; v2 landed and synced)', !first && v1 === '2' && r1.statusCode === 200 && r2.statusCode === 200, [v1, r1.body, r2.body]);
  ok('the mirror matches v2 after v1\'s late sync', m.length === 1 && m[0].quantity === '3.0000', m);
}

// ── T9 ───────────────────────────────────────────────────────────────────
async function t9() {
  console.log('\nT9 a number too large for its column');
  await cleanInv();
  await seedInvRow('r-big');
  await put([entry('B', { inv_row_id: 'r-big', unit_cost: '1000' })], { as: 'admin' });
  const before = { blob: (await blobOf()).v, row: cols(await rowOf('r-big')), side: await sideCount() };
  const s = await op({ op: 'set', id: 'B', fields: { bags_produced: '100000000' } }, { as: 'admin' });
  ok('bags 100,000,000 at unit cost 1,000 (its row\'s material cost past the column): 400 in words', s.statusCode === 400
    && s.body.detail === 'A number in this change is too large to store on an inventory entry.', [s.statusCode, s.body]);
  const a = await op({ op: 'add', entry: { id: 'C', project_id: 'job-100', units_purchased: '100000000', unit_cost: '1000' } }, { as: 'admin' });
  const n = await op({ op: 'set', id: 'B', fields: { hours: '1e12' } }, { as: 'admin' });
  ok('an add whose material cost is past the column, and an hours past it: 400 the same', a.statusCode === 400 && n.statusCode === 400
    && a.body.detail === s.body.detail && n.body.detail === s.body.detail, [a.body, n.body]);
  ok('nothing written', (await blobOf()).v === before.blob && same(cols(await rowOf('r-big')), before.row) && (await sideCount()) === before.side
    && (await rowCount()) === 1);
}

// ── T10 ──────────────────────────────────────────────────────────────────
async function t10() {
  console.log('\nT10 an add naming PO-0001 stopped after its statement, finished by its retry');
  await cleanInv();
  const made = await seedOrder();
  const rid = newRid();
  const body = { rid, op: 'add', entry: Object.assign(sendable(entry('R', { po_num: 'PO-0001' })), { id: 'R' }) };
  LH._afterStatement = async () => { LH._afterStatement = null; throw new Error('stopped after the statement'); };
  const first = await op(body, { as: 'admin' });
  const e = await entryOf('R');
  ok('(the first send stops after its statement: the entry and row written, the receipt pending, no delivery, no mirror)', made && made.ok
    && first.statusCode !== 200 && e && (await receiptOf(rid) || {}).reason === 'pending' && !(await lineOf(e.inv_row_id))
    && (await mirror()).length === 0, [first.statusCode, first.body]);
  const again = await op(body, { as: 'admin' });
  ok('the same rid again: replayed', again.statusCode === 200 && again.body.replayed === true, again.body);
  ok('the delivery is on the order, the mirror has the entry, the receipt settled', Boolean(await lineOf(e.inv_row_id))
    && (await mirror()).length === 1 && (await receiptOf(rid) || {}).reason === 'applied', [(await orderOf()).lines, await mirror()]);
  // An old tab's save of the row a remove deleted: refused as a row deleted here, naming no order.
  const rm = await op({ op: 'remove', id: 'R' }, { as: 'admin' });
  const old = await rows('PUT', `/api/daily-rows?division=turf&id=${encodeURIComponent(e.inv_row_id)}`, { projectId: 'job-100',
    row: { id: e.inv_row_id, date: '2026-12-01', employee: 'Driver A', po_num: 'PO-0001', quantity: '11' } }, { as: 'admin' });
  ok('an old tab\'s save of the deleted row: 409 "This cost row was removed", naming no order', rm.statusCode === 200 && old.statusCode === 409
    && old.body.error === 'This cost row was removed' && !(await rowOf(e.inv_row_id)), [old.statusCode, old.body]);
}

// ── T11 ──────────────────────────────────────────────────────────────────
async function t11() {
  console.log('\nT11 a list saved before this change, and the last entry deleted');
  await cleanInv();
  // Stored as today's saves leave it: no stamps.
  await seedList([entry('A', { project_id: '' }), entry('B', { inv_number: 'INV-0002', project_id: '' }),
    entry('C', { inv_number: 'INV-0003', project_id: '' })]);
  const b = await oldTab('t_l3');
  const a = await oldTab('admin');
  ok('(the tabs hold no stamps)', a.entries.every(e => !has(e, '_l')), a.entries);
  a.api.deleteINV('C');
  await a.flush();
  ok('a tab deletes C: removed, with its tombstone', !(await entryOf('C')) && Boolean(await H.tombOf('inventory_entry', INV, 'C')), await entriesOf());
  b.find('B').hours = '7';
  const sb = await save(b);
  ok('a tab opened before it saves an edit of B: C stays deleted, B takes the edit', sb.status === 200 && !(await entryOf('C'))
    && (await entryOf('B')).hours === '7' && same(sb.body.deleted, ['C']), [sb, await entriesOf()]);
  // The last entry, another login's add, deleted by a tab (it sends []).
  await cleanInv();
  await put([entry('X', { project_id: '' })], { as: 't_l3' });
  const holder = await oldTab('t_l3b');
  const d = await oldTab('admin');
  d.api.deleteINV('X');
  await d.flush();
  const g = await get({ as: 'admin' });
  ok('the last entry, another login\'s add, deleted (the tab sends []): removed, GET has none', d.lastPut().status === 200
    && (await entriesOf()).length === 0 && Array.isArray(g.body.value) && g.body.value.length === 0 && (await mirror()).length === 0,
  [d.lastPut(), await entriesOf()]);
  holder.find('X').hours = '9';
  holder.entries.push(entry('Y', { inv_number: 'INV-0002', project_id: '' }));
  const sh = await save(holder);
  ok('an old tab still holding it saves: X stays deleted (its edit logged), its add stored', sh.status === 200 && !(await entryOf('X'))
    && Boolean(await entryOf('Y')) && (await rejectsOf()).some(r => r.record_id === 'X'), [sh, await entriesOf()]);
  // An op's add, deleted as the only entry by a tab.
  await cleanInv();
  const add = await op({ op: 'add', entry: Object.assign(sendable(entry('O', { project_id: '' })), { id: 'O' }) }, { as: 't_l3' });
  const e = await oldTab('admin');
  e.api.deleteINV('O');
  await e.flush();
  ok('an op\'s add, deleted as the only entry by a tab: removed', add.statusCode === 200 && e.lastPut().status === 200
    && (await entriesOf()).length === 0, [e.lastPut(), await entriesOf()]);
}

// ── T12 ──────────────────────────────────────────────────────────────────
async function t12() {
  console.log('\nT12 GET and the batch read: no stamp of who');
  await cleanInv();
  await put([entry('A', { project_id: '' })], { as: 'admin' });
  const t = await oldTab('t_l3');
  t.entries.push(entry('W', { inv_number: 'INV-0002', project_id: '' }));
  await save(t);
  const rm = newRid();
  await op({ rid: rm, op: 'remove', id: 'A' }, { as: 'admin' });
  await op({ op: 'restore', id: 'A', of: rm }, { as: 'admin' });
  const W = await entryOf('W'), A = await entryOf('A');
  ok('(stored: W with _a and _ab, A with _r)', has(W, '_a') && has(W, '_ab') && has(A, '_r'), [W, A]);
  const hidden = list => Array.isArray(list) && list.length === 2 && list.every(e => !has(e, '_a') && !has(e, '_ab') && !has(e, '_r') && has(e, '_l'));
  for (const as of ['admin', 't_l3']) {
    const g = await get({ as });
    const bt = await H.call(dataKey, 'GET', `/api/data/_batch?key=_batch&keys=${INV}`, null, { as });
    ok(`${as}: GET and the batch read send no _a, _ab or _r (the other stamps kept)`, g.statusCode === 200 && hidden(g.body.value)
      && bt.statusCode === 200 && bt.body.values && hidden(bt.body.values[INV]), [g.body, bt.body]);
  }
  const t2 = await oldTab('t_l3');
  t2.find('W').hours = '8';
  const s2 = await save(t2);
  ok('a save of what GET sent: W takes the edit, still stored as the other login\'s add', s2.status === 200 && (await entryOf('W')).hours === '8'
    && (await entryOf('W'))._ab === W._ab, [s2, await entryOf('W')]);
}

// ── T13 ──────────────────────────────────────────────────────────────────
async function t13() {
  console.log('\nT13 two tabs adding at once: two numbers');
  await cleanInv();
  await put(['A', 'B', 'C'].map((id, i) => entry(id, { inv_number: `INV-000${i + 1}`, project_id: '' })), { as: 'admin' });
  const b = await oldTab('t_l3b');
  const a = await oldTab('t_l3');
  a.entries.push(entry('NA', { inv_number: 'INV-0004', project_id: '' }));
  await save(a);
  b.entries.push(entry('NB', { inv_number: 'INV-0004', project_id: '' }));
  const sb = await save(b);
  const nums = (await entriesOf()).map(e => e.inv_number);
  ok('both adds kept, the second given the next number', sb.status === 200 && same(nums, ['INV-0001', 'INV-0002', 'INV-0003', 'INV-0004', 'INV-0005'])
    && (await entryOf('NB')).inv_number === 'INV-0005', nums);
  b.find('NB').hours = '9';
  await save(b);
  ok('the second tab saving again with its own number: NB keeps INV-0005', (await entryOf('NB')).inv_number === 'INV-0005'
    && (await entryOf('NB')).hours === '9', await entryOf('NB'));
  const c = await oldTab('admin');
  c.api.deleteINV('NB');
  await c.flush();
  const d = await oldTab('t_l3');
  d.entries.push(entry('ND', { inv_number: 'INV-0004', project_id: '' }));
  await save(d);
  ok('a third add over a clash skips the number deleted since (INV-0005): INV-0006', (await entryOf('ND')).inv_number === 'INV-0006',
    (await entriesOf()).map(e => [e.id, e.inv_number]));
}

// ── T14 ──────────────────────────────────────────────────────────────────
async function t14() {
  console.log('\nT14 the answer\'s entry as stored; rids of Mathis\'s own');
  await cleanInv();
  const add = await op({ op: 'add', entry: Object.assign(sendable(entry('L1', { project_id: '' })), { id: 'L1' }) }, { as: 'admin' });
  const set = await op({ op: 'set', id: 'L1', fields: { hours: '6' } }, { as: 'admin' });
  const rm = newRid();
  await op({ rid: rm, op: 'remove', id: 'L1' }, { as: 'admin' });
  const back = await op({ op: 'restore', id: 'L1', of: rm }, { as: 'admin' });
  for (const [label, r] of [['add', add], ['set', set], ['restore', back]]) {
    ok(`${label}: the entry's _l is the version written, as stored`, r.statusCode === 200 && r.body.entry && r.body.entry._l === r.body.version
      && r.body.entry._t === r.body.version, [r.statusCode, r.body]);
  }
  const page = await op({ rid: 'mathis.x.1', op: 'set', id: 'L1', fields: { hours: '7' } }, { as: 'admin' });
  ok('a page\'s rid beginning "mathis." (not a card\'s shape): 400, nothing written', page.statusCode === 400 && (await entryOf('L1')).hours === '6',
    [page.statusCode, page.body]);
}

// ── T15 ──────────────────────────────────────────────────────────────────
async function t15() {
  console.log('\nT15 refusals and guards');
  await cleanInv();
  await seedInvRow('r-j', { project_id: 'job-300' });
  await seedInvRow('r-k');
  await seedInvRow('r-p');
  await seedInvRow('r-s');
  await put([entry('J', { project_id: 'job-300', inv_row_id: 'r-j' }), entry('K', { inv_number: 'INV-0002', inv_row_id: 'r-k' }),
    entry('P', { inv_number: 'INV-0003', inv_row_id: 'r-p' }), entry('S', { inv_number: 'INV-0004', inv_row_id: 'r-s' })], { as: 'admin' });
  const linked = (await entriesOf()).map(e => [e.id, e.inv_row_id]);
  ok('(four entries linked to their rows)', same(linked, [['J', 'r-j'], ['K', 'r-k'], ['P', 'r-p'], ['S', 'r-s']]), linked);
  // An Undo onto a job archived since.
  const rmJ = newRid();
  await op({ rid: rmJ, op: 'remove', id: 'J' }, { as: 'admin' });
  await H.seedJob('turf', 'job-300', { archived: true, archivedAt: '2026-12-01T00:00:00Z' });
  const uJ = await op({ op: 'restore', id: 'J', of: rmJ }, { as: 'admin' });
  await H.seedJob('turf', 'job-300');
  ok('an Undo onto a job archived since: refused in words, nothing back', uJ.statusCode === 409 && /archived/.test(uJ.body.detail)
    && !(await entryOf('J')) && !(await rowOf('r-j')), [uJ.statusCode, uJ.body]);
  // An Undo whose row was deleted again since by another change.
  const rmK = newRid();
  await op({ rid: rmK, op: 'remove', id: 'K' }, { as: 'admin' });
  await q(`UPDATE record_tombstones SET via = 'delete', snapshot = snapshot || '{"_rid":"another"}'::jsonb
           WHERE company_code = $1 AND kind = 'daily_row' AND record_id = 'r-k'`, [CO]);
  const uK = await op({ op: 'restore', id: 'K', of: rmK }, { as: 'admin' });
  ok('an Undo whose row was deleted again by another change: refused in words, nothing back', uK.statusCode === 409
    && /deleted again/.test(uK.body.detail) && !(await entryOf('K')) && !(await rowOf('r-k')), [uK.statusCode, uK.body]);
  // A payroll row: never deleted with its entry.
  const [ts] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date)
                        VALUES ($1, $2, 'test.l3', 'daily', '2026-12-10') RETURNING id`, [CO, H.USER_IDS.t_l3]);
  try {
    await q('UPDATE daily_tracking SET timesheet_entry_id = $2 WHERE row_id = $1 AND company_code = $3', ['r-p', ts.id, CO]);
    const before = JSON.stringify(await rowOf('r-p'));
    const rmP = await op({ op: 'remove', id: 'P' }, { as: 'admin' });
    ok('a remove of an entry whose row is payroll\'s: the entry gone, the row as it was, no tombstone', rmP.statusCode === 200 && !(await entryOf('P'))
      && JSON.stringify(await rowOf('r-p')) === before && !(await H.tombOf('daily_row', 'turf', 'r-p')), [rmP.body, await rowOf('r-p')]);
  } finally {
    await q('DELETE FROM daily_tracking WHERE timesheet_entry_id = $1', [ts.id]);
    await q('DELETE FROM timesheet_entries WHERE id = $1', [ts.id]);
  }
  // A row deleted while an op wrote it (its tombstone landed with the op's
  // statement): deleted again after it.
  LH._afterStatement = async () => {
    LH._afterStatement = null;
    await q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via)
             VALUES ($1, 'daily_row', 'turf', 'r-s', 'turf', 'deleted', '{}'::jsonb, 'test.admin', 'delete')`, [CO]);
  };
  const sS = await op({ op: 'set', id: 'S', fields: { hours: '6' } }, { as: 'admin' });
  LH._afterStatement = null;
  ok('a row whose delete landed as an op wrote it: deleted again after the op', sS.statusCode === 200 && !(await rowOf('r-s')), [sS.body, await rowOf('r-s')]);
}

// ── T16 ──────────────────────────────────────────────────────────────────
async function t16() {
  console.log('\nT16 two syncs of the mirror on the same version at once');
  await cleanInv();
  await put([entry('A', { project_id: '' }), entry('B', { inv_number: 'INV-0002', project_id: '', rubber_type: 'Green' })], { as: 'admin' });
  const b = await blobOf();
  // The driver as deployed: a query lazy until awaited; sql.transaction its
  // list as one transaction, on one connection. Each insert waits (up to a
  // second) until both syncs' deletes ran: the order that left both syncs'
  // rows.
  let deletes = 0;
  const gate = async text => {
    if (/^\s*DELETE FROM inventory_items/.test(text)) { deletes++; return; }
    if (/^\s*INSERT INTO inventory_items/.test(text)) for (let i = 0; i < 50 && deletes < 2; i++) await new Promise(r => setTimeout(r, 20));
  };
  const lazy = (text, params) => {
    let p = null;
    const go = () => (p = p || gate(text).then(() => H.pool.query(text, params)).then(r => r.rows));
    return { _text: text, _params: params, then: (x, y) => go().then(x, y), catch: y => go().catch(y) };
  };
  const sql = (strings, ...vals) => lazy(strings.reduce((t, s, i) => t + s + (i < vals.length ? '$' + (i + 1) : ''), ''), vals);
  sql.transaction = async queries => {
    const c = await H.pool.connect();
    try {
      await c.query('BEGIN');
      const out = [];
      for (const one of queries) { await gate(one._text); out.push((await c.query(one._text, one._params)).rows); }
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally { c.release(); }
  };
  const sync = require('../api/lib/sync-normalized');
  const list = await entriesOf();
  await q('DELETE FROM inventory_items WHERE company_code = $1', [CO]);
  await Promise.all([sync.syncForKey(sql, CO, INV, list, b.v), sync.syncForKey(sql, CO, INV, list, b.v)]);
  const m = await mirror();
  ok('the mirror has each entry once', m.length === 2 && m.map(r => r.infill_type).join() === 'Black,Green', m);
}

// ── T17 ──────────────────────────────────────────────────────────────────
async function t17() {
  console.log('\nT17 an empty copy over a list another login added to while the save ran: 409, both kept');
  await cleanInv();
  const a = await op({ op: 'add', entry: Object.assign(sendable(entry('E1', { project_id: '' })), { id: 'E1' }) }, { as: 'admin' });
  ok('(E1 added through the endpoint)', a.statusCode === 200, a.body);
  // A level 3 login's add, with a job (so a cost row), lands between the
  // whole save's first read and its write: the save reads the list again.
  let add = null;
  LH._beforeWrite = async info => {
    if (info.mode !== 'whole' || info.attempt !== 0 || add) return;
    add = await op({ op: 'add', entry: Object.assign(sendable(entry('E2', { inv_number: 'INV-0002', rubber_type: 'Green' })), { id: 'E2' }) },
      { as: 't_l3b' });
  };
  const del = await put([], { as: 'admin' });                   // an old tab deletes E1, its one entry: sends []
  LH._beforeWrite = null;
  const ids = (await entriesOf()).map(e => e.id);
  const e2 = await entryOf('E2');
  ok('(the add landed meanwhile, with its cost row)', Boolean(add) && add.statusCode === 200 && Boolean(e2) && Boolean(await rowOf(e2.inv_row_id)),
    add && add.body);
  ok('the save of [] over the two now stored: 409 "Refusing to wipe", as the PUT answers', del.statusCode === 409
    && del.body && del.body.error === 'Refusing to wipe data' && /Cannot replace 2 items/.test(del.body.detail), [del.statusCode, del.body]);
  ok('both kept, neither tombstoned; E2\'s cost row stands', same(ids, ['E1', 'E2'])
    && !(await H.tombOf('inventory_entry', INV, 'E1')) && !(await H.tombOf('inventory_entry', INV, 'E2')) && Boolean(await rowOf(e2 && e2.inv_row_id)),
  ids);
  // ?force=1 still empties it, each entry with its tombstone.
  const f = await H.call(dataKey, 'PUT', `/api/data/${INV}?key=${INV}&force=1`, { value: [] }, { as: 'admin' });
  ok('with ?force=1: emptied, each with its tombstone', f.statusCode === 200 && (await entriesOf()).length === 0
    && Boolean(await H.tombOf('inventory_entry', INV, 'E1')) && Boolean(await H.tombOf('inventory_entry', INV, 'E2')), [f.statusCode, f.body]);
}

// ── T18-T24: a whole save's removes take their cost rows ─────────────────
const rowTomb = (rowId, division = 'turf') => H.tombOf('daily_row', division, rowId);
/** The row went as an op's remove takes it: gone, its tombstone via inventory-remove, no `_rid`, the entry as `_of`. */
async function tookRow(rowId, entryId, division = 'turf') {
  const t = await rowTomb(rowId, division);
  return !(await rowOf(rowId)) && Boolean(t) && t.via === 'inventory-remove' && Boolean(t.snapshot)
    && !has(t.snapshot, '_rid') && t.snapshot._of === entryId;
}
const rowStands = async rowId => Boolean(await rowOf(rowId)) && !(await rowTomb(rowId));
const putForce = (list, as, key = INV) => H.call(dataKey, 'PUT', `/api/data/${key}?key=${key}&force=1`, { value: list }, { as });
const TAKE_SQL = /AS x\(id text, row_id text, job text\)/;
async function errorsDuring(fn) {
  const lines = [];
  const was = console.error;
  console.error = (...a) => { lines.push(a.map(String).join(' ')); };
  try { return { out: await fn(), lines }; } finally { console.error = was; }
}
/** console.error's and console.warn's lines while `fn` runs. */
async function logsDuring(fn) {
  const lines = [];
  const was = [console.error, console.warn];
  console.error = console.warn = (...a) => { lines.push(a.map(String).join(' ')); };
  try { return { out: await fn(), lines }; } finally { [console.error, console.warn] = was; }
}
const addOp = (id, extra = {}, as = 'admin') => op({ op: 'add', entry: Object.assign(sendable(entry(id, extra)), { id }) }, { as });

async function t18() {
  console.log('\nT18 an entry a whole save removes with its tombstone takes its cost row');
  // An old tab read [E1]; E1 removed elsewhere since and another login added
  // E2 (with its row) through the endpoint; the tab deletes E1: it sends [].
  for (const as of ['t_l3', 'admin']) {
    await cleanInv();
    await addOp('E1', { project_id: '' });
    const tab = await get({ as });
    const r1 = await op({ op: 'remove', id: 'E1' }, { as: 'admin' });
    const a2 = await addOp('E2', { inv_number: 'INV-0002', rubber_type: 'Green' }, 't_l3b');
    const row2 = a2.body && a2.body.entry ? a2.body.entry.inv_row_id : null;
    ok(`(${as}: the tab read [E1]; E1 removed and E2 added with its row since)`, Array.isArray(tab.body.value) && tab.body.value.length === 1
      && r1.statusCode === 200 && a2.statusCode === 200 && Boolean(row2) && Boolean(await rowOf(row2)), [r1.body, a2.body]);
    const del = await put([], { as });
    const t2 = await H.tombOf('inventory_entry', INV, 'E2');
    ok(`${as}: the save of [] removes E2 with its whole-save tombstone (delete wins)`, del.statusCode === 200 && (await entriesOf()).length === 0
      && Boolean(t2) && t2.via === 'whole-save' && t2.snapshot.inv_row_id === row2, [del.statusCode, del.body]);
    ok(`${as}: E2's cost row is gone, its tombstone via inventory-remove with E2 as _of and no _rid`, await tookRow(row2, 'E2'),
      [await rowOf(row2), await rowTomb(row2)]);
    ok(`${as}: the answer names the row under rowsDeleted; deleted names no row`, same(del.body.rowsDeleted, [row2])
      && !(del.body.deleted || []).includes(row2), del.body);
    ok(`${as}: Turf's mirror holds no entry`, (await mirror()).length === 0, await mirror());
  }
  // The last entry, deleted at level 3 (one stored, [] without ?force=1).
  await cleanInv();
  await seedInvRow('r-w');
  await put([entry('W', { inv_row_id: 'r-w' })], { as: 'admin' });
  const w = await put([], { as: 't_l3' });
  ok('level 3 deletes the last entry: W and its row go', w.statusCode === 200 && !(await entryOf('W')) && await tookRow('r-w', 'W')
    && same(w.body.rowsDeleted, ['r-w']), [w.statusCode, w.body]);
  // A row the tab made on its own job pick: its id a number.
  await cleanInv();
  await put([entry('N1', { project_id: '' })], { as: 'admin' });
  const pick = await oldTab('admin', { projects: { 'job-100': { dailyRows: [] } } });
  pick.jobChange('N1', 'job-100');
  await pick.flush();
  const n1 = await entryOf('N1');
  const n1Row = n1 ? String(n1.inv_row_id) : null;
  ok('(the tab\'s job pick links N1 to a row it made, its id a number)', Boolean(n1) && typeof n1.inv_row_id === 'number'
    && Boolean(await rowOf(n1Row)), n1);
  const sn = await put([], { as: 'admin' });
  ok('a row the tab made (its id a number) goes with its entry', sn.statusCode === 200 && await tookRow(n1Row, 'N1')
    && same(sn.body.rowsDeleted, [n1Row]), [sn.body, n1Row]);
  // ?force=1 over three: one plain row, one payroll's, one entry with no job.
  await cleanInv();
  const [ts] = await q(`INSERT INTO timesheet_entries (company_code, user_id, username, entry_type, work_date)
                        VALUES ($1, $2, 'test.l3', 'daily', '2026-12-10') RETURNING id`, [CO, H.USER_IDS.t_l3]);
  try {
    await seedInvRow('r-f1');
    await seedInvRow('r-f2');
    await q('UPDATE daily_tracking SET timesheet_entry_id = $2 WHERE row_id = $1 AND company_code = $3', ['r-f2', ts.id, CO]);
    await seedList([entry('f1', { inv_row_id: 'r-f1' }), entry('f2', { inv_number: 'INV-0002', inv_row_id: 'r-f2' }),
      entry('f3', { inv_number: 'INV-0003', project_id: '' })]);
    // Below level 3 the flag changes nothing: the inventory is kept as stored (T6).
    const three = JSON.stringify(await entriesOf());
    const l2 = await putForce([], 't_l2');
    ok('level 2, ?force=1 over three entries: answered inventoryKept, all three kept as stored, every row stands', l2.statusCode === 200
      && same(l2.body, { ok: true, inventoryKept: true }) && JSON.stringify(await entriesOf()) === three
      && await rowStands('r-f1') && await rowStands('r-f2'), [l2.statusCode, l2.body]);
    const f = await putForce([], 'admin');
    ok('?force=1 over three entries: all removed, each with its tombstone; the plain row goes', f.statusCode === 200
      && (await entriesOf()).length === 0 && (await Promise.all(['f1', 'f2', 'f3'].map(id => H.tombOf('inventory_entry', INV, id)))).every(Boolean)
      && await tookRow('r-f1', 'f1') && same(f.body.rowsDeleted, ['r-f1']), [f.statusCode, f.body]);
    ok('…the payroll row stays, with no tombstone', await rowStands('r-f2'));
  } finally {
    await q('DELETE FROM daily_tracking WHERE timesheet_entry_id = $1', [ts.id]);
    await q('DELETE FROM timesheet_entries WHERE id = $1', [ts.id]);
  }
}

async function t19() {
  console.log('\nT19 levels: below level 3 the list is kept, rows too (guard); Paving and Kiewit level 3 take the rows');
  await cleanInv();
  await seedInvRow('r-k');
  await put([entry('K', { inv_row_id: 'r-k' })], { as: 'admin' });
  const l2 = await put([], { as: 't_l2' });
  ok('a level 2 save of []: the entry and its row kept, as before', Boolean(await entryOf('K')) && await rowStands('r-k')
    && !has(l2.body, 'rowsDeleted'), [l2.statusCode, l2.body]);
  for (const [key, as, job, division] of [['fct_paving_inventory', 'p_l3', 'job-500', 'paving'], ['fct_kiewit_inventory', 'admin', 'job-700', 'kiewit']]) {
    await seedInvRow(`r-${division}`, { project_id: job, division });
    await put([entry('D1', { project_id: job, inv_row_id: `r-${division}` })], { as, key });
    const d = await put([], { as, key });
    ok(`${key} at level 3: [] over its one entry takes the entry's row`, d.statusCode === 200 && (await entriesOf(key)).length === 0
      && await tookRow(`r-${division}`, 'D1', division) && same(d.body.rowsDeleted, [`r-${division}`]), [d.statusCode, d.body]);
  }
}

async function t20() {
  console.log('\nT20 an entry removed with no tombstone keeps its row; a later copy brings it back linked (guard)');
  await cleanInv();
  await addOp('W', { project_id: '' });
  const tab1 = await oldTab('admin');
  const tab2 = await oldTab('admin');
  await seedInvRow('R-X', { project_id: 'job-200' });
  tab1.entries.push(entry('X', { inv_number: 'INV-0009', project_id: 'job-200', inv_row_id: 'R-X' }));
  const s1 = await save(tab1);
  ok('(tab 1 adds X on Job 200, linked to R-X)', s1.status === 200 && (await entryOf('X') || {}).inv_row_id === 'R-X', s1);
  tab2.find('W').supplier = 'Edited in tab 2';
  const s2 = await save(tab2);
  ok('tab 2 of the same login, read before X, saves an edit of W: X goes with no tombstone, R-X stays', s2.status === 200
    && !(await entryOf('X')) && !(await H.tombOf('inventory_entry', INV, 'X')) && await rowStands('R-X') && !has(s2.body, 'rowsDeleted'),
  [s2, await entriesOf()]);
  const s3 = await save(tab1);
  ok('tab 1\'s next save brings X back, still linked to R-X', s3.status === 200 && (await entryOf('X') || {}).inv_row_id === 'R-X'
    && await rowStands('R-X'), [s3, await entryOf('X')]);
}

async function t21() {
  console.log('\nT21 an op moving the entry to a new row while the save runs: the save deletes neither row (guard)');
  await cleanInv();
  await addOp('W', { project_id: '' });
  await addOp('X', { inv_number: 'INV-0002' });
  const oldRow = (await entryOf('X')).inv_row_id;
  const tab = await oldTab('t_l3');
  tab.entries.splice(tab.entries.findIndex(e => e.id === 'X'), 1);
  let moved = null;
  LH._beforeWrite = async info => {
    if (info.mode !== 'whole' || info.attempt !== 0 || moved) return;
    moved = await op({ op: 'set', id: 'X', fields: { project_id: 'job-200' } }, { as: 'admin' });
  };
  const s = await save(tab);
  LH._beforeWrite = null;
  const newRow = moved && moved.body && moved.body.entry ? moved.body.entry.inv_row_id : null;
  const oldTomb = await rowTomb(oldRow);
  ok('(the op moved X to Job 200 between the save\'s read and its write: a new row; the old one deleted by the job change)',
    Boolean(moved) && moved.statusCode === 200 && Boolean(newRow) && newRow !== oldRow && Boolean(oldTomb) && oldTomb.via === 'inventory-job-change',
    moved && moved.body);
  ok('the save went round: 200, X removed with no tombstone', s.status === 200 && !(await entryOf('X'))
    && !(await H.tombOf('inventory_entry', INV, 'X')), [s, await entriesOf()]);
  ok('the save deleted neither row: the new row stands, the old row\'s tombstone is still the job change\'s', await rowStands(newRow)
    && (await rowTomb(oldRow)).via === 'inventory-job-change' && !has((await rowTomb(oldRow)).snapshot, '_of') && !has(s.body, 'rowsDeleted'),
  [s.body, await rowTomb(oldRow)]);
}

async function t22() {
  console.log('\nT22 a save landing between the list write and the row delete; a delete that fails');
  await cleanInv();
  await seedInvRow('r-x');
  await put([entry('W', { project_id: '' }), entry('X', { inv_number: 'INV-0002', inv_row_id: 'r-x' })], { as: 'admin' });
  const second = await oldTab('t_l3b');
  const first = await oldTab('t_l3');
  first.entries.splice(first.entries.findIndex(e => e.id === 'X'), 1);
  let fired = false, inHook = false, s2 = null;
  H.state.sqlHook = async text => {
    if (fired || inHook || !TAKE_SQL.test(String(text))) return;
    fired = inHook = true;
    try { second.find('W').supplier = 'Saved in between'; s2 = await save(second); } finally { inHook = false; }
  };
  const s1 = await save(first);
  H.state.sqlHook = null;
  ok('(another tab, holding X, saved between the first save\'s list write and its row delete: X set aside)', fired && Boolean(s2)
    && s2.status === 200 && same(s2.body.deleted, ['X']) && (await entryOf('W')).supplier === 'Saved in between', [s1, s2]);
  ok('the row still goes, as the first save\'s', s1.status === 200 && !(await entryOf('X')) && await tookRow('r-x', 'X')
    && same(s1.body.rowsDeleted, ['r-x']), [s1, await rowOf('r-x'), await rowTomb('r-x')]);
  await cleanInv();
  await seedInvRow('r-e');
  await put([entry('E', { inv_row_id: 'r-e' })], { as: 'admin' });
  let tries = 0;
  H.state.sqlHook = async text => { if (TAKE_SQL.test(String(text))) { tries++; throw new Error('test: the row delete fails'); } };
  const twice = await errorsDuring(() => put([], { as: 'admin' }));
  H.state.sqlHook = null;
  ok('a row delete that fails twice: the save still lands (200, E removed with its tombstone), the row left as before (guard)',
    twice.out.statusCode === 200 && !(await entryOf('E')) && Boolean(await H.tombOf('inventory_entry', INV, 'E')) && await rowStands('r-e')
    && !has(twice.out.body, 'rowsDeleted'), [twice.out.statusCode, twice.out.body]);
  ok('…tried twice, then logged as left', tries === 2 && twice.lines.some(l => /left as they are/.test(l)), [tries, twice.lines]);
}

async function t23() {
  console.log('\nT23 after the delete: a ticket lets go of the row; the order loses its delivery');
  await cleanInv();
  await seedInvRow('r-s');
  await put([entry('S', { inv_row_id: 'r-s' })], { as: 'admin' });
  await H.seedTickets('turf', [H.ticket('T1', { tr_row_id: 'r-s' }), H.ticket('T2', { tr_number: 'TR-0002', tr_row_id: 'r-other' })]);
  const s = await put([], { as: 'admin' });
  const tickets = await H.ticketsOf('turf');
  ok('an inventory row a ticket also links: the row goes, the ticket lets go of it, the other ticket keeps its link',
    s.statusCode === 200 && await tookRow('r-s', 'S') && tickets[0].tr_row_id === null && tickets[1].tr_row_id === 'r-other', [s.body, tickets]);
  await cleanInv();
  const made = await seedOrder();
  const a = await addOp('O', { po_num: 'PO-0001', units_purchased: '10' });
  const b = await addOp('O2', { inv_number: 'INV-0002', po_num: 'PO-0001', units_purchased: '10' });
  const r1 = (await entryOf('O')).inv_row_id, r2 = (await entryOf('O2')).inv_row_id;
  ok('(PO-0001 counts the deliveries of both entries\' rows)', made && made.ok && a.statusCode === 200 && b.statusCode === 200
    && Boolean(await lineOf(r1)) && Boolean(await lineOf(r2)), (await orderOf()).lines);
  const tab = await oldTab('admin');
  tab.entries.splice(tab.entries.findIndex(e => e.id === 'O'), 1);
  const so = await save(tab);
  ok('a whole save removing O takes its row: its delivery leaves PO-0001; O2\'s stays', so.status === 200 && await tookRow(r1, 'O')
    && !(await lineOf(r1)) && Boolean(await lineOf(r2)), [so, (await orderOf()).lines]);
}

async function t24() {
  console.log('\nT24 the page\'s own delete (deleteINV), in either arrival order');
  for (const [order, first, via] of [['lifo', 'the whole save', 'inventory-remove'], ['fifo', 'the row\'s DELETE', 'daily-delete']]) {
    await cleanInv();
    const made = await seedOrder();
    await addOp('O', { po_num: 'PO-0001', units_purchased: '10' });
    await addOp('O2', { inv_number: 'INV-0002', po_num: 'PO-0001', units_purchased: '10' });
    const r1 = (await entryOf('O')).inv_row_id, r2 = (await entryOf('O2')).inv_row_id;
    const tab = await oldTab('admin', { projects: { 'job-100': { dailyRows: [await frontRow(r1), await frontRow(r2)] } } });
    tab.api.deleteINV('O');
    const logged = await logsDuring(() => tab.flush(order));
    const tombs = await q(`SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = $2`, [CO, r1]);
    ok(`${first} first: both requests 200`, made && made.ok && tab.sent.length === 2 && tab.sent.every(x => x.status === 200)
      && tab.sent[0].method === (order === 'lifo' ? 'PUT' : 'DELETE'), tab.sent.map(x => [x.method, x.status, x.body]));
    ok(`${first} first: O gone with its tombstone, its row gone with one tombstone via ${via}`, !(await entryOf('O'))
      && Boolean(await H.tombOf('inventory_entry', INV, 'O')) && !(await rowOf(r1)) && tombs.length === 1 && tombs[0].via === via, tombs);
    ok(`${first} first: the order loses O's delivery, keeps O2's; O2 and its row stand`, !(await lineOf(r1)) && Boolean(await lineOf(r2))
      && Boolean(await entryOf('O2')) && await rowStands(r2), (await orderOf()).lines);
    // The page takes on the order from the DELETE's answer (drDelete's _drAdoptPO): it names PO-0001 as it now stands.
    const delAnswer = (tab.sent.find(x => x.method === 'DELETE') || {}).body || {};
    const told = delAnswer.po && Array.isArray(delAnswer.po.orders) ? delAnswer.po.orders.find(o => o && o.id === 'po-1') : null;
    ok(`${first} first: the DELETE's answer carries PO-0001 without O's delivery, with O2's, and its version`, Boolean(told)
      && !told.lines.some(l => String(l.po_row_id) === String(r1)) && told.lines.some(l => String(l.po_row_id) === String(r2))
      && typeof delAnswer.po.updatedAt === 'string' && delAnswer.po.updatedAt !== '', delAnswer);
    ok(`${first} first: nothing logged as a row left behind`, !logged.lines.some(l => /cost rows (left|not taken)/.test(l)), logged.lines);
  }
}

async function t25() {
  console.log('\nT25 a copy that dates its read nowhere leaves the rows; an emptied list takes them');
  await cleanInv();
  await seedInvRow('r-l1');
  await seedList([entry('L1', { inv_row_id: 'r-l1' })]);              // stored before the stamps
  const s = await put([entry('N', { inv_number: 'INV-0002', project_id: '' })], { as: 't_l3' });
  ok('(the add lands; L1 is taken off the list with its tombstone, as before this change)', s.statusCode === 200 && Boolean(await entryOf('N'))
    && !(await entryOf('L1')) && Boolean(await H.tombOf('inventory_entry', INV, 'L1')), [s.statusCode, s.body]);
  ok('L1\'s cost row stays, with no tombstone, and the answer names no row', await rowStands('r-l1') && !has(s.body, 'rowsDeleted'), s.body);
  await cleanInv();
  await seedInvRow('r-l2');
  await seedList([entry('L2', { inv_row_id: 'r-l2' })]);
  const e = await put([], { as: 't_l3' });
  ok('an emptied list over an entry stored before the stamps: the entry and its row go', e.statusCode === 200 && !(await entryOf('L2'))
    && await tookRow('r-l2', 'L2') && same(e.body.rowsDeleted, ['r-l2']), [e.statusCode, e.body]);
}

async function t26() {
  console.log('\nT26 the row delete ran but its answer was lost: the try again counts the row, and the steps after it run');
  await cleanInv();
  const made = await seedOrder();
  await addOp('O', { po_num: 'PO-0001', units_purchased: '10' });
  await addOp('O2', { inv_number: 'INV-0002', po_num: 'PO-0001', units_purchased: '10' });
  const r1 = (await entryOf('O')).inv_row_id, r2 = (await entryOf('O2')).inv_row_id;
  await H.seedTickets('turf', [H.ticket('T1', { tr_row_id: r1 }), H.ticket('T2', { tr_number: 'TR-0002', tr_row_id: r2 })]);
  ok('(PO-0001 counts both rows\' deliveries; T1 links O\'s row)', made && made.ok && Boolean(await lineOf(r1)) && Boolean(await lineOf(r2)),
    (await orderOf()).lines);
  const tab = await oldTab('admin');
  tab.entries.splice(tab.entries.findIndex(e => e.id === 'O'), 1);
  let tries = 0;
  H.state.sqlHook = async (text, values) => {
    if (!TAKE_SQL.test(String(text)) || ++tries !== 1) return;
    await H.pool.query(text, values);
    throw new Error('test: the connection dropped after the statement ran');
  };
  const run = await logsDuring(() => save(tab));
  H.state.sqlHook = null;
  const tickets = await H.ticketsOf('turf');
  ok('(the first try ran and its answer was lost; tried again)', tries === 2 && run.lines.some(l => /trying once more/.test(l)), [tries, run.lines]);
  ok('200: O removed, its row gone with one tombstone via inventory-remove, named under rowsDeleted', run.out.status === 200
    && !(await entryOf('O')) && await tookRow(r1, 'O') && same(run.out.body.rowsDeleted, [String(r1)]), run.out);
  ok('T1 lets go of the row; T2 keeps O2\'s', tickets[0].tr_row_id === null && String(tickets[1].tr_row_id) === String(r2), tickets);
  ok('PO-0001 loses O\'s delivery and keeps O2\'s', !(await lineOf(r1)) && Boolean(await lineOf(r2)), (await orderOf()).lines);
  ok('nothing logged as a row left behind', !run.lines.some(l => /cost rows (left|not taken)/.test(l)), run.lines);
}

async function t27() {
  console.log('\nT27 a removed entry\'s row posted after the save took the entry: it never lands');
  await cleanInv();
  const b = await put([entry('Y', { inv_row_id: 'r-late' })], { as: 'admin' });
  ok('(Y stored, linked to r-late, a row not stored yet)', b.statusCode === 200 && (await entryOf('Y') || {}).inv_row_id === 'r-late'
    && !(await rowOf('r-late')), [b.statusCode, b.body]);
  const a = await logsDuring(() => put([], { as: 't_l3' }));
  const t = await rowTomb('r-late');
  ok('the save of []: Y removed; r-late marked removed (via inventory-remove, Y as _of, its job); no rowsDeleted', a.out.statusCode === 200
    && !(await entryOf('Y')) && Boolean(t) && t.via === 'inventory-remove' && t.snapshot._of === 'Y' && t.snapshot.project_id === 'job-100'
    && !has(a.out.body, 'rowsDeleted') && a.lines.some(l => /not stored yet/.test(l)), [a.out.body, t, a.lines]);
  const post = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-100', row: { id: 'r-late', date: '2026-12-01',
    employee: 'Driver A', job_class: 'Driver', material: 'Black Rubber Infill', quantity: '10' } }, { as: 'admin' });
  ok('its post is skipped: nothing on Job 100', post.statusCode === 200 && post.body.inserted === 0 && same(post.body.removedIds, ['r-late'])
    && !(await rowOf('r-late')), post.body);
}

async function t28() {
  console.log('\nT28 the take checked: a raised line detached; a row an entry still on the list links stays');
  await cleanInv();
  const POKEY = `${CO}:fct_purchase_orders:turf`;
  const lineById = async lid => (((await H.poSync.readPOBlob(H.SQL, POKEY)).list.find(p => p.id === 'po-1') || {}).lines || []).find(l => l.id === lid) || null;
  await q('DELETE FROM app_data WHERE key = $1', [POKEY]);
  const made = await H.poSync.upsertPO(H.SQL, { companyCode: CO, division: 'turf', po: { id: 'po-1', po_number: 'PO-0001', project_id: 'job-100',
    cost_code: 'Materials', sub_code: 'Infill', title: 'Test Infill', supplier: 'Supplier A', status: 'ordered', date_created: '2026-12-01', lines: [
      { id: 'l-a', date: '2026-12-01', qty: '10', unit_cost: '5' }, { id: 'l-b', date: '2026-12-02', qty: '10', unit_cost: '5' }] },
  username: 'test.admin', userId: H.USER_IDS.admin, via: 'po-save' });
  const ra = (await lineById('l-a') || {}).po_row_id, rb = (await lineById('l-b') || {}).po_row_id;
  ok('(PO-0001 has the raised lines l-a and l-b, each with its own row)', Boolean(made && made.ok) && Boolean(ra) && Boolean(await rowOf(ra))
    && Boolean(await rowOf(rb)), [made, ra, rb]);
  await seedList([entry('A', { inv_row_id: ra })]);
  const sa = await put([], { as: 't_l3' });
  const la = await lineById('l-a'), lb = await lineById('l-b');
  ok('the whole save takes l-a\'s row; l-a stays on the order, detached; l-b keeps its row', sa.statusCode === 200 && await tookRow(ra, 'A')
    && Boolean(la) && !la.po_row_id && Boolean(lb) && String(lb.po_row_id) === String(rb), [sa.body, la, lb]);
  // Two entries link one row; one stays on the list.
  await cleanInv();
  await seedInvRow('r-both');
  await seedInvRow('r-mine');
  await put([entry('A', { inv_row_id: 'r-both' }), entry('B', { inv_number: 'INV-0002', inv_row_id: 'r-both' }),
    entry('C', { inv_number: 'INV-0003', inv_row_id: 'r-mine' })], { as: 'admin' });
  const tab = await oldTab('t_l3');
  tab.sandbox.inventoryEntries = tab.entries.filter(e => e.id === 'B');
  const sb = await save(tab);
  ok('a tab keeps B and deletes A and C: only C\'s row goes; r-both, which B still links, stays', sb.status === 200
    && same((await entriesOf()).map(e => e.id), ['B']) && await tookRow('r-mine', 'C') && await rowStands('r-both')
    && same(sb.body.rowsDeleted, ['r-mine']), [sb.body, (await entriesOf()).map(e => e.id)]);
}

async function t29() {
  console.log('\nT29 the take\'s order step failed; a tab\'s one-call delete of the taken row takes the delivery off, and answers with the order');
  await cleanInv();
  const made = await seedOrder();
  const a = await addOp('O', { po_num: 'PO-0001', units_purchased: '10' });
  const b = await addOp('O2', { inv_number: 'INV-0002', po_num: 'PO-0001', units_purchased: '10' });
  const r1 = (await entryOf('O')).inv_row_id, r2 = (await entryOf('O2')).inv_row_id;
  const tab = await oldTab('admin');
  tab.entries.splice(tab.entries.findIndex(e => e.id === 'O'), 1);
  // The take's order step fails (a database error, stood in for): the row goes, its delivery stays on PO-0001.
  const orig = H.poSync.syncRowsToOrders;
  H.poSync.syncRowsToOrders = async () => { throw new Error('test: the order step fails'); };
  let so;
  try { so = await errorsDuring(() => save(tab)); } finally { H.poSync.syncRowsToOrders = orig; }
  ok('(a whole save removing O took its row; its order step failed, logged: PO-0001 still counts its delivery)', made && made.ok
    && a.statusCode === 200 && b.statusCode === 200 && so.out.status === 200 && await tookRow(r1, 'O') && Boolean(await lineOf(r1))
    && Boolean(await lineOf(r2)) && so.lines.some(l => /purchase orders|to its order/.test(l)), [so.out, so.lines, (await orderOf()).lines]);
  const rm = await rows('POST', '/api/daily-rows?division=turf&action=remove', { rid: newRid(), id: r1 }, { as: 'admin' });
  const told = rm.body && rm.body.po && Array.isArray(rm.body.po.orders) ? rm.body.po.orders.find(o => o && o.id === 'po-1') : null;
  ok('the ✕ on O\'s row (one call): 200 alreadyGone; its delivery leaves PO-0001, O2\'s stays', rm.statusCode === 200
    && rm.body.status === 'alreadyGone' && !(await lineOf(r1)) && Boolean(await lineOf(r2)), [rm.body, (await orderOf()).lines]);
  ok('…the answer carries PO-0001 as it now stands, for the page to take on; one tombstone, the take\'s', Boolean(told)
    && !told.lines.some(l => String(l.po_row_id) === String(r1)) && told.lines.some(l => String(l.po_row_id) === String(r2))
    && (await q(`SELECT via FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = $2`, [CO, r1])).map(t => t.via).join() === 'inventory-remove',
  rm.body);
}

async function t30() {
  console.log('\nT30 a set\'s rowFields; a pick writes class, rate and machine cost to the row (PR 670 Q3)');
  await cleanInv();
  await seedInvRow('r-S');
  await seedList([entry('S', { inv_row_id: 'r-S' })]);
  const before = cols(await rowOf('r-S'));
  // Driver B is on the list at 40 standard / 60 prevailing; Job 100 is a
  // standard job, so the pick's rate is the list's 40, whatever the tab sent.
  const pick = await op({ op: 'set', id: 'S', fields: { employee: 'Driver B', job_class: 'Laborer', rate: '25' }, rowFields: ['employee'] }, { as: 'admin' });
  let e = await entryOf('S'), r = cols(await rowOf('r-S'));
  ok('an employee pick (rowFields [employee]): the entry takes the name, the class and the list\'s rate (40); the row the same',
    pick.statusCode === 200 && e.employee === 'Driver B' && e.job_class === 'Laborer' && e.rate === '40'
    && r.employee === 'Driver B' && r.job_class === 'Laborer' && r.rate === '40.0000' && before.rate !== r.rate, [pick.body, e, r, before]);
  const mach = await op({ op: 'set', id: 'S', fields: { equipment: 'Tri-Axle 1', equip_unit_cost: '100' }, rowFields: ['equipment'] }, { as: 'admin' });
  e = await entryOf('S'); r = cols(await rowOf('r-S'));
  ok('a machine pick (rowFields [equipment]): the entry and the row take its unit cost', mach.statusCode === 200
    && e.equipment === 'Tri-Axle 1' && e.equip_unit_cost === '100' && r.equipment === 'Tri-Axle 1' && Number(r.equip_unit_cost) === 100
    && Number(before.equip_unit_cost) !== 100, [mach.body, e, r]);
  // Twins: T by the endpoint's pick of an employee the list does not have, P by
  // the page's own _syncINVRowField of each field the pick fills (and the real
  // daily-row PUT): the row ends the same.
  await seedInvRow('r-T');
  await seedInvRow('r-P');
  await seedList([entry('S', { inv_row_id: 'r-S' }), entry('T', { inv_number: 'INV-0002', inv_row_id: 'r-T' }),
    entry('P', { inv_number: 'INV-0003', inv_row_id: 'r-P' })]);
  const twin = await op({ op: 'set', id: 'T', fields: { employee: 'Driver C', job_class: 'Laborer', rate: '25' }, rowFields: ['employee'] }, { as: 'admin' });
  const kit = invKit({ entries: await entriesOf(), projects: { 'job-100': { dailyRows: [await frontRow('r-P')] } } });
  kit.edit('P', 'employee', 'Driver C');
  kit.edit('P', 'job_class', 'Laborer');
  kit.edit('P', 'rate', '25');
  await kit.flush();
  ok('…the row as the page\'s own _syncINVRowField of the name, class and rate leaves it', twin.statusCode === 200 && same(cols(await rowOf('r-T')), cols(await rowOf('r-P'))),
    [cols(await rowOf('r-T')), cols(await rowOf('r-P'))]);
  const all = await op({ op: 'set', id: 'S', fields: { job_class: 'Driver', rate: '40' } }, { as: 'admin' });
  r = cols(await rowOf('r-S'));
  ok('no rowFields: the row takes every field sent (as before)', all.statusCode === 200 && r.job_class === 'Driver' && r.rate === '40.0000', [all.body, r]);
  const v0 = (await blobOf()).v, n0 = await sideCount();
  const bad = [
    ['not an array', { op: 'set', id: 'S', fields: { hours: '1' }, rowFields: 'hours' }],
    ['a name not an entry field', { op: 'set', id: 'S', fields: { hours: '1' }, rowFields: ['labor_hours'] }],
    ['on an add', { op: 'add', entry: sendable(entry('A2', { inv_number: 'INV-0002' })), rowFields: ['hours'] }],
  ];
  for (const [label, body] of bad) {
    const b = await op(body, { as: 'admin' });
    ok(`rowFields ${label}: 400 in words, nothing written`, b.statusCode === 400 && /rowFields/.test(String(b.body && b.body.detail))
      && (await blobOf()).v === v0 && (await sideCount()) === n0, b.body);
  }
  const rid = newRid();
  const one = await op({ rid, op: 'set', id: 'S', fields: { hours: '7' }, rowFields: ['hours'] }, { as: 'admin' });
  const again = await op({ rid, op: 'set', id: 'S', fields: { hours: '7' }, rowFields: ['hours'] }, { as: 'admin' });
  const other = await op({ rid, op: 'set', id: 'S', fields: { hours: '7' } }, { as: 'admin' });
  ok('the same rid: the same rowFields replayed, other rowFields 409 (the request\'s print)', one.statusCode === 200 && again.statusCode === 200
    && again.body.replayed === true && other.statusCode === 409, [one.body, again.body, other.statusCode, other.body]);
}

// ── T31 ──────────────────────────────────────────────────────────────────
async function t31() {
  console.log('\nT31 an old tab\'s job move leaves exactly one cost row, on the new job');
  const rowsOn = async job => (await q('SELECT row_id FROM daily_tracking WHERE company_code = $1 AND division = $2 AND project_id = $3 ORDER BY row_id',
    [CO, 'turf', job])).map(r => String(r.row_id));
  for (const order of ['fifo', 'lifo']) {
    for (const lose of [false, true]) {
      await cleanInv();
      await seedInvRow('r-j');
      await put([entry('J', { inv_row_id: 'r-j' })], { as: 'admin' });
      const tab = await oldTab('t_l3', { rev: '10', projects: { 'job-100': { dailyRows: [await frontRow('r-j')] }, 'job-200': { dailyRows: [] } } });
      tab.jobChange('J', 'job-200');
      if (lose) {
        for (let i = tab.queue.length - 1; i >= 0; i--) {
          if (tab.queue[i].init.method !== 'DELETE') continue;
          const [lost] = tab.queue.splice(i, 1);
          lost.resolve({ ok: false, status: 0, json: async () => null });
        }
      }
      await tab.flush(order);
      const j = await entryOf('J');
      const onNew = await rowsOn('job-200');
      const t = await H.tombOf('daily_row', 'turf', 'r-j');
      const label = `level 3, build 10, ${lose ? 'its DELETE lost' : 'its DELETE landing'} (${order})`;
      ok(`${label}: exactly one cost row, on the new job, the entry's own`, j && j.project_id === 'job-200' && (await rowsOn('job-100')).length === 0
        && onNew.length === 1 && onNew[0] === String(j.inv_row_id), { j, from: await rowsOn('job-100'), to: onNew, sent: tab.sent.map(x => [x.method, x.status]) });
      ok('  the old row\'s tombstone keeps it whole as the copy', t && t.snapshot && t.snapshot.project_id === 'job-100' && t.snapshot.material === 'Black Rubber Infill', t);
      if (lose) {
        ok('  taken by the save as a job change (via inventory-job-change, its entry named), named in its rowsDeleted', t && t.via === 'inventory-job-change'
          && t.snapshot._of === 'J' && same(tab.lastPut().body && tab.lastPut().body.rowsDeleted, ['r-j']), [t && t.via, tab.lastPut().body]);
      }
    }
  }
  // A tab signed in below level 3 (its login demoted since it was opened):
  // its save of the inventory is kept as stored, and its DELETE is refused,
  // so the entry and its row stay together on the job.
  await cleanInv();
  await seedInvRow('r-d');
  await put([entry('D', { inv_row_id: 'r-d' })], { as: 'admin' });
  const held = await get({ as: 'admin' });
  const tab = invKit({ as: 't_l1', rev: '10', entries: JSON.parse(JSON.stringify(held.body.value || [])),
    projects: { 'job-100': { dailyRows: [await frontRow('r-d')] }, 'job-200': { dailyRows: [] } } });
  tab.jobChange('D', 'job-200');
  await tab.flush();
  const d = await entryOf('D');
  const del = tab.sent.find(x => x.method === 'DELETE');
  ok('below level 3: its DELETE refused (403); the entry stays on its job, linked to its row, which stays with no tombstone',
    del && del.status === 403 && d && d.project_id === 'job-100' && String(d.inv_row_id) === 'r-d' && Boolean(await rowOf('r-d'))
      && (await rowOf('r-d')).project_id === 'job-100' && !(await H.tombOf('daily_row', 'turf', 'r-d')), { d, sent: tab.sent.map(x => [x.method, x.status, x.body]) });
  const posted = tab.sent.find(x => x.method === 'POST');
  const onNew = await rowsOn('job-200');
  ok('  known limit (the owner\'s call): its POST of the new row lands, alone on job-200 and linked by no entry', posted && posted.status === 200
    && onNew.length === 1 && !(await entriesOf()).some(e => e && String(e.inv_row_id) === onNew[0]), { onNew, entries: await entriesOf() });

  // The old row's own POST still on its way when the move's save lands, its
  // DELETE lost: the save marks the row removed, so the POST is skipped.
  await cleanInv();
  await put([entry('U', { inv_row_id: 'r-u' })], { as: 'admin' });
  const unstored = { id: 'r-u', _projectId: 'job-100', timesheet_entry_id: null, date: '2026-12-01', field_type: '', employee: 'Driver A',
    cost_code: '', sub_code: '', job_class: 'Driver', rate: '30', labor_hours: '4', equipment: 'Loader 3', equip_unit_cost: '80', equip_hours: '2',
    material: 'Black Rubber Infill', supplier: 'Supplier A', po_num: '', units_purchased: '5', unit_cost: '100', material_cost: '', quantity: '10' };
  const tabU = await oldTab('t_l3', { rev: '10', projects: { 'job-100': { dailyRows: [Object.assign({}, unstored)] }, 'job-200': { dailyRows: [] } } });
  tabU.jobChange('U', 'job-200');
  for (let i = tabU.queue.length - 1; i >= 0; i--) {
    if (tabU.queue[i].init.method !== 'DELETE') continue;
    const [lost] = tabU.queue.splice(i, 1);
    lost.resolve({ ok: false, status: 0, json: async () => null });
  }
  await tabU.flush();
  const late = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-100', row: Object.assign({}, unstored) }, { as: 't_l3', rev: '10' });
  const u = await entryOf('U');
  const uNew = await rowsOn('job-200');
  const ut = await H.tombOf('daily_row', 'turf', 'r-u');
  ok('level 3, build 10, the old row\'s own POST landing after the move\'s save (its DELETE lost): skipped, one row, on the new job',
    late.statusCode === 200 && late.body.skipped === 1 && same(late.body.removedIds, ['r-u']) && (await rowsOn('job-100')).length === 0
    && u && u.project_id === 'job-200' && uNew.length === 1 && uNew[0] === String(u.inv_row_id)
    && ut && ut.via === 'inventory-job-change' && ut.snapshot._of === 'U' && ut.snapshot._unstored === true,
  { late: late.body, from: await rowsOn('job-100'), to: uNew, u, ut: ut && [ut.via, ut.snapshot] });

  // A pre-build-5 tab at level 3 moves an entry: its save cuts the link and
  // the server keeps it for that page (its own DELETE follows). The move
  // still takes the old row, and the kept link is let go.
  await cleanInv();
  await seedInvRow('r-k');
  await put([entry('K', { inv_row_id: 'r-k' })], { as: 'admin' });
  {
    const g = await get({ as: 't_l3', rev: '4' });
    const s = await put((g.body.value || []).map(e => (e.id === 'K' ? Object.assign({}, e, { project_id: 'job-200', inv_row_id: null }) : e)),
      { as: 't_l3', rev: '4' });
    const k = await entryOf('K');
    const kt = await H.tombOf('daily_row', 'turf', 'r-k');
    ok('level 3, build 4 (its link kept for it by the server): the move lands, the old row taken, the link let go', s.statusCode === 200
      && k && k.project_id === 'job-200' && !k.inv_row_id && !(await rowOf('r-k')) && kt && kt.via === 'inventory-job-change' && kt.snapshot._of === 'K',
    { s: s.body, k, kt: kt && [kt.via, kt.snapshot._of] });
  }

  // The row the save takes is a delivery on an order, and a ticket links it
  // too: as the op's job change, its order line goes with it and the ticket
  // lets go of it.
  {
    await cleanInv();
    const POKEY = `${CO}:fct_purchase_orders:turf`;
    const TRKEY = `${CO}:fct_trucking:turf`;
    await q('DELETE FROM app_data WHERE key = ANY($1)', [[POKEY, TRKEY]]);
    await H.poSync.upsertPO(H.SQL, { companyCode: CO, division: 'turf', username: 'test.admin', userId: H.USER_IDS.admin, via: 'po-save',
      po: { id: 'po-t31', po_number: 'PO-3101', project_id: 'job-100', cost_code: 'Infill', sub_code: 'Rubber', title: 'Black Rubber Infill',
        supplier: 'Supplier A', status: 'ordered', date_created: '2026-12-01', lines: [] } });
    const posted = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'job-100', row: { id: 'r-o', date: '2026-12-01',
      job_class: 'Driver', employee: 'Driver A', rate: '30', labor_hours: '4', material: 'Black Rubber Infill', supplier: 'Supplier A',
      po_num: 'PO-3101', units_purchased: '5', unit_cost: '100', material_cost: '500', quantity: '10' } }, { as: 'admin' });
    await put([entry('O', { inv_row_id: 'r-o' })], { as: 'admin' });
    await q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [TRKEY, JSON.stringify([{ id: 'T1', tr_number: 'TR-0001', project_id: 'job-100', date: '2026-12-01', tr_row_id: 'r-o' }])]);
    const lines = async () => (((await H.poSync.readPOBlob(H.SQL, POKEY)).list.find(p => p.id === 'po-t31') || {}).lines || [])
      .filter(l => String(l.po_row_id) === 'r-o');
    const before = (await lines()).length;
    const tabO = await oldTab('t_l3', { rev: '10', projects: { 'job-100': { dailyRows: [await frontRow('r-o')] }, 'job-200': { dailyRows: [] } } });
    tabO.jobChange('O', 'job-200');
    for (let i = tabO.queue.length - 1; i >= 0; i--) {
      if (tabO.queue[i].init.method !== 'DELETE') continue;
      const [lost] = tabO.queue.splice(i, 1);
      lost.resolve({ ok: false, status: 0, json: async () => null });
    }
    await tabO.flush();
    const tr = ((await q('SELECT value FROM app_data WHERE key = $1', [TRKEY]))[0] || {}).value || [];
    const ot = await H.tombOf('daily_row', 'turf', 'r-o');
    ok('level 3, build 10, its DELETE lost, the old row a delivery on an order and linked by a ticket: taken, its order line gone, the ticket let go of it',
      posted.statusCode === 200 && before === 1 && !(await rowOf('r-o')) && ot && ot.via === 'inventory-job-change'
      && (await lines()).length === 0 && tr[0] && !tr[0].tr_row_id && (await rowsOn('job-200')).length === 1,
    { posted: posted.statusCode, before, after: await lines(), tr, sent: tabO.sent.map(x => [x.method, x.status]) });
    await q('DELETE FROM app_data WHERE key = ANY($1)', [[POKEY, TRKEY]]);
  }
}

(async () => {
  try {
    await H.setUp();
    for (const t of [t1, t2, t3, t4, t5, t6, t7, t8, t9, t10, t11, t12, t13, t14, t15, t16, t17, t18, t19, t20, t21, t22, t23, t24, t25, t26, t27, t28, t29, t30, t31]) {
      try { await t(); } catch (err) { ok(`${t.name} ran to its end`, false, err && err.stack); }
    }
  } catch (err) {
    ok('the suite ran', false, err && err.stack);
  }
  await H.finish('inventory entry ops');
})();
