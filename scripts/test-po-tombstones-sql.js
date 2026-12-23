#!/usr/bin/env node
'use strict';
/**
 * Deleted stays deleted, moved stays moved — purchase orders, their deliveries
 * and their job cost rows, against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-po-tombstones-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * "Deleted stays deleted: tombstones" in api/lib/po-sync.js: a delete, or a
 * move to another division, writes a record_tombstones row in the same
 * statement as the removal, and every write that could bring the record back
 * reads it inside its own compare-and-set. Driven through the real handlers
 * (api/purchase-orders.js, api/daily-rows.js) with the neon driver swapped for
 * this pool, so what is checked is what lands in app_data, the mirror tables,
 * daily_tracking and the tombstone tables:
 *
 *  - a move that half landed, its leftover deleted: the live copy stays, the
 *    move finishes, and a tab in the old division is told where it went;
 *  - a DELETE landing at a POST's compare-and-set: no order, mirror row or
 *    cost row survives;
 *  - a stale Purchase Orders tab saving a deleted order: 200 deleted:true,
 *    nothing written, what it sent kept in the reject log;
 *  - a stale tab saving a moved order in the old division: 200 moved:true, no
 *    second charge on the job — and the same for a move from before markers;
 *  - a stale job-page PUT (current and pre-protocol) carrying a deleted or
 *    moved order: dropped, and reported as merged;
 *  - a pre-protocol PUT (no version, no editedLineFields) no longer wipes an
 *    order it never saw, and is logged;
 *  - /api/daily-rows: a PUT of a tombstoned cost row is 409 removed, a POST
 *    skips it, and a row deleted there is tombstoned, a PO named or not;
 *  - the next PO number skips retired numbers (server and page);
 *  - a change confirmed from a card (req.mathis) that the order no longer
 *    matches: refused, and the rows it wrote are undone; derived row ids
 *    (rowSeed) and the release of an interrupted create's rows;
 *  - a delivery deleted on a job page stays deleted against a purchasing save;
 *  - DELETE of an order not in the list stays found:false;
 *  - restore (req.mathis.restore) and its tier; the knobs are in-process only.
 */

const path   = require('path');
const fs     = require('fs');
const vm     = require('vm');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'po-tombstones-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
const pool = new Pool({ connectionString: URL_, max: 6 });
// Runs before each statement when set: lands a second write at an exact point
// inside the first.
let sqlHook = null;
const makeSql = c => async (strings, ...values) => {
  // The driver's function form, sql(text, params): the daily-rows batch insert.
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
const jwt     = require('jsonwebtoken');
const poSync  = require(path.join(ROOT, 'api/lib/po-sync.js'));
const handler = require(path.join(ROOT, 'api/purchase-orders.js'));
const dailyRows = require(path.join(ROOT, 'api/daily-rows.js'));
const { requireFn } = require(path.join(ROOT, 'scripts/lib/fn-source.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 700) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const money = v => Math.round(Number(v) * 100) / 100;
const clone = o => JSON.parse(JSON.stringify(o));

const CO = 'POTOMB';
const TOKENS = {};

async function tableExists(name) {
  return (await q('SELECT to_regclass($1) AS t', ['public.' + name]))[0].t !== null;
}
async function wipe() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]);
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  if (await tableExists('record_tombstones')) await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  if (await tableExists('record_tombstone_rejects')) await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]);
}
async function cleanUp() {
  await wipe();
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Tombstones Co', '{turf,paving,kiewit,purchase_orders}')", [CO]);
  const admin = { turf: 'admin', paving: 'admin', kiewit: 'admin', purchase_orders: 'admin' };
  const people = [
    ['alex.r', 'Alex R.', admin],
    ['sam.t',  'Sam T.',  admin],
    // Raises and changes orders, but may not delete one — nor restore one.
    ['jordan.m', 'Jordan M.', { turf: 'level2', paving: 'level2', purchase_orders: 'level2' }],
  ];
  for (const [username, name, roles] of people) {
    const id = (await q("INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, 'x', 'admin', $3) RETURNING id",
      [username, CO, JSON.stringify(roles)]))[0].id;
    TOKENS[username] = jwt.sign({ userId: id, username, name, companyCode: CO, role: 'admin', divisionRoles: roles }, process.env.JWT_SECRET);
  }
}

function fakeRes() {
  return { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
}
async function call(h, method, url, body, opts = {}) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[opts.as || 'alex.r'], 'x-fct-page-rev': '99',
               'user-agent': 'tombstone-test-browser', ...(opts.headers || {}) } };
  if (opts.mathis) req.mathis = opts.mathis;
  await h(req, res);
  return res;
}
const api = (method, url, body, opts) => call(handler, method, url, body, opts);
const post = (body, division = 'turf', from = null, opts) =>
  api('POST', `/api/purchase-orders?division=${division}${from ? '&from=' + from : ''}`, body, opts);
const del = (id, division = 'turf', opts) => api('DELETE', `/api/purchase-orders?division=${division}&id=${id}`, null, opts);
const put = (body, division = 'turf', opts) => api('PUT', `/api/purchase-orders?division=${division}`, body, opts);
const rows = (method, url, body, opts) => call(dailyRows, method, url, body, opts);

const KEY = (division = 'turf') => poSync.blobKeyFor(CO, division);
async function blob(division = 'turf') {
  const r = await q('SELECT value FROM app_data WHERE key = $1', [KEY(division)]);
  return r.length && Array.isArray(r[0].value) ? r[0].value : [];
}
const inBlob = async (id, division = 'turf') => (await blob(division)).find(p => p && p.id === id) || null;
async function versionOf(division = 'turf') {
  const r = await q('SELECT updated_at FROM app_data WHERE key = $1', [KEY(division)]);
  return r.length ? new Date(r[0].updated_at).toISOString() : null;
}
const rowsFor = num => q('SELECT * FROM daily_tracking WHERE company_code = $1 AND po_num = $2 ORDER BY row_id', [CO, num]);
const rowById = async id => (await q('SELECT * FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, String(id)]))[0] || null;
const mirrorOf = async id => (await q('SELECT * FROM purchase_orders WHERE company_code = $1 AND id = $2', [CO, id]))[0] || null;
const deliveriesOf = id => q('SELECT * FROM po_deliveries WHERE company_code = $1 AND po_id = $2', [CO, id]);
async function tombOf(kind, scope, id) {
  if (!(await tableExists('record_tombstones'))) return null;
  return (await q('SELECT * FROM record_tombstones WHERE company_code = $1 AND kind = $2 AND scope = $3 AND record_id = $4',
    [CO, kind, scope, id]))[0] || null;
}
async function rejectsOf(id) {
  if (!(await tableExists('record_tombstone_rejects'))) return [];
  return q('SELECT * FROM record_tombstone_rejects WHERE company_code = $1 AND record_id = $2 ORDER BY id', [CO, id]);
}

// Northfield Park – Field 2 (turf job nf2); Riverside – Field 1 (paving job rv1).
const ORDER = (id, num, over = {}) => ({
  id, po_number: num, title: 'Infill sand', supplier: 'Acme Aggregates', status: 'pending', notes: '',
  date_created: '2026-12-01', project_id: 'nf2', cost_code: 'MAT', sub_code: 'Sand',
  lines: [{ id: id + '-l1', invoice_num: 'INV-100', date: '2026-12-02', qty: '10', unit_cost: '50', tax_pct: '', tax: '0', employee: '' }],
  ...over,
});
const lineOf = (po, id) => ((po && po.lines) || []).find(l => l && l.id === id) || null;

// What a card stores and what its rows are called — from po-sync, or (on a
// build without them, where this suite is run to see it fail) a stand-in, so
// each scenario fails on what the handler did rather than on a missing export.
const fingerprint = typeof poSync.orderFingerprint === 'function' ? poSync.orderFingerprint : () => 'no-fingerprint';
const derivedRowId = typeof poSync.derivedRowId === 'function' ? poSync.derivedRowId : (s, o, l) => `no-derived-${s}-${o}-${l}`;

// One scenario: a throw is a failure of that scenario, and the next one runs.
async function section(title, fn) {
  console.log(title);
  const p0 = passed, f0 = failed;
  try { await fn(); }
  catch (err) { failed++; console.log('  ✗ threw: ' + (err && err.message)); }
  finally { sqlHook = null; }
  console.log(`  (${passed - p0} passed, ${failed - f0} failed)`);
}

(async () => {
  await setUp();
  const schemaHasTombs = await tableExists('record_tombstones');
  console.log(`(record_tombstones ${schemaHasTombs ? 'present' : 'NOT present'} in ${dbName})`);

  // ── 1. A move that half landed; its leftover deleted ─────────────────────
  await section('\n[a half-landed move, then the leftover deleted: the live copy stays]', async () => {
    await wipe();
    const a = await post({ purchaseOrder: ORDER('m1', 'PO-0010') });
    ok('the order is raised in Turf', a.statusCode === 200 && a.body.ok, a.body);
    // The move to Paving: the order lands there, and its drop from Turf loses
    // every compare-and-set (somebody keeps writing Turf's list) — half landed.
    sqlHook = async (text, values) => {
      if (/UPDATE app_data/.test(text) && values.includes(KEY('turf'))) {
        await q('UPDATE app_data SET updated_at = clock_timestamp() WHERE key = $1', [KEY('turf')]);
      }
    };
    const moved = { ...clone(a.body.purchaseOrder), project_id: 'rv1' };
    const mv = await post({ purchaseOrder: moved, editedFields: ['project_id'] }, 'paving', 'turf');
    sqlHook = null;
    ok('the move half landed (staleCopy)', mv.statusCode === 200 && mv.body.staleCopy === true, mv.body);
    ok('  the order is in both lists', Boolean(await inBlob('m1', 'turf')) && Boolean(await inBlob('m1', 'paving')));
    const liveRows = await rowsFor('PO-0010');
    ok('  its delivery is charged once, in Paving', liveRows.length === 1 && liveRows[0].division === 'paving', liveRows);

    const d = await del('m1', 'turf');
    ok('the leftover in Turf is deleted', d.statusCode === 200 && d.body.found === true, d.body);
    ok('  the live copy in Paving stays', Boolean(await inBlob('m1', 'paving')));
    ok('  with its cost row', (await rowsFor('PO-0010')).length === 1);
    ok('  and its mirror row, in Paving', ((await mirrorOf('m1')) || {}).division === 'paving');
    const t = await tombOf('po', 'turf', 'm1');
    ok('  the tombstone is Turf\'s alone', Boolean(t) && t.reason === 'deleted' && !(await tombOf('po', 'paving', 'm1')), t);

    // The page sends the move again (it kept its note): it finishes.
    const again = await post({ purchaseOrder: clone(mv.body.purchaseOrder) }, 'paving', 'turf');
    ok('the move sent again finishes, not answered deleted',
      again.statusCode === 200 && Boolean(again.body.purchaseOrder) && !again.body.deleted && !again.body.moved, again.body);
    ok('  stored in Paving only', Boolean(await inBlob('m1', 'paving')) && !(await inBlob('m1', 'turf')));

    // A Turf tab still showing the order saves it there.
    const stale = await post({ purchaseOrder: clone(a.body.purchaseOrder), editedFields: ['notes'] }, 'turf');
    ok('a Turf tab still showing it is told it moved to Paving',
      stale.statusCode === 200 && stale.body.moved === true && stale.body.division === 'paving', stale.body);
    ok('  nothing is stored in Turf', !(await inBlob('m1', 'turf')));
    const after = await rowsFor('PO-0010');
    ok('  and the job is still charged once', after.length === 1 && after[0].division === 'paving', after);
  });

  // ── 2. A DELETE landing at a POST's compare-and-set ──────────────────────
  await section('\n[DELETE and POST interleaved at the compare-and-set: nothing survives]', async () => {
    await wipe();
    const a = await post({ purchaseOrder: ORDER('d1', 'PO-0020') });
    const sent = clone(a.body.purchaseOrder);
    sent.lines.push({ id: 'd1-l2', invoice_num: 'INV-101', date: '2026-12-03', qty: '5', unit_cost: '50', tax_pct: '', tax: '0', employee: '' });
    let fired = false, inner = false, d = null;
    sqlHook = async (text, values) => {
      if (fired || inner) return;
      if (/UPDATE app_data/.test(text) && values.includes(KEY('turf'))) {
        fired = true; inner = true;
        d = await del('d1', 'turf', { as: 'sam.t' });
        inner = false;
      }
    };
    const r = await post({ purchaseOrder: sent, editedLineFields: { 'd1-l2': ['qty', 'unit_cost', 'date', 'invoice_num'] } });
    sqlHook = null;
    ok('the delete landed first', Boolean(d) && d.body.found === true, d && d.body);
    ok('the save is answered deleted', r.statusCode === 200 && r.body.deleted === true && !r.body.purchaseOrder, r.body);
    ok('  no order in the list', !(await inBlob('d1')));
    ok('  no mirror row', !(await mirrorOf('d1')));
    ok('  no delivery rows', (await deliveriesOf('d1')).length === 0);
    ok('  no cost row', (await rowsFor('PO-0020')).length === 0, await rowsFor('PO-0020'));
  });

  // ── 3. A stale Purchase Orders tab saving a deleted order ────────────────
  await section('\n[a stale PO-tab save after a delete: 200 deleted, nothing written, kept in the reject log]', async () => {
    await wipe();
    const a = await post({ purchaseOrder: ORDER('s1', 'PO-0030') });
    const d = await del('s1', 'turf', { as: 'sam.t' });
    ok('deleted by Sam T.', d.body.found === true);
    const stale = { ...clone(a.body.purchaseOrder), title: 'Infill sand – 20 t' };
    const r = await post({ purchaseOrder: stale, editedFields: ['title'] });
    ok('answered 200 deleted, by whom', r.statusCode === 200 && r.body.ok === true && r.body.deleted === true
      && r.body.deletedBy === 'sam.t' && r.body.poNumber === 'PO-0030' && !r.body.purchaseOrder, r.body);
    ok('  nothing in the list', !(await inBlob('s1')));
    ok('  no mirror row', !(await mirrorOf('s1')));
    ok('  no cost row', (await rowsFor('PO-0030')).length === 0);
    const rej = await rejectsOf('s1');
    ok('what it sent is in the reject log', rej.length === 1 && rej[0].answer === 'deleted' && rej[0].username === 'alex.r'
      && rej[0].payload && rej[0].payload.title === 'Infill sand – 20 t' && rej[0].kind === 'po' && rej[0].scope === 'turf', rej);
    await post({ purchaseOrder: stale, editedFields: ['title'] });
    ok('  once — the same payload again is not logged twice', (await rejectsOf('s1')).length === 1);
  });

  // ── 4. A stale tab saving a moved order in the old division ──────────────
  await section('\n[a stale tab after a division move: 200 moved, no second charge]', async () => {
    await wipe();
    const a = await post({ purchaseOrder: ORDER('v1', 'PO-0040') });
    const mv = await post({ purchaseOrder: { ...clone(a.body.purchaseOrder), project_id: 'rv1' }, editedFields: ['project_id'] }, 'paving', 'turf');
    ok('moved to Paving', mv.statusCode === 200 && !mv.body.staleCopy && !(await inBlob('v1', 'turf')), mv.body);
    const t = await tombOf('po', 'turf', 'v1');
    ok('  Turf\'s marker says where it went', Boolean(t) && t.reason === 'moved' && t.moved_to === 'paving', t);
    const r = await post({ purchaseOrder: clone(a.body.purchaseOrder), editedFields: ['notes'] }, 'turf');
    ok('the Turf tab is told it moved', r.statusCode === 200 && r.body.moved === true && r.body.division === 'paving', r.body);
    ok('  nothing is stored in Turf', !(await inBlob('v1', 'turf')));
    const charged = await rowsFor('PO-0040');
    ok('  the delivery is charged once, in Paving', charged.length === 1 && charged[0].division === 'paving'
      && money(charged[0].material_cost) === 500, charged);
    ok('  the mirror row stays in Paving', ((await mirrorOf('v1')) || {}).division === 'paving');
    // An order moved before there were markers: its mirror row says where.
    if (schemaHasTombs) await q("DELETE FROM record_tombstones WHERE company_code = $1 AND record_id = 'v1'", [CO]);
    const r2 = await post({ purchaseOrder: clone(a.body.purchaseOrder), editedFields: ['notes'] }, 'turf');
    ok('a move from before the markers is answered the same, from the mirror row',
      r2.statusCode === 200 && r2.body.moved === true && r2.body.division === 'paving', r2.body);
    ok('  still charged once', (await rowsFor('PO-0040')).length === 1);
  });

  // ── 5. A stale job-page PUT carrying a deleted or moved order ────────────
  await section('\n[a stale job-page PUT after a delete and a move: dropped, reported merged]', async () => {
    await wipe();
    const j1 = (await post({ purchaseOrder: ORDER('j1', 'PO-0050') })).body.purchaseOrder;
    const j2 = (await post({ purchaseOrder: ORDER('j2', 'PO-0051') })).body.purchaseOrder;
    const j3 = (await post({ purchaseOrder: ORDER('j3', 'PO-0052') })).body.purchaseOrder;
    const base = await versionOf('turf');
    const tab = clone(await blob('turf'));
    ok('the job page holds all three', tab.length === 3 && [j1, j2, j3].every(Boolean));
    await del('j1', 'turf', { as: 'sam.t' });
    await post({ purchaseOrder: { ...clone(j3), project_id: 'rv1' }, editedFields: ['project_id'] }, 'paving', 'turf');
    // The tab saves its list: a new title on j2, a note on j1.
    tab.find(p => p.id === 'j2').title = 'Infill sand (bulk)';
    tab.find(p => p.id === 'j1').notes = 'Deliver to gate B';
    const r = await put({ purchaseOrders: tab, baseUpdatedAt: base,
      editedFields: { j2: ['title'], j1: ['notes'] }, editedLineFields: {}, deletedLineIds: {}, deletedOrderIds: [] });
    ok('the save lands', r.statusCode === 200 && r.body.ok, r.body);
    const ids = (await blob('turf')).map(p => p.id).sort();
    ok('  the deleted and the moved order are not stored again', JSON.stringify(ids) === '["j2"]', ids);
    ok('  the tab\'s own edit is', ((await inBlob('j2')) || {}).title === 'Infill sand (bulk)');
    ok('  reported as merged, so the tab reads the list again', r.body.merged >= 2, r.body);
    const dropped = (r.body.dropped && r.body.dropped.orders) || [];
    ok('  and said: j1 deleted, j3 moved to Paving',
      dropped.some(o => o.id === 'j1' && o.deleted) && dropped.some(o => o.id === 'j3' && o.moved && o.division === 'paving'), r.body.dropped);
    ok('  j1 has no cost row', (await rowsFor('PO-0050')).length === 0);
    const j3rows = await rowsFor('PO-0052');
    ok('  j3 is charged once, in Paving', j3rows.length === 1 && j3rows[0].division === 'paving', j3rows);
    ok('  j3\'s mirror row stays in Paving', ((await mirrorOf('j3')) || {}).division === 'paving');
    const rej1 = await rejectsOf('j1');
    ok('  what it sent for j1 is in the reject log', rej1.some(x => x.via === 'job-page-put' && x.payload && x.payload.notes === 'Deliver to gate B'), rej1);
    // A tab from before the protocol: no version, no marks.
    const old = await put({ purchaseOrders: tab });
    const ids2 = (await blob('turf')).map(p => p.id).sort();
    ok('a pre-protocol tab\'s copy does not bring them back either', old.statusCode === 200 && JSON.stringify(ids2) === '["j2"]', { ids2, body: old.body });
    ok('  and is told the list moved on', old.body.merged >= 2, old.body);
  });

  // ── 6. A pre-protocol PUT no longer wipes an order it never saw ──────────
  await section('\n[a pre-protocol PUT (no version, no editedLineFields) keeps an order it never saw]', async () => {
    await wipe();
    await post({ purchaseOrder: ORDER('o1', 'PO-0060') });
    const tab = clone(await blob('turf'));
    await post({ purchaseOrder: ORDER('o2', 'PO-0061') });   // purchasing, after the tab read
    const warns = [];
    const orig = console.warn;
    console.warn = (...a) => { warns.push(a.join(' ')); };
    let r;
    try { r = await put({ purchaseOrders: tab }); } finally { console.warn = orig; }
    ok('the save lands', r.statusCode === 200 && r.body.ok, r.body);
    const ids = (await blob('turf')).map(p => p.id).sort();
    ok('  the order it never saw is kept', JSON.stringify(ids) === '["o1","o2"]', ids);
    ok('  with its cost row', (await rowsFor('PO-0061')).length === 1);
    ok('  its mirror row', Boolean(await mirrorOf('o2')));
    ok('  and its delivery row', (await deliveriesOf('o2')).length === 1);
    const line = warns.find(w => w.includes('[po-put] pre-protocol save'));
    ok('  the save is logged with the account and the browser',
      Boolean(line) && line.includes('alex.r') && line.includes('POTOMB') && line.includes('tombstone-test-browser'), warns);
    // The same tab, up to date, deleting one: it goes, and stays gone.
    const base = await versionOf('turf');
    const keep = clone(await blob('turf')).filter(p => p.id !== 'o1');
    const r2 = await put({ purchaseOrders: keep, baseUpdatedAt: base });
    ok('an up-to-date pre-protocol tab still deletes', r2.statusCode === 200 && !(await inBlob('o1')), r2.body);
    const t = await tombOf('po', 'turf', 'o1');
    ok('  and its delete is tombstoned', Boolean(t) && t.via === 'job-page-put' && t.deleted_by === 'alex.r', t);
    const r3 = await post({ purchaseOrder: ORDER('o1', 'PO-0060') });
    ok('  so a purchasing tab cannot store it again', r3.statusCode === 200 && r3.body.deleted === true && !(await inBlob('o1')), r3.body);
  });

  // ── 7. /api/daily-rows ────────────────────────────────────────────────────
  await section('\n[daily-rows: a tombstoned cost row is 409 removed on PUT, skipped on POST]', async () => {
    await wipe();
    const a = await post({ purchaseOrder: ORDER('r1', 'PO-0070') });
    const rowId = String(lineOf(a.body.purchaseOrder, 'r1-l1').po_row_id);
    ok('the delivery has its cost row', Boolean(await rowById(rowId)));
    await del('r1');
    ok('  deleted with the order', !(await rowById(rowId)));
    const t = await tombOf('daily_row', 'turf', rowId);
    ok('  and tombstoned', Boolean(t) && t.po_number === 'PO-0070', t);
    const row = { id: rowId, date: '2026-12-02', field_type: 'Material', material: 'Infill sand', supplier: 'Acme Aggregates',
                  po_num: 'PO-0070', units_purchased: 10, unit_cost: 50, material_cost: 500, cost_code: 'MAT', sub_code: 'Sand' };
    const p = await rows('PUT', `/api/daily-rows?division=turf&id=${rowId}`, { projectId: 'nf2', row });
    ok('a queued PUT of it is 409 removed', p.statusCode === 409 && p.body && p.body.removed === true
      && /PO-0070/.test(p.body.error || ''), p.body);
    ok('  marked as removed with its order (removedWith po), not a payroll un-approve', p.body && p.body.removedWith === 'po', p.body);
    ok('  and it is not back', !(await rowById(rowId)));
    const labor = { id: 'lab-1', date: '2026-12-02', field_type: 'Labor', employee: 'Sam T.', labor_hours: 8, rate: 40, cost_code: 'LAB', sub_code: 'Crew' };
    const b = await rows('POST', '/api/daily-rows?division=turf', { projectId: 'nf2', rows: [row, labor] });
    ok('a POST skips it and lands the rest', b.statusCode === 200 && b.body.inserted === 1 && b.body.skipped === 1, b.body);
    ok('  the removed row is not back', !(await rowById(rowId)));
    ok('  the other row is there', Boolean(await rowById('lab-1')));
    // A row deleted on the job page while it named a PO is tombstoned too.
    const f = { id: 'fld-1', date: '2026-12-04', field_type: 'Material', material: 'Infill sand', po_num: 'PO-0071',
                units_purchased: 4, unit_cost: 50, material_cost: 200, cost_code: 'MAT', sub_code: 'Sand' };
    const w = await rows('PUT', '/api/daily-rows?division=turf&id=fld-1', { projectId: 'nf2', row: f });
    ok('a field row naming a PO is written', w.statusCode === 200 && Boolean(await rowById('fld-1')), w.body);
    const x = await rows('DELETE', '/api/daily-rows?division=turf&id=fld-1');
    ok('  deleted', x.statusCode === 200 && !(await rowById('fld-1')), x.body);
    const ft = await tombOf('daily_row', 'turf', 'fld-1');
    ok('  and tombstoned, by whom', Boolean(ft) && ft.via === 'daily-delete' && ft.deleted_by === 'alex.r', ft);
    const again = await rows('PUT', '/api/daily-rows?division=turf&id=fld-1', { projectId: 'nf2', row: f });
    ok('  a queued write of it is 409 removed', again.statusCode === 409 && again.body.removed === true, again.body);
    // So is a row that named no PO: every deleted row stays deleted.
    await rows('PUT', '/api/daily-rows?division=turf&id=lab-2', { projectId: 'nf2', row: { ...labor, id: 'lab-2' } });
    await rows('DELETE', '/api/daily-rows?division=turf&id=lab-2');
    const lt = await tombOf('daily_row', 'turf', 'lab-2');
    ok('a row naming no PO is tombstoned too, by whom', Boolean(lt) && lt.via === 'daily-delete' && lt.deleted_by === 'alex.r', lt);
  });

  // ── 8. Retired numbers ─────────────────────────────────────────────────────
  await section('\n[the next PO number skips retired numbers]', async () => {
    await wipe();
    await post({ purchaseOrder: ORDER('n0', 'PO-0041') });
    await post({ purchaseOrder: ORDER('n1', 'PO-0043') });
    await del('n1');
    await rows('PUT', '/api/daily-rows?division=turf&id=fld-9', { projectId: 'nf2', row: { id: 'fld-9', date: '2026-12-04',
      field_type: 'Material', material: 'Infill sand', po_num: 'PO-0045', units_purchased: 1, unit_cost: 10, material_cost: 10 } });
    const g = await api('GET', '/api/purchase-orders?division=turf&retired=1');
    const retired = (g.body && g.body.retiredNumbers) || [];
    ok('GET answers the deleted order\'s number', retired.includes('PO-0043'), g.body && g.body.retiredNumbers);
    ok('  and the numbers the division\'s job rows carry', retired.includes('PO-0045'), retired);
    const plain = await api('GET', '/api/purchase-orders?division=turf');
    ok('  only when asked (the poll does not read the job rows every minute)', !('retiredNumbers' in (plain.body || {})), plain.body);
    // The page: numbering continues past the retired ones.
    const PAGE = fs.readFileSync(path.join(ROOT, 'purchase-orders.html'), 'utf8');
    const ctx = vm.createContext({});
    vm.runInContext(`
      let purchaseOrders = [{ id: 'n0', po_number: 'PO-0041', _division: 'turf' }];
      const loadedLists = new Set(['turf', 'paving']);
      const _retiredByDiv = Object.create(null);
      _retiredByDiv.turf = ['PO-0043'];
    `, ctx);
    vm.runInContext(requireFn(PAGE, 'nextPONumber', 'purchase-orders.html'), ctx);
    // Retired numbers are skipped, never handed out — and only skipped: the
    // next number is the lowest above the list's highest that nobody had.
    vm.runInContext("_retiredByDiv.turf = ['PO-0042', 'PO-0043']", ctx);
    ok('the page skips retired numbers', vm.runInContext("nextPONumber('turf')", ctx) === 'PO-0044',
      vm.runInContext("nextPONumber('turf')", ctx));
    vm.runInContext("_retiredByDiv.turf = ['PO-0043']", ctx);
    ok('  and takes a free number below one', vm.runInContext("nextPONumber('turf')", ctx) === 'PO-0042',
      vm.runInContext("nextPONumber('turf')", ctx));
    ok('  and a division with none numbers off its list', vm.runInContext("nextPONumber('paving')", ctx) === 'PO-0001');
    // One mistyped number on a job row is retired like any other, and skipped:
    // it does not move all later numbering past it.
    await rows('PUT', '/api/daily-rows?division=turf&id=fld-typo', { projectId: 'nf2', row: { id: 'fld-typo', date: '2026-12-04',
      field_type: 'Material', material: 'Infill sand', po_num: 'PO-00430', units_purchased: 1, unit_cost: 10, material_cost: 10 } });
    const gt = await api('GET', '/api/purchase-orders?division=turf&retired=1');
    const rt = (gt.body && gt.body.retiredNumbers) || [];
    ok('a mistyped number on a job row (PO-00430) is answered as retired', rt.includes('PO-00430'), rt);
    vm.runInContext(`_retiredByDiv.turf = ${JSON.stringify(rt)}`, ctx);
    ok('  and the page numbers on from its list (PO-0042), not past it (PO-0431)', vm.runInContext("nextPONumber('turf')", ctx) === 'PO-0042',
      vm.runInContext("nextPONumber('turf')", ctx));
    // Only the numbers a next number can reach are answered: those above the
    // list's highest, lowest first. The list's own (PO-0041) and one below it
    // are not.
    ok('  only numbers above the list\'s highest are answered, lowest first', JSON.stringify(rt) === JSON.stringify(['PO-0043', 'PO-0045', 'PO-00430']), rt);
    // A division whose job rows carry a run of numbers longer than one read
    // (10,000 from before its list, PO-3001..PO-13000, above a list ending at
    // PO-3000): the answer says the run is taken through PO-13000, and the
    // numbers past it, so the next number is the first free one after it.
    await q(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [KEY('paving'), JSON.stringify([ORDER('pv-top', 'PO-3000', { project_id: '', cost_code: '', sub_code: '', lines: [] })])]);
    await q(`INSERT INTO daily_tracking (row_id, company_code, division, project_id, date, field_type, po_num, units_purchased, unit_cost, material_cost)
             SELECT 'many-' || g, $1, 'paving', 'rv1', '2026-12-01', 'Material', 'PO-' || g::text, 1, 1, 1
             FROM generate_series(1001, 13002) g WHERE g NOT IN (3000, 13001)`, [CO]);
    const gm = await api('GET', '/api/purchase-orders?division=paving&retired=1');
    const rm = (gm.body && gm.body.retiredNumbers) || [];
    ok('a run of 10,000 numbers on job rows above the list: taken through PO-13000, and PO-13002 past it',
      gm.statusCode === 200 && gm.body.retiredThrough === 13000 && JSON.stringify(rm) === JSON.stringify(['PO-13002']),
      { through: gm.body && gm.body.retiredThrough, n: rm.length, first: rm.slice(0, 3) });
    vm.runInContext(`purchaseOrders.push({ id: 'pv-top', po_number: 'PO-3000', _division: 'paving' });
      _retiredByDiv.paving = ${JSON.stringify(rm)}; var _retiredThroughByDiv = { paving: ${JSON.stringify(gm.body.retiredThrough)} };`, ctx);
    ok('  the page numbers past the run, at the first free number (PO-13001)', vm.runInContext("nextPONumber('paving')", ctx) === 'PO-13001',
      vm.runInContext("nextPONumber('paving')", ctx));
    const gp = await api('GET', '/api/purchase-orders?division=paving&retired=1&above=2990');
    const rp = (gp.body && gp.body.retiredNumbers) || [];
    // PO-3000 is the list's own order, not retired: a walk from PO-2991 stops
    // there, so this answer needs no `through`, only the first read's numbers.
    ok('  a page a poll behind (its list ends at PO-2990) is answered from there: PO-2991..PO-2999, then the read\'s 5,000',
      gp.statusCode === 200 && !('retiredThrough' in gp.body) && rp.length === 5000
        && rp.slice(0, 10).join() === Array.from({ length: 9 }, (_, i) => 'PO-' + (2991 + i)).concat(['PO-3001']).join()
        && rp[rp.length - 1] === 'PO-7991',
      { through: gp.body.retiredThrough, n: rp.length, first: rp.slice(0, 10), last: rp[rp.length - 1] });
    await q("DELETE FROM daily_tracking WHERE company_code = $1 AND row_id LIKE 'many-%'", [CO]);
    await q('DELETE FROM app_data WHERE key = $1', [KEY('paving')]);
    // A card's create that asks for a number nobody has had.
    const m = await post({ purchaseOrder: ORDER('n2', 'PO-0043') }, 'turf', null, { mathis: { requireUniqueNumber: 'retired' } });
    ok('a card asking for a retired number is refused', m.statusCode === 409 && m.body.error === 'Changed'
      && m.body.reason === 'number-taken', m.body);
    ok('  nothing stored', !(await inBlob('n2')) && (await rowsFor('PO-0043')).length === 0);
  });

  // ── 9. A card's change the order no longer matches ───────────────────────
  await section('\n[a refused card change undoes the rows it wrote]', async () => {
    await wipe();
    const a = await post({ purchaseOrder: ORDER('a1', 'PO-0080') });
    // A field entry naming the order: recorded on it as a Daily Tracking line.
    await rows('PUT', '/api/daily-rows?division=turf&id=dt-1', { projectId: 'nf2', row: { id: 'dt-1', date: '2026-12-05',
      field_type: 'Material', material: 'Infill sand', supplier: 'Acme Aggregates', po_num: 'PO-0080',
      units_purchased: 4, unit_cost: 50, material_cost: 200, cost_code: 'MAT', sub_code: 'Sand' } });
    const card = clone(await inBlob('a1'));
    ok('the field entry is on the order', Boolean(lineOf(card, 'dr-dt-1')), card && card.lines);
    const projection = { lines: 'raised', dailyCount: true };
    const print = fingerprint(card, projection);
    const r1 = String(lineOf(card, 'a1-l1').po_row_id);
    const edit = clone(card);
    lineOf(edit, 'a1-l1').qty = '20';
    lineOf(edit, 'dr-dt-1').qty = '6';
    edit.lines.push({ id: 'a1-l2', invoice_num: 'INV-102', date: '2026-12-06', qty: '5', unit_cost: '50', tax_pct: '', tax: '0', employee: '' });
    const marks = { 'a1-l1': ['qty'], 'dr-dt-1': ['qty'], 'a1-l2': ['qty', 'unit_cost', 'date', 'invoice_num'] };
    // Somebody re-titles the order as the card's change reaches its write.
    let fired = false;
    sqlHook = async (text, values) => {
      if (fired || !/UPDATE app_data/.test(text) || !values.includes(KEY('turf'))) return;
      fired = true;
      await q(`UPDATE app_data SET value = (SELECT jsonb_agg(CASE WHEN e->>'id' = 'a1'
                 THEN jsonb_set(e, '{title}', '"Infill sand (re-titled)"') ELSE e END) FROM jsonb_array_elements(value) e),
               updated_at = clock_timestamp() WHERE key = $1`, [KEY('turf')]);
    };
    const seed = 'action-seed-1';
    const r = await post({ purchaseOrder: edit, editedLineFields: marks }, 'turf', null,
      { mathis: { expectOrder: { projection, print }, rowSeed: seed } });
    sqlHook = null;
    ok('refused: 409 Changed, stale', r.statusCode === 409 && r.body.error === 'Changed' && r.body.reason === 'stale', r.body);
    ok('  the row it raised is gone', !(await rowById(derivedRowId(seed, 'a1', 'a1-l2'))) && (await rowsFor('PO-0080')).length === 2,
      await rowsFor('PO-0080'));
    const back = await rowById(r1);
    ok('  the row it changed is as the order has it', back && money(back.units_purchased) === 10 && money(back.material_cost) === 500, back);
    const dt = await rowById('dt-1');
    ok('  the field entry\'s row is not written', dt && money(dt.units_purchased) === 4, dt);
    const now = await inBlob('a1');
    ok('  the order is as the other change left it', now && now.title === 'Infill sand (re-titled)'
      && !lineOf(now, 'a1-l2') && lineOf(now, 'a1-l1').qty === '10', now);
    ok('  no mirror delivery for it', !(await deliveriesOf('a1')).some(x => x.line_id === 'a1-l2'));
    // Refused at the top — the card already stale — nothing is written at all.
    const before = await rowsFor('PO-0080');
    const r2 = await post({ purchaseOrder: edit, editedLineFields: marks }, 'turf', null,
      { mathis: { expectOrder: { projection, print }, rowSeed: seed } });
    ok('a card already stale is refused before any row is written', r2.statusCode === 409 && r2.body.reason === 'stale'
      && JSON.stringify(await rowsFor('PO-0080')) === JSON.stringify(before), r2.body);
    // The same change from a fresh card lands.
    const fresh = fingerprint(await inBlob('a1'), projection);
    const r3 = await post({ purchaseOrder: { ...edit, title: 'Infill sand (re-titled)' }, editedLineFields: marks }, 'turf', null,
      { mathis: { expectOrder: { projection, print: fresh }, rowSeed: seed } });
    ok('from a fresh card it lands', r3.statusCode === 200 && Boolean(lineOf(r3.body.purchaseOrder, 'a1-l2')), r3.body);
    ok('  its new row under the derived id', Boolean(await rowById(derivedRowId(seed, 'a1', 'a1-l2'))));
  });

  // ── 10. Derived row ids, and the release of an interrupted create ────────
  await section('\n[a card create re-run writes the same rows; an abandoned one is released]', async () => {
    await wipe();
    await post({ purchaseOrder: ORDER('z0', 'PO-0099') });   // Turf's list exists
    const kill = () => { sqlHook = async (text, values) => {
      if (/(UPDATE|INSERT INTO) app_data/.test(text) && values.includes(KEY('turf'))) throw new Error('function timed out');
    }; };
    kill();
    const r1 = await post({ purchaseOrder: ORDER('c1', 'PO-0100') }, 'turf', null, { mathis: { rowSeed: 'act-1' } });
    sqlHook = null;
    const derived = derivedRowId('act-1', 'c1', 'c1-l1');
    ok('the first attempt dies after raising its row', r1.statusCode === 500 && Boolean(await rowById(derived)), r1.body);
    const r2 = await post({ purchaseOrder: ORDER('c1', 'PO-0100') }, 'turf', null, { mathis: { rowSeed: 'act-1' } });
    ok('the confirm run again lands', r2.statusCode === 200 && Boolean(await inBlob('c1')), r2.body);
    const charged = await rowsFor('PO-0100');
    ok('  on the same row — the job charged once', charged.length === 1 && charged[0].row_id === derived, charged);
    ok('  which the order names', lineOf(await inBlob('c1'), 'c1-l1').po_row_id === derived);
    // A create abandoned after its rows: released.
    kill();
    await post({ purchaseOrder: ORDER('c2', 'PO-0101') }, 'turf', null, { mathis: { rowSeed: 'act-2' } });
    sqlHook = null;
    const orphan = derivedRowId('act-2', 'c2', 'c2-l1');
    ok('an abandoned create leaves its row', Boolean(await rowById(orphan)));
    const rel = await post({}, 'turf', null, { mathis: { release: { orderId: 'c2', rowIds: [orphan] } } });
    ok('  released', rel.statusCode === 200 && rel.body.released === 1 && !(await rowById(orphan)), rel.body);
    ok('  and tombstoned', Boolean(await tombOf('daily_row', 'turf', orphan)));
    const keep = await post({}, 'turf', null, { mathis: { release: { orderId: 'c1', rowIds: [derived] } } });
    ok('a row a stored order names is never released', keep.statusCode === 200 && keep.body.released === 0 && Boolean(await rowById(derived)), keep.body);
    // The knobs cannot be sent over HTTP: a body or header naming them is ignored.
    const h = await post({ purchaseOrder: ORDER('h1', 'PO-0102'), mathis: { expectOrder: { print: 'nope' }, release: { orderId: 'c1', rowIds: [derived] } } },
      'turf', null, { headers: { mathis: JSON.stringify({ expectOrder: { print: 'nope' } }) } });
    ok('a request body or header cannot set them', h.statusCode === 200 && Boolean(h.body.purchaseOrder) && Boolean(await rowById(derived)), h.body);
  });

  // ── 11. A delivery deleted on a job page ─────────────────────────────────
  await section('\n[a delivery deleted on a job page stays deleted against a purchasing save]', async () => {
    await wipe();
    const two = ORDER('l1', 'PO-0110');
    two.lines.push({ id: 'l1-l2', invoice_num: 'INV-103', date: '2026-12-03', qty: '6', unit_cost: '50', tax_pct: '', tax: '0', employee: '' });
    const a = await post({ purchaseOrder: two });
    ok('two deliveries, two rows', (await rowsFor('PO-0110')).length === 2);
    const base = await versionOf('turf');
    const tab = clone(await blob('turf'));
    const gone = lineOf(tab[0], 'l1-l2').po_row_id;
    tab[0].lines = tab[0].lines.filter(l => l.id !== 'l1-l2');
    const r = await put({ purchaseOrders: tab, baseUpdatedAt: base, editedFields: {}, editedLineFields: {},
      deletedLineIds: { l1: ['l1-l2'] }, deletedOrderIds: [] });
    ok('the job page deletes it', r.statusCode === 200 && !lineOf(await inBlob('l1'), 'l1-l2'), r.body);
    const t = await tombOf('po_line', '', 'l1:l1-l2');
    ok('  tombstoned', Boolean(t) && t.via === 'job-page-put' && t.parent_id === 'l1', t);
    ok('  its row goes', !(await rowById(gone)));
    // Purchasing, still holding the delivery, saves the order.
    const p = await post({ purchaseOrder: { ...clone(a.body.purchaseOrder), notes: 'Gate B' }, editedFields: ['notes'] });
    const now = await inBlob('l1');
    ok('a purchasing save does not bring it back', p.statusCode === 200 && !lineOf(now, 'l1-l2') && now.notes === 'Gate B', now);
    ok('  nor its row', (await rowsFor('PO-0110')).length === 1, await rowsFor('PO-0110'));
    ok('  what it carried is in the reject log', (await rejectsOf('l1:l1-l2')).length === 1);
    // ...and the answer names it, as the whole-list PUT's does, so the page can
    // say the change was not kept instead of the delivery just vanishing.
    const dl = (p.body && p.body.dropped && Array.isArray(p.body.dropped.lines)) ? p.body.dropped.lines : [];
    ok('  the answer names the dropped delivery (dropped.lines): which, on which order, its day, who deleted it',
      dl.length === 1 && dl[0].orderId === 'l1' && dl[0].lineId === 'l1-l2' && dl[0].po_number === 'PO-0110'
      && dl[0].date === '2026-12-03' && dl[0].deleted === true && dl[0].deletedBy === 'alex.r', p.body && p.body.dropped);
    const q2 = await post({ purchaseOrder: { ...clone(now), notes: 'Gate C' }, editedFields: ['notes'] });
    ok('  a save carrying no deleted delivery has no `dropped`', q2.statusCode === 200 && !('dropped' in q2.body), q2.body);
    // A Daily Tracking line is never tombstoned.
    const dtCount = schemaHasTombs
      ? Number((await q("SELECT COUNT(*)::int AS n FROM record_tombstones WHERE company_code = $1 AND record_id LIKE '%:dr-%'", [CO]))[0].n) : 0;
    ok('no tombstone for a Daily Tracking line, anywhere', dtCount === 0);
  });

  // ── 12. DELETE of an order not in the list ───────────────────────────────
  await section('\n[DELETE found:false stays found:false]', async () => {
    await wipe();
    await post({ purchaseOrder: ORDER('f1', 'PO-0120') });
    await del('f1', 'turf', { as: 'sam.t' });
    const t0 = await tombOf('po', 'turf', 'f1');
    const again = await del('f1');
    ok('deleting it again is found:false', again.statusCode === 200 && again.body.found === false, again.body);
    const t1 = await tombOf('po', 'turf', 'f1');
    ok('  and the tombstone still names who deleted it', Boolean(t0) && Boolean(t1) && t1.deleted_by === 'sam.t'
      && String(t1.deleted_at) === String(t0.deleted_at), t1);
    const none = await del('never-was');
    ok('an id that was never there is found:false', none.body.found === false && !(await tombOf('po', 'turf', 'never-was')), none.body);
  });

  // ── 13. Restore, and its tier ────────────────────────────────────────────
  await section('\n[restore from a card, at the delete\'s tier]', async () => {
    await wipe();
    const a = await post({ purchaseOrder: ORDER('rs1', 'PO-0130') });
    const oldRow = String(lineOf(a.body.purchaseOrder, 'rs1-l1').po_row_id);
    await del('rs1');
    const snap = (await tombOf('po', 'turf', 'rs1') || {}).snapshot || clone(a.body.purchaseOrder);
    const low = await post({ purchaseOrder: snap }, 'turf', null, { as: 'jordan.m', mathis: { restore: { order: true } } });
    ok('restoring an order needs the right to delete one', low.statusCode === 403, low.body);
    ok('  nothing restored', !(await inBlob('rs1')));
    const r = await post({ purchaseOrder: snap }, 'turf', null, { mathis: { restore: { order: true } } });
    ok('restored', r.statusCode === 200 && Boolean(await inBlob('rs1')), r.body);
    ok('  its tombstone lifted', !(await tombOf('po', 'turf', 'rs1')));
    const now = lineOf(await inBlob('rs1'), 'rs1-l1');
    ok('  its cost row raised again as a new row', now && now.po_row_id && String(now.po_row_id) !== oldRow
      && (await rowsFor('PO-0130')).length === 1, now);
  });

  // ── 14. An older tombstone of the same row, renewed by each order path ───
  await section('\n[an order\'s, a release\'s and a job-page save\'s delete renew an older tombstone of the row]', async () => {
    await wipe();
    if (!schemaHasTombs) { ok('record_tombstones is there', false); return; }
    // An earlier delete's tombstone for the same id: the row put back since,
    // by a write that raced it. The next delete's tombstone replaces it.
    const old = id => q(`INSERT INTO record_tombstones (company_code, kind, scope, record_id, division, reason, snapshot, deleted_by, via, deleted_at)
                         VALUES ($1, 'daily_row', 'turf', $2, 'turf', 'deleted', '{}'::jsonb, 'test.old', 'daily-delete', NOW() - interval '3 days')
                         ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE SET deleted_at = EXCLUDED.deleted_at,
                           deleted_by = EXCLUDED.deleted_by, via = EXCLUDED.via`, [CO, String(id)]);
    const renewed = t => Boolean(t) && t.deleted_by === 'alex.r' && t.via !== 'daily-delete'
      && Date.now() - new Date(t.deleted_at).getTime() < 60 * 60 * 1000;

    const a = (await post({ purchaseOrder: ORDER('rn1', 'PO-0140') })).body.purchaseOrder;
    const rowA = String(lineOf(a, 'rn1-l1').po_row_id);
    await old(rowA);
    const d = await del('rn1');
    const ta = await tombOf('daily_row', 'turf', rowA);
    ok('the order\'s delete: the row gone, its tombstone renewed', d.statusCode === 200 && !(await rowById(rowA)) && renewed(ta), ta);

    await q(`INSERT INTO daily_tracking (row_id, project_id, company_code, division, date, field_type, cost_code, sub_code,
                                         units_purchased, unit_cost, material_cost, po_num, updated_at)
             VALUES ('rn-rel', 'nf2', $1, 'turf', '2026-12-02', 'Material', 'MAT', 'Sand', 10, 50, 500, 'PO-0141', NOW())`, [CO]);
    await old('rn-rel');
    const rel = await post({}, 'turf', null, { mathis: { release: { orderId: 'c-rn', rowIds: ['rn-rel'] } } });
    const tr = await tombOf('daily_row', 'turf', 'rn-rel');
    ok('a card\'s release: the row gone, its tombstone renewed', rel.statusCode === 200 && rel.body.released === 1 && renewed(tr), [rel.body, tr]);

    // A job page's save that drops an order (up to date, so it deletes it).
    const b = (await post({ purchaseOrder: ORDER('rn2', 'PO-0142') })).body.purchaseOrder;
    await post({ purchaseOrder: ORDER('rn3', 'PO-0143') });
    const rowB = String(lineOf(b, 'rn2-l1').po_row_id);
    await old(rowB);
    const base = await versionOf('turf');
    const keep = clone(await blob('turf')).filter(p => p.id !== 'rn2');
    const r = await put({ purchaseOrders: keep, baseUpdatedAt: base });
    const tb = await tombOf('daily_row', 'turf', rowB);
    ok('a job page\'s save dropping the order: the row gone, its tombstone renewed', r.statusCode === 200 && !(await inBlob('rn2'))
      && !(await rowById(rowB)) && renewed(tb), [r.body, tb]);

    // A job page's save deleting a delivery.
    const c = await inBlob('rn3');
    const rowC = String(lineOf(c, 'rn3-l1').po_row_id);
    await old(rowC);
    const base2 = await versionOf('turf');
    const tab = clone(await blob('turf'));
    tab.find(p => p.id === 'rn3').lines = [];
    const r2 = await put({ purchaseOrders: tab, baseUpdatedAt: base2, editedFields: {}, editedLineFields: {},
      deletedLineIds: { rn3: ['rn3-l1'] }, deletedOrderIds: [] });
    const tc = await tombOf('daily_row', 'turf', rowC);
    ok('a job page\'s save deleting a delivery: the row gone, its tombstone renewed', r2.statusCode === 200
      && !(await rowById(rowC)) && renewed(tc), [r2.body, tc]);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  await cleanUp();
  await pool.end();
  process.exit(failed ? 1 : 0);
})().catch(async err => {
  console.error(err);
  try { await cleanUp(); await pool.end(); } catch { /* */ }
  process.exit(1);
});
