#!/usr/bin/env node
'use strict';
/**
 * Review findings on Mathis cards and the PO saves around an order that books
 * one job under several sub codes (PR 652), against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-actions-subcode-review-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven as test-mathis-actions-split-codes-sql.js drives the cards. No model
 * is called. Each section stands on its own order:
 *  - an attempt that died after re-coding or re-figuring cost rows and before
 *    the order list was written: Cancel, the sweep, and a purchasing save that
 *    lost every compare-and-set each set those rows back as the order has them
 *    (not just the rows it raised), and say so;
 *  - Undo of a card that added, re-coded or re-pointed one of the order's rows
 *    is not offered once a delivery reached that row, and its card names the
 *    rows by job and code;
 *  - a code "typed" only as a quantity, price or date never picks a row;
 *  - a deleted delivery is restored where it was charged, or refused once the
 *    order no longer books that job under those codes;
 *  - a job change card says where the Daily Tracking deliveries are listed;
 *    "+ sub code" onto a row waiting for its code says it re-codes its rows;
 *  - "Which delivery?" names each delivery's sub code, and a choice sent back
 *    (or the code or amount typed) picks it;
 *  - a save's `dropped` answer names the deleted delivery's date, invoice and
 *    row, and whether this save carried an edit of it;
 *  - a cost row's 409 says it went with a delivery, not the order;
 *  - a job page's write of a raised row from a copy that missed a re-code
 *    keeps the row's codes.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-subcode-review-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
delete process.env.ANTHROPIC_API_KEY;

const pool = new Pool({ connectionString: URL_, max: 8 });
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

const jwt        = require('jsonwebtoken');
const auth       = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx       = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const actions    = require(path.join(ROOT, 'api/lib/mathis-actions'));
const poHandler  = require(path.join(ROOT, 'api/purchase-orders.js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const rowHandler = require(path.join(ROOT, 'api/daily-rows.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const clone = o => JSON.parse(JSON.stringify(o));
const section = t => console.log('\n' + t);
const flat = c => JSON.stringify(c);

const CO = 'MATHSCRV';
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-17';
const LIST_KEY = division => `${CO}:fct_purchase_orders:${division}`;

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]);
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]);
  await q('DELETE FROM procurement_items WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_action_items WHERE action_id IN (SELECT id FROM mathis_actions WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_action_log WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_actions WHERE company_code = $1', [CO]);
  await q('DELETE FROM mathis_messages WHERE thread_id IN (SELECT id FROM mathis_threads WHERE company_code = $1)', [CO]);
  await q('DELETE FROM mathis_threads WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

const PEOPLE = {
  'alex.r': { roles: { turf: 'admin', paving: 'admin' } },
  'sam.t':  { roles: { turf: 'level3', paving: 'level3' } },
};

// Invented jobs and codes. Three Creeks Plaza: Flatwork 03-300/10, Curb
// 03-300/20, Walls 03-400. Glen Lot: Flatwork and Curb.
const TC = 'tc';
async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Sub Code Review Co', '{turf,paving}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles)
                         VALUES ($1, $2, 'x', 'level1', $3) RETURNING id`, [username, CO, JSON.stringify(p.roles)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role: 'level1',
      divisionRoles: p.roles }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', [TC, 'gl']);
  await blob(`fct_project_${TC}`, { id: TC, 'project-name': 'Three Creeks Plaza', 'job-number': '26-310',
    bidItems: [{ cost_code: '03-300', sub_code: '10', description: 'Flatwork' }, { cost_code: '03-300', sub_code: '20', description: 'Curb' },
      { cost_code: '03-400', sub_code: '', description: 'Walls' }] });
  await blob('fct_project_gl', { id: 'gl', 'project-name': 'Glen Lot', 'job-number': '26-322',
    bidItems: [{ cost_code: '03-300', sub_code: '10', description: 'Flatwork' }, { cost_code: '03-300', sub_code: '20', description: 'Curb' }] });
  await blob('fct_lists', { suppliers: [{ name: 'Keystone Concrete' }], employees: [] });
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; } };
}
async function call(h, method, url, body, as) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[as || 'alex.r'], 'x-fct-page-rev': '99', 'user-agent': 'subcode-review-test' } };
  await h(req, res);
  return res;
}
const page = (method, url, body, as) => call(poHandler, method, url, body, as);
const act = (body, as) => call(actHandler, 'POST', '/api/ai/mathis-actions', body, as);
const rowPut = (id, body, as) => call(rowHandler, 'PUT', `/api/daily-rows?division=turf&id=${encodeURIComponent(id)}`, body, as);
const pool_sql = makeSql(pool);

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `turn-${Date.now().toString(36)}-${++turnSeq}`;
async function propose(tool, input, o = {}) {
  const user = o.as || 'alex.r';
  const authz = await authzOf(user);
  const thread = o.thread || await newThread(user);
  const openNeeds = await actions.store.openNeeds(pool_sql, { companyCode: CO, userId: IDS[user], threadId: thread });
  const out = await actions.propose({
    sql: pool_sql, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: turnId(),
    message: o.message, today: TODAY, attachments: o.attachments || [], openNeeds,
  }, tool, input);
  return Object.assign(out, { thread });
}
const confirm = (card, extra, as) => act(Object.assign({ op: 'confirm', id: card.id, thread: card.thread }, extra || {}), as);
const cancel = (card, as) => act({ op: 'cancel', id: card.id, thread: card.thread }, as);
const undo = (card, as) => act({ op: 'undo', id: card.id, thread: card.thread, today: TODAY }, as);
const change = (input, message, o) => propose('propose_purchase_order_change', Object.assign({ division: 'turf' }, input), Object.assign({ message }, o || {}));

async function list(division) {
  const r = await q('SELECT value FROM app_data WHERE key = $1', [LIST_KEY(division)]);
  return r.length && Array.isArray(r[0].value) ? r[0].value : [];
}
const byNumber = async (num, division = 'turf') => (await list(division)).find(o => o && o.po_number === num) || null;
const rowsOf = num => q(`SELECT row_id, project_id, po_num, units_purchased, cost_code, sub_code FROM daily_tracking
                         WHERE company_code = $1 AND po_num = $2 ORDER BY date, row_id`, [CO, num]);
const rowById = async id => (await q('SELECT row_id, project_id, cost_code, sub_code, units_purchased, quantity, to_char(date, \'YYYY-MM-DD\') AS day FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, String(id)]))[0] || null;
const codesOf = r => r ? [r.project_id, r.cost_code || '', r.sub_code || ''].join('|') : null;
const itemsOf = c => (c && c.sections || []).map(x => x.items.join('\n')).join('\n');
const resultMsg = r => (r && r.body && r.body.card && r.body.card.result && r.body.card.result.message) || '';
const proposed = p => Boolean(p && p.card && p.card.status === 'proposed');

/** The next write of `division`'s list dies (as a dropped connection would). */
function failListWriteOnce(division) {
  let done = false;
  sqlHook = async (text, values) => {
    if (done) return;
    if (/(UPDATE|INSERT INTO) app_data/.test(text) && values.some(v => v === LIST_KEY(division))) {
      done = true;
      throw new Error('simulated: connection reset during the list write');
    }
  };
}
/** Every compare-and-set of `division`'s list loses: somebody writes it just before. */
function loseEveryListWrite(division) {
  sqlHook = async (text, values) => {
    if (/UPDATE app_data/.test(text) && values.some(v => v === LIST_KEY(division))) {
      await pool.query("UPDATE app_data SET updated_at = updated_at + interval '1 second' WHERE key = $1", [LIST_KEY(division)]);
    }
  };
}

const CURB_ROW  = id => ({ id, project_id: TC, cost_code: '03-300', sub_code: '20' });
const WALLS_ROW = id => ({ id, project_id: TC, cost_code: '03-400', sub_code: '' });
const LINE = l => Object.assign({ invoice_num: '', tax_pct: '', tax: '', employee: '', po_row_id: null }, l);
async function seed(id, num, splits, lines, extra) {
  const order = Object.assign({ id, po_number: num, title: 'Ready mix', supplier: 'Keystone Concrete', status: 'pending', date_created: '2026-12-01',
    project_id: TC, cost_code: '03-300', sub_code: '10', notes: '', splits, lines: (lines || []).map(LINE) }, extra || {});
  const r = await page('POST', '/api/purchase-orders?division=turf', { purchaseOrder: order });
  if (r.statusCode !== 200) throw new Error(`seeding ${num}: ${r.statusCode} ${JSON.stringify(r.body)}`);
  return r.body.purchaseOrder;
}
const pagePost = (po, extra, as) => page('POST', '/api/purchase-orders?division=turf',
  Object.assign({ purchaseOrder: po, editedFields: [], editedLineIds: [], editedLineFields: {}, deletedLineIds: [] }, extra || {}), as || 'sam.t');
async function dailyRow(id, num, sub, date, qty) {
  await q(`INSERT INTO daily_tracking (row_id, company_code, division, project_id, date, field_type, po_num, units_purchased, unit_cost, material_cost, cost_code, sub_code, material, supplier)
           VALUES ($1, $2, 'turf', 'tc', $3, 'Material', $4, $5, 125, $6, '03-300', $7, 'Ready mix', 'Keystone Concrete')`, [id, CO, date, num, qty, qty * 125, sub]);
  await page('POST', '/api/purchase-orders?division=turf&reconcile=1', {});
}

// ── 1. An interrupted change: Cancel, the sweep, a save that lost ───────────
async function interrupted() {
  section('An attempt that died after its cost rows: what it changed on them is set back');

  // A delivery moved from Curb to Walls (same job: its row is re-coded in place).
  const num = 'PO-0140';
  await seed('seed140', num, [CURB_ROW('sp140c'), WALLS_ROW('sp140w')],
    [{ id: 'l140', date: '2026-12-03', qty: '40', unit_cost: '125', split: 'sp140c' }]);
  const rowId = (await byNumber(num)).lines[0].po_row_id;
  const mv = await change({ po: num, deliveries: { edit: [{ delivery: '12/3', job: 'Three Creeks Plaza', cost_code: 'Walls' }] } },
    `move the 12/3 delivery on ${num} to Three Creeks Plaza Walls`);
  ok('(setup) a card moves the Curb delivery to Walls', proposed(mv), mv.error || mv.card);
  failListWriteOnce('turf');
  const c1 = mv.card ? await confirm(mv.card) : null;
  sqlHook = null;
  ok('(setup) the attempt died with the row re-coded to Walls and the order still on Curb',
    (await byNumber(num)).lines[0].split === 'sp140c' && codesOf(await rowById(rowId)) === 'tc|03-400|', [c1 && c1.body.card && c1.body.card.status, await rowById(rowId)]);
  const cx = mv.card ? await cancel(mv.card) : null;
  ok('Cancel puts the row back under Curb, as the stored order has it', codesOf(await rowById(rowId)) === 'tc|03-300|20', await rowById(rowId));
  ok('  and says it set a row back (not only "Nothing was saved")', /1 cost row it had changed was set back/.test(resultMsg(cx)), resultMsg(cx));
  const later = await pagePost(Object.assign(clone(await byNumber(num)), { status: 'approved' }), { editedFields: ['status'] });
  ok('  a later page save leaves it there', later.statusCode === 200 && codesOf(await rowById(rowId)) === 'tc|03-300|20', await rowById(rowId));

  // A delivery divided across Flatwork and Curb (20 + 20): the kept part's row is cut to 20.
  const num2 = 'PO-0145';
  await seed('seed145', num2, [CURB_ROW('sp145c')], [{ id: 'l145', date: '2026-12-03', qty: '40', unit_cost: '125' }]);
  const keep = (await byNumber(num2)).lines[0].po_row_id;
  const dv = await change({ po: num2, deliveries: { edit: [{ delivery: '12/3', divide: [
    { job: 'Three Creeks Plaza', sub_code: 'Flatwork', qty: 20 }, { job: 'Three Creeks Plaza', sub_code: 'Curb', qty: 20 }] }] } },
  `split the 12/3 delivery on ${num2}: 20 to Three Creeks Plaza Flatwork and 20 to Three Creeks Plaza Curb`);
  ok('(setup) a card divides the delivery', proposed(dv), dv.error || dv.card);
  failListWriteOnce('turf');
  if (dv.card) await confirm(dv.card);
  sqlHook = null;
  ok('(setup) the attempt died with the kept row cut to 20', Number((await rowById(keep) || {}).units_purchased) === 20, await rowsOf(num2));
  const cx2 = dv.card ? await cancel(dv.card) : null;
  const rows2 = await rowsOf(num2);
  ok('Cancel: the kept row is back at 40 yards, as the order has it, and the raised part is gone',
    rows2.length === 1 && rows2[0].row_id === keep && Number(rows2[0].units_purchased) === 40 && rows2[0].sub_code === '10', rows2);
  ok('  and says both', /1 cost row the interrupted attempt had raised came off/.test(resultMsg(cx2)) && /1 cost row it had changed was set back/.test(resultMsg(cx2)),
    resultMsg(cx2));

  // The order's own codes re-coded, left for the sweep.
  const num3 = 'PO-0141';
  await seed('seed141', num3, [], [{ id: 'l141', date: '2026-12-04', qty: '10', unit_cost: '125' }]);
  const row3 = (await byNumber(num3)).lines[0].po_row_id;
  const rc = await change({ po: num3, set: { cost_code: 'Walls' } }, `change ${num3} to the Walls code`);
  ok('(setup) a card re-codes the order to Walls', proposed(rc), rc.error || rc.card);
  failListWriteOnce('turf');
  if (rc.card) await confirm(rc.card);
  sqlHook = null;
  ok('(setup) the attempt died with the row under 03-400', codesOf(await rowById(row3)) === 'tc|03-400|', await rowById(row3));
  if (rc.card) await q("UPDATE mathis_actions SET confirmed_at = NOW() - interval '2 hours' WHERE id = $1", [rc.card.id]);
  await actions.execute.sweep(pool_sql);
  const st = rc.card ? (await q('SELECT status, card FROM mathis_actions WHERE id = $1', [rc.card.id]))[0] : null;
  ok('the sweep puts the row back under the order\'s code (03-300 / 10)', codesOf(await rowById(row3)) === 'tc|03-300|10', await rowById(row3));
  ok('  the card is cancelled, and says the row was set back', st && st.status === 'cancelled'
    && /set back/.test((st.card && st.card.result && st.card.result.message) || ''), st && [st.status, st.card && st.card.result]);

  // A delivery's date changed, its figures the same: the row's date is set back too.
  const num5 = 'PO-0143';
  await seed('seed143', num5, [], [{ id: 'l143', date: '2026-12-06', qty: '10', unit_cost: '125' }]);
  const row5 = (await byNumber(num5)).lines[0].po_row_id;
  const dc = await change({ po: num5, deliveries: { edit: [{ delivery: '12/6', date: '12/9' }] } }, `change the date of the 12/6 delivery on ${num5} to 12/9`);
  ok('(setup) a card moves the delivery to 12/9', proposed(dc), dc.error || dc.card);
  failListWriteOnce('turf');
  if (dc.card) await confirm(dc.card);
  sqlHook = null;
  ok('(setup) the attempt died with the row dated 12/9 and the order still on 12/6',
    (await rowById(row5) || {}).day === '2026-12-09' && (await byNumber(num5)).lines[0].date === '2026-12-06', await rowById(row5));
  const cx5 = dc.card ? await cancel(dc.card) : null;
  ok('Cancel: the row is dated 12/6 again, as the order has it', (await rowById(row5) || {}).day === '2026-12-06', [resultMsg(cx5), await rowById(row5)]);

  // Purchasing's own save, losing every compare-and-set after its rows were written.
  const num4 = 'PO-0142';
  await seed('seed142', num4, [CURB_ROW('sp142c'), WALLS_ROW('sp142w')],
    [{ id: 'l142', date: '2026-12-05', qty: '40', unit_cost: '125', split: 'sp142c' }]);
  const o4 = await byNumber(num4);
  const row4 = o4.lines[0].po_row_id;
  const tab = clone(o4);
  Object.assign(tab.lines[0], { split: 'sp142w', qty: '20' });
  loseEveryListWrite('turf');
  const lost = await pagePost(tab, { editedLineIds: ['l142'], editedLineFields: { l142: ['split', 'qty'] } });
  sqlHook = null;
  const r4 = await rowById(row4);
  ok('(setup) the save was not stored', lost.statusCode !== 200 && (await byNumber(num4)).lines[0].split === 'sp142c', [lost.statusCode, lost.body]);
  ok('a save that lost: the row it re-coded and cut is back under Curb at 40, as the stored order has it',
    codesOf(r4) === 'tc|03-300|20' && Number(r4.units_purchased) === 40, r4);
}

// ── 2. Undo once a delivery reached the row ─────────────────────────────────
async function undoAfterDeliveries() {
  section('Undo of a row added, re-coded or re-pointed, once a delivery reached it');

  const num = 'PO-0130';
  await seed('seed130', num, [], []);
  const add = await change({ po: num, splits: { add: [{ job: 'Three Creeks Plaza', cost_code: 'Curb' }] } }, `add Three Creeks Plaza under Curb to ${num}`);
  const ar = add.card ? await confirm(add.card) : null;
  const curb = ((await byNumber(num)).splits || [])[0];
  ok('(setup) a Curb row added by a card', ar && ar.statusCode === 200 && curb && curb.sub_code === '20', ar && ar.body);
  const cur = clone(await byNumber(num));
  cur.lines.push(LINE({ id: 'l130c', date: '2026-12-05', qty: '40', unit_cost: '125', split: curb && curb.id }));
  await pagePost(cur, { editedLineIds: ['l130c'], editedLineFields: { l130c: ['date', 'qty', 'unit_cost', 'split'] } });
  const u = ar ? await undo(ar.body.card) : null;
  ok('a page delivery on the added row since: Undo is not offered', u && !(u.body.card && u.body.card.status === 'proposed' && u.body.card.id !== ar.body.card.id)
    && u.statusCode !== 200, u && [u.statusCode, u.body.error]);
  ok('  the row and the delivery stay', ((await byNumber(num)).splits || []).length === 1
    && (await byNumber(num)).lines.some(l => l.id === 'l130c' && l.split === (curb && curb.id)));

  // A Daily Tracking row under Curb naming the order: placed on the added row.
  const num2 = 'PO-0131';
  await seed('seed131', num2, [], []);
  await dailyRow('dt-131', num2, '20', '2026-12-06', 10);
  const add2 = await change({ po: num2, splits: { add: [{ job: 'Three Creeks Plaza', cost_code: 'Curb' }] } }, `add Three Creeks Plaza under Curb to ${num2}`);
  ok('the add card says the Daily Tracking delivery is listed under the new Curb row', proposed(add2)
    && /The 12\/6 Daily Tracking delivery \(10\) is listed under Three Creeks Plaza \(26-310\) · 03-300 \/ 20 Curb instead of/.test(itemsOf(add2.card)),
  add2.error || itemsOf(add2.card));
  const ar2 = add2.card ? await confirm(add2.card) : null;
  const o2 = await byNumber(num2);
  ok('(setup) confirmed: the Daily Tracking line is on the Curb row', ar2 && ar2.statusCode === 200
    && o2.lines.some(l => l.source === 'daily' && l.split === ((o2.splits || [])[0] || {}).id), o2.lines);
  const u2 = ar2 ? await undo(ar2.body.card) : null;
  ok('Undo is refused: the row has a Daily Tracking delivery on it now', u2 && u2.statusCode !== 200
    && /has a Daily Tracking delivery on it now, so Undo cannot take it off/.test(u2.body.error || ''), u2 && [u2.statusCode, u2.body.error]);

  // A row re-coded by a card, then a page delivery on it.
  const num3 = 'PO-0170';
  await seed('seed170', num3, [CURB_ROW('sp170c')], []);
  const rc = await change({ po: num3, splits: { change: [{ job: 'Three Creeks Plaza', current_sub_code: 'Curb', cost_code: 'Walls' }] } },
    `change the Three Creeks Plaza Curb row on ${num3} to Walls`);
  const rcr = rc.card ? await confirm(rc.card) : null;
  const c3 = clone(await byNumber(num3));
  c3.lines.push(LINE({ id: 'l170w', date: '2026-12-08', qty: '12', unit_cost: '125', split: 'sp170c' }));
  await pagePost(c3, { editedLineIds: ['l170w'], editedLineFields: { l170w: ['date', 'qty', 'unit_cost', 'split'] } });
  const wrow = (await byNumber(num3)).lines.find(l => l.id === 'l170w').po_row_id;
  const u3 = rcr ? await undo(rcr.body.card) : null;
  ok('a re-coded row with a page delivery on it since: Undo is not offered', u3 && u3.statusCode !== 200, u3 && [u3.statusCode, u3.body.error]);
  ok('  the page\'s delivery stays charged under Walls', codesOf(await rowById(wrow)) === 'tc|03-400|', await rowById(wrow));

  // A row re-pointed to another job, then a page delivery on it.
  const num4 = 'PO-0171';
  await seed('seed171', num4, [CURB_ROW('sp171c')], []);
  const rp = await change({ po: num4, splits: { change: [{ job: 'Three Creeks Plaza', current_sub_code: 'Curb', to_job: 'Glen Lot', cost_code: 'Curb' }] } },
    `change the Three Creeks Plaza Curb row on ${num4} to Glen Lot under Curb`);
  const rpr = rp.card ? await confirm(rp.card) : null;
  const c4 = clone(await byNumber(num4));
  c4.lines.push(LINE({ id: 'l171g', date: '2026-12-08', qty: '12', unit_cost: '125', split: 'sp171c' }));
  await pagePost(c4, { editedLineIds: ['l171g'], editedLineFields: { l171g: ['date', 'qty', 'unit_cost', 'split'] } });
  const u4 = rpr ? await undo(rpr.body.card) : null;
  ok('a re-pointed row with a page delivery on it since: Undo is not offered', u4 && u4.statusCode !== 200, u4 && [u4.statusCode, u4.body.error]);
  ok('  the delivery stays charged on Glen Lot', (await rowsOf(num4)).length === 1 && (await rowsOf(num4))[0].project_id === 'gl', await rowsOf(num4));

  // With nothing on it, Undo of a re-code is offered, and names the rows.
  const num5 = 'PO-0173';
  await seed('seed173', num5, [CURB_ROW('sp173c')], []);
  const rc5 = await change({ po: num5, splits: { change: [{ job: 'Three Creeks Plaza', current_sub_code: 'Curb', cost_code: 'Walls' }] } },
    `change the Three Creeks Plaza Curb row on ${num5} to Walls`);
  const r5 = rc5.card ? await confirm(rc5.card) : null;
  const u5 = r5 ? await undo(r5.body.card) : null;
  const card5 = u5 && u5.body.card;
  ok('with nothing on the row, Undo is offered', card5 && card5.status === 'proposed', u5 && [u5.statusCode, u5.body.error]);
  ok('  its card names the row by job and code, before and after (not "Other jobs 1 as before")',
    card5 && /Three Creeks Plaza \(26-310\) · 03-400 Walls/.test(flat(card5)) && /Three Creeks Plaza \(26-310\) · 03-300 \/ 20 Curb/.test(flat(card5))
      && !/Other jobs/.test(flat(card5)), card5 && card5.blocks);
  const uc5 = card5 && card5.status === 'proposed' ? await confirm(card5) : null;
  ok('  confirmed: the row is under Curb again', uc5 && uc5.statusCode === 200
    && ((await byNumber(num5)).splits || []).some(s => s.id === 'sp173c' && s.sub_code === '20' && s.cost_code === '03-300'), uc5 && uc5.body);

  // Undo offered with nothing on the row; a delivery reaches it before the
  // Undo card is confirmed: the confirm is refused, the delivery stays put.
  const num6 = 'PO-0174';
  await seed('seed174', num6, [CURB_ROW('sp174c')], []);
  const rc6 = await change({ po: num6, splits: { change: [{ job: 'Three Creeks Plaza', current_sub_code: 'Curb', cost_code: 'Walls' }] } },
    `change the Three Creeks Plaza Curb row on ${num6} to Walls`);
  const r6 = rc6.card ? await confirm(rc6.card) : null;
  const u6 = r6 ? await undo(r6.body.card) : null;
  const card6 = u6 && u6.body.card;
  ok('(setup) Undo of a re-code offered with nothing on the row', card6 && card6.status === 'proposed', u6 && [u6.statusCode, u6.body.error]);
  const c6 = clone(await byNumber(num6));
  c6.lines.push(LINE({ id: 'l174w', date: '2026-12-09', qty: '6', unit_cost: '125', split: 'sp174c' }));
  await pagePost(c6, { editedLineIds: ['l174w'], editedLineFields: { l174w: ['date', 'qty', 'unit_cost', 'split'] } });
  const w6 = (await byNumber(num6)).lines.find(l => l.id === 'l174w');
  const uc6 = card6 && card6.status === 'proposed' ? await confirm(card6) : null;
  ok('a delivery put on the row after Undo was offered: confirming the Undo is refused', uc6 && uc6.statusCode !== 200
    && ((await byNumber(num6)).splits || []).some(s => s.id === 'sp174c' && s.cost_code === '03-400'), uc6 && [uc6.statusCode, uc6.body.error || (uc6.body.card && uc6.body.card.status)]);
  ok('  that delivery stays charged under Walls', w6 && codesOf(await rowById(w6.po_row_id)) === 'tc|03-400|', w6 && await rowById(w6.po_row_id));
}

// ── 3. A code typed only as a number ────────────────────────────────────────
async function typedNumbers() {
  section('A sub code "typed" only as a quantity, price or date picks no row');
  const num = 'PO-0121';
  await seed('seed121', num, [CURB_ROW('sp121c')], []);
  const a = await change({ po: num, deliveries: { add: [{ date: '12/3', qty: 20, unit_cost: 125, sub_code: '20' }] } },
    `add the delivery on the attached ticket to ${num}: 20 yards at $125 on 12/3`,
    { attachments: [{ id: 'doc-1', title: 'Ticket 77', text: 'Keystone Concrete ticket 77 - Curb (sub 20) - 20 yd at $125.00 - 12/3' }] });
  ok('sub code "20" where the user typed "20 yards": a question, not a card on Curb', a.card && a.card.status === 'needs', a.error || a.card);
  const t = await change({ po: num, deliveries: { add: [{ date: '12/3', qty: 20, unit_cost: 125, sub_code: '20' }] } },
    `add a delivery to ${num} under sub 20: 20 yards at $125 on 12/3`);
  ok('typed as a code ("sub 20"): the Curb row is picked', proposed(t)
    && t.card.blocks[0].rows.some(r => r.key === 'delivery' && /03-300 \/ 20 Curb/.test(r.after)), t.error || t.card);

  const num2 = 'PO-0122';
  await seed('seed122', num2, [WALLS_ROW('sp122w')], []);
  const b = await change({ po: num2, deliveries: { add: [{ date: '12/3', qty: 400, unit_cost: 3, cost_code: '03-400' }] } },
    `add a delivery to ${num2}: 400 yards at $3 on 12/3 for Three Creeks Plaza`);
  ok('cost code "03-400" where the user typed "400 yards at $3": a question', b.card && b.card.status === 'needs', b.error || b.card);
  const b2 = await change({ po: num2, deliveries: { add: [{ date: '12/3', qty: 400, unit_cost: 3, cost_code: '03-400' }] } },
    `add a delivery to ${num2} under 03-400: 400 yards at $3 on 12/3`);
  ok('typed as a code ("under 03-400"): the Walls row is picked', proposed(b2), b2.error || b2.card);

  const num3 = 'PO-0123';
  await seed('seed123', num3, [CURB_ROW('sp123c')], [{ id: 'l123', date: '2026-12-03', qty: '20', unit_cost: '125' }]);
  const d = await change({ po: num3, deliveries: { edit: [{ delivery: '12/3', sub_code: '20' }] } },
    `move the 12/3 delivery on ${num3} to Three Creeks Plaza Curb`);
  ok('the code as a number, its description typed ("Curb"): the Curb row is picked, no question', proposed(d)
    && d.card.blocks[0].rows.some(r => r.key === 'delivery' && /03-300 \/ 20 Curb/.test(r.after)), d.error || d.card);

  const c = await propose('propose_purchase_order', { division: 'turf', job: 'Three Creeks Plaza', sub_code: '20', supplier: 'Keystone Concrete',
    deliveries: [{ date: '12/3', qty: 20, unit_cost: 125 }] },
  { message: 'make a PO to Keystone Concrete for Three Creeks Plaza: 20 yards at $125 on 12/3' });
  ok('a new order: sub code "20" from "20 yards" is not taken as its code',
    !(proposed(c) && c.card.blocks[0].rows.some(r => r.key === 'codes' && /03-300 \/ 20/.test(r.after))), c.error || c.card);
}

// ── 4. Restoring a delivery where it was charged ────────────────────────────
async function restoreWhereCharged() {
  section('A deleted delivery comes back where it was charged, or not at all');
  const del = async num => {
    const d = await propose('propose_delivery_delete', { division: 'turf', po: num, delivery: '12/3' }, { message: `delete the 12/3 delivery on ${num}` });
    return d.card ? confirm(d.card, { confirmText: num }) : null;
  };
  const restore = num => propose('propose_delivery_restore', { division: 'turf', po: num, delivery: '12/3' }, { message: `restore the 12/3 delivery on ${num}` });

  const num = 'PO-0150';
  await seed('seed150', num, [CURB_ROW('sp150c')], [{ id: 'l150c', date: '2026-12-03', qty: '40', unit_cost: '125', split: 'sp150c' }]);
  const d1 = await del(num);
  ok('(setup) the Curb delivery deleted', d1 && d1.statusCode === 200, d1 && d1.body);
  const rc = await change({ po: num, splits: { change: [{ job: 'Three Creeks Plaza', current_sub_code: 'Curb', cost_code: 'Walls' }] } },
    `change the Three Creeks Plaza Curb row on ${num} to Walls`);
  if (rc.card) await confirm(rc.card);
  ok('(setup) its row re-coded to Walls since', ((await byNumber(num)).splits || []).some(s => s.id === 'sp150c' && s.cost_code === '03-400'));
  const r1 = await restore(num);
  ok('restore after its row was re-coded: refused, not charged under Walls', !proposed(r1)
    && /charged to Three Creeks Plaza \(26-310\) under 03-300 \/ 20 Curb/.test(r1.error || '') && /is no longer on PO-0150/.test(r1.error || ''), r1.error || r1.card);

  const num2 = 'PO-0151';
  await seed('seed151', num2, [CURB_ROW('sp151c')], [{ id: 'l151c', date: '2026-12-03', qty: '40', unit_cost: '125', split: 'sp151c' }]);
  await del(num2);
  const rp = await change({ po: num2, splits: { change: [{ job: 'Three Creeks Plaza', current_sub_code: 'Curb', to_job: 'Glen Lot', cost_code: 'Curb' }] } },
    `change the Three Creeks Plaza Curb row on ${num2} to Glen Lot under Curb`);
  if (rp.card) await confirm(rp.card);
  const r2 = await restore(num2);
  ok('restore after its row was re-pointed to Glen Lot: refused, not charged to Glen Lot', !proposed(r2) && /is no longer on PO-0151/.test(r2.error || ''), r2.error || r2.card);

  // A supervisor re-coded the delivery's cost row in Daily Tracking: the row
  // it was on is unchanged, so it comes back there.
  const num3 = 'PO-0154';
  await seed('seed154', num3, [CURB_ROW('sp154c')], [{ id: 'l154c', date: '2026-12-03', qty: '40', unit_cost: '125', split: 'sp154c' }]);
  const r154 = (await byNumber(num3)).lines[0].po_row_id;
  await q("UPDATE daily_tracking SET cost_code = '03-400', sub_code = NULL WHERE company_code = $1 AND row_id = $2", [CO, r154]);
  await del(num3);
  const r3 = await restore(num3);
  ok('a delivery whose cost row a supervisor re-coded: restored onto its own (unchanged) Curb row', proposed(r3), r3.error || r3.card);
  const rr3 = proposed(r3) ? await confirm(r3.card) : null;
  const back = (await byNumber(num3)).lines.find(l => l.id === 'l154c');
  ok('  confirmed: on the Curb row, its new cost row under 03-300 / 20', rr3 && rr3.statusCode === 200 && back && back.split === 'sp154c'
    && codesOf(await rowById(back.po_row_id)) === 'tc|03-300|20', [rr3 && rr3.body, back]);
}

// ── 5. Job change and "+ sub code" cards say what happens to the rows ───────
async function cardsSayRows() {
  section('A job change and a "+ sub code" card say what happens to the deliveries\' rows');
  const num = 'PO-0160';
  await seed('seed160', num, [CURB_ROW('sp160c')], []);
  await dailyRow('dt-160', num, '10', '2026-12-06', 10);
  const c = await change({ po: num, set: { job: 'Glen Lot', cost_code: 'Flatwork' } }, `change ${num} to Glen Lot under Flatwork`);
  ok('(a card)', proposed(c), c.error || c.card);
  ok('the card does not say the Daily Tracking delivery comes off the order (the job is still on it, under Curb)',
    proposed(c) && !/come(s)? off the order/.test(flat(c.card)), c.card && [c.card.notes, itemsOf(c.card)]);
  ok('  it says the delivery is listed under the Curb row instead', proposed(c)
    && /The 12\/6 Daily Tracking delivery \(10\) is listed under Three Creeks Plaza \(26-310\) · 03-300 \/ 20 Curb instead of/.test(itemsOf(c.card)),
  c.card && itemsOf(c.card));
  const r = c.card ? await confirm(c.card) : null;
  const o = await byNumber(num);
  ok('  confirmed: that is where it is', r && r.statusCode === 200 && o.lines.some(l => l.source === 'daily' && l.split === 'sp160c'), o.lines);

  const num2 = 'PO-0152';
  await seed('seed152', num2, [{ id: 'sp152g', project_id: 'gl', cost_code: '', sub_code: '' }],
    [{ id: 'l152g', date: '2026-12-05', qty: '8', unit_cost: '125', split: 'sp152g' }]);
  const grow = (await byNumber(num2)).lines[0].po_row_id;
  const add = await change({ po: num2, splits: { add: [{ job: 'Glen Lot', cost_code: 'Curb' }] } }, `add Glen Lot under Curb to ${num2}`);
  ok('"+ sub code" onto a row waiting for its code says it re-codes that row\'s cost rows', proposed(add)
    && /Re-codes 1 Material cost row on Glen Lot \(26-322\) to 03-300 \/ 20 Curb/.test(itemsOf(add.card)), add.error || itemsOf(add.card));
  const ar = add.card ? await confirm(add.card) : null;
  ok('  confirmed: it does', ar && ar.statusCode === 200 && codesOf(await rowById(grow)) === 'gl|03-300|20', await rowById(grow));
}

// ── 6. Which delivery: two of one date and invoice on two codes ─────────────
async function whichDelivery() {
  section('"Which delivery?" on two deliveries of one date and invoice, on Flatwork and Curb');
  const num = 'PO-0300';
  await seed('seed300', num, [CURB_ROW('sp300c')], [
    { id: 'f300', date: '2026-12-05', qty: '1', unit_cost: '16000', invoice_num: 'KC-100' },
    { id: 'c300', date: '2026-12-05', qty: '1', unit_cost: '37000', invoice_num: 'KC-100', split: 'sp300c' }]);
  const t = await newThread('alex.r');
  const q1 = await propose('propose_delivery_delete', { division: 'turf', po: num, delivery: '12/05' }, { message: `delete the 12/05 delivery from ${num}`, thread: t });
  const ch = (q1.card && q1.card.needs && q1.card.needs.choices) || [];
  ok('a question, with two choices', q1.card && q1.card.status === 'needs' && ch.length === 2, q1.error || q1.card);
  ok('  each choice names its sub code', ch.some(c => /03-300 \/ 10 Flatwork/.test(c.label)) && ch.some(c => /03-300 \/ 20 Curb/.test(c.label)), ch);
  const curb = ch.find(c => /Curb/.test(c.label));
  const a1 = curb ? await propose('propose_delivery_delete', { division: 'turf', po: num, delivery: curb.value.replace(/^the /, '').replace(/ delivery$/, '') },
    { message: curb.value, thread: t }) : {};
  ok('the Curb choice sent back makes the card for that delivery (not the question again)', proposed(a1)
    && /\$37,000/.test(flat(a1.card.blocks)), a1.error || a1.card);

  const te = await newThread('alex.r');
  const e1 = await change({ po: num, deliveries: { edit: [{ delivery: '12/05', qty: 2 }] } }, `change the 12/05 delivery on ${num} to qty 2`, { thread: te });
  const ech = (e1.card && e1.card.needs && e1.card.needs.choices) || [];
  ok('an edit asks the same way, codes named', e1.card && e1.card.status === 'needs' && ech.some(c => /Curb/.test(c.label)) && ech.some(c => /Flatwork/.test(c.label)),
    e1.error || e1.card);
  const ecurb = ech.find(c => /Curb/.test(c.label));
  const e2 = ecurb ? await change({ po: num, deliveries: { edit: [{ delivery: ecurb.value.replace(/^the /, '').replace(/ delivery$/, ''), qty: 2 }] } },
    ecurb.value, { thread: te }) : {};
  ok('  its choice sent back makes the card', proposed(e2), e2.error || e2.card);

  const byCode = await propose('propose_delivery_delete', { division: 'turf', po: num, delivery: '12/05 Curb' }, { message: `delete the 12/05 Curb delivery from ${num}` });
  ok('"the 12/05 Curb delivery": the Curb one, no question', proposed(byCode) && /\$37,000/.test(flat(byCode.card.blocks)), byCode.error || byCode.card);
  const byAmt = await propose('propose_delivery_delete', { division: 'turf', po: num, delivery: '12/05 $16,000' }, { message: `delete the 12/05 $16,000 delivery from ${num}` });
  ok('"the 12/05 $16,000 delivery": the Flatwork one', proposed(byAmt) && /\$16,000/.test(flat(byAmt.card.blocks)) && !/\$37,000/.test(flat(byAmt.card.blocks)),
    byAmt.error || byAmt.card);
  const byLabelOnly = curb ? await propose('propose_delivery_delete', { division: 'turf', po: num, delivery: curb.label },
    { message: `delete the 12/05 delivery from ${num}` }) : {};
  ok('the Curb choice\'s label from the model, the user having typed only the date: still a question', byLabelOnly.card && byLabelOnly.card.status === 'needs',
    byLabelOnly.error || byLabelOnly.card);
  const fromDoc = await propose('propose_delivery_delete', { division: 'turf', po: num, delivery: '12/05', cost_code: '03-300', sub_code: '20' },
    { message: `delete the 12/05 delivery from ${num}` });
  ok('a code the user did not type does not pick one: still a question', fromDoc.card && fromDoc.card.status === 'needs', fromDoc.error || fromDoc.card);
}

// ── 7. What a save is told it dropped ───────────────────────────────────────
async function droppedAnswers() {
  section('A save carrying a delivery deleted since: what its answer names');
  const num = 'PO-0310';
  await seed('seed310', num, [CURB_ROW('sp310c')], [
    { id: 'f310', date: '2026-12-08', qty: '20', unit_cost: '31', invoice_num: 'KC-200' },
    { id: 'c310', date: '2026-12-08', qty: '12', unit_cost: '31', invoice_num: 'KC-200', split: 'sp310c' }]);
  await seed('seed311', 'PO-0311', [], []);
  const tab = clone(await byNumber(num));
  const listTab = clone(await list('turf'));
  const base = (await q('SELECT updated_at FROM app_data WHERE key = $1', [LIST_KEY('turf')]))[0].updated_at;
  // Deleted elsewhere: the Curb delivery, and the whole of PO-0311.
  const gone = clone(tab); gone.lines = gone.lines.filter(l => l.id !== 'c310');
  const d = await page('POST', '/api/purchase-orders?division=turf', { purchaseOrder: gone, editedFields: [], editedLineIds: [], editedLineFields: {},
    deletedLineIds: ['c310'] }, 'alex.r');
  const dd = await page('DELETE', '/api/purchase-orders?division=turf&id=seed311', null, 'alex.r');
  ok('(setup) the Curb delivery and PO-0311 deleted', d.statusCode === 200 && dd.statusCode === 200, [d.body, dd.body]);

  const p1 = await pagePost(Object.assign(clone(tab), { lines: tab.lines.map(l => (l.id === 'f310' ? Object.assign({}, l, { qty: '22' }) : l)) }),
    { editedLineIds: ['f310'], editedLineFields: { f310: ['qty'] } });
  const dl = (p1.body && p1.body.dropped && p1.body.dropped.lines) || [];
  ok('purchasing save editing the Flatwork delivery: the Curb one is named with its date, invoice and row',
    dl.length === 1 && dl[0].lineId === 'c310' && dl[0].date === '2026-12-08' && dl[0].invoice_num === 'KC-200'
      && dl[0].project_id === TC && dl[0].cost_code === '03-300' && dl[0].sub_code === '20' && dl[0].deletedBy === 'alex.r', dl);
  ok('  and as not edited by this save (the change to Flatwork was kept)', dl.length === 1 && dl[0].edited === false, dl);
  const p2 = await pagePost(Object.assign(clone(tab), { lines: tab.lines.map(l => (l.id === 'c310' ? Object.assign({}, l, { qty: '14' }) : l)) }),
    { editedLineIds: ['c310'], editedLineFields: { c310: ['qty'] } });
  const dl2 = (p2.body && p2.body.dropped && p2.body.dropped.lines) || [];
  ok('purchasing save editing the deleted Curb delivery itself: edited', dl2.length === 1 && dl2[0].edited === true, dl2);

  const put = (edits, fields) => page('PUT', '/api/purchase-orders?division=turf', { purchaseOrders: listTab, baseUpdatedAt: new Date(base).toISOString(),
    editedFields: fields || {}, editedLineFields: edits, deletedLineIds: {}, deletedOrderIds: [] }, 'sam.t');
  const s1 = await put({ seed310: { f310: ['qty'] } });
  const pl = (s1.body && s1.body.dropped && s1.body.dropped.lines) || [];
  const po = (s1.body && s1.body.dropped && s1.body.dropped.orders) || [];
  ok('job page list save: the dropped delivery carries its date, invoice and row', s1.statusCode === 200 && pl.length === 1 && pl[0].lineId === 'c310'
    && pl[0].date === '2026-12-08' && pl[0].invoice_num === 'KC-200' && pl[0].cost_code === '03-300' && pl[0].sub_code === '20' && pl[0].project_id === TC,
  [s1.statusCode, s1.body && s1.body.dropped]);
  ok('  not edited by this save', pl.length === 1 && pl[0].edited === false, pl);
  ok('  the deleted order it carried, untouched by this save: not edited', po.length === 1 && po[0].id === 'seed311' && po[0].edited === false, po);
  const s2 = await put({ seed310: { c310: ['qty'] } }, { seed311: ['title'] });
  const pl2 = (s2.body && s2.body.dropped && s2.body.dropped.lines) || [];
  const po2 = (s2.body && s2.body.dropped && s2.body.dropped.orders) || [];
  ok('  a save that edited them: both edited', pl2.length === 1 && pl2[0].edited === true && po2.length === 1 && po2[0].edited === true, s2.body && s2.body.dropped);
}

// ── 8. The 409 for a cost row that went with a delivery ─────────────────────
async function rowGoneWithDelivery() {
  section('A write of a cost row removed with a delivery, or with its order');
  const num = 'PO-0320';
  await seed('seed320', num, [CURB_ROW('sp320c')], [
    { id: 'f320', date: '2026-12-08', qty: '20', unit_cost: '31', invoice_num: 'KC-300' },
    { id: 'c320', date: '2026-12-08', qty: '12', unit_cost: '31', invoice_num: 'KC-300', split: 'sp320c' }]);
  const o = await byNumber(num);
  const crow = o.lines.find(l => l.id === 'c320').po_row_id;
  const row = (await q('SELECT * FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, crow]))[0];
  const d = await propose('propose_delivery_delete', { division: 'turf', po: num, delivery: '12/08 12' }, { message: `delete the 12/08 12 delivery from ${num}` });
  const dr = d.card ? await confirm(d.card, { confirmText: num }) : null;
  ok('(setup) the Curb delivery deleted, the order stays', dr && dr.statusCode === 200 && (await byNumber(num)).lines.map(l => l.id).join() === 'f320', dr && dr.body);
  const w = await rowPut(crow, { projectId: TC, row: { id: crow, date: '2026-12-08', field_type: 'Material', cost_code: '03-300', sub_code: '20',
    material: 'Ready mix', supplier: 'Keystone Concrete', po_num: num, units_purchased: 12, unit_cost: 31, material_cost: 372, quantity: 11 } });
  ok('the write is 409, removed with the order\'s delivery', w.statusCode === 409 && w.body.removedWith === 'po', [w.statusCode, w.body]);
  ok('  it says so: "removed with the 12/8 delivery (KC-300) on PO-0320"', /removed with the 12\/8 delivery \(KC-300\) on PO-0320$/.test(w.body.error || ''), w.body);

  const frow = o.lines.find(l => l.id === 'f320').po_row_id;
  const x = await page('DELETE', '/api/purchase-orders?division=turf&id=seed320', null, 'alex.r');
  const w2 = await rowPut(frow, { projectId: TC, row: { id: frow, date: '2026-12-08', field_type: 'Material', cost_code: '03-300', sub_code: '10',
    po_num: num, units_purchased: 20, unit_cost: 31, material_cost: 620, quantity: 0 } });
  ok('a row that went with the whole order still says "removed with PO-0320"', x.statusCode === 200 && w2.statusCode === 409
    && w2.body.error === 'This cost row was removed with PO-0320', [x.statusCode, w2.statusCode, w2.body]);
  void row;
}

// ── 9. A job page's write of a raised row from a copy behind a re-code ──────
async function staleRowCodes() {
  section('A raised cost row written whole from a job page copy that missed a re-code of its delivery');
  const num = 'PO-0330';
  await seed('seed330', num, [CURB_ROW('sp330c'), WALLS_ROW('sp330w')],
    [{ id: 'c330', date: '2026-12-08', qty: '12', unit_cost: '31', invoice_num: 'KC-330', split: 'sp330c' }]);
  const rowId = (await byNumber(num)).lines[0].po_row_id;
  const mv = await change({ po: num, deliveries: { edit: [{ delivery: '12/8', job: 'Three Creeks Plaza', cost_code: 'Walls' }] } },
    `move the 12/8 delivery on ${num} to Three Creeks Plaza Walls`);
  const mr = mv.card ? await confirm(mv.card) : null;
  ok('(setup) moved to Walls: the row is re-coded to 03-400', mr && mr.statusCode === 200 && codesOf(await rowById(rowId)) === 'tc|03-400|', await rowById(rowId));
  const stale = { id: rowId, date: '2026-12-08', field_type: 'Material', cost_code: '03-300', sub_code: '20', material: 'Ready mix',
    supplier: 'Keystone Concrete', po_num: num, units_purchased: 12, unit_cost: 31, material_cost: 372, quantity: 11 };
  const w = await rowPut(rowId, { projectId: TC, row: stale, poJob: { orderId: 'seed330', lineId: 'c330', project_id: TC, cost_code: '03-300', sub_code: '20' } });
  const r = await rowById(rowId);
  ok('the page\'s copy of the order still had it on Curb: the row keeps 03-400, the rest of the write lands',
    w.statusCode === 200 && codesOf(r) === 'tc|03-400|' && Number(r.quantity) === 11, [w.statusCode, w.body, r]);
  ok('  the answer says which codes were kept', w.body && w.body.codesKept && w.body.codesKept.cost_code === '03-400' && w.body.codesKept.sub_code === '', w.body);
  const fresh = Object.assign({}, stale, { cost_code: '03-300', sub_code: '10', quantity: 12 });
  const w2 = await rowPut(rowId, { projectId: TC, row: fresh, poJob: { orderId: 'seed330', lineId: 'c330', project_id: TC, cost_code: '03-400', sub_code: '' } });
  ok('a page whose copy is current re-codes the row (a supervisor\'s re-code stands)', w2.statusCode === 200 && codesOf(await rowById(rowId)) === 'tc|03-300|10'
    && !(w2.body && w2.body.codesKept), [w2.body, await rowById(rowId)]);
  const w3 = await rowPut(rowId, { projectId: TC, row: Object.assign({}, stale, { cost_code: '03-300', sub_code: '20' }) });
  ok('a row re-coded away from its order\'s codes since: a page that says nothing writes the codes it sends', w3.statusCode === 200
    && codesOf(await rowById(rowId)) === 'tc|03-300|20', await rowById(rowId));

  // A tab still running a build from before poJob (it sends none), its copy
  // of the row from before the order moved the delivery to Walls.
  const num2 = 'PO-0331';
  await seed('seed331', num2, [CURB_ROW('sp331c'), WALLS_ROW('sp331w')],
    [{ id: 'c331', date: '2026-12-08', qty: '12', unit_cost: '31', invoice_num: 'KC-331', split: 'sp331c' }]);
  const row2 = (await byNumber(num2)).lines[0].po_row_id;
  const stored = (await q('SELECT * FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, row2]))[0];
  const copy = { id: row2, date: '2026-12-08', field_type: 'Material', cost_code: '03-300', sub_code: '20', material: stored.material || '',
    supplier: stored.supplier || '', po_num: num2, units_purchased: 12, unit_cost: 31, material_cost: 372, quantity: 0 };
  const mv2 = await change({ po: num2, deliveries: { edit: [{ delivery: '12/8', job: 'Three Creeks Plaza', cost_code: 'Walls' }] } },
    `move the 12/8 delivery on ${num2} to Three Creeks Plaza Walls`);
  const mr2 = mv2.card ? await confirm(mv2.card) : null;
  ok('(setup) moved to Walls: the row is re-coded to 03-400', mr2 && mr2.statusCode === 200 && codesOf(await rowById(row2)) === 'tc|03-400|', await rowById(row2));
  const o1 = await rowPut(row2, { projectId: TC, row: Object.assign({}, copy, { quantity: 9 }) });
  const k1 = await rowById(row2);
  ok('an old tab\'s Daily Tracking edit (installed 9) from its copy under Curb: the row keeps Walls, the 9 lands', o1.statusCode === 200
    && codesOf(k1) === 'tc|03-400|' && Number(k1.quantity) === 9, [o1.statusCode, o1.body, k1]);
  ok('  the answer says which codes were kept', o1.body && o1.body.codesKept && o1.body.codesKept.cost_code === '03-400', o1.body);
  const o2 = await rowPut(row2, { projectId: TC, row: Object.assign({}, copy, { quantity: 9, cost_code: '03-300', sub_code: '10' }) });
  ok('an old tab\'s re-code alone (nothing else on the row changed): it stands', o2.statusCode === 200
    && codesOf(await rowById(row2)) === 'tc|03-300|10' && !(o2.body && o2.body.codesKept), [o2.body, await rowById(row2)]);
}

const run = async fn => {
  try { await fn(); } catch (err) { failed++; sqlHook = null; console.log('  \u2717 threw: ' + (err && err.stack || err)); }
};

(async () => {
  try {
    await setUp();
    for (const fn of [interrupted, undoAfterDeliveries, typedNumbers, restoreWhereCharged, cardsSayRows, whichDelivery,
      droppedAnswers, rowGoneWithDelivery, staleRowCodes]) await run(fn);
  } finally {
    sqlHook = null;
    await cleanUp().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
