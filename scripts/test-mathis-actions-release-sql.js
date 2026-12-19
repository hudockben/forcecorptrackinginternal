#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards: the clean-up of an interrupted card, and the other
 * edges found after build 1 — against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-actions-release-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers (api/ai/mathis.js with a stand-in model,
 * api/ai/mathis-actions.js, api/purchase-orders.js, the sweep) with the neon
 * driver swapped for this pool, and a hook before every statement so a second
 * request can be made to land at an exact point of the first. The stand-in
 * model never reaches the network; the key below is a placeholder.
 *
 * Covers:
 *   - the sweep, or Cancel in another tab, against "Confirm again" on the same
 *     interrupted card: whichever claims the card first goes ahead, and an
 *     order stored as done always keeps the cost row its delivery names;
 *   - an interrupted edit that moved a delivery's job, an interrupted move
 *     and an interrupted delivery restore: Cancel or the sweep takes off the
 *     row the attempt raised, so no delivery is charged to two jobs;
 *   - a restore never puts back a copy of an order that lives on in another
 *     division (the cleared leftover of a half-landed move);
 *   - Mathis's next PO number skips retired numbers instead of jumping past a
 *     mistyped one on a job row;
 *   - a choice button's text (a job's name) opens only its question's kind;
 *   - a page save whose mirror write lands just after a delete of the same
 *     order leaves no mirror row for GET to list the deleted order from.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-actions-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
process.env.CRON_SECRET = 'sweep-secret';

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

// ── The stand-in model ──────────────────────────────────────────────────────
const sdkPath = require.resolve('@anthropic-ai/sdk');
const sent = [];
let script = null;   // (body, callIndex) => { text, tools:[{name,input}], stop }
let callIndex = 0;
function* eventsFor(turn) {
  yield { type: 'message_start', message: {} };
  let index = 0;
  yield { type: 'content_block_start', index, content_block: { type: 'thinking' } };
  yield { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: 'considering' } };
  yield { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig-abc' } };
  yield { type: 'content_block_stop', index };
  index++;
  if (turn.text) {
    yield { type: 'content_block_start', index, content_block: { type: 'text' } };
    yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: turn.text } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  for (let i = 0; i < (turn.tools || []).length; i++) {
    const t = turn.tools[i];
    yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `tu_${i}_${index}`, name: t.name } };
    const json = JSON.stringify(t.input || {});
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(0, 5) } };
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(5) } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  yield { type: 'message_delta', delta: { stop_reason: turn.stop || 'end_turn' } };
  yield { type: 'message_stop' };
}
function FakeAnthropic() {
  this.messages = {
    create: (body) => {
      sent.push(body);
      const turn = script ? script(body, callIndex++) : { text: 'ok', stop: 'end_turn' };
      const gen = eventsFor(turn);
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const jwt      = require('jsonwebtoken');
const poSync   = require(path.join(ROOT, 'api/lib/po-sync.js'));
const auth     = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx     = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const poHandler = require(path.join(ROOT, 'api/purchase-orders.js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler = require(path.join(ROOT, 'api/ai/mathis.js'));
const sweepHandler = require(path.join(ROOT, 'api/cron/mathis-actions-sweep.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const clone = o => JSON.parse(JSON.stringify(o));
const section = t => console.log('\n' + t);

const CO = 'MATHRELX';
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-17';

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
  await q('DELETE FROM mathis_usage WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM mathis_gaps WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

const PEOPLE = {
  // division admin in every PO division
  'alex.r':   { roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', quarry: 'admin', purchase_orders: 'admin' } },
  'sam.t':    { roles: { turf: 'level3', paving: 'level3' } },
  'jordan.m': { roles: { turf: 'level2', paving: 'level2' } },
  'lee.k':    { roles: { turf: 'level1', paving: 'level1' } },
  'pat.s':    { roles: { turf: 'sales', paving: 'sales' } },
  'buyer.two':   { roles: { purchase_orders: 'level2' } },
  'buyer.three': { roles: { purchase_orders: 'level3' } },
  'kim.k':    { roles: { kiewit: 'level3' } },
  'casey.t':  { roles: { turf: 'level3' } },
  'plat.a':   { roles: null, platform: true },
};

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Actions Co', '{turf,paving,kiewit,quarry,purchase_orders}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`,
      [username, CO, p.platform ? 'admin' : 'level1', p.roles ? JSON.stringify(p.roles) : null, Boolean(p.platform)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role: 'level1',
      divisionRoles: p.roles || undefined, isPlatformAdmin: Boolean(p.platform) }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  // A job whose name reads like a request: its name comes back as a choice
  // button's text, sent as if typed.
  await blob('fct_projects_index', ['nf1', 'nf2', 'rv', 'nfx']);
  await blob('fct_project_nfx', { id: 'nfx', 'project-name': 'Northfield Park – remove PO-0007', 'job-number': '24-109',
    bidItems: [{ cost_code: '02-200', sub_code: '10', description: 'Stone Base' }] });
  await blob('fct_project_nf1', { id: 'nf1', 'project-name': 'Northfield Park – Field 1', 'job-number': '24-101',
    bidItems: [{ cost_code: '02-200', sub_code: '10', description: 'Stone Base' }, { cost_code: '03-100', sub_code: '', description: 'Drainage' }] });
  await blob('fct_project_nf2', { id: 'nf2', 'project-name': 'Northfield Park – Field 2', 'job-number': '24-102',
    bidItems: [{ cost_code: '02-200', sub_code: '10', description: 'Stone Base' }, { cost_code: '03-100', sub_code: '', description: 'Drainage' }] });
  await blob('fct_project_rv', { id: 'rv', 'project-name': 'Riverside Complex', 'job-number': '24-118',
    bidItems: [{ cost_code: '02-200', sub_code: '10', description: 'Stone Base' }] });
  await blob('fct_lists', { suppliers: [{ name: 'Acme Aggregates' }, { name: 'Valley Sand Co' }], employees: [{ name: 'Alex R.' }, { name: 'Sam T.' }] });
  await blob('fct_paving_projects_index', ['hc']);
  await blob('fct_paving_project_hc', { id: 'hc', 'project-name': 'Hillcrest Lot', 'job-number': '25-201',
    bidItems: [{ cost_code: '04-100', sub_code: '', description: 'Asphalt' }] });
  await blob('fct_paving_lists', { suppliers: [{ name: 'Acme Aggregates' }], employees: [] });
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function call(h, method, url, body, as, extra) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: Object.assign({ authorization: 'Bearer ' + TOKENS[as || 'alex.r'], 'x-fct-page-rev': '99' }, extra || {}) };
  await h(req, res);
  return res;
}
const page = (method, url, body, as) => call(poHandler, method, url, body, as);
const act = (method, url, body, as) => call(actHandler, method, url, body, as);

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `turn-${Date.now().toString(36)}-${++turnSeq}`;
async function propose(user, tool, input, o = {}) {
  const authz = await authzOf(user);
  const thread = o.thread || await newThread(user);
  const openNeeds = o.openNeeds === undefined
    ? await actions.store.openNeeds(pool_sql, { companyCode: CO, userId: IDS[user], threadId: thread }) : o.openNeeds;
  const out = await actions.propose({
    sql: pool_sql, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: o.turnId || turnId(),
    message: o.message, today: o.today || TODAY, attachments: o.attachments || [], openNeeds,
  }, tool, input);
  return Object.assign(out, { thread });
}
const pool_sql = makeSql(pool);

async function list(division) {
  const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_purchase_orders:${division}`]);
  return r.length && Array.isArray(r[0].value) ? r[0].value : [];
}
async function setList(division, l) {
  await q(`INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
  [`${CO}:fct_purchase_orders:${division}`, JSON.stringify(l)]);
}
async function rowsOn(project) {
  return q('SELECT row_id, project_id, po_num, units_purchased, unit_cost, cost_code, sub_code FROM daily_tracking WHERE company_code = $1 AND project_id = $2 ORDER BY row_id', [CO, project]);
}
async function actionRow(id) { return (await q('SELECT * FROM mathis_actions WHERE id = $1', [id]))[0]; }
async function logOf(id) { return q('SELECT event, user_id, username, division, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
const confirm = (user, card, extra) => act('POST', '/api/ai/mathis-actions', Object.assign({ op: 'confirm', id: card.id, thread: card.thread }, extra || {}), user);
const flat = c => JSON.stringify(c);
const itemsOf = c => (c && c.sections || []).map(x => x.items.join('\n')).join('\n');

function order(o) {
  return Object.assign({ id: 'o' + Math.random().toString(36).slice(2, 10), po_number: '', title: '', supplier: '', status: 'pending',
    date_created: '2026-12-01', project_id: '', cost_code: '', sub_code: '', notes: '', lines: [] }, o);
}
async function pagePost(division, po, as, extra) {
  return page('POST', `/api/purchase-orders?division=${division}`, Object.assign({ purchaseOrder: po }, extra || {}), as || 'alex.r');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const sweepNow = () => call(sweepHandler, 'GET', '/api/cron/mathis-actions-sweep', null, null, { authorization: 'Bearer sweep-secret' });
const cancelCard = (card, as) => act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: card.thread }, as || 'alex.r');
const backdate = id => q("UPDATE mathis_actions SET confirmed_at = NOW() - INTERVAL '2 hours' WHERE id = $1", [id]);
const rowsByNum = (project, num) => q('SELECT row_id FROM daily_tracking WHERE company_code = $1 AND project_id = $2 AND po_num = $3', [CO, project, num]);
const rowTomb = id => q("SELECT via FROM record_tombstones WHERE company_code = $1 AND kind = 'daily_row' AND record_id = $2", [CO, id]);
const storedItem = async id => (await q('SELECT * FROM mathis_action_items WHERE action_id = $1 ORDER BY seq', [id]))[0];

/** The division's order-list write fails once (a dropped connection, the function dying) — after the rows were written. */
function failListWriteOnce(division) {
  let done = false;
  sqlHook = async (text, values) => {
    if (done) return;
    if (/(UPDATE|INSERT INTO) app_data/.test(text) && values.some(v => v === `${CO}:fct_purchase_orders:${division}`)) {
      done = true;
      throw new Error('simulated: connection reset during the list write');
    }
  };
}

/** A create card whose first attempt died after its cost row and before the list: interrupted. */
async function interruptedCreate(title, thread, ago) {
  const p = await propose('alex.r', 'propose_purchase_order', { division: 'turf', job: 'Riverside Complex', cost_code: 'Stone Base', title,
    deliveries: [{ date: '12/10', qty: 7, unit_cost: 9 }] },
  { message: `make a turf PO for ${title} on Riverside Complex under Stone Base: 7 tons at $9 on 12/10`, thread });
  const po = (await storedItem(p.card.id)).request.call.body.purchaseOrder;
  const rowId = poSync.derivedRowId(p.card.id, po.id, po.lines[0].id);
  await q(`INSERT INTO daily_tracking (row_id, company_code, division, project_id, date, field_type, po_num, units_purchased, unit_cost, material_cost, cost_code, sub_code)
           VALUES ($1, $2, 'turf', 'rv', '2026-12-10', 'Material', $3, 7, 9, 63, '02-200', '10')`, [rowId, CO, po.po_number]);
  await q(`UPDATE mathis_actions SET status = 'interrupted', confirmed_at = NOW() - $2::interval, confirmed_by = user_id, attempts = 1 WHERE id = $1`,
    [p.card.id, ago || '1 minute']);
  return { p, po, rowId };
}

// ── 1. The clean-up against "Confirm again" ─────────────────────────────────
async function cleanUpVsConfirm() {
  section('The sweep against "Confirm again" on the same interrupted create');
  await pagePost('turf', order({ id: 'seed1', po_number: 'PO-0100', title: 'Seed', project_id: 'rv', cost_code: '02-200', sub_code: '10' }));
  const t = await newThread('alex.r');
  const a = await interruptedCreate('mulch', t, '2 hours');
  // The cron reads its list; the user presses "Confirm again" just after, and
  // the sweep reaches the card while that confirm is between its row write
  // and its order-list write.
  const snap = await actions.store.releasableRows(pool_sql);
  ok('(setup) the sweep has read the interrupted card as releasable', snap.some(r => r.id === a.p.card.id));
  const realReleasable = actions.store.releasableRows;
  actions.store.releasableRows = async () => { actions.store.releasableRows = realReleasable; return snap; };
  let fired = false, inHook = false;
  sqlHook = async (text, values) => {
    if (fired || inHook) return;
    if (!(/(UPDATE|INSERT INTO) app_data/.test(text) && values.some(v => v === `${CO}:fct_purchase_orders:turf`)
      && values.some(v => typeof v === 'string' && v.includes(String(a.po.id))))) return;
    fired = true; inHook = true;
    try { await actions.execute.sweep(pool_sql); } finally { inHook = false; }
  };
  const again = await confirm('alex.r', a.p.card);
  sqlHook = null;
  actions.store.releasableRows = realReleasable;
  ok('(the sweep ran between the confirm\'s row write and its list write)', fired);
  const stored = (await list('turf')).find(o => o.id === a.po.id);
  const row = await q('SELECT row_id FROM daily_tracking WHERE company_code = $1 AND row_id = $2', [CO, a.rowId]);
  const st = await actionRow(a.p.card.id);
  ok('the confirm that claimed the card first wins: done, the order stored', again.statusCode === 200 && again.body.card.status === 'done'
    && st.status === 'done' && Boolean(stored), [again.statusCode, again.body.card && again.body.card.status, st.status, Boolean(stored)]);
  ok('  and its delivery keeps its cost row on the job', row.length === 1 && stored && stored.lines[0].po_row_id === a.rowId,
    { row: row.length, link: stored && stored.lines[0].po_row_id });
  ok('  the row was never tombstoned, and the card was never released', !(await rowTomb(a.rowId)).length
    && !(await logOf(a.p.card.id)).some(e => e.event === 'released'), (await logOf(a.p.card.id)).map(e => e.event));
  const ed = await pagePost('turf', Object.assign(clone(stored), { notes: 'checked' }), 'alex.r', { editedFields: ['notes'] });
  ok('  a later page edit leaves the job charged once', ed.statusCode === 200 && (await rowsByNum('rv', a.po.po_number)).length === 1,
    await rowsByNum('rv', a.po.po_number));

  section('Cancel in one tab against "Confirm again" in another');
  const b = await interruptedCreate('bark', t);
  // Cancel has claimed the card and is about to take its rows off when the
  // other tab's Confirm again arrives; the clean-up goes on once that confirm
  // has tried to claim the card.
  let confirmP = null, sawClaim = false, afterClaim = null, released = false;
  sqlHook = async (text) => {
    if (released) return;
    if (!confirmP && /DELETE FROM daily_tracking dt/.test(text)) {
      const claimTried = new Promise(r => { afterClaim = r; });
      confirmP = confirm('alex.r', b.p.card);
      await Promise.race([claimTried, sleep(5000)]);
      released = true;
      return;
    }
    if (confirmP && sawClaim && afterClaim) afterClaim();
    if (confirmP && /SET status = 'executing'/.test(text)) sawClaim = true;
  };
  const cx = await cancelCard(b.p.card);
  const again2 = confirmP ? await confirmP : null;
  sqlHook = null;
  ok('(the confirm arrived while the cancel was taking the rows off)', Boolean(confirmP) && sawClaim);
  const stB = await actionRow(b.p.card.id);
  ok('the cancel that claimed the card first wins: cancelled', cx.statusCode === 200 && cx.body.card.status === 'cancelled' && stB.status === 'cancelled',
    [cx.statusCode, cx.body.card && cx.body.card.status, stB.status]);
  ok('  the other tab\'s confirm is answered cancelled, not run', again2 && again2.body.card && again2.body.card.status === 'cancelled'
    && !(await logOf(b.p.card.id)).some(e => e.event === 'confirmed' || e.event === 'executed'),
  [again2 && again2.statusCode, again2 && again2.body.card && again2.body.card.status, (await logOf(b.p.card.id)).map(e => e.event)]);
  ok('  nothing stored, and the row the first attempt raised is gone', !(await list('turf')).some(o => o.id === b.po.id)
    && !(await q('SELECT 1 FROM daily_tracking WHERE row_id = $1', [b.rowId])).length);
  ok('  the card says what happened', /Cancelled: 1 cost row the interrupted attempt had raised came off\. Nothing was saved\./.test(cx.body.card.result && cx.body.card.result.message || ''),
    cx.body.card.result);

  section('A clean-up that died part way is finished by the sweep');
  const c = await interruptedCreate('stone dust', t);
  await q("UPDATE mathis_actions SET status = 'releasing', finished_at = NOW() - INTERVAL '10 minutes' WHERE id = $1", [c.p.card.id]);
  const rd = await act('GET', `/api/ai/mathis-actions?id=${c.p.card.id}&thread=${t}`);
  ok('meanwhile the card reads as being saved: nothing on it can be pressed', rd.body.card && rd.body.card.status === 'executing', rd.body.card && rd.body.card.status);
  const cf = await confirm('alex.r', c.p.card);
  ok('  and a confirm does not run it', cf.statusCode === 202 && !(await logOf(c.p.card.id)).some(e => e.event === 'confirmed'), cf.statusCode);
  const sw = await sweepNow();
  ok('the sweep takes it over: its row comes off and the card is cancelled', sw.statusCode === 200 && (await actionRow(c.p.card.id)).status === 'cancelled'
    && !(await q('SELECT 1 FROM daily_tracking WHERE row_id = $1', [c.rowId])).length, sw.body);
  const fresh = await interruptedCreate('cones', t);
  await q("UPDATE mathis_actions SET status = 'releasing', finished_at = NOW() WHERE id = $1", [fresh.p.card.id]);
  await sweepNow();
  ok('  but never one another clean-up is running now', (await actionRow(fresh.p.card.id)).status === 'releasing'
    && (await q('SELECT 1 FROM daily_tracking WHERE row_id = $1', [fresh.rowId])).length === 1);
  await q("UPDATE mathis_actions SET status = 'interrupted' WHERE id = $1", [fresh.p.card.id]);
  await cancelCard(fresh.p.card);
}

// ── 2. Every card that raises rows is cleaned up ────────────────────────────
async function everyKindReleased() {
  section('An interrupted edit that moved a delivery\'s job: Cancel takes off its new row');
  await pagePost('turf', order({ id: 'ed1', po_number: 'PO-0300', title: 'Stone', supplier: 'Acme Aggregates', project_id: 'nf1',
    cost_code: '02-200', sub_code: '10', lines: [{ id: 'ed1-l1', date: '2026-12-05', qty: 10, unit_cost: 20 }] }));
  const t = await newThread('alex.r');
  const e = await propose('alex.r', 'propose_purchase_order_change', { division: 'turf', po: 'PO-0300', set: { job: 'Northfield Park – Field 2', cost_code: 'Stone Base' } },
    { message: 'change PO-0300 to Northfield Park – Field 2 under Stone Base', thread: t });
  ok('(setup) an edit card moving the order\'s job', e.card && e.card.status === 'proposed', e.error || e.card);
  failListWriteOnce('turf');
  const c1 = await confirm('alex.r', e.card);
  sqlHook = null;
  const raised = await rowsByNum('nf2', 'PO-0300');
  ok('(setup) the attempt died after raising the row on Field 2: interrupted, the delivery charged to both jobs',
    c1.body.card && c1.body.card.status === 'interrupted' && raised.length === 1 && (await rowsByNum('nf1', 'PO-0300')).length === 1,
    [c1.statusCode, c1.body.card && c1.body.card.status, raised.length]);
  const cx = await cancelCard(e.card);
  const stored = (await list('turf')).find(o => o.id === 'ed1');
  ok('Cancel: cancelled, and the row it raised on Field 2 is gone (tombstoned)', cx.statusCode === 200 && cx.body.card.status === 'cancelled'
    && !(await rowsByNum('nf2', 'PO-0300')).length && (await rowTomb(raised[0] && raised[0].row_id)).length === 1,
  [cx.statusCode, cx.body.card && cx.body.card.status, await rowsByNum('nf2', 'PO-0300')]);
  ok('  the order is as it was, on Field 1, with its own row', stored && stored.project_id === 'nf1' && (await rowsByNum('nf1', 'PO-0300')).length === 1
    && stored.lines[0].po_row_id === (await rowsByNum('nf1', 'PO-0300'))[0].row_id, stored);

  section('An interrupted move: the sweep takes off the row it raised in the other division');
  await pagePost('turf', order({ id: 'mv1', po_number: 'PO-0310', title: 'Binder', supplier: 'Acme Aggregates', project_id: 'nf1',
    cost_code: '02-200', sub_code: '10', lines: [{ id: 'mv1-l1', date: '2026-12-05', qty: 4, unit_cost: 50 }] }));
  const m = await propose('alex.r', 'propose_purchase_order_change', { division: 'turf', po: 'PO-0310', move_to_division: 'paving',
    move_job: { job: 'Hillcrest Lot', cost_code: 'Asphalt' } }, { message: 'move PO-0310 to paving on Hillcrest Lot under Asphalt', thread: t });
  ok('(setup) a move card onto a Paving job', m.card && m.card.kind === 'po.move', m.error || m.card);
  failListWriteOnce('paving');
  const m1 = m.card ? await confirm('alex.r', m.card) : null;
  sqlHook = null;
  const onHc = await q("SELECT row_id FROM daily_tracking WHERE company_code = $1 AND project_id = 'hc' AND division = 'paving'", [CO]);
  ok('(setup) the attempt died after raising the row on Hillcrest Lot: interrupted', m1 && m1.body.card.status === 'interrupted' && onHc.length === 1,
    [m1 && m1.statusCode, m1 && m1.body.card && m1.body.card.status, onHc.length]);
  if (m.card) await backdate(m.card.id);
  const sw = await sweepNow();
  const mv = (await list('turf')).find(o => o.id === 'mv1');
  ok('the sweep: cancelled, and the Paving row is gone', m.card && (await actionRow(m.card.id)).status === 'cancelled'
    && !(await q("SELECT 1 FROM daily_tracking WHERE company_code = $1 AND project_id = 'hc'", [CO])).length, [sw.body, onHc]);
  ok('  the order is still in Turf on its job, charged once', mv && mv.project_id === 'nf1' && (await rowsByNum('nf1', 'PO-0310')).length === 1
    && !(await list('paving')).some(o => o.id === 'mv1'), mv);

  section('An interrupted delivery restore: Cancel takes off the row it raised');
  await pagePost('turf', order({ id: 'dr1', po_number: 'PO-0320', title: 'Edging', project_id: 'nf1', cost_code: '02-200', sub_code: '10',
    lines: [{ id: 'dr1-l1', date: '2026-12-05', qty: 10, unit_cost: 20 }, { id: 'dr1-l2', date: '2026-12-06', qty: 5, unit_cost: 20 }] }));
  const dd = await propose('alex.r', 'propose_delivery_delete', { division: 'turf', po: 'PO-0320', delivery: '12/6' },
    { message: 'delete the 12/6 delivery on PO-0320', thread: t });
  const ddr = dd.card ? await confirm('alex.r', dd.card, { confirmText: 'PO-0320' }) : null;
  ok('(setup) one of its two deliveries deleted', ddr && ddr.body.card.status === 'done' && (await rowsByNum('nf1', 'PO-0320')).length === 1,
    [dd.error, ddr && ddr.body.card && ddr.body.card.status]);
  const rs = await propose('alex.r', 'propose_delivery_restore', { division: 'turf', po: 'PO-0320', delivery: '12/6' },
    { message: 'restore the 12/6 delivery on PO-0320', thread: t });
  ok('(setup) a delivery restore card', rs.card && rs.card.kind === 'po.delivery.restore', rs.error || rs.card);
  failListWriteOnce('turf');
  const r1 = rs.card ? await confirm('alex.r', rs.card) : null;
  sqlHook = null;
  ok('(setup) the attempt died after raising the restored delivery\'s row: interrupted', r1 && r1.body.card.status === 'interrupted'
    && (await rowsByNum('nf1', 'PO-0320')).length === 2, [r1 && r1.body.card && r1.body.card.status, (await rowsByNum('nf1', 'PO-0320')).length]);
  const rc = rs.card ? await cancelCard(rs.card) : null;
  const o3 = (await list('turf')).find(o => o.id === 'dr1');
  ok('Cancel: cancelled, and only the remaining delivery\'s row is on the job', rc && rc.body.card.status === 'cancelled'
    && (await rowsByNum('nf1', 'PO-0320')).length === 1 && o3 && o3.lines.filter(l => !poSync.isDailyLine(l)).length === 1
    && (await rowsByNum('nf1', 'PO-0320'))[0].row_id === o3.lines.find(l => l.id === 'dr1-l1').po_row_id,
  [rc && rc.body.card && rc.body.card.status, await rowsByNum('nf1', 'PO-0320')]);
}

// ── 3. A restore never brings back a copy of an order that lives on ─────────
async function restoreElsewhere() {
  section('A restore of an order that lives on in another division');
  await pagePost('turf', order({ id: 'rx1', po_number: 'PO-0400', title: 'Curbing', supplier: 'Acme Aggregates', project_id: 'nf1',
    cost_code: '02-200', sub_code: '10', lines: [{ id: 'rx1-l1', date: '2026-12-05', qty: 3, unit_cost: 40 }] }));
  const kept = (await list('turf')).find(o => o.id === 'rx1');
  await page('DELETE', '/api/purchase-orders?division=turf&id=rx1');
  const t = await newThread('alex.r');
  const card = await propose('alex.r', 'propose_purchase_order_restore', { division: 'turf', po: 'PO-0400' },
    { message: 'restore PO-0400 in turf', thread: t });
  ok('(setup) a restore card while the order is nowhere else', card.card && card.card.kind === 'po.restore', card.error || card.card);
  // Meanwhile the order turns out to live on in Paving (a half-landed move's
  // live copy), with its mirror row there.
  await setList('paving', [Object.assign(clone(kept), { po_number: 'PO-0009', project_id: '', cost_code: '', sub_code: '',
    lines: kept.lines.map(l => Object.assign({}, l, { po_row_id: null })) })]);
  await q("INSERT INTO purchase_orders (id, company_code, division, po_num) VALUES ('rx1', $1, 'paving', 'PO-0009') ON CONFLICT (id) DO UPDATE SET division = 'paving'", [CO]);
  const c = card.card ? await confirm('alex.r', card.card) : null;
  ok('confirmed: refused, saying where it lives', c && c.statusCode === 409 && c.body.card.status === 'refused'
    && /PO-0400 lives on in Paving, so it was not restored in Turf/.test(c.body.card.result && c.body.card.result.message || ''),
  [c && c.statusCode, c && c.body.card && c.body.card.status, c && c.body.card && c.body.card.result]);
  ok('  nothing put back in Turf, no row raised on its job, its tombstone kept', !(await list('turf')).some(o => o.id === 'rx1')
    && !(await rowsByNum('nf1', 'PO-0400')).length
    && (await q("SELECT 1 FROM record_tombstones WHERE company_code = $1 AND kind = 'po' AND scope = 'turf' AND record_id = 'rx1'", [CO])).length === 1);
  const again = await propose('alex.r', 'propose_purchase_order_restore', { division: 'turf', po: 'PO-0400' },
    { message: 'restore PO-0400 in turf', thread: t });
  ok('a new restore card is not made: it says where the order lives', !again.card && /PO-0400 lives on in Paving as PO-0009/.test(again.error || ''),
    again.error || again.card);
  const lv = await propose('casey.t', 'propose_purchase_order_restore', { division: 'turf', po: 'PO-0400' }, { message: 'restore PO-0400 in turf' });
  ok('  nor for a Turf-only level 3, and it names no list that login cannot read', !lv.card
    && /PO-0400 lives on in another division, so it is not restored in Turf/.test(lv.error || '') && !/Paving|PO-0009/.test(lv.error || ''), lv.error || lv.card);
  await setList('paving', []);
  await q("DELETE FROM purchase_orders WHERE company_code = $1 AND id = 'rx1'", [CO]);
}

// ── 4. The next number ──────────────────────────────────────────────────────
async function numbering() {
  section('Mathis\'s next PO number skips retired numbers, never jumps past them');
  await setList('paving', [order({ id: 'pv42', po_number: 'PO-0042', title: 'Tack', project_id: 'hc' })]);
  await q(`INSERT INTO daily_tracking (row_id, company_code, division, project_id, date, field_type, po_num, units_purchased, unit_cost, material_cost)
           VALUES ('typo-row', $1, 'paving', 'hc', '2026-12-04', 'Material', 'PO-00430', 1, 10, 10)`, [CO]);
  const t = await newThread('alex.r');
  const ask1 = () => propose('alex.r', 'propose_purchase_order', { division: 'paving', job: 'Hillcrest Lot', cost_code: 'Asphalt', title: 'tack coat',
    deliveries: [{ date: '12/10', qty: 2, unit_cost: 50 }] },
  { message: 'make a paving PO for tack coat on Hillcrest Lot under Asphalt: 2 tons at $50 on 12/10', thread: t });
  const a = await ask1();
  ok('a mistyped number on a job row (PO-00430): the next is PO-0043, not PO-0431', a.card && a.card.record === 'PO-0043', a.error || (a.card && a.card.record));
  await pagePost('paving', order({ id: 'pv43', po_number: 'PO-0043', title: 'Sealer', project_id: 'hc' }));
  await page('DELETE', '/api/purchase-orders?division=paving&id=pv43');
  const b = await ask1();
  ok('  a deleted order\'s number (PO-0043) is skipped: PO-0044', b.card && b.card.record === 'PO-0044', b.error || (b.card && b.card.record));
  // Job rows carrying a run of numbers longer than the server reads at once
  // (PO-0044..PO-5200, from before the list): numbering goes past the run.
  await q(`INSERT INTO daily_tracking (row_id, company_code, division, project_id, date, field_type, po_num, units_purchased, unit_cost, material_cost)
           SELECT 'run-' || g, $1, 'paving', 'hc', '2026-12-01', 'Material', 'PO-' || lpad(g::text, 4, '0'), 1, 1, 1
           FROM generate_series(44, 5200) g`, [CO]);
  const c = await ask1();
  ok('  a run of numbers on job rows longer than one read (PO-0044..PO-5200): PO-5201', c.card && c.card.record === 'PO-5201', c.error || (c.card && c.card.record));
  for (const x of [a, b, c]) if (x.card) await cancelCard(x.card);
  await setList('paving', []);
  await q("DELETE FROM daily_tracking WHERE company_code = $1 AND (row_id = 'typo-row' OR row_id LIKE 'run-%')", [CO]);
}

// ── 5. A choice sent back ───────────────────────────────────────────────────
const CONSOLE = ['query', 'library', 'open', 'action'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user);
}
const offered = () => (sent[0] && sent[0].tools || []).map(x => x.name).filter(n => /^propose_/.test(n));

async function choiceSentBack() {
  section('A job\'s name sent back from a choice button opens only that question\'s kind');
  const thread = await newThread('alex.r');
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_purchase_order', input: { division: 'turf', job: 'Northfield', title: 'sand', deliveries: [{ date: 'today', qty: 40, unit_cost: 12 }] } }], stop: 'tool_use' }
    : { text: 'Which Northfield job?', stop: 'end_turn' };
  const n1 = await ask('alex.r', { message: 'make a turf PO for 40 tons of sand at $12 on Northfield, delivered today', renders: CONSOLE,
    turnId: turnId(), threadId: thread, today: TODAY });
  const qn = n1.body.proposals && n1.body.proposals[0];
  const pick = qn && qn.needs && (qn.needs.choices || []).find(c => /remove PO-0007/.test(c.value));
  ok('(setup) a question whose choices are the jobs, one named "Northfield Park – remove PO-0007"', qn && qn.status === 'needs' && Boolean(pick),
    qn && qn.needs);
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  await ask('alex.r', { message: pick ? pick.value : 'Northfield Park – remove PO-0007 (24-109)', renders: CONSOLE, turnId: turnId(), threadId: thread, today: TODAY });
  ok('its button\'s text: only the create tool, never the delete or change tools', offered().join() === 'propose_purchase_order', offered());
  await ask('alex.r', { message: 'and delete PO-0007 too', renders: CONSOLE, turnId: turnId(), threadId: thread, today: TODAY });
  ok('  words the user types themselves still count as theirs', offered().includes('propose_purchase_order_delete'), offered());
}

// ── 6. The mirror after a delete ────────────────────────────────────────────
async function mirrorAfterDelete() {
  section('A save whose mirror write lands just after a delete of the same order');
  await pagePost('quarry', order({ id: 'q1', po_number: 'PO-0007', title: 'Rip rap', supplier: 'Acme Aggregates' }));
  let fired = false, inHook = false, del = null;
  sqlHook = async (text) => {
    if (fired || inHook || !/INSERT INTO purchase_orders/.test(text)) return;
    fired = true; inHook = true;
    try { del = await page('DELETE', '/api/purchase-orders?division=quarry&id=q1', null, 'alex.r'); } finally { inHook = false; }
  };
  const s = await pagePost('quarry', Object.assign((await list('quarry')).find(o => o.id === 'q1'), { notes: 'edited' }), 'alex.r', { editedFields: ['notes'] });
  sqlHook = null;
  ok('(setup) the delete landed between the save\'s list write and its mirror write', fired && del && del.statusCode === 200
    && s.statusCode === 200 && !(await list('quarry')).some(o => o.id === 'q1'), [s.statusCode, del && del.statusCode]);
  const g = await page('GET', '/api/purchase-orders?division=quarry');
  ok('GET does not list the deleted order again', g.statusCode === 200 && !(g.body.purchaseOrders || []).some(o => o.id === 'q1'),
    (g.body.purchaseOrders || []).map(o => o.id + ' ' + o.po_number));
  ok('  and no mirror row or delivery row is left for it', !(await q("SELECT 1 FROM purchase_orders WHERE company_code = $1 AND id = 'q1'", [CO])).length
    && !(await q("SELECT 1 FROM po_deliveries WHERE company_code = $1 AND po_id = 'q1'", [CO])).length);
  const back = await pagePost('quarry', order({ id: 'q2', po_number: 'PO-0008', title: 'Fines', supplier: 'Acme Aggregates' }));
  ok('  a save of another order in the division still writes its mirror row', back.statusCode === 200
    && (await q("SELECT 1 FROM purchase_orders WHERE company_code = $1 AND id = 'q2' AND division = 'quarry'", [CO])).length === 1);
}

(async () => {
  try {
    await setUp();
    await cleanUpVsConfirm();
    await everyKindReleased();
    await restoreElsewhere();
    await numbering();
    await choiceSentBack();
    await mirrorAfterDelete();
  } catch (err) {
    failed++;
    console.log('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    sqlHook = null;
    await cleanUp().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
