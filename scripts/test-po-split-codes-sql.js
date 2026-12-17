#!/usr/bin/env node
'use strict';
/**
 * One purchase order, one job, several sub codes — against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-po-split-codes-sql.js
 *      (default postgres://fct_test_user:test@localhost/fct_test, schema applied:
 *       auth-schema.sql then neon-schema.sql)
 *
 * Three Rivers Concrete sends one invoice for $300k: $16k of it is the job's
 * Flatwork, $37k its Curb, the rest its Walls. It is one PO number, and each
 * part has to land on its own sub code, where production rates and unit
 * costs are tracked. "One order, several jobs" in api/lib/po-sync.js: the
 * order's own codes are the first, and each other code is a split on the SAME
 * job. A delivery is one job row, on its job, under its row's codes.
 *
 * Driven through the real handler (api/purchase-orders.js) with the neon
 * driver swapped for this pool, so what is checked is what lands in
 * daily_tracking, app_data and the mirror tables:
 *
 *  - central purchasing raises the order: each delivery's row on the one job,
 *    under its own code, for its own amount.
 *  - a delivery moved to another of the job's codes keeps its row (same row
 *    id) and the row takes the new code — from purchasing and from a tab.
 *  - a code row re-coded: its rows follow, in place.
 *  - the server never takes the same job twice under the same codes: a split
 *    added under the order's own codes, or under a code another row has, is
 *    not kept; a second page adding the same code a moment later is dropped.
 *    Each against the code before (which refused any second row on a job, so
 *    a second CODE was dropped too). A re-code onto another row's code from a
 *    tab that had not seen it is taken as sent, and its delivery's row follows:
 *    the page has already re-coded its rows, and refusing it set the order and
 *    the job's cost apart.
 *  - Daily Tracking: a row on the job naming the PO is recorded under the
 *    order's row for that row's code; re-coded, it follows; under a code the
 *    order does not have, it stays where it was.
 *  - a tab from before this change moves a delivery to another of the job's
 *    codes the old way (its row deleted, a new one raised, the DELETE landing
 *    just after the save): the delivery keeps the new row, and the job carries
 *    the invoice once.
 *  - deleting the order removes every code's row.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'po-split-codes-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
const pool = new Pool({ connectionString: URL_, max: 6 });
const makeSql = c => async (strings, ...values) => {
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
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
const drHandler = require(path.join(ROOT, 'api/daily-rows.js'));
const { MIN_PAGE_REV } = require(path.join(ROOT, 'api/lib/page-rev.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 700) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const money = v => Math.round(Number(v) * 100) / 100;

const CO = 'POCODES';
let TOKEN = null;

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]);
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}
async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'PO codes', '{turf,paving,kiewit,purchase_orders}')", [CO]);
  const roles = { turf: 'admin', paving: 'admin', kiewit: 'admin', purchase_orders: 'admin' };
  const id = (await q("INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ('pocodes_admin', $1, 'x', 'admin', $2) RETURNING id",
    [CO, JSON.stringify(roles)]))[0].id;
  TOKEN = jwt.sign({ userId: id, username: 'pocodes_admin', name: 'Ada', companyCode: CO, role: 'admin', divisionRoles: roles }, process.env.JWT_SECRET);
}

async function callOn(h, method, url, body) {
  const u = new URL(url, 'http://x');
  const res = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
  await h({ method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKEN, 'x-fct-page-rev': String(MIN_PAGE_REV) } }, res);
  return res;
}
const api = (method, url, body) => callOn(handler, method, url, body);
const dr  = (method, url, body) => callOn(drHandler, method, url, body);
const post = (body, division = 'turf') => api('POST', `/api/purchase-orders?division=${division}`, body);
const put  = body => api('PUT', '/api/purchase-orders?division=turf',
  { editedFields: {}, editedLineFields: {}, deletedLineIds: {}, deletedOrderIds: [], ...body });
const KEY = (division = 'turf') => poSync.blobKeyFor(CO, division);
async function stored(id = 'tr1', division = 'turf') {
  const r = await q('SELECT value FROM app_data WHERE key = $1', [KEY(division)]);
  const list = r.length && Array.isArray(r[0].value) ? r[0].value : [];
  return list.find(p => p && p.id === id) || null;
}
const tabRead = async () => {
  const b = (await api('GET', '/api/purchase-orders?division=turf')).body;
  return { base: b.updatedAt, list: JSON.parse(JSON.stringify(b.purchaseOrders)) };
};
const rowOf = async id => (await q('SELECT * FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, String(id)]))[0] || null;
const rowsOn = async pid => q('SELECT * FROM daily_tracking WHERE company_code = $1 AND project_id = $2 ORDER BY row_id', [CO, pid]);
const lineOf = (po, id) => ((po && po.lines) || []).find(l => l && l.id === id) || null;
const dtRow = (rowId, pid, cc, sc, qty, uc, poNum) => q(
  `INSERT INTO daily_tracking (row_id, company_code, division, project_id, date, field_type, cost_code, sub_code, material, supplier, po_num, units_purchased, unit_cost, material_cost)
   VALUES ($1, $2, 'turf', $3, '2026-12-10', 'Material', $4, $5, 'concrete', 'Three Rivers Concrete', $6, $7, $8, $9)`,
  [rowId, CO, pid, cc, sc, poNum, qty, uc, qty * uc]);

// Woodland Hills (wh): the order's own codes are Concrete / Flatwork; Curb and
// Walls are its other rows on the same job. Tax-free lump sums, so each
// figure is its own amount.
const ORDER = () => ({
  id: 'tr1', po_number: 'PO-0300', title: 'Ready-mix concrete', supplier: 'Three Rivers Concrete', status: 'approved', notes: '',
  date_created: '2026-12-01', project_id: 'wh', cost_code: 'Concrete', sub_code: 'Flatwork',
  splits: [
    { id: 'c-curb',  project_id: 'wh', cost_code: 'Concrete', sub_code: 'Curb' },
    { id: 'c-walls', project_id: 'wh', cost_code: 'Concrete', sub_code: 'Walls' },
  ],
  lines: [
    { id: 'f1', invoice_num: 'TR-9001', date: '2026-12-05', qty: '1', unit_cost: '16000', tax_pct: '', tax: '', employee: '' },
    { id: 'c1', invoice_num: 'TR-9001', date: '2026-12-05', qty: '1', unit_cost: '37000', tax_pct: '', tax: '', employee: '', split: 'c-curb' },
    { id: 'w1', invoice_num: 'TR-9001', date: '2026-12-05', qty: '1', unit_cost: '247000', tax_pct: '', tax: '', employee: '', split: 'c-walls' },
  ],
});

(async () => {
  try {
    await setUp();

    console.log('\n[central purchasing raises one order under three of a job\'s sub codes]');
    let r = await post({ purchaseOrder: ORDER() });
    ok('it saves', r.statusCode === 200 && r.body && r.body.ok, r.body);
    let po = await stored();
    ok('the order keeps both other codes on the same job', po && Array.isArray(po.splits) && po.splits.length === 2
      && po.splits.every(s => s.project_id === 'wh'), po && po.splits);
    const f1 = lineOf(po, 'f1'), c1 = lineOf(po, 'c1'), w1 = lineOf(po, 'w1');
    ok('every delivery has a cost row of its own', f1.po_row_id && c1.po_row_id && w1.po_row_id
      && new Set([f1.po_row_id, c1.po_row_id, w1.po_row_id]).size === 3, po.lines);
    let rf = await rowOf(f1.po_row_id), rc = await rowOf(c1.po_row_id), rw = await rowOf(w1.po_row_id);
    ok('all three rows are on the one job', [rf, rc, rw].every(x => x && x.project_id === 'wh'), [rf, rc, rw].map(x => x && x.project_id));
    ok('Flatwork is charged $16,000 under Flatwork', rf.cost_code === 'Concrete' && rf.sub_code === 'Flatwork' && money(rf.material_cost) === 16000, rf);
    ok('Curb is charged $37,000 under Curb', rc.cost_code === 'Concrete' && rc.sub_code === 'Curb' && money(rc.material_cost) === 37000, rc);
    ok('Walls the rest, under Walls', rw.sub_code === 'Walls' && money(rw.material_cost) === 247000, rw);
    ok('every row carries the one PO number', [rf, rc, rw].every(x => x.po_num === 'PO-0300'));
    const total = (await rowsOn('wh')).reduce((s, x) => s + Number(x.material_cost), 0);
    ok('the job carries the invoice once: $300,000', money(total) === 300000, total);
    const dels = await q('SELECT line_id, split_id FROM po_deliveries WHERE po_id = $1 AND company_code = $2 ORDER BY line_id', ['tr1', CO]);
    ok('the mirror says which code each delivery is under', dels.length === 3
      && dels.find(d => d.line_id === 'c1').split_id === 'c-curb' && dels.find(d => d.line_id === 'f1').split_id === null, dels);

    console.log('\n[a delivery moved to another of the job\'s codes, from purchasing]');
    po = await stored();
    lineOf(po, 'w1').split = 'c-curb';
    r = await post({ purchaseOrder: po, editedFields: [], editedLineFields: { w1: ['split'] } });
    ok('it saves', r.statusCode === 200 && r.body.ok, r.body);
    po = await stored();
    ok('the delivery keeps its row: same job, so nothing to move', lineOf(po, 'w1').po_row_id === w1.po_row_id, lineOf(po, 'w1'));
    rw = await rowOf(w1.po_row_id);
    ok('  and the row takes the new code', rw && rw.project_id === 'wh' && rw.sub_code === 'Curb' && money(rw.material_cost) === 247000, rw);
    ok('the other rows are untouched', (await rowOf(f1.po_row_id)).sub_code === 'Flatwork' && (await rowOf(c1.po_row_id)).sub_code === 'Curb');
    ok('the job still carries the invoice once', (await rowsOn('wh')).length === 3);

    console.log('\n[...and back, from a division tab (full-list PUT, same row)]');
    {
      const tab = await tabRead();
      const order = tab.list.find(p => p.id === 'tr1');
      lineOf(order, 'w1').split = 'c-walls';
      r = await put({ purchaseOrders: tab.list, baseUpdatedAt: tab.base, editedLineFields: { tr1: { w1: ['split'] } } });
      ok('it saves', r.statusCode === 200 && r.body.ok, r.body);
      po = await stored();
      rw = await rowOf(w1.po_row_id);
      ok('the delivery keeps its row and is under Walls again', lineOf(po, 'w1').po_row_id === w1.po_row_id
        && lineOf(po, 'w1').split === 'c-walls' && rw && rw.sub_code === 'Walls' && money(rw.material_cost) === 247000, [lineOf(po, 'w1'), rw]);
      ok('  nothing else was raised', (await rowsOn('wh')).length === 3, await rowsOn('wh'));
    }

    console.log('\n[a code row re-coded: its rows follow, in place]');
    po = await stored();
    po.splits = po.splits.map(s => (s.id === 'c-walls' ? { ...s, sub_code: 'Foundation Walls' } : s));
    r = await post({ purchaseOrder: po, editedFields: ['split:c-walls:codes'], editedLineFields: {} });
    rw = await rowOf(w1.po_row_id);
    ok('Walls\' row is now under Foundation Walls, same row', r.body.ok && rw && rw.sub_code === 'Foundation Walls', rw);
    ok('  Flatwork and Curb are not touched', (await rowOf(f1.po_row_id)).sub_code === 'Flatwork' && (await rowOf(c1.po_row_id)).sub_code === 'Curb');

    console.log('\n[the same job never twice under the same codes]');
    {
      // Another code, added from a page: kept.
      po = await stored();
      po.splits = po.splits.concat([{ id: 'c-steps', project_id: 'wh', cost_code: 'Concrete', sub_code: 'Steps' }]);
      r = await post({ purchaseOrder: po, editedFields: ['split:c-steps:add'], editedLineFields: {} });
      po = await stored();
      ok('a fourth code on the same job is kept', r.body.ok && po.splits.some(s => s.id === 'c-steps' && s.project_id === 'wh' && s.sub_code === 'Steps'), po.splits);
      // A second page adds the same code a moment later, from its own copy.
      const late = JSON.parse(JSON.stringify(po));
      late.splits = late.splits.filter(s => s.id !== 'c-steps').concat([{ id: 'c-steps2', project_id: 'wh', cost_code: 'Concrete', sub_code: 'Steps' }]);
      r = await post({ purchaseOrder: late, editedFields: ['split:c-steps2:add'], editedLineFields: {} });
      po = await stored();
      ok('a second page adding the same code is not given a second row', r.body.ok
        && po.splits.filter(s => s.project_id === 'wh' && s.sub_code === 'Steps').length === 1 && !po.splits.some(s => s.id === 'c-steps2'), po.splits);
      // A row under the order's own codes.
      po = await stored();
      po.splits = po.splits.concat([{ id: 'c-flat2', project_id: 'wh', cost_code: 'Concrete', sub_code: 'Flatwork' }]);
      r = await post({ purchaseOrder: po, editedFields: ['split:c-flat2:add'], editedLineFields: {} });
      po = await stored();
      ok('a row under the order\'s own codes is not kept', r.body.ok && !po.splits.some(s => s.id === 'c-flat2'), po.splits);
      ok('  the same codes compared with case and spaces aside', poSync.sameJobCodes(
        { project_id: 'wh', cost_code: 'Concrete', sub_code: 'Flatwork' }, { project_id: 'wh', cost_code: ' concrete', sub_code: 'FLATWORK ' }));
      // A tab that has not seen Curb taken (a page from before this change, or
      // one a moment behind another) re-codes Steps, with a delivery on it,
      // onto Curb. The page has already re-coded its copy of the delivery's
      // row; refusing the code here left the order on Steps while that tab's
      // next Daily Tracking edit wrote Curb to the row. Taken as sent: the
      // order and the job agree, both under Curb.
      po = await stored();
      po.lines = po.lines.concat([{ id: 's9', invoice_num: 'TR-9001', date: '2026-12-05', qty: '1', unit_cost: '9000', tax_pct: '', tax: '', employee: '', split: 'c-steps' }]);
      r = await post({ purchaseOrder: po, editedFields: [], editedLineFields: { s9: ['qty', 'unit_cost', 'split'] } });
      po = await stored();
      const s9row = lineOf(po, 's9') && lineOf(po, 's9').po_row_id;
      ok('(a $9,000 delivery under Steps, with its row)', r.body.ok && s9row && (await rowOf(s9row)).sub_code === 'Steps', lineOf(po, 's9'));
      {
        const tab = await tabRead();
        const mine = tab.list.find(p => p.id === 'tr1');
        mine.splits = mine.splits.map(s => (s.id === 'c-steps' ? { ...s, sub_code: 'Curb' } : s));
        r = await put({ purchaseOrders: tab.list, baseUpdatedAt: tab.base, editedFields: { tr1: ['split:c-steps:codes'] } });
      }
      po = await stored();
      ok('a re-code onto another row\'s code is taken as sent', r.body.ok && po.splits.find(s => s.id === 'c-steps').sub_code === 'Curb', po.splits);
      ok('  and the delivery\'s row follows it: the order and the job agree', (await rowOf(s9row)).sub_code === 'Curb'
        && money((await rowOf(s9row)).material_cost) === 9000, await rowOf(s9row));
      {
        const tab = await tabRead();
        const mine = tab.list.find(p => p.id === 'tr1');
        mine.lines = mine.lines.filter(l => l.id !== 's9');
        mine.splits = mine.splits.filter(s => s.id !== 'c-steps');
        r = await put({ purchaseOrders: tab.list, baseUpdatedAt: tab.base, editedFields: { tr1: ['split:c-steps:remove'] }, deletedLineIds: { tr1: ['s9'] } });
      }
      po = await stored();
      ok('(that delivery and row taken off again)', r.body.ok && !lineOf(po, 's9') && !po.splits.some(s => s.id === 'c-steps') && !(await rowOf(s9row)),
        [po.splits, await rowOf(s9row)]);
      // The same code on ANOTHER job is no twin.
      po = await stored();
      po.splits = po.splits.concat([{ id: 'c-curb-ox', project_id: 'ox', cost_code: 'Concrete', sub_code: 'Curb' }]);
      r = await post({ purchaseOrder: po, editedFields: ['split:c-curb-ox:add'], editedLineFields: {} });
      po = await stored();
      ok('the same code on another job is kept', r.body.ok && po.splits.some(s => s.id === 'c-curb-ox' && s.project_id === 'ox'), po.splits);
      po.splits = po.splits.filter(s => s.id !== 'c-curb-ox');
      r = await post({ purchaseOrder: po, editedFields: ['split:c-curb-ox:remove'], editedLineFields: {} });
      ok('(taken off again)', r.body.ok && (await stored()).splits.length === 2, (await stored()).splits);
    }

    console.log('\n[Daily Tracking: a row on the job naming the PO goes under its own code]');
    {
      await dtRow('dt-curb', 'wh', 'Concrete', 'Curb', 10, 150, 'PO-0300');
      await dtRow('dt-flat', 'wh', 'Concrete', 'Flatwork', 4, 150, 'PO-0300');
      await dtRow('dt-odd', 'wh', 'Concrete', 'Sidewalk', 2, 150, 'PO-0300');
      r = await api('POST', '/api/purchase-orders?division=turf&reconcile=1', { reconcile: true });
      po = await stored();
      const dCurb = lineOf(po, 'dr-dt-curb'), dFlat = lineOf(po, 'dr-dt-flat'), dOdd = lineOf(po, 'dr-dt-odd');
      ok('a Curb row is recorded under the order\'s Curb row', r.body.ok && dCurb && dCurb.source === 'daily' && dCurb.split === 'c-curb', dCurb);
      ok('a Flatwork row under the order\'s own', dFlat && !dFlat.split, dFlat);
      ok('a row under a code the order does not have goes under its own row (the first on the job)', dOdd && !dOdd.split, dOdd);
      // The field re-codes its Curb row to Foundation Walls.
      await q("UPDATE daily_tracking SET sub_code = 'Foundation Walls' WHERE company_code = $1 AND row_id = 'dt-curb'", [CO]);
      r = await api('POST', '/api/purchase-orders?division=turf&reconcile=1', { reconcile: true });
      po = await stored();
      ok('re-coded on the job, it follows to that code\'s row', lineOf(po, 'dr-dt-curb') && lineOf(po, 'dr-dt-curb').split === 'c-walls', lineOf(po, 'dr-dt-curb'));
      // ...and re-coded to a code the order does not have: it stays where it was.
      await q("UPDATE daily_tracking SET sub_code = 'Gutter' WHERE company_code = $1 AND row_id = 'dt-curb'", [CO]);
      r = await api('POST', '/api/purchase-orders?division=turf&reconcile=1', { reconcile: true });
      po = await stored();
      ok('re-coded to a code the order lacks, it stays on the row it was under', lineOf(po, 'dr-dt-curb') && lineOf(po, 'dr-dt-curb').split === 'c-walls', lineOf(po, 'dr-dt-curb'));
      ok('the field\'s rows keep their own codes (the order never re-codes them)',
        (await rowOf('dt-curb')).sub_code === 'Gutter' && (await rowOf('dt-odd')).sub_code === 'Sidewalk');
    }

    console.log('\n[a code row with a delivery on it stays when a stale copy drops it]');
    {
      po = await stored();
      const stale = { ...po, splits: po.splits.filter(s => s.id !== 'c-curb') };
      r = await post({ purchaseOrder: stale, editedFields: ['split:c-curb:remove'], editedLineFields: {} });
      po = await stored();
      ok('Curb stays on the order while its delivery is on it', r.body.ok && po.splits.some(s => s.id === 'c-curb' && s.sub_code === 'Curb'), po.splits);
      ok('  and its row keeps Curb', (await rowOf(c1.po_row_id)).sub_code === 'Curb');
    }

    console.log('\n[a tab from before this change moves a delivery to another code of the job: it replaces the row]');
    {
      // A page from before an order could book one job under several codes
      // takes any change of a delivery's Job for a move to another job: it
      // deletes the delivery's row and raises a new one (its _poMoveLine). Its
      // DELETE is held while a save is out and lands just after the PUT, and
      // the new row's own sync has moved the stored list on, so the PUT reads
      // as a stale copy. The server took the new row for a stale mint, put the
      // old link back, removed the new row — and the late DELETE then left the
      // delivery on no row at all: on the order, charged to nothing.
      await q('INSERT INTO app_data (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
        [CO + ':fct_project_wh', JSON.stringify({ id: 'wh', 'project-name': 'Woodland Hills' })]);
      const two = {
        id: 'tr2', po_number: 'PO-0301', title: 'Ready-mix', supplier: 'Three Rivers Concrete', status: 'approved', notes: '',
        date_created: '2026-12-02', project_id: 'wh', cost_code: 'Concrete', sub_code: 'Flatwork',
        splits: [{ id: 'k-curb', project_id: 'wh', cost_code: 'Concrete', sub_code: 'Curb' }],
        lines: [
          { id: 'a1', invoice_num: 'TR-9002', date: '2026-12-06', qty: '1', unit_cost: '16000', tax_pct: '', tax: '', employee: '' },
          { id: 'b1', invoice_num: 'TR-9002', date: '2026-12-06', qty: '1', unit_cost: '37000', tax_pct: '', tax: '', employee: '', split: 'k-curb' },
        ],
      };
      r = await post({ purchaseOrder: two });
      let o2 = await stored('tr2');
      const R1 = lineOf(o2, 'b1').po_row_id;
      ok('(an order on one job under Flatwork and Curb, each delivery with its row)', r.body.ok && R1 && lineOf(o2, 'a1').po_row_id);
      const tab = await tabRead();
      const mine = tab.list.find(p => p.id === 'tr2');
      const b1 = lineOf(mine, 'b1');
      delete b1.split;                       // to the order's own row, Flatwork
      b1.po_row_id = 'oldtab-r2';            // the row the old page raised for it
      const raised = await dr('POST', '/api/daily-rows?division=turf', { projectId: 'wh', row: {
        id: 'oldtab-r2', date: '2026-12-06', field_type: 'Material', employee: '', cost_code: 'Concrete', sub_code: 'Flatwork',
        material: 'concrete', supplier: 'Three Rivers Concrete', po_num: 'PO-0301', units_purchased: '1', unit_cost: '37000', material_cost: '37000' } });
      ok('(the old page raises its new row)', raised.statusCode === 200 && raised.body && raised.body.ok, raised.body);
      r = await put({ purchaseOrders: tab.list, baseUpdatedAt: tab.base, editedLineFields: { tr2: { b1: ['split'] } } });
      ok('its save is taken', r.statusCode === 200 && r.body.ok, r.body);
      const gone = await dr('DELETE', `/api/daily-rows?division=turf&id=${encodeURIComponent(R1)}`);
      ok('(its held DELETE of the old row lands after it)', gone.statusCode === 200, gone.body);
      o2 = await stored('tr2');
      const rowsNow = (await rowsOn('wh')).filter(x => x.po_num === 'PO-0301');
      ok('the delivery keeps the row the page raised, under Flatwork', lineOf(o2, 'b1').po_row_id === 'oldtab-r2' && !lineOf(o2, 'b1').split
        && rowsNow.some(x => x.row_id === 'oldtab-r2' && x.sub_code === 'Flatwork' && money(x.material_cost) === 37000), [lineOf(o2, 'b1'), rowsNow]);
      ok('  the old row is gone, and the job carries the invoice once: $53,000',
        !rowsNow.some(x => x.row_id === R1) && rowsNow.length === 2 && money(rowsNow.reduce((t, x) => t + Number(x.material_cost), 0)) === 53000,
        rowsNow.map(x => [x.row_id, x.sub_code, x.material_cost]));
      r = await api('DELETE', '/api/purchase-orders?division=turf&id=tr2');
      ok('(that order deleted again)', r.statusCode === 200 && !(await rowsOn('wh')).some(x => x.po_num === 'PO-0301'));
    }

    console.log('\n[deleting the order]');
    {
      const raised = [f1.po_row_id, c1.po_row_id, w1.po_row_id];
      r = await api('DELETE', '/api/purchase-orders?division=turf&id=tr1');
      ok('it deletes', r.statusCode === 200, r.body);
      const left = await Promise.all(raised.map(rowOf));
      ok('every code\'s row goes with it', left.every(x => !x), left.map(x => x && x.row_id));
      ok('the field\'s Daily Tracking rows stay', !!(await rowOf('dt-curb')) && !!(await rowOf('dt-flat')));
    }
  } catch (err) {
    failed++;
    console.log('  ✗ crashed: ' + (err && err.stack || err));
  } finally {
    try { await cleanUp(); } catch { /* best effort */ }
    await pool.end();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
