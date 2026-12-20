#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards for Turf Procurement rows, "Create PO from selected" and
 * Turf supplier contacts (PR 3, G1), against a real Postgres.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-actions-g1-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js, api/procurement.js,
 * api/supplier-contacts.js and api/purchase-orders.js, with the neon driver
 * swapped for this pool. The stand-in model never reaches the network; the
 * key below is a placeholder the stub ignores.
 *
 * Covers, for each kind: who may (every Turf level, sales, no access, another
 * division's admin, a grant taken away before the confirm), what the card
 * shows (level 2 sees what an admin sees, and no bid money), the card equal
 * to what lands, stale cards, a double confirm writing once, Undo by owner
 * rule and level and its 24 hours, the typed name on deletes, already gone,
 * the audit rows; the sheet's DELETE refusing a stale expect_version; "Create
 * PO from selected" (retired numbers skipped, mixed vendors refused, rows
 * already on an order asked, a colleague's link kept); and the chat turn
 * offering these tools only to change requests.
 *
 * And the review's findings, each failing before its fix: a deleted
 * contact's Undo never fills a contact a colleague saved since; a login moved
 * to sales reads its old cards with no record text; change cards say which
 * row or person they change; a cost code change says the row's files move
 * between Documents folders; two contacts of one name are asked about; a
 * level 2 add card says it has no Undo; "Create PO from selected" asks about
 * a row on an order by its bid line's codes, and codes the order with them.
 */

const path   = require('path');
const Module = require('module');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-actions-g1-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 8 });
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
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
let script = null;
let callIndex = 0;
function* eventsFor(turn) {
  yield { type: 'message_start', message: {} };
  let index = 0;
  if (turn.text) {
    yield { type: 'content_block_start', index, content_block: { type: 'text' } };
    yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: turn.text } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  for (let i = 0; i < (turn.tools || []).length; i++) {
    const t = turn.tools[i];
    yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `tu_${i}_${index}`, name: t.name } };
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(t.input || {}) } };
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
const auth     = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx     = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const poHandler   = require(path.join(ROOT, 'api/purchase-orders.js'));
const procHandler = require(path.join(ROOT, 'api/procurement.js'));
const scHandler   = require(path.join(ROOT, 'api/supplier-contacts.js'));
const actHandler  = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler  = require(path.join(ROOT, 'api/ai/mathis.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const section = t => console.log('\n' + t);
const flat = c => JSON.stringify(c);

const CO = 'MATHGONETEST';
const TOKENS = {};
const IDS = {};
const TODAY = '2026-12-17';
const NF1 = 'Northfield Park – Field 1';
const RV = 'Riverside Complex';

async function cleanUp() {
  await q('DELETE FROM document_links WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM document_audit WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM project_documents WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM project_folders WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  await q('DELETE FROM po_deliveries WHERE company_code = $1', [CO]);
  await q('DELETE FROM purchase_orders WHERE company_code = $1', [CO]);
  await q('DELETE FROM daily_tracking WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstones WHERE company_code = $1', [CO]);
  await q('DELETE FROM record_tombstone_rejects WHERE company_code = $1', [CO]);
  await q('DELETE FROM procurement_items WHERE company_code = $1', [CO]);
  await q('DELETE FROM supplier_contacts WHERE company_code = $1', [CO]);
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
  'alex.r':   { roles: { turf: 'admin', paving: 'admin', kiewit: 'admin' } },
  'sam.t':    { roles: { turf: 'level3', paving: 'level3' } },
  'jordan.m': { roles: { turf: 'level2', paving: 'level2' } },
  'lee.k':    { roles: { turf: 'level1', paving: 'level1' } },
  'pat.s':    { roles: { turf: 'sales' } },
  'kim.k':    { roles: { kiewit: 'level3' } },
  'pave.a':   { roles: { paving: 'admin', kiewit: 'admin' } },
  'plat.a':   { roles: null, platform: true },
};

// A bid line carries money the cards must never show.
const BID = [
  { id: 'b-stone', cost_code: '02-200', sub_code: '10', description: 'Stone Base', quantity: 900, unit: 'TON', unit_cost: 31.25, bid_unit_cost: 31.25, budget: 28125 },
  { id: 'b-drain', cost_code: '03-100', sub_code: '20', description: 'Drainage', quantity: 400, unit: 'LF', unit_cost: 18.5, bid_unit_cost: 18.5, budget: 7400 },
];

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Row Kinds Co', '{turf,paving,kiewit}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`,
      [username, CO, p.platform ? 'admin' : 'level1', p.roles ? JSON.stringify(p.roles) : null, Boolean(p.platform)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role: 'level1',
      divisionRoles: p.roles || undefined, isPlatformAdmin: Boolean(p.platform) }, process.env.JWT_SECRET);
  }
  const blob = (k, v) => q('INSERT INTO app_data (key, value) VALUES ($1, $2::jsonb)', [`${CO}:${k}`, JSON.stringify(v)]);
  await blob('fct_projects_index', ['nf1', 'rv']);
  await blob('fct_project_nf1', { id: 'nf1', 'project-name': NF1, 'job-number': '24-101', bidItems: BID });
  await blob('fct_project_rv', { id: 'rv', 'project-name': RV, 'job-number': '24-118', bidItems: BID });
  await blob('fct_lists', { suppliers: [{ name: 'Northwind Rebar' }, { name: 'Copperline Supply' }, { name: 'Valley Sand Co' }], employees: [] });
  await blob('fct_paving_projects_index', ['hc']);
  await blob('fct_paving_project_hc', { id: 'hc', 'project-name': 'Hillcrest Lot', 'job-number': '25-201', bidItems: [] });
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
const act = (method, url, body, as) => call(actHandler, method, url, body, as);
const proc = (method, url, body, as) => call(procHandler, method, url, body, as);
const contactsApi = (method, url, body, as) => call(scHandler, method, url, body, as);
const poPage = (method, url, body, as) => call(poHandler, method, url, body, as);
const pool_sql = makeSql(pool);

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `g1-${Date.now().toString(36)}-${++turnSeq}`;
async function propose(user, tool, input, o = {}) {
  const authz = await authzOf(user);
  const thread = o.thread || await newThread(user);
  const openNeeds = await actions.store.openNeeds(pool_sql, { companyCode: CO, userId: IDS[user], threadId: thread });
  const out = await actions.propose({
    sql: pool_sql, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: o.turnId || turnId(),
    message: o.message, today: TODAY, attachments: [], openNeeds,
  }, tool, input);
  return Object.assign(out, { thread });
}
const confirm = (user, card, extra) => act('POST', '/api/ai/mathis-actions', Object.assign({ op: 'confirm', id: card.id, thread: card.thread }, extra || {}), user);
const undo = (user, card) => act('POST', '/api/ai/mathis-actions', { op: 'undo', id: card.id, thread: card.thread }, user);
const cancel = (user, card) => card ? act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: card.thread }, user) : null;
async function actionRow(id) { return (await q('SELECT * FROM mathis_actions WHERE id = $1', [id]))[0]; }
async function logOf(id) { return q('SELECT event, user_id, username, division, detail FROM mathis_action_log WHERE action_id = $1 ORDER BY id', [id]); }
async function rowsOf(project) {
  const r = await proc('GET', `/api/procurement?division=turf&project_id=${project}&include_deleted=1`);
  return (r.body && r.body.items) || [];
}
async function rowNamed(project, description) { return (await rowsOf(project)).find(r => r.description === description) || null; }
async function addRow(project, item, as) {
  const r = await proc('POST', '/api/procurement?division=turf', { item: Object.assign({ project_id: project }, item) }, as);
  return r.body && r.body.item;
}
async function contactsNow() {
  const r = await contactsApi('GET', '/api/supplier-contacts?division=turf');
  return (r.body && r.body.contacts) || [];
}
async function poList() {
  const r = await q('SELECT value FROM app_data WHERE key = $1', [`${CO}:fct_purchase_orders:turf`]);
  return r.length && Array.isArray(r[0].value) ? r[0].value : [];
}
const blockRow = (card, key) => (card.blocks || []).flatMap(b => b.rows || []).find(r => r.key === key) || null;
const shown = card => flat({ blocks: card.blocks, sections: card.sections, notes: card.notes, confirm: card.confirm, title: card.title });
const MONEY = /bid_unit_cost|unit_cost|budget|31\.25|28,?125|18\.5|7,?400|\$/;

// ── Procurement rows ────────────────────────────────────────────────────────

async function rowCreate() {
  section('Procurement: add a row');
  const message = `add a procurement row on ${NF1}: 40 EA Sand bags from Copperline Supply, SCA Needed`;
  const input = { job: NF1, set: { description: 'Sand bags', quantity: 40, unit: 'EA', vendor: 'Copperline Supply', sca_status: 'Needed' } };
  const p = await propose('jordan.m', 'propose_procurement_row', input, { message });
  ok('level 2 gets an add card', p.card && p.card.status === 'proposed' && p.card.kind === 'procurement.row.create', p.error || p.card);
  if (!p.card) return null;
  ok('  titled with the job, the material and the cells as typed', p.card.title === `Add a Procurement row · ${NF1} (24-101)`
    && blockRow(p.card, 'quantity').after === '40 EA' && blockRow(p.card, 'vendor').after === 'Copperline Supply'
    && blockRow(p.card, 'sca_status').after === 'Needed' && blockRow(p.card, 'description').after === 'Sand bags', shown(p.card));
  ok('  no money on it', !MONEY.test(shown(p.card)), shown(p.card));
  const [c1, c2] = await Promise.all([confirm('jordan.m', p.card), confirm('jordan.m', p.card)]);
  ok('two confirms at once both end done', c1.statusCode === 200 && c2.statusCode === 200 && c1.body.card.status === 'done' && c2.body.card.status === 'done',
    [c1.statusCode, c1.body, c2.statusCode, c2.body]);
  const made = (await rowsOf('nf1')).filter(r => r.description === 'Sand bags');
  ok('  one row is written', made.length === 1, made);
  const r = made[0] || {};
  ok('  as the card showed it', Number(r.quantity) === 40 && r.unit === 'EA' && r.vendor === 'Copperline Supply' && r.sca_status === 'Needed'
    && r.source === 'manual' && !r.po_id, r);
  const done = c1.body.card;
  ok('  the result says so, offers Undo, and names the row it touched', /Added Sand bags to Northfield Park – Field 1 \(24-101\)'s Procurement sheet/.test(done.result.message)
    && done.result.undo.offered && done.result.touched && done.result.touched.kind === 'procurement'
    && done.result.touched.divisions.join() === 'turf' && done.result.touched.ids.join() === String(r.id), done.result);
  const ev = (await logOf(p.card.id)).map(e => e.event);
  ok('the log holds proposed, one confirmed and executed', ev.includes('proposed') && ev.filter(e => e === 'confirmed').length === 1 && ev.includes('executed'), ev);
  const ex = (await logOf(p.card.id)).find(e => e.event === 'executed');
  ok('  executed names the handler, the call, the confirmer and the typed request', ex && ex.detail.handler === 'procurement' && ex.detail.method === 'POST'
    && ex.detail.confirmer === 'jordan.m' && ex.detail.source_text === message, ex && ex.detail);
  const u = await undo('jordan.m', p.card);
  ok('Undo (level 2) opens a red delete card for the row, typed by its material', u.statusCode === 200 && u.body.card.kind === 'procurement.delete'
    && u.body.card.danger && u.body.card.confirm.typed === 'Sand bags' && u.body.card.undoOf === p.card.id, u.body);
  const ud = u.body.card ? await confirm('jordan.m', u.body.card, { confirmText: 'sand bags' }) : null;
  ok('  and its confirm deletes it', ud && ud.statusCode === 200 && ud.body.card.status === 'done'
    && (await rowNamed('nf1', 'Sand bags')).deleted_at, ud && ud.body);
  return done;
}

async function rowLevels() {
  section('Procurement: who may');
  const msg = `add a procurement row on ${NF1} for Filter fabric`;
  const input = { job: NF1, set: { description: 'Filter fabric' } };
  const refused = [
    ['lee.k', input, 'level 1 (the sheet is read-only to them)'],
    ['pat.s', input, 'sales'],
    ['kim.k', input, 'a login without Turf'],
    ['pave.a', input, 'a Paving and Kiewit admin with no Turf'],
    ['alex.r', Object.assign({ division: 'paving' }, input), 'an admin asking in Paving ("Turf page only")'],
    ['alex.r', Object.assign({ division: 'kiewit' }, input), 'an admin asking in Kiewit'],
  ];
  for (const [user, inp, who] of refused) {
    const r = await propose(user, 'propose_procurement_row', inp, { message: msg + (inp.division ? ' in ' + inp.division : '') });
    ok(`${who}: no card`, !r.card && r.error, r.error || (r.card && r.card.status));
    if (inp.division) ok('  told Procurement is on the Turf page only', /Turf job page only/.test(r.error || ''), r.error);
  }
  for (const user of ['jordan.m', 'sam.t', 'alex.r', 'plat.a']) {
    const r = await propose(user, 'propose_procurement_row', input, { message: msg });
    ok(`${user}: a card`, r.card && r.card.status === 'proposed', r.error || r.card);
    await cancel(user, r.card);
  }
  for (const user of ['lee.k', 'pat.s', 'kim.k']) {
    const e = await propose(user, 'propose_procurement_row_change', { job: NF1, row: 'Rebar #4', set: { quantity: 210 } },
      { message: `change the quantity of Rebar #4 on ${NF1} to 210` });
    const d = await propose(user, 'propose_procurement_row_delete', { job: NF1, row: 'Rebar #4' }, { message: `delete the Rebar #4 row from procurement on ${NF1}` });
    ok(`${user}: no change card and no delete card`, !e.card && !d.card && e.error && d.error, [e.error, d.error]);
  }

  section('Procurement: a grant taken away before the confirm');
  const sc = await propose('sam.t', 'propose_procurement_row_change', { job: NF1, row: 'Rebar #4', set: { quantity: 210 } },
    { message: `change the quantity of Rebar #4 on ${NF1} to 210` });
  ok('(setup) level 3 change card', sc.card && sc.card.status === 'proposed', sc.error || sc.card);
  await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify({ turf: 'level1', paving: 'level3' }), IDS['sam.t']]);
  const r = sc.card ? await confirm('sam.t', sc.card) : null;
  ok('a user moved to level 1 is refused at the confirm', r && r.statusCode === 403 && r.body.card.status === 'refused', r && r.body);
  ok('  and nothing was written', Number((await rowNamed('nf1', 'Rebar #4')).quantity) === 200);
  await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(PEOPLE['sam.t'].roles), IDS['sam.t']]);
}

async function rowEdit() {
  section('Procurement: change a row');
  const msg = `change the quantity of Rebar #4 on ${NF1} to 250 and set its SCA to Executed`;
  const input = { job: NF1, row: 'Rebar #4', set: { quantity: 250, sca_status: 'Executed' } };
  const lv2 = await propose('jordan.m', 'propose_procurement_row_change', input, { message: msg });
  const adm = await propose('alex.r', 'propose_procurement_row_change', input, { message: msg });
  ok('a level 2 card and an admin card', lv2.card && adm.card, [lv2.error, adm.error]);
  if (!lv2.card || !adm.card) return;
  ok('  level 2 sees exactly what an admin sees', shown(lv2.card) === shown(adm.card), [shown(lv2.card), shown(adm.card)]);
  ok('  the row is named by its material and codes, with no bid money', !MONEY.test(shown(lv2.card)) && /Rebar #4/.test(lv2.card.title + lv2.card.summary), shown(lv2.card));
  ok('  only the cells that change, each with what it was', blockRow(lv2.card, 'quantity').after === '250 EA' && blockRow(lv2.card, 'quantity').before === '200 EA'
    && blockRow(lv2.card, 'sca_status').after === 'Executed' && blockRow(lv2.card, 'sca_status').before === 'Pending' && !blockRow(lv2.card, 'vendor'), lv2.card.blocks);
  const afterLines = card => ((card && card.sections) || []).filter(x => x.key === 'afterwards').flatMap(x => x.items);
  ok('  it says what Undo does: a change card putting these cells back, level 2 and up, for 24 hours', afterLines(lv2.card).length === 1
    && /^Undo \(level 2 and up, for 24 hours while no one changes the row\) opens a change card that puts these cells back as they were$/.test(afterLines(lv2.card)[0])
    && JSON.stringify(afterLines(lv2.card)) === JSON.stringify(afterLines(adm.card)), lv2.card.sections);
  await cancel('alex.r', adm.card);
  const c = await confirm('jordan.m', lv2.card);
  const r = await rowNamed('nf1', 'Rebar #4');
  ok('the confirm writes exactly the card', c.statusCode === 200 && c.body.card.status === 'done' && Number(r.quantity) === 250 && r.sca_status === 'Executed'
    && r.vendor === 'Northwind Rebar', [c.body, r]);
  ok('  Undo is offered at level 2', c.body.card.result.undo.offered, c.body.card.result);
  const u = await undo('jordan.m', lv2.card);
  ok('Undo opens a change card back', u.statusCode === 200 && u.body.card.kind === 'procurement.row.edit'
    && blockRow(u.body.card, 'quantity').after === '200 EA' && blockRow(u.body.card, 'sca_status').after === 'Pending', u.body);
  ok('  the Undo card says what its own Undo does too', /puts these cells back as they were/.test(afterLines(u.body.card).join(' ')), u.body.card && u.body.card.sections);
  const ub = u.body.card ? await confirm('jordan.m', u.body.card) : null;
  const back = await rowNamed('nf1', 'Rebar #4');
  ok('  and its confirm puts the cells back', ub && ub.body.card.status === 'done' && Number(back.quantity) === 200 && back.sca_status === 'Pending', [ub && ub.body, back]);

  section('Procurement: a stale change card');
  const st = await propose('alex.r', 'propose_procurement_row_change', { job: NF1, row: 'Rebar #4', set: { vendor: 'Valley Sand Co' } },
    { message: `change the vendor on the Rebar #4 row on ${NF1} to Valley Sand Co` });
  ok('(setup) a vendor change card', st.card && st.card.status === 'proposed', st.error || st.card);
  const cur = await rowNamed('nf1', 'Rebar #4');
  const pg = await proc('PATCH', `/api/procurement?division=turf&id=${cur.id}`, { fields: { quote_number: 'Q-881' }, expect: { quote_number: '' } }, 'sam.t');
  ok('(setup) a colleague types a quote # on the page', pg.statusCode === 200, pg.body);
  const sr = st.card ? await confirm('alex.r', st.card) : null;
  ok('the confirm is refused as changed, and the card is stale', sr && sr.statusCode === 409 && sr.body.card.status === 'stale', sr && sr.body);
  ok('  nothing written', (await rowNamed('nf1', 'Rebar #4')).vendor === 'Northwind Rebar');
  ok('  a new card built from the fresh read comes back', sr && sr.body.next && sr.body.next.status === 'proposed' && sr.body.next.follows === st.card.id, sr && sr.body.next);
  const s2 = sr && sr.body.next ? await confirm('alex.r', sr.body.next) : null;
  ok('  and confirms', s2 && s2.body.card.status === 'done' && (await rowNamed('nf1', 'Rebar #4')).vendor === 'Valley Sand Co'
    && (await rowNamed('nf1', 'Rebar #4')).quote_number === 'Q-881', s2 && s2.body);
  const u2 = await undo('alex.r', s2.body.card);
  const pg2 = await proc('PATCH', `/api/procurement?division=turf&id=${cur.id}`, { fields: { vendor: 'Northwind Rebar' }, expect: { vendor: 'Valley Sand Co' } }, 'sam.t');
  ok('(setup) the vendor put back on the page', pg2.statusCode === 200, pg2.body);
  const u3 = u2.body.card ? await confirm('alex.r', u2.body.card) : null;
  ok('an Undo card the row has moved on from is stale, never written over the page\'s change', u3 && u3.statusCode === 409
    && (await rowNamed('nf1', 'Rebar #4')).vendor === 'Northwind Rebar', u3 && u3.body);
  const late = await undo('alex.r', s2.body.card);
  ok('  and Undo is refused once the row changed since', late.statusCode === 409 && /changed since, so Undo is no longer offered/.test(late.body.error || ''), late.body);
}

async function rowDelete() {
  section('Procurement: the sheet\'s DELETE takes expect_version');
  const tmp = await addRow('nf1', { id: 'pi-tmp-1', description: 'Temp line', vendor: 'Copperline Supply' }, 'sam.t');
  ok('(setup) a row at version 1', tmp && Number(tmp.version) === 1, tmp);
  await proc('PATCH', '/api/procurement?division=turf&id=pi-tmp-1', { fields: { quantity: 5 } }, 'sam.t');
  const stale = await proc('DELETE', '/api/procurement?division=turf&id=pi-tmp-1&expect_version=1', null, 'sam.t');
  const still = await rowNamed('nf1', 'Temp line');
  ok('a DELETE with a stale expect_version is refused 409 conflict, with the row as it is', stale.statusCode === 409 && stale.body.error === 'conflict'
    && stale.body.item && Number(stale.body.item.version) === 2, [stale.statusCode, stale.body]);
  ok('  and the row is not deleted', still && !still.deleted_at, still);
  const good = await proc('DELETE', '/api/procurement?division=turf&id=pi-tmp-1&expect_version=2', null, 'sam.t');
  ok('  the current version deletes', good.statusCode === 200 && (await rowNamed('nf1', 'Temp line')).deleted_at, good.body);
  const plain = await addRow('nf1', { id: 'pi-tmp-2', description: 'Temp line two' }, 'sam.t');
  const noExpect = await proc('DELETE', '/api/procurement?division=turf&id=pi-tmp-2', null, 'sam.t');
  ok('  a DELETE without it (the pages) deletes as before', plain && noExpect.statusCode === 200 && (await rowNamed('nf1', 'Temp line two')).deleted_at, noExpect.body);
  const bad = await proc('DELETE', '/api/procurement?division=turf&ids=pi-tmp-2,pi-tmp-1&expect_version=1', null, 'sam.t');
  ok('  and it is refused beside several ids', bad.statusCode === 400, [bad.statusCode, bad.body]);

  section('Procurement: delete a row');
  const t = await newThread('jordan.m');
  const mesh = await rowNamed('nf1', 'Wire Mesh');
  const d = await propose('jordan.m', 'propose_procurement_row_delete', { job: NF1, row: 'Wire Mesh' },
    { message: `delete the Wire Mesh row from procurement on ${NF1}`, thread: t });
  ok('level 2 gets a red delete card, typed by the material', d.card && d.card.danger && d.card.confirm.typed === 'Wire Mesh' && d.card.confirm.label === 'Delete',
    d.error || d.card);
  if (!d.card) return;
  ok('  the row is listed, with the order it is on staying', /Wire Mesh/.test(flat(d.card.blocks)) && /PO-0042/.test(flat(d.card.blocks))
    && d.card.sections.some(s => s.key === 'stays' && s.items.some(i => /PO-0042 and its deliveries/.test(i))), d.card);
  ok('  no file is attached to it: the card says nothing of files', !/files?\b|Documents/.test(flat(d.card.sections)), d.card.sections);
  ok('  and no money', !MONEY.test(shown(d.card)), shown(d.card));
  const wrong = await confirm('jordan.m', d.card, { confirmText: 'Wire' });
  ok('the wrong name typed: refused, nothing deleted', wrong.statusCode === 400 && !(await rowNamed('nf1', 'Wire Mesh')).deleted_at, wrong.body);
  const none = await confirm('jordan.m', d.card, {});
  ok('nothing typed: refused', none.statusCode === 400, none.body);
  const good2 = await confirm('jordan.m', d.card, { confirmText: '  wire  mesh ' });
  const gone = await rowNamed('nf1', 'Wire Mesh');
  ok('the name typed: deleted (soft, as the page deletes)', good2.statusCode === 200 && good2.body.card.status === 'done' && gone.deleted_at, good2.body);
  ok('  its order is untouched', (await poList()).some(o => o.po_number === 'PO-0042'));
  const ex = (await logOf(d.card.id)).find(e => e.event === 'executed');
  ok('  the call carried the version the card was made from', ex && ex.detail.query && String(ex.detail.query.expect_version) === String(mesh.version), ex && ex.detail);
  const u = await undo('jordan.m', d.card);
  ok('Undo opens a card that brings it back', u.statusCode === 200 && u.body.card.kind === 'procurement.restore' && !u.body.card.danger, u.body);
  const ur = u.body.card ? await confirm('jordan.m', u.body.card) : null;
  const back = await rowNamed('nf1', 'Wire Mesh');
  ok('  and its confirm brings the same row back', ur && ur.body.card.status === 'done' && back && !back.deleted_at && back.id === mesh.id, ur && ur.body);

  section('Procurement: stale, already gone, the 24 hours');
  const sd = await propose('alex.r', 'propose_procurement_row_delete', { job: NF1, row: 'Wire Mesh' }, { message: `delete the Wire Mesh row from procurement on ${NF1}` });
  await proc('PATCH', `/api/procurement?division=turf&id=${mesh.id}`, { fields: { unit: 'SHEET' } }, 'sam.t');
  const sr = sd.card ? await confirm('alex.r', sd.card, { confirmText: 'Wire Mesh' }) : null;
  ok('a row changed since the delete card: refused as changed, not deleted', sr && sr.statusCode === 409 && sr.body.card.status === 'stale'
    && !(await rowNamed('nf1', 'Wire Mesh')).deleted_at, sr && sr.body);
  if (sr && sr.body.next) await cancel('alex.r', sr.body.next);
  const gd = await propose('alex.r', 'propose_procurement_row_delete', { job: NF1, row: 'Wire Mesh' }, { message: `delete the Wire Mesh row from procurement on ${NF1}` });
  await proc('DELETE', `/api/procurement?division=turf&id=${mesh.id}`, null, 'sam.t');
  const gr = gd.card ? await confirm('alex.r', gd.card, { confirmText: 'Wire Mesh' }) : null;
  ok('a row deleted on the page meanwhile: done, saying it was already deleted', gr && gr.statusCode === 200 && gr.body.card.status === 'done'
    && /already deleted/.test(gr.body.card.result.message) && !gr.body.card.result.undo.offered, gr && gr.body);

  // Undo after 24 hours.
  const add = await propose('alex.r', 'propose_procurement_row', { job: NF1, set: { description: 'Marking paint' } }, { message: `add a procurement row on ${NF1} for Marking paint` });
  const ac = add.card ? await confirm('alex.r', add.card) : null;
  ok('(setup) a row added', ac && ac.body.card.status === 'done', ac && ac.body);
  await q("UPDATE mathis_actions SET finished_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [add.card.id]);
  const late = await undo('alex.r', add.card);
  ok('Undo after 24 hours is refused', late.statusCode === 409 && /24 hours, and that time is up/.test(late.body.error || ''), late.body);
}

// ── Supplier contacts ───────────────────────────────────────────────────────

async function contacts() {
  section('Supplier contacts: who may');
  const msg = 'add Dana Lee as a contact for Northwind Rebar, dana.lee@northwind.example';
  const input = { supplier: 'Northwind Rebar', name: 'Dana Lee', email: 'dana.lee@northwind.example' };
  for (const [user, inp, who] of [['lee.k', input, 'level 1'], ['pat.s', input, 'sales'], ['kim.k', input, 'a login without Turf'],
    ['pave.a', Object.assign({ division: 'paving' }, input), 'a Paving admin'], ['alex.r', Object.assign({ division: 'paving' }, input), 'an admin asking in Paving']]) {
    const r = await propose(user, 'propose_supplier_contact', inp, { message: msg + (inp.division ? ' in paving' : '') });
    ok(`${who}: no add card`, !r.card && r.error, r.error || (r.card && r.card.status));
  }

  section('Supplier contacts: add');
  const p = await propose('jordan.m', 'propose_supplier_contact', input, { message: msg });
  ok('level 2 (the Procurement contact picker\'s remember) gets an add card', p.card && p.card.kind === 'supplier-contacts.create'
    && p.card.title === 'Add a supplier contact · Northwind Rebar' && blockRow(p.card, 'email').after === 'dana.lee@northwind.example', p.error || p.card);
  if (!p.card) return;
  const [c1, c2] = await Promise.all([confirm('jordan.m', p.card), confirm('jordan.m', p.card)]);
  const dana = (await contactsNow()).filter(c => c.name === 'Dana Lee');
  ok('two confirms at once: one contact', c1.body.card.status === 'done' && c2.body.card.status === 'done' && dana.length === 1, [c1.body, dana]);
  ok('  as the card showed it', dana[0] && dana[0].supplier_name === 'Northwind Rebar' && dana[0].email === 'dana.lee@northwind.example', dana);
  ok('  the result names the contact it touched', c1.body.card.result.touched && c1.body.card.result.touched.kind === 'supplier-contact'
    && c1.body.card.result.touched.ids.join() === String(dana[0] && dana[0].id), c1.body.card.result);
  ok('  level 2 is offered no Undo (deleting a contact is the Suppliers tab\'s, level 3), and the card says so',
    !c1.body.card.result.undo.offered && /admin or level 3 can delete the contact/.test(c1.body.card.result.undo.note), c1.body.card.result.undo);
  const nu = await undo('jordan.m', p.card);
  ok('  an Undo asked anyway is refused', nu.statusCode === 403, nu.body);

  section('Supplier contacts: fill in what a saved contact lacks');
  const fill = await propose('alex.r', 'propose_supplier_contact', { supplier: 'Copperline Supply', name: 'Chris Park', phone: '555-0100' },
    { message: 'add 555-0100 as the phone for Chris Park at Copperline Supply' });
  ok('a contact the supplier already has: a "Fill in" card for its blank phone only', fill.card && fill.card.title === 'Fill in a supplier contact · Copperline Supply'
    && blockRow(fill.card, 'phone').after === '555-0100' && blockRow(fill.card, 'phone').before === 'Blank'
    && blockRow(fill.card, 'email').after === 'chris@copperline.example' && blockRow(fill.card, 'email').before === undefined, fill.error || fill.card);
  const fc = fill.card ? await confirm('alex.r', fill.card) : null;
  const chris = (await contactsNow()).find(c => c.name === 'Chris Park');
  ok('  confirmed: the phone filled, the email kept', fc && fc.body.card.status === 'done' && chris.phone === '555-0100' && chris.email === 'chris@copperline.example', [fc && fc.body, chris]);
  ok('  Undo (admin) is a change back', fc && fc.body.card.result.undo.offered, fc && fc.body.card.result);
  const fu = await undo('alex.r', fill.card);
  ok('  which opens a change card emptying the phone', fu.statusCode === 200 && fu.body.card.kind === 'supplier-contacts.edit' && blockRow(fu.body.card, 'phone').after === 'Blank', fu.body);
  const fuc = fu.body.card ? await confirm('alex.r', fu.body.card) : null;
  ok('  and its confirm does', fuc && fuc.body.card.status === 'done' && (await contactsNow()).find(c => c.name === 'Chris Park').phone === '', fuc && fuc.body);
  const nothing = await propose('alex.r', 'propose_supplier_contact', { supplier: 'Copperline Supply', name: 'Chris Park', email: 'chris@copperline.example' },
    { message: 'add Chris Park chris@copperline.example as a contact at Copperline Supply' });
  ok('  nothing new to add: no card, and it says the contact is saved', !nothing.card && /already has Chris Park/.test(nothing.error || ''), nothing.error);

  section('Supplier contacts: change');
  const emsg = 'change the email of the Dana Lee contact at Northwind Rebar to dlee@northwind.example';
  const einput = { supplier: 'Northwind Rebar', contact: 'Dana Lee', set: { email: 'dlee@northwind.example' } };
  const e2 = await propose('jordan.m', 'propose_supplier_contact_change', einput, { message: emsg });
  ok('level 2: refused (the Suppliers tab is level 3)', !e2.card && /level 3/.test(e2.error || ''), e2.error);
  const pv = await propose('pave.a', 'propose_supplier_contact_change', Object.assign({ division: 'paving' }, einput), { message: emsg + ' in paving' });
  ok('a Paving admin: refused', !pv.card && pv.error, pv.error);
  const e3 = await propose('sam.t', 'propose_supplier_contact_change', einput, { message: emsg });
  ok('level 3: a change card, the email before and after', e3.card && blockRow(e3.card, 'email').before === 'dana.lee@northwind.example'
    && blockRow(e3.card, 'email').after === 'dlee@northwind.example', e3.error || e3.card);
  const danaNow = (await contactsNow()).find(c => c.name === 'Dana Lee');
  await contactsApi('PATCH', `/api/supplier-contacts?division=turf&id=${danaNow.id}`, { phone: '555-0199' }, 'alex.r');
  const ec = e3.card ? await confirm('sam.t', e3.card) : null;
  ok('a contact changed on the Suppliers tab since: stale, not written', ec && ec.statusCode === 409 && ec.body.card.status === 'stale'
    && (await contactsNow()).find(c => c.name === 'Dana Lee').email === 'dana.lee@northwind.example', ec && ec.body);
  const ec2 = ec && ec.body.next ? await confirm('sam.t', ec.body.next) : null;
  const d2 = (await contactsNow()).find(c => c.name === 'Dana Lee');
  ok('  the fresh card confirms, keeping the phone typed meanwhile', ec2 && ec2.body.card.status === 'done' && d2.email === 'dlee@northwind.example' && d2.phone === '555-0199', [ec2 && ec2.body, d2]);
  const eu = ec2 ? await undo('sam.t', ec.body.next) : null;
  ok('  Undo (level 3) opens a change back', eu && eu.statusCode === 200 && eu.body.card.kind === 'supplier-contacts.edit'
    && blockRow(eu.body.card, 'email').after === 'dana.lee@northwind.example', eu && eu.body);
  if (eu && eu.body.card) await cancel('sam.t', eu.body.card);
  {
    // A note that rows naming the contact keep their text only where some do.
    const pmsg = "change Dana Lee's phone at Northwind Rebar to 555-0142";
    const pin = { supplier: 'Northwind Rebar', contact: 'Dana Lee', set: { phone: '555-0142' } };
    const none = await propose('sam.t', 'propose_supplier_contact_change', pin, { message: pmsg });
    ok('  no row on the sheet names Dana Lee: no note of rows keeping their text', none.card && !(none.card.notes || []).some(n => /Procurement rows?/.test(n)),
      none.error || (none.card && none.card.notes));
    if (none.card) await cancel('sam.t', none.card);
    const named = await addRow('nf1', { id: 'pi-dana-e', description: 'Dana edit line', vendor: 'Northwind Rebar', contact: 'Dana Lee' }, 'sam.t');
    const one = await propose('sam.t', 'propose_supplier_contact_change', pin, { message: pmsg });
    ok('  with a row naming her: the note says that row keeps its text', named && one.card
      && (one.card.notes || []).includes('The Procurement row that already names this contact keeps its text.'), one.error || (one.card && one.card.notes));
    if (one.card) await cancel('sam.t', one.card);
    await q("DELETE FROM procurement_items WHERE id = 'pi-dana-e'");
  }

  section('Supplier contacts: delete');
  const dmsg = 'delete the Dana Lee contact at Northwind Rebar';
  const dl2 = await propose('jordan.m', 'propose_supplier_contact_delete', { supplier: 'Northwind Rebar', contact: 'Dana Lee' }, { message: dmsg });
  ok('level 2: refused', !dl2.card && dl2.error, dl2.error);
  const dl = await propose('sam.t', 'propose_supplier_contact_delete', { supplier: 'Northwind Rebar', contact: 'Dana Lee' }, { message: dmsg });
  ok('level 3: a red card, typed by the name; no row names Dana Lee, so no word of rows keeping their text', dl.card && dl.card.danger && dl.card.confirm.typed === 'Dana Lee'
    && !dl.card.sections.some(s => s.key === 'stays'), dl.error || dl.card);
  if (!dl.card) return;
  {
    const named = await addRow('nf1', { id: 'pi-dana', description: 'Dana test line', vendor: 'Northwind Rebar', contact: 'dana lee ' }, 'sam.t');
    const dn = await propose('sam.t', 'propose_supplier_contact_delete', { supplier: 'Northwind Rebar', contact: 'Dana Lee' }, { message: dmsg });
    ok('  with a row on the sheet naming her: the card says that row keeps its text', named && dn.card
      && flat(dn.card.sections.find(s => s.key === 'stays')) === flat({ key: 'stays', heading: 'Stays', items: ['The Procurement row that names this contact keeps its text'] }),
    dn.error || (dn.card && dn.card.sections));
    if (dn.card) await cancel('sam.t', dn.card);
    await q("DELETE FROM procurement_items WHERE id = 'pi-dana'");
  }
  const dw = await confirm('sam.t', dl.card, { confirmText: 'Dana' });
  ok('the wrong name typed: refused', dw.statusCode === 400 && (await contactsNow()).some(c => c.name === 'Dana Lee'), dw.body);
  const dg = await confirm('sam.t', dl.card, { confirmText: 'dana lee' });
  ok('the name typed: deleted', dg.statusCode === 200 && dg.body.card.status === 'done' && !(await contactsNow()).some(c => c.name === 'Dana Lee'), dg.body);
  const ru = await undo('sam.t', dl.card);
  ok('Undo opens a card saving the same details again', ru.statusCode === 200 && ru.body.card.kind === 'supplier-contacts.restore'
    && blockRow(ru.body.card, 'email').after === 'dlee@northwind.example', ru.body);
  const rc = ru.body.card ? await confirm('sam.t', ru.body.card) : null;
  const again = (await contactsNow()).find(c => c.name === 'Dana Lee');
  ok('  and its confirm does (as a new contact)', rc && rc.body.card.status === 'done' && again && again.email === 'dlee@northwind.example'
    && again.phone === '555-0199' && again.id !== danaNow.id, [rc && rc.body, again]);
}

// ── Create PO from selected ─────────────────────────────────────────────────

async function fromProcurement() {
  section('Create PO from selected: who may, and the page\'s refusals');
  const base = { job: RV, rows: ['Turf Nails', 'Seam Tape'] };
  const msg = `create a PO from the selected procurement rows Turf Nails and Seam Tape on ${RV}`;
  for (const [user, who] of [['lee.k', 'level 1'], ['pat.s', 'sales'], ['kim.k', 'a login without Turf'], ['pave.a', 'a Paving admin']]) {
    const r = await propose(user, 'propose_purchase_order_from_procurement', base, { message: msg });
    ok(`${who}: no card`, !r.card && r.error, r.error || (r.card && r.card.status));
  }
  const pv = await propose('alex.r', 'propose_purchase_order_from_procurement', Object.assign({ division: 'paving' }, base), { message: msg + ' in paving' });
  ok('an admin asking in Paving: refused, Turf only', !pv.card && /Turf job page only/.test(pv.error || ''), pv.error);
  const mixed = await propose('alex.r', 'propose_purchase_order_from_procurement', { job: RV, rows: ['Turf Nails', 'Infill Sand'] },
    { message: `create a PO from the selected procurement rows Turf Nails and Infill Sand on ${RV}` });
  ok('rows of two vendors: refused, a PO has one supplier', !mixed.card && /2 different vendors/.test(mixed.error || ''), mixed.error || mixed.card);

  section('Create PO from selected: rows already on an order are asked');
  const t = await newThread('alex.r');
  const ask1 = await propose('alex.r', 'propose_purchase_order_from_procurement', { job: RV, rows: ['Turf Nails', 'Edging'] },
    { message: `create a PO from the selected procurement rows Turf Nails and Edging on ${RV}`, thread: t });
  ok('a row on PO-0041 is asked about, never put on a second order quietly', ask1.card && ask1.card.status === 'needs'
    && /already on PO-0041/.test(ask1.card.needs.question) && ask1.card.needs.choices.some(c => c.value === 'Only the rows with no PO'), ask1.error || ask1.card);
  const ask2 = await propose('alex.r', 'propose_purchase_order_from_procurement', { job: RV, rows: ['Turf Nails', 'Edging'] },
    { message: 'Only the rows with no PO', thread: t });
  ok('  answered "Only the rows with no PO": a card for Turf Nails alone', ask2.card && ask2.card.status === 'proposed'
    && /Rows linked to it \(1\)/.test(flat(ask2.card.blocks)) && /Turf Nails/.test(flat(ask2.card.blocks)) && !/Edging/.test(flat(ask2.card.blocks)), ask2.error || ask2.card);
  await cancel('alex.r', ask2.card);

  section('Create PO from selected: the order, its number and its links');
  const p = await propose('jordan.m', 'propose_purchase_order_from_procurement', base, { message: msg });
  ok('level 2 gets a card: one order, its number assigned on confirm, two rows', p.card && p.card.kind === 'po.create.from-procurement'
    && blockRow(p.card, 'po_number').after === 'Assigned on confirm' && /Rows linked to it \(2\)/.test(flat(p.card.blocks))
    && blockRow(p.card, 'supplier').after === 'Copperline Supply' && blockRow(p.card, 'notes').after === 'Quote CQ-77', p.error || p.card);
  ok('  no money on it', p.card && !MONEY.test(shown(p.card)), p.card && shown(p.card));
  if (!p.card) return;
  // A colleague puts Seam Tape on PO-0042 before the confirm.
  const tape = await rowNamed('rv', 'Seam Tape');
  const link = await proc('PATCH', `/api/procurement?division=turf&id=${tape.id}`, { fields: { po_id: 'o42', po_auto: true }, expect: { po_id: null } }, 'sam.t');
  ok('(setup) a colleague links Seam Tape to PO-0042', link.statusCode === 200, link.body);
  const c = await confirm('jordan.m', p.card);
  const made = (await poList()).filter(o => o.origin === 'mathis' && o.project_id === 'rv');
  ok('the confirm makes one order', c.statusCode === 200 && c.body.card.status === 'done' && made.length === 1, [c.body, made.map(o => o.po_number)]);
  const o = made[0] || {};
  ok('  numbered PO-0044: past PO-0042 and the retired PO-0043', o.po_number === 'PO-0044', o.po_number);
  ok('  as the card showed it', o.supplier === 'Copperline Supply' && o.project_id === 'rv' && o.cost_code === '05-100' && o.sub_code === '10'
    && o.notes === 'Quote CQ-77' && o.status === 'pending', o);
  const nails = await rowNamed('rv', 'Turf Nails');
  ok('  Turf Nails is linked to it', nails.po_id === o.id, nails);
  ok('  Seam Tape stays on the colleague\'s order, and the result lists it', (await rowNamed('rv', 'Seam Tape')).po_id === 'o42'
    && (c.body.card.result.lines || []).some(l => /Left on another order: Seam Tape/.test(l)) && /left off/.test(c.body.card.result.message), c.body.card.result);
  ok('  the result names the order for the open pages (one po message)', c.body.card.result.touched && c.body.card.result.touched.kind === 'po'
    && c.body.card.result.touched.ids.join() === String(o.id) && c.body.card.result.touched.divisions.join() === 'turf', c.body.card.result.touched);
  ok('  level 2 has no Undo (it deletes the order: level 3)', !c.body.card.result.undo.offered && /admin or level 3 can delete the order/.test(c.body.card.result.undo.note),
    c.body.card.result.undo);
  const again = await confirm('jordan.m', p.card);
  ok('a confirm after done answers the stored result and makes nothing more', again.body.card.status === 'done'
    && (await poList()).filter(x => x.origin === 'mathis' && x.project_id === 'rv').length === 1);

  section('Create PO from selected: Undo at level 3');
  const s = await propose('sam.t', 'propose_purchase_order_from_procurement', { job: RV, vendor: 'Valley Sand Co' },
    { message: `create a PO from the selected procurement rows of Valley Sand Co on ${RV}` });
  ok('(setup) a card for all of one vendor\'s rows', s.card && /Infill Sand/.test(flat(s.card.blocks)), s.error || s.card);
  const sc = s.card ? await confirm('sam.t', s.card) : null;
  const so = (await poList()).find(x => x.supplier === 'Valley Sand Co' && x.origin === 'mathis');
  ok('  made, numbered PO-0045, the row linked', sc && sc.body.card.status === 'done' && so && so.po_number === 'PO-0045'
    && (await rowNamed('rv', 'Infill Sand')).po_id === so.id, [sc && sc.body, so]);
  ok('  Undo offered at level 3', sc && sc.body.card.result.undo.offered, sc && sc.body.card.result);
  const su = await undo('sam.t', s.card);
  ok('Undo opens a red card typed by the order\'s number', su.statusCode === 200 && su.body.card.kind === 'po.from-procurement.undo'
    && su.body.card.danger && su.body.card.confirm.typed === 'PO-0045', su.body);
  const suc = su.body.card ? await confirm('sam.t', su.body.card, { confirmText: 'PO-0045' }) : null;
  ok('  its confirm takes the row off and deletes the order', suc && suc.body.card.status === 'done'
    && !(await rowNamed('rv', 'Infill Sand')).po_id && !(await poList()).some(x => x.po_number === 'PO-0045'), suc && suc.body);
}

// ── The chat turn ───────────────────────────────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
const OLD = ['query', 'library', 'open'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  return call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user);
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const ROW_TOOL = /^propose_(procurement_|supplier_contact|purchase_order_from_procurement)/;

async function chat() {
  section('The chat turn: which turns get these tools');
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const cases = [
    // [message, user, renders, wanted (all must be offered), unwanted (none may be)]
    [`add a procurement row on ${NF1} for Sand bags`, 'alex.r', CONSOLE, ['propose_procurement_row', 'propose_procurement_row_change'], ['propose_procurement_row_delete', 'propose_supplier_contact']],
    [`set the SCA status on the Rebar #4 row to Executed`, 'jordan.m', CONSOLE, ['propose_procurement_row_change'], ['propose_procurement_row_delete']],
    [`delete the Wire Mesh row from procurement on ${NF1}`, 'alex.r', CONSOLE, ['propose_procurement_row_delete'], []],
    ['add Dana Lee as a contact for Northwind Rebar', 'jordan.m', CONSOLE, ['propose_supplier_contact'], ['propose_supplier_contact_change', 'propose_supplier_contact_delete']],
    ['delete the Dana Lee contact', 'sam.t', CONSOLE, ['propose_supplier_contact_delete'], ['propose_procurement_row']],
    [`create a PO from the selected procurement rows on ${RV}`, 'alex.r', CONSOLE, ['propose_purchase_order_from_procurement'], []],
    [`make a PO for the Rebar #4 row on the procurement sheet`, 'alex.r', CONSOLE, ['propose_purchase_order_from_procurement', 'propose_purchase_order'], []],
    [`remove the lead time from the Rebar #4 row on procurement`, 'alex.r', CONSOLE, ['propose_procurement_row_change'], ['propose_procurement_row_delete']],
    ['Do we have a lead time set for the rebar?', 'alex.r', CONSOLE, [], null],
    ['what deadlines are coming up?', 'alex.r', CONSOLE, [], null],
    ['how do I add a contact?', 'alex.r', CONSOLE, [], null],
    ['how does procurement work?', 'alex.r', CONSOLE, [], null],
    ['who is the contact for Northwind Rebar?', 'alex.r', CONSOLE, [], null],
    ['can I create a PO from procurement?', 'alex.r', CONSOLE, [], null],
    [`add a procurement row on ${NF1} for Sand bags`, 'alex.r', OLD, [], null],
    [`add a procurement row on ${NF1} for Sand bags`, 'lee.k', CONSOLE, [], null],
    [`add a procurement row on ${NF1} for Sand bags`, 'pave.a', CONSOLE, [], null],
    ['add Dana Lee as a contact for Northwind Rebar', 'pat.s', CONSOLE, [], null],
  ];
  for (const [message, user, renders, want, unwanted] of cases) {
    await ask(user, { message, renders, turnId: turnId() });
    const got = offered();
    const rowTools = got.filter(n => ROW_TOOL.test(n));
    const label = `${user} "${message}"${renders === OLD ? ' (an older widget)' : ''}`;
    if (unwanted === null) ok(`${label}: none of these tools`, rowTools.length === 0, got);
    else ok(`${label}: ${want.join(', ')}`, want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n)), got);
  }
  await ask('jordan.m', { message: 'delete the Dana Lee contact', renders: CONSOLE, turnId: turnId() });
  ok('level 2 is not offered the contact delete it may not make', !offered().includes('propose_supplier_contact_delete'), offered());

  section('The chat turn: a card through the model');
  const tid = turnId();
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_procurement_row', input: { job: NF1, set: { description: 'Rubber mulch', quantity: 12, unit: 'BAG' } } }], stop: 'tool_use' }
    : { text: 'The card is ready to confirm.', stop: 'end_turn' };
  const r1 = await ask('alex.r', { message: `add a procurement row on ${NF1}: 12 BAG Rubber mulch`, renders: CONSOLE, turnId: tid, today: TODAY });
  ok('the card comes back with the answer', r1.statusCode === 200 && r1.body.proposals && r1.body.proposals.length === 1
    && r1.body.proposals[0].kind === 'procurement.row.create' && r1.body.proposals[0].status === 'proposed', r1.body);
  const toolResult = JSON.stringify(sent[1] && sent[1].messages && sent[1].messages[sent[1].messages.length - 1]);
  ok('  the model is told it waits for the user\'s confirm', /Awaiting the user/.test(toolResult), toolResult.slice(0, 300));
  ok('  nothing is written before the confirm', !(await rowNamed('nf1', 'Rubber mulch')));
  if (r1.body.proposals && r1.body.proposals[0]) await act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: r1.body.proposals[0].id, thread: r1.body.threadId });
  // A record's text that tries to steer a delete: the tool is not offered to a non-delete turn, and a call to it is refused.
  script = (body, i) => i === 0
    ? { tools: [{ name: 'propose_procurement_row_delete', input: { job: NF1, row: 'Rebar #4' } }], stop: 'tool_use' }
    : { text: 'Done.', stop: 'end_turn' };
  const r2 = await ask('alex.r', { message: `set the quote # on the Rebar #4 row on ${NF1} to Q-12`, renders: CONSOLE, turnId: turnId(), today: TODAY });
  ok('a delete the turn did not ask for makes no card', !(r2.body.proposals || []).length && !(await rowNamed('nf1', 'Rebar #4')).deleted_at, r2.body.proposals);
}

// ── The review's findings ──────────────────────────────────────────────────

async function contactSavedAgain() {
  section('Supplier contacts: the person saved again after a delete (review G1-S1)');
  const before = (await contactsNow()).find(c => c.name === 'Chris Park');
  ok('(setup) Chris Park is saved', Boolean(before), await contactsNow());
  if (!before) return;
  const d = await propose('sam.t', 'propose_supplier_contact_delete', { supplier: 'Copperline Supply', contact: 'Chris Park' },
    { message: 'delete the Chris Park contact at Copperline Supply' });
  const dc = d.card ? await confirm('sam.t', d.card, { confirmText: 'Chris Park' }) : null;
  ok('(setup) deleted through a card', dc && dc.body.card.status === 'done', dc && dc.body);
  // The Procurement picker saves the same email again, with no name.
  const re = await contactsApi('POST', '/api/supplier-contacts?division=turf', { supplier_name: 'Copperline Supply', name: '', email: before.email, phone: '' }, 'alex.r');
  ok('(setup) a colleague saves the same email again', re.statusCode === 201, [re.statusCode, re.body]);
  const theirs = () => contactsNow().then(l => JSON.stringify(l.find(c => c.id === re.body.contact.id)));
  const snap = await theirs();
  const u = await undo('sam.t', d.card);
  ok('Undo of the delete is refused: the person is saved again', u.statusCode === 409 && /saved again for Copperline Supply since/.test(u.body.error || ''), [u.statusCode, u.body]);
  ok('  and the colleague\'s contact is untouched', await theirs() === snap, [snap, await theirs()]);

  // The Undo card opened first, and the colleague's save after it.
  const robin = await contactsApi('POST', '/api/supplier-contacts?division=turf', { supplier_name: 'Valley Sand Co', name: 'Robin Hale', email: 'robin@valley.example' }, 'alex.r');
  ok('(setup) Robin Hale saved', robin.statusCode === 201, robin.body);
  const d2 = await propose('sam.t', 'propose_supplier_contact_delete', { supplier: 'Valley Sand Co', contact: 'Robin Hale' },
    { message: 'delete the Robin Hale contact at Valley Sand Co' });
  const dc2 = d2.card ? await confirm('sam.t', d2.card, { confirmText: 'Robin Hale' }) : null;
  const u2 = dc2 ? await undo('sam.t', d2.card) : null;
  ok('(setup) deleted, and its Undo card opened', u2 && u2.statusCode === 200 && u2.body.card.kind === 'supplier-contacts.restore', u2 && u2.body);
  if (!u2 || !u2.body.card) return;
  const re2 = await contactsApi('POST', '/api/supplier-contacts?division=turf', { supplier_name: 'Valley Sand Co', name: '', email: 'robin@valley.example', phone: '' }, 'alex.r');
  const snap2 = JSON.stringify((await contactsNow()).find(c => c.id === re2.body.contact.id));
  const rc = await confirm('sam.t', u2.body.card);
  ok('its confirm is refused as stale, saying the person is saved again', rc.statusCode === 409 && rc.body.card.status === 'stale'
    && /Robin Hale is saved again for Valley Sand Co since\. Nothing was changed\./.test(rc.body.card.result.message), [rc.statusCode, rc.body.card && rc.body.card.result]);
  ok('  and the colleague\'s contact is untouched', JSON.stringify((await contactsNow()).find(c => c.id === re2.body.contact.id)) === snap2);
}

async function hiddenFromSales() {
  section('A login moved to sales reads its old cards with no record text (review G1-S2)');
  const p = await propose('jordan.m', 'propose_procurement_row', { job: NF1, set: { description: 'Geo grid' } }, { message: `add a procurement row on ${NF1} for Geo grid` });
  const c = p.card ? await confirm('jordan.m', p.card) : null;
  ok('(setup) level 2 adds Geo grid', c && c.body.card.status === 'done', c && c.body);
  const u = c ? await undo('jordan.m', p.card) : null;
  ok('(setup) and opens its Undo card', u && u.statusCode === 200 && u.body.card.kind === 'procurement.delete', u && u.body);
  const k = await propose('jordan.m', 'propose_supplier_contact', { supplier: 'Valley Sand Co', name: 'Kim Vo', email: 'kim.vo@valley.example' },
    { message: 'add Kim Vo kim.vo@valley.example as a contact for Valley Sand Co', thread: p.thread });
  ok('(setup) and a contact card', k.card && k.card.status === 'proposed', k.error || k.card);
  if (!u || !u.body.card) return;
  const thread = () => act('GET', `/api/ai/mathis-actions?thread=${p.thread}`, null, 'jordan.m');
  const SECRET = /Geo grid|Kim Vo|kim\.vo@|Valley Sand/;
  ok('(setup) at level 2 the thread shows them whole', SECRET.test(JSON.stringify((await thread()).body)));
  await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify({ turf: 'sales', paving: 'level2' }), IDS['jordan.m']]);
  try {
    const t = await thread();
    ok('moved to Turf sales: the thread\'s cards carry no material, vendor or contact text', t.statusCode === 200 && t.body.cards.length >= 3
      && !SECRET.test(JSON.stringify(t.body)), t.body);
    ok('  each says only that it is a change card made in Turf Management', t.body.cards.every(x => x.title === 'A change card you made in Turf Management'
      && !x.blocks.length && !x.summary && !x.record && !x.request && !(x.confirm && x.confirm.typed)), t.body.cards);
    const wrong = await confirm('jordan.m', u.body.card, { confirmText: 'nope' });
    ok('a confirm with the wrong name typed is not told the name', wrong.statusCode === 400 && !SECRET.test(JSON.stringify(wrong.body)), wrong.body);
    const right = await confirm('jordan.m', u.body.card, { confirmText: 'Geo grid' });
    ok('the right name: refused at sales, nothing deleted, and the card still says nothing of the row', right.statusCode === 403
      && !(await rowNamed('nf1', 'Geo grid')).deleted_at && !SECRET.test(JSON.stringify(right.body)), right.body);
  } finally {
    await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(PEOPLE['jordan.m'].roles), IDS['jordan.m']]);
  }
  if (k.card) await cancel('jordan.m', k.card);
}

async function cardsSayWhich() {
  section('Change cards say which row or person they change (review G1-card-1)');
  const add = await addRow('nf1', { id: 'pi-geo', description: 'Geo Fabric', quantity: 10, unit: 'ROLL', vendor: 'Valley Sand Co', cost_code: '02-200', sub_code: '10' }, 'alex.r');
  ok('(setup) a Geo Fabric row', Boolean(add));
  const p = await propose('alex.r', 'propose_procurement_row_change', { job: NF1, row: 'Valley Sand', set: { lead_time_days: 21 } },
    { message: `set the lead time on the Valley Sand row on ${NF1} to 21` });
  ok('(setup) a card for the row picked by its vendor', p.card && p.card.status === 'proposed', p.error || p.card);
  if (!p.card) return;
  // What the console draws of a card of one block with no summary: its rows (not its heading).
  const drawn = card => JSON.stringify((card.blocks || []).map(b => (card.blocks.length > 1 || b.summary ? [b.heading, b.summary] : []).concat(b.rows)))
    + JSON.stringify(card.sections) + JSON.stringify(card.notes) + card.title;
  ok('  the rows drawn name the row (Material Geo Fabric)', blockRow(p.card, 'description') && blockRow(p.card, 'description').after === 'Geo Fabric'
    && !blockRow(p.card, 'description').before && /Geo Fabric/.test(drawn(p.card)), p.card.blocks);
  const c = await confirm('alex.r', p.card);
  const u = c.body.card && c.body.card.status === 'done' ? await undo('alex.r', p.card) : null;
  ok('  and so do its Undo card\'s', u && u.statusCode === 200 && /Geo Fabric/.test(drawn(u.body.card)), u && u.body);
  if (u && u.body.card) await cancel('alex.r', u.body.card);
  const sc = await propose('sam.t', 'propose_supplier_contact_change', { supplier: 'Copperline Supply', contact: 'chris@copperline.example', set: { phone: '555-0199' } },
    { message: 'change the phone of chris@copperline.example at Copperline Supply to 555-0199' });
  ok('a contact change card names the contact in its rows', sc.card && blockRow(sc.card, 'email') && blockRow(sc.card, 'email').after === 'chris@copperline.example'
    && /chris@copperline\.example/.test(drawn(sc.card)), sc.error || (sc.card && sc.card.blocks));
  if (sc.card) await cancel('sam.t', sc.card);
}

async function codeChangeFiles() {
  section('A cost code change says the row\'s files move between folders (review G1-card-3)');
  await q(`INSERT INTO project_folders (id, company_code, division, project_id, name, kind, slug, cost_code, sort_order)
           VALUES ('f-user', $1, 'turf', 'nf1', 'Submittals', 'user', NULL, NULL, 900),
                  ('f-cc-02200', $1, 'turf', 'nf1', '02-200', 'cost_code', 'cc-02-200', '02-200', 800)`, [CO]);
  await q(`INSERT INTO project_documents (id, company_code, division, project_id, filename, storage_key)
           VALUES ('doc-geo', $1, 'turf', 'nf1', 'geo-fabric-spec.pdf', 'k/doc-geo')`, [CO]);
  await q(`INSERT INTO document_links (document_id, company_code, link_type, target_id) VALUES
           ('doc-geo', $1, 'folder', 'f-user'), ('doc-geo', $1, 'procurement', 'pi-geo'), ('doc-geo', $1, 'folder', 'f-cc-02200')`, [CO]);
  const p = await propose('alex.r', 'propose_procurement_row_change', { job: NF1, row: 'Geo Fabric', set: { cost_code: '03-100', sub_code: '20' } },
    { message: `change the codes on the Geo Fabric row on ${NF1} to 03-100 / 20` });
  ok('(setup) a code change card', p.card && p.card.status === 'proposed', p.error || p.card);
  if (!p.card) return;
  const also = (p.card.sections || []).find(x => x.key === 'also');
  ok('the card says the file moves from the 02-200 folder to the 03-100 folder (made if missing)', also
    && also.items.some(i => /The file attached to this row is filed in the 03-100 folder in the job's Documents \(the folder is made if it is missing\), and leaves the 02-200 folder/.test(i)), p.card.sections);
  ok('  and no longer says only the cells change', !p.card.notes.some(n => /Only these cells change/.test(n)), p.card.notes);
  const c = await confirm('alex.r', p.card);
  const links = (await q(`SELECT f.name FROM document_links l JOIN project_folders f ON f.id = l.target_id
                          WHERE l.document_id = 'doc-geo' AND l.link_type = 'folder' ORDER BY f.name`)).map(r => r.name);
  ok('  what lands is what it said', c.body.card.status === 'done' && links.join() === '03-100,Submittals', [links, c.body.card.result]);
  const plain = await propose('alex.r', 'propose_procurement_row_change', { job: NF1, row: 'Rebar #4', set: { cost_code: '03-100', sub_code: '20' } },
    { message: `change the codes on the Rebar #4 row on ${NF1} to 03-100 / 20` });
  ok('a row with no files: no such section, and only the cells change', plain.card && !(plain.card.sections || []).some(x => x.key === 'also')
    && plain.card.notes.some(n => /Only these cells change/.test(n)), plain.error || plain.card);
  if (plain.card) await cancel('alex.r', plain.card);
  const del = await propose('alex.r', 'propose_procurement_row_delete', { job: NF1, row: 'Geo Fabric' }, { message: `delete the Geo Fabric row from procurement on ${NF1}` });
  ok('a delete of a row with a file attached: the file stays in Documents, said once', del.card
    && ((del.card.sections || []).find(x => x.key === 'stays') || { items: [] }).items.includes('The file attached to the row stays in Documents'), del.error || (del.card && del.card.sections));
  if (del.card) await cancel('alex.r', del.card);
  // Deleted and brought back: its file is filed in its code's folder again.
  const d = await propose('alex.r', 'propose_procurement_row_delete', { job: NF1, row: 'Geo Fabric' }, { message: `delete the Geo Fabric row from procurement on ${NF1}` });
  const dc = d.card ? await confirm('alex.r', d.card, { confirmText: 'Geo Fabric' }) : null;
  const ru = dc ? await undo('alex.r', d.card) : null;
  const ra = ru && ru.body.card && (ru.body.card.sections || []).find(x => x.key === 'also');
  ok('the Undo of its delete says its file is filed in its 03-100 folder again', ra && ra.items.some(i => /filed in its 03-100 folder in the job's Documents again/.test(i)),
    ru && ru.body);
  if (ru && ru.body.card) await cancel('alex.r', ru.body.card);
}

async function twoOfOneName() {
  section('Two saved contacts of one name: asked, never guessed (review G1-card-4)');
  const b = await contactsApi('POST', '/api/supplier-contacts?division=turf', { id: 'sc-morgan-b', supplier_name: 'Northwind Rebar', name: 'Morgan Ash', email: 'morgan@zeta.example' }, 'alex.r');
  await q(`UPDATE supplier_contacts SET created_at = NOW() - interval '2 days' WHERE id = 'sc-morgan-b'`);
  const a = await contactsApi('POST', '/api/supplier-contacts?division=turf', { id: 'sc-morgan-a', supplier_name: 'Northwind Rebar', name: 'Morgan Ash', email: 'morgan@alpha.example' }, 'alex.r');
  ok('(setup) two Morgan Ash contacts', b.statusCode === 201 && a.statusCode === 201, [b.body, a.body]);
  const t = await newThread('sam.t');
  const msg = 'add Morgan Ash at Northwind Rebar as a contact, phone 555-0101';
  const input = { supplier: 'Northwind Rebar', name: 'Morgan Ash', phone: '555-0101' };
  const q1 = await propose('sam.t', 'propose_supplier_contact', input, { message: msg, thread: t });
  ok('the name alone: a question listing both, not a card', q1.card && q1.card.status === 'needs' && q1.card.needs.choices.length === 2
    && q1.card.needs.choices.some(c => /morgan@alpha\.example/.test(c.label)) && q1.card.needs.choices.some(c => /morgan@zeta\.example/.test(c.label)), q1.error || q1.card);
  if (!q1.card || !q1.card.needs) return;
  const pick = q1.card.needs.choices.find(c => /morgan@alpha\.example/.test(c.label));
  const p = await propose('sam.t', 'propose_supplier_contact', input, { message: pick.value, thread: t });
  ok('  answered: a fill-in card for the one picked', p.card && p.card.status === 'proposed' && blockRow(p.card, 'email').after === 'morgan@alpha.example'
    && blockRow(p.card, 'phone').after === '555-0101', p.error || p.card);
  if (!p.card) return;
  const c = await confirm('sam.t', p.card);
  const now = await contactsNow();
  const got = id => now.find(x => x.id === id) || {};
  ok('  its confirm fills that one, and not the other', c.body.card.status === 'done' && got('sc-morgan-a').phone === '555-0101' && got('sc-morgan-b').phone === '',
    [c.body.card.result, got('sc-morgan-a'), got('sc-morgan-b')]);
  ok('  and names it as the contact it touched', c.body.card.result.touched && c.body.card.result.touched.ids.join() === 'sc-morgan-a', c.body.card.result.touched);
}

async function levelTwoAddSaysNoUndo() {
  section('A level 2 add card says it has no Undo (review G1-card-5)');
  const msg = 'add Lou Reyes lou@valley.example as a contact for Valley Sand Co';
  const input = { supplier: 'Valley Sand Co', name: 'Lou Reyes', email: 'lou@valley.example' };
  const l2 = await propose('jordan.m', 'propose_supplier_contact', input, { message: msg });
  const l3 = await propose('sam.t', 'propose_supplier_contact', input, { message: msg });
  const after = card => ((card && card.sections) || []).filter(x => x.key === 'afterwards').flatMap(x => x.items).join(' | ');
  ok('level 2: the card says there is no Undo at its level, and who can delete it', /No Undo at your level: an admin or level 3 can delete it on the Suppliers tab/.test(after(l2.card)), after(l2.card));
  ok('level 3: the card says its Undo deletes it again', /Undo \(level 3 and up, for 24 hours while no one changes the contact\) deletes it again/.test(after(l3.card)), after(l3.card));
  if (l2.card) await cancel('jordan.m', l2.card);
  if (l3.card) await cancel('sam.t', l3.card);
}

async function fromProcurementBidCodes() {
  section('Create PO from selected: a row\'s bid line codes, as the sheet reads them (review G1-card-2, G1-card-6)');
  const blobKey = `${CO}:fct_project_nf1`;
  const blob = (await q('SELECT value FROM app_data WHERE key = $1', [blobKey]))[0].value;
  blob.bidItems = blob.bidItems.concat([
    { id: 'b-curb', cost_code: '04-300', sub_code: '', description: 'Concrete Curb', quantity: 500, unit: 'LF', unit_cost: 22, budget: 11000 },
    { id: 'b-tile', cost_code: '06-100', sub_code: '30', description: 'Drain Tile', quantity: 100, unit: 'LF' },
  ]);
  await q('UPDATE app_data SET value = $2::jsonb WHERE key = $1', [blobKey, JSON.stringify(blob)]);
  await q(`INSERT INTO procurement_items (id, company_code, division, project_id, description, quantity, unit, vendor, cost_code, sub_code, bid_item_id, source)
           VALUES ('pi-curb', $1, 'turf', 'nf1', 'Curb Forms', 500, 'LF', 'Valley Sand Co', '04-300', '', 'b-curb', 'bid'),
                  ('pi-tile', $1, 'turf', 'nf1', 'Drain Tile 6in', 100, 'LF', 'Copperline Supply', '06-100', '25', 'b-tile', 'bid')`, [CO]);
  const o50 = { id: 'o50', po_number: 'PO-0050', title: 'Curb forms', supplier: 'Valley Sand Co', status: 'pending', date_created: '2026-12-02',
    project_id: 'nf1', cost_code: '04-300', sub_code: '', notes: '', lines: [] };
  const r50 = await poPage('POST', '/api/purchase-orders?division=turf', { purchaseOrder: o50 });
  ok('(setup) PO-0050 on the Concrete Curb code (04-300, no sub code)', r50.statusCode === 200, r50.body);
  const p = await propose('alex.r', 'propose_purchase_order_from_procurement', { job: NF1, rows: ['Curb Forms'] },
    { message: `create a PO from the selected procurement rows Curb Forms on ${NF1}` });
  ok('a row on a bid line with a cost code alone, matched to PO-0050: asked, as the sheet asks', p.card && p.card.status === 'needs'
    && /already on PO-0050/.test(p.card.needs.question), p.error || p.card);
  const t = await propose('alex.r', 'propose_purchase_order_from_procurement', { job: NF1, rows: ['Drain Tile 6in'] },
    { message: `create a PO from the selected procurement rows Drain Tile 6in on ${NF1}` });
  ok('a row whose stored codes lag its bid line: the order is coded to the bid line\'s 06-100 / 30', t.card && t.card.status === 'proposed'
    && blockRow(t.card, 'codes') && blockRow(t.card, 'codes').after === '06-100 / 30', t.error || (t.card && t.card.blocks));
  if (!t.card) return;
  const c = await confirm('alex.r', t.card);
  const made = (await poList()).find(o => o.title === 'Drain Tile 6in');
  ok('  and the order lands so', c.body.card.status === 'done' && made && made.cost_code === '06-100' && made.sub_code === '30', [c.body.card.result, made]);
}

async function seed() {
  // Turf orders: PO-0042 is the highest on the list, PO-0043 was deleted (retired).
  const o42 = { id: 'o42', po_number: 'PO-0042', title: 'Rebar', supplier: 'Northwind Rebar', status: 'pending', date_created: '2026-12-01',
    project_id: 'nf1', cost_code: '02-200', sub_code: '10', notes: '', lines: [] };
  const r42 = await poPage('POST', '/api/purchase-orders?division=turf', { purchaseOrder: o42 });
  const r43 = await poPage('POST', '/api/purchase-orders?division=turf', { purchaseOrder: Object.assign({}, o42, { id: 'o43', po_number: 'PO-0043', title: 'Old' }) });
  const d43 = await poPage('DELETE', '/api/purchase-orders?division=turf&id=o43');
  ok('(setup) PO-0042 on the list, PO-0043 deleted', r42.statusCode === 200 && r43.statusCode === 200 && d43.statusCode === 200, [r42.body, r43.body, d43.body]);
  // PO-0041 is Riverside's, raised for its Edging row (linked to it).
  const r41 = await poPage('POST', '/api/purchase-orders?division=turf', { purchaseOrder: { id: 'o41', po_number: 'PO-0041', title: 'Edging',
    supplier: 'Copperline Supply', status: 'pending', date_created: '2026-12-01', project_id: 'rv', cost_code: '05-100', sub_code: '10', notes: '', lines: [] } });
  ok('(setup) PO-0041 on Riverside', r41.statusCode === 200, r41.body);
  const rows = [
    ['nf1', { id: 'pi-rebar', description: 'Rebar #4', quantity: 200, unit: 'EA', vendor: 'Northwind Rebar', cost_code: '02-200', sub_code: '10' }],
    ['nf1', { id: 'pi-mesh', description: 'Wire Mesh', quantity: 60, unit: 'EA', vendor: 'Northwind Rebar', cost_code: '02-200', sub_code: '10', po_id: 'o42', po_auto: true }],
    ['rv', { id: 'pi-nails', description: 'Turf Nails', quantity: 3000, unit: 'EA', vendor: 'Copperline Supply', cost_code: '05-100', sub_code: '10', quote_number: 'CQ-77' }],
    ['rv', { id: 'pi-tape', description: 'Seam Tape', quantity: 40, unit: 'ROLL', vendor: 'Copperline Supply', cost_code: '05-100', sub_code: '10', quote_number: 'CQ-77' }],
    ['rv', { id: 'pi-sand', description: 'Infill Sand', quantity: 90, unit: 'TON', vendor: 'Valley Sand Co', cost_code: '05-100', sub_code: '20' }],
    ['rv', { id: 'pi-edge', description: 'Edging', quantity: 300, unit: 'LF', vendor: 'Copperline Supply', cost_code: '05-100', sub_code: '10', po_id: 'o41', po_auto: true }],
  ];
  for (const [project, item] of rows) {
    const made = await addRow(project, item, 'alex.r');
    if (!made) ok(`(setup) row ${item.description}`, false);
  }
  const chris = await contactsApi('POST', '/api/supplier-contacts?division=turf', { supplier_name: 'Copperline Supply', name: 'Chris Park', email: 'chris@copperline.example' }, 'alex.r');
  ok('(setup) rows and a saved contact', (await rowsOf('nf1')).length === 2 && (await rowsOf('rv')).length === 4 && chris.statusCode < 300, chris.body);
}

// ── T1: every tool, table-driven ─────────────────────────────────────────────
// Each tool proposed at each tier that may not use it gives no card; and each
// tool's card, its grant taken away before the confirm, is refused with
// nothing written. Records of its own, so no earlier section's leftovers
// decide it.
async function t1Pass() {
  section('T1 (every tool): each tier that may not use it gets no card');
  await addRow('nf1', { id: 'pi-t1-stakes', description: 'T1 Stakes', quantity: 10, unit: 'EA', vendor: 'Northwind Rebar', cost_code: '02-200', sub_code: '10' }, 'alex.r');
  await addRow('rv', { id: 'pi-t1-pins', description: 'T1 Pins', quantity: 500, unit: 'EA', vendor: 'Granite Ridge Supply', cost_code: '05-100', sub_code: '10' }, 'alex.r');
  await addRow('rv', { id: 'pi-t1-glue', description: 'T1 Glue', quantity: 8, unit: 'EA', vendor: 'Granite Ridge Supply', cost_code: '05-100', sub_code: '10' }, 'alex.r');
  await contactsApi('POST', '/api/supplier-contacts?division=turf', { supplier_name: 'Northwind Rebar', name: 'T1 Casey', email: 't1.casey@northwind.example' }, 'alex.r');
  const NOT_TURF = [['lee.k', 'level 1'], ['pat.s', 'sales'], ['kim.k', 'a login without Turf'], ['pave.a', 'a Paving and Kiewit admin']];
  const L1 = { turf: 'level1', paving: 'level2' };
  const L2 = { turf: 'level2', paving: 'level3' };
  const T1 = [
    { tool: 'propose_procurement_row', input: { job: NF1, set: { description: 'T1 Flags' } }, message: `add a procurement row on ${NF1} for T1 Flags`,
      by: 'jordan.m', no: NOT_TURF, demote: L1 },
    { tool: 'propose_procurement_row_change', input: { job: NF1, row: 'T1 Stakes', set: { quantity: 12 } }, message: `change the quantity of T1 Stakes on ${NF1} to 12`,
      by: 'jordan.m', no: NOT_TURF, demote: L1 },
    { tool: 'propose_procurement_row_delete', input: { job: NF1, row: 'T1 Stakes' }, message: `delete the T1 Stakes row from procurement on ${NF1}`,
      by: 'jordan.m', no: NOT_TURF, demote: L1 },
    { tool: 'propose_purchase_order_from_procurement', input: { job: RV, rows: ['T1 Pins', 'T1 Glue'] },
      message: `create a PO from the selected procurement rows T1 Pins and T1 Glue on ${RV}`, by: 'jordan.m', no: NOT_TURF, demote: L1 },
    { tool: 'propose_supplier_contact', input: { supplier: 'Northwind Rebar', name: 'T1 Robin', email: 't1.robin@northwind.example' },
      message: 'add T1 Robin as a contact for Northwind Rebar, t1.robin@northwind.example', by: 'jordan.m', no: NOT_TURF, demote: L1 },
    { tool: 'propose_supplier_contact_change', input: { supplier: 'Northwind Rebar', contact: 'T1 Casey', set: { email: 't1.casey2@northwind.example' } },
      message: 'change the email of the T1 Casey contact at Northwind Rebar to t1.casey2@northwind.example', by: 'sam.t',
      no: [['jordan.m', 'level 2 (the Suppliers tab is level 3)']].concat(NOT_TURF), demote: L2 },
    { tool: 'propose_supplier_contact_delete', input: { supplier: 'Northwind Rebar', contact: 'T1 Casey' }, message: 'delete the T1 Casey contact at Northwind Rebar',
      by: 'sam.t', no: [['jordan.m', 'level 2']].concat(NOT_TURF), demote: L2 },
  ];
  const writes = async () => flat([await rowsOf('nf1'), await rowsOf('rv'), await contactsNow(), await poList()]);
  for (const t of T1) {
    for (const [user, who] of t.no) {
      const r = await propose(user, t.tool, t.input, { message: t.message });
      // The refusal is the page's rule, not a request the tool cannot read.
      ok(`${t.tool}: ${who}: no card`, !(r.card && r.card.status === 'proposed') && r.error && !/not in the right shape/.test(r.error), r.error || (r.card && r.card.status));
      if (r.card) await cancel(user, r.card);
    }
  }
  section('T1 (every tool): the grant taken away before the confirm: refused, nothing written');
  for (const t of T1) {
    const p = await propose(t.by, t.tool, t.input, { message: t.message });
    if (!(p.card && p.card.status === 'proposed')) { ok(`${t.tool}: (setup) a card for ${t.by}`, false, p.error || (p.card && p.card.status)); continue; }
    const before = await writes();
    await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(t.demote), IDS[t.by]]);
    const c = await confirm(t.by, p.card, p.card.confirm && p.card.confirm.typed ? { confirmText: p.card.confirm.typed } : null);
    ok(`${t.tool}: ${t.by} moved down before the confirm: refused, nothing written`, c.statusCode === 403 && c.body.card && c.body.card.status === 'refused'
      && (await writes()) === before, [c.statusCode, c.body && (c.body.error || (c.body.card && c.body.card.status))]);
    await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(PEOPLE[t.by].roles), IDS[t.by]]);
  }
}

(async () => {
  try {
    await setUp();
    await seed();
    await rowCreate();
    await rowLevels();
    await rowEdit();
    await rowDelete();
    await contacts();
    await fromProcurement();
    await chat();
    await contactSavedAgain();
    await hiddenFromSales();
    await cardsSayWhich();
    await codeChangeFiles();
    await twoOfOneName();
    await levelTwoAddSaysNoUndo();
    await fromProcurementBidCodes();
    await t1Pass();
  } catch (err) {
    failed++;
    console.log('  ✗ threw: ' + (err && err.stack || err));
  } finally {
    await cleanUp().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
