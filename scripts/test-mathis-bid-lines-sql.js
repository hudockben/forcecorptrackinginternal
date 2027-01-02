#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards on a job's bid lines (PR 4 G4: api/lib/mathis-actions/
 * kinds/bid-lines.js), against a real Postgres: a line's fields (bid.line,
 * several lines of one job on one card, and the quick edit across jobs), a
 * line added or removed (bid.line.add, bid.line.remove), a change order added
 * or deleted (bid.co.add, bid.co.delete) and Mark Complete (bid.complete),
 * each through the pages' own line save (PUT /api/bid-items) with what it
 * gains in G4: `add` and `after` (body fields any caller may send: insert
 * only, at a named place), the bidLine: 'remove' knob, the Mark Complete
 * allowance (knob) and the 'add-priced' refusal.
 *
 * Run: PG_TEST_URL=postgres://user:pw@localhost/some_test_db node scripts/test-mathis-bid-lines-sql.js
 *      (schema applied: auth-schema.sql then neon-schema.sql)
 *
 * Driven through the real handlers, in-process: api/ai/mathis.js with a
 * stand-in model, api/ai/mathis-actions.js and api/bid-items.js, with the
 * neon driver swapped for this pool. The stand-in model never reaches the
 * network; the key below is a placeholder the stub ignores. Every job, code,
 * figure and name here is made up.
 *
 * Covers the G4 tests of the alignment: the handler's knobs and body fields
 * (Paving level 2's Mark Complete only through Mathis with its own knob and
 * only is_complete different; add on a held id answered Exists, over HTTP and
 * through Mathis; a line placed with and without after; a remove knob with no
 * own `mathis` object, or from a body, refused; 'add-priced'; a priced remove
 * below level 3 refused); who may, at each tier in each division; two lines
 * of one job on one card; no net change-order entry ever sent; the chat turn
 * offering the change-order tool; quantity '10' canonical (the page's own
 * re-apply, lifted from tracker.html, against Mathis's stored write); a level
 * 3 quantity edit taking pctBasis off and its Undo putting it back; Mark
 * Complete keeping a bid_item_cost-only price; a sub code change announced to
 * the job, Procurement and purchase orders and renamed back by Undo; the card
 * text by tier (R20) and the typed text of the red cards; a level moved to
 * sales reading the hidden card; D10 and D14 refused in words; the version
 * check; deleted stays deleted; and a guard that the kinds, tools, families
 * and intent readings before G4 are as they were.
 */

const fs     = require('fs');
const path   = require('path');
const { yieldsToQuarryWords } = require('./lib/quarry-words-aside');
const vm     = require('vm');
const Module = require('module');
const { execFileSync } = require('child_process');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_test';
const dbName = (URL_.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET = 'mathis-bid-lines-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
// The model is stubbed below; this placeholder only gets the handler past its
// "configured?" check. Nothing here reaches the network.
process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';

const pool = new Pool({ connectionString: URL_, max: 8 });
const statements = [];
let beforeStatement = null;
const makeSql = c => async (strings, ...values) => {
  if (typeof strings === 'string') return c.query(strings, values[0] || []).then(r => r.rows);
  let text = '';
  strings.forEach((s, i) => { text += s + (i < values.length ? '$' + (i + 1) : ''); });
  statements.push({ text, values });
  if (beforeStatement) { const f = beforeStatement; const r = f(text, values); if (r === true) beforeStatement = null; else if (r && r.then) { beforeStatement = null; await r; } }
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
// The module G4 adds: missing on the code before it, so each check that
// needs it fails there rather than the whole run.
const opt = p => { try { return require(path.join(ROOT, p)); } catch (err) { if (err.code === 'MODULE_NOT_FOUND') return null; throw err; } };
const actions  = require(path.join(ROOT, 'api/lib/mathis-actions'));
const registry = require(path.join(ROOT, 'api/lib/mathis-actions/registry.js'));
const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
const preview  = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));
const intent   = require(path.join(ROOT, 'api/lib/mathis-actions/intent.js'));
const invokeM  = require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js'));
const BL       = opt('api/lib/mathis-actions/kinds/bid-lines.js');
const MK       = require(path.join(ROOT, 'api/lib/mathis-knobs.js'));
const money    = require(path.join(ROOT, 'api/lib/job-money-keep.js'));
const redact   = require(path.join(ROOT, 'api/lib/money-redact.js'));
const bidH     = require(path.join(ROOT, 'api/bid-items.js'));
const actHandler = require(path.join(ROOT, 'api/ai/mathis-actions.js'));
const askHandler = require(path.join(ROOT, 'api/ai/mathis.js'));
const { requireFn, sliceSource, evalSlice } = require(path.join(ROOT, 'scripts/lib/fn-source.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else   { failed++; console.log('  \u2717 ' + l + (d !== undefined && d !== '' ? '  \u2014 ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const q = (t, v = []) => pool.query(t, v).then(r => r.rows);
const section = t => console.log('\n' + t);
const flat = c => JSON.stringify(c);
const canon = v => (Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = canon(v[k]); return o; }, {}) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const num = v => (v === '' || v == null ? null : Number(v));
const CONSOLE_OUT = { warn: console.warn, error: console.error };
const quiet = async fn => {
  console.warn = () => {}; console.error = () => {};
  try { return await fn(); } finally { Object.assign(console, CONSOLE_OUT); }
};

// Every line Mathis sends through invoke.js, as sent (the net change-order check).
const SENT_BID = [];
const realBid = invokeM.HANDLERS['bid-items'];
if (realBid) {
  invokeM.HANDLERS['bid-items'] = () => {
    const h = realBid();
    return (req, res) => { SENT_BID.push({ body: JSON.parse(JSON.stringify(req.body || {})), mathis: req.mathis }); return h(req, res); };
  };
}

const CO = 'MATHBIDTEST';
const S = key => `${CO}:${key}`;
const TOKENS = {};
const IDS = {};
const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PFX = { turf: 'fct_', paving: 'fct_paving_', kiewit: 'fct_kiewit_', mansio: 'fct_mansio_' };
const DLABEL = { turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' };
const TIERS = ['sales', 'level1', 'level2', 'level3', 'admin', 'no_access'];
const jobKey = (d, id) => `${PFX[d]}project_${id}`;
const idxKey = d => `${PFX[d]}projects_index`;
const TODAY = new Date().toISOString().slice(0, 10);

async function cleanUp() {
  for (const t of ['record_tombstones', 'record_tombstone_rejects']) await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]).catch(() => {});
  await q('DELETE FROM procurement_items WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM bid_items WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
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

// One login per tier in each division (`turf.level3`...), a platform admin.
const PEOPLE = {};
for (const d of DIVS) for (const t of TIERS) PEOPLE[`${d}.${t}`] = { roles: { [d]: t } };
Object.assign(PEOPLE, {
  'all.admin': { roles: { turf: 'admin', paving: 'admin', kiewit: 'admin', mansio: 'admin' } },
  'plat.a': { roles: null, platform: true },
  'mover': { roles: { turf: 'level3' } },
});

async function setUp() {
  await cleanUp();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Fieldline Bid Co', '{turf,paving,kiewit,mansio}')", [CO]);
  for (const [username, p] of Object.entries(PEOPLE)) {
    const role = p.platform ? 'admin' : 'level1';
    const id = (await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
                         VALUES ($1, $2, 'x', $3, $4, $5) RETURNING id`,
      [username, CO, role, p.roles ? JSON.stringify(p.roles) : null, Boolean(p.platform)]))[0].id;
    IDS[username] = id;
    TOKENS[username] = jwt.sign({ userId: id, username, name: username, companyCode: CO, role,
      divisionRoles: p.roles || undefined, isPlatformAdmin: Boolean(p.platform) }, process.env.JWT_SECRET);
  }
}

function fakeRes() {
  return { statusCode: 200, body: null, headers: {}, chunks: [],
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }, status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, send(o) { this.body = o; return this; },
    writeHead(c) { this.statusCode = c; return this; }, write(s) { this.chunks.push(String(s)); return true; } };
}
async function call(h, method, url, body, as, rev) {
  const u = new URL(url, 'http://x');
  const res = fakeRes();
  const req = { method, query: Object.fromEntries(u.searchParams), body: body == null ? {} : body,
    headers: { authorization: 'Bearer ' + TOKENS[as || 'all.admin'], 'x-fct-page-rev': String(rev || '8') } };
  await h(req, res);
  return res;
}
// A call as invoke.js makes one (the marker), with a `mathis` object of its own or none.
async function marked(as, query, body, mathis) {
  const res = fakeRes();
  const req = { method: 'PUT', url: '/api/bid-items', query, body,
    headers: { authorization: 'Bearer ' + TOKENS[as], 'x-fct-page-rev': '8', 'content-type': 'application/json' } };
  if (mathis !== undefined) req.mathis = mathis;
  req[MK.MATHIS_CALL] = true;
  await quiet(() => bidH(req, res));
  return res;
}
const act = (method, url, body, as) => call(actHandler, method, url, body, as);
const pool_sql = makeSql(pool);

const seedKey = (key, value, ago = '1 minute') => q(
  `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp() - $3::interval)
   ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`, [S(key), JSON.stringify(value), ago]);
const blob = async key => { const r = await q('SELECT value FROM app_data WHERE key = $1', [S(key)]); return r.length ? r[0].value : undefined; };
const versionOf = async key => ((await q(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM app_data WHERE key = $1`, [S(key)]))[0] || {}).v || null;
const job = (d, id = 'g4j1') => blob(jobKey(d, id));
const lineOf = async (d, lineId, id = 'g4j1') => ((await job(d, id)) || { bidItems: [] }).bidItems.find(l => l && l.id === lineId) || null;
const idsOf = async (d, id = 'g4j1') => ((await job(d, id)) || { bidItems: [] }).bidItems.map(l => l.id);
const tsOf = async d => { const v = await blob(idxKey(d)); return v && typeof v === 'object' && !Array.isArray(v) ? v._ts : null; };
// The page's own line save (api/bid-items.js), on the version it read.
async function pagePut(as, d, line, extra, base) {
  const key = jobKey(d, 'g4j1');
  const baseVersion = base === undefined ? await versionOf(key) : base;
  return quiet(() => call(bidH, 'PUT', `/api/bid-items?id=${encodeURIComponent(line.id)}&projectId=g4j1&projectKey=${key}&versions=1`,
    Object.assign({ bidItem: line, baseVersion, ts: Date.now() }, extra || {}), as));
}
async function markedPut(as, d, line, extra, mathis) {
  const key = jobKey(d, 'g4j1');
  return marked(as, { id: line.id, projectId: 'g4j1', projectKey: key, versions: '1' },
    Object.assign({ bidItem: line, baseVersion: await versionOf(key), ts: Date.now() }, extra || {}), mathis);
}

async function authzOf(user) {
  const payload = await auth.requireAuth({ headers: { authorization: 'Bearer ' + TOKENS[user] } }, fakeRes());
  return mctx.authzFrom(payload);
}
async function newThread(user) {
  return Number((await q("INSERT INTO mathis_threads (company_code, user_id, division) VALUES ($1, $2, 'all') RETURNING id", [CO, IDS[user]]))[0].id);
}
let turnSeq = 0;
const turnId = () => `g4t-${Date.now().toString(36)}-${++turnSeq}`;
async function fresh() {
  await q(`UPDATE mathis_action_log SET created_at = created_at - INTERVAL '2 hours'
           WHERE company_code = $1 AND event IN ('proposed', 'confirmed', 'refused', 'stale')`, [CO]);
}
async function propose(user, tool, input, o = {}) {
  await fresh();
  const authz = await authzOf(user);
  const thread = o.thread || await newThread(user);
  const openNeeds = await actions.store.openNeeds(pool_sql, { companyCode: CO, userId: IDS[user], threadId: thread });
  const out = await quiet(() => actions.propose({
    sql: pool_sql, authz, authorization: 'Bearer ' + TOKENS[user], threadId: thread, turnId: o.turnId || turnId(),
    message: o.message, today: TODAY, attachments: [], openNeeds, multi: o.multi !== false,
  }, tool, input));
  return Object.assign(out, { thread });
}
const M18 = ['files', 'multi'];
const confirm = (user, card, extra) => quiet(() => act('POST', '/api/ai/mathis-actions', Object.assign({ op: 'confirm', id: card.id, thread: card.thread, caps: M18,
  ...(card.confirm && card.confirm.typed ? { confirmText: card.confirm.typed } : {}) }, extra || {}), user));
const undo = (user, card) => quiet(() => act('POST', '/api/ai/mathis-actions', { op: 'undo', id: card.id, thread: card.thread, caps: M18 }, user));
const cancel = (user, card) => card ? act('POST', '/api/ai/mathis-actions', { op: 'cancel', id: card.id, thread: card.thread, caps: M18 }, user) : null;
async function setRoles(user, roles) { await q('UPDATE users SET division_roles = $1 WHERE id = $2', [JSON.stringify(roles), IDS[user]]); }
const rowsOf = card => (card.blocks || []).flatMap(b => b.rows || []);
const blockRow = (card, key) => rowsOf(card).find(r => r.key === key) || null;
const rowKeys = card => rowsOf(card).map(r => r.key);
const done = c => Boolean(c && c.body && c.body.card && c.body.card.status === 'done');
const statusOfC = c => c && c.body && c.body.card ? c.body.card.status : (c && c.body && c.body.error);
const cardOf = c => (c && c.body && c.body.card) || {};
const isCard = r => Boolean(r && r.card && r.card.status === 'proposed');
const isNewCard = (u, card) => Boolean(u && u.statusCode === 200 && u.body && u.body.card && u.body.card.id !== card.id);
const why = r => (r && (r.error || (r.card && r.card.status) || (r.needs && r.needs.question))) || r;
async function undoAll(user, card) {
  const u = await undo(user, card);
  if (!isNewCard(u, card)) return { offered: false, u };
  const c = await confirm(user, Object.assign(u.body.card, { thread: card.thread }));
  return { offered: true, u, c };
}
const storedCard = async id => ((await q('SELECT card FROM mathis_actions WHERE id = $1', [id]))[0] || {}).card || null;
// A card's words for the figure checks: its clock stamps and ids aside, and
// the request (the asker's own words, as they typed them).
const cardText = c => JSON.stringify(c, (k, v) => (/^(?:id|thread|thread_id|turn|turnId|seq|version|request)$|(?:At|_at|[uU]ntil)$/.test(k)
  || (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(v)) ? undefined : v));

// ── The records ─────────────────────────────────────────────────────────────

// Maple Run Fields: a priced line with a change order and a weighing basis
// (b1), a priced line (b2), an unpriced line (b3), a line priced under the
// old key only (b4). Cedar Hollow Lot has the 05 line; Birch Point Park not.
const MAPLE = () => ({ id: 'g4j1', 'project-name': 'Maple Run Fields', 'job-number': 'MR-101', status: 'In Progress', 'contract-value': '150000',
  bidItems: [
    { id: 'b1', cost_code: '2100', sub_code: '05', description: 'Sod install', quantity: '1000', unit: 'SF', unit_cost: '3',
      start_date: '2026-03-02', target_date: '2026-04-01', planned_rate: 200, is_complete: false,
      change_orders: [{ id: 'co1', date: '2026-05-01', qty_delta: 100, note: 'Added sod at the corners' }], pctBasis: { quantity: '800', change_orders: [] } },
    { id: 'b2', cost_code: '3300', sub_code: '10', description: 'Drain tile', quantity: '400', unit: 'LF', unit_cost: '12', change_orders: [] },
    { id: 'b3', cost_code: '2100', sub_code: '07', description: 'Edging', quantity: '50', unit: 'EA', unit_cost: '', change_orders: [] },
    { id: 'b4', cost_code: '4400', sub_code: '01', description: 'Fencing', quantity: '10', unit: 'EA', bid_item_cost: '7', change_orders: [] },
  ] });
const CEDAR = () => ({ id: 'g4j2', 'project-name': 'Cedar Hollow Lot', 'job-number': 'CH-202', status: 'In Progress',
  bidItems: [{ id: 'c1', cost_code: '2100', sub_code: '05', description: 'Sod install', quantity: '500', unit: 'SF', unit_cost: '3', change_orders: [] }] });
const BIRCH = () => ({ id: 'g4j3', 'project-name': 'Birch Point Park', 'job-number': 'BP-303', status: 'Awarded',
  bidItems: [{ id: 'p1', cost_code: '3300', sub_code: '10', description: 'Drain tile', quantity: '40', unit: 'LF', unit_cost: '12', change_orders: [] }] });
const ASPEN = () => ({ id: 'g4jA', 'project-name': 'Aspen Gate Yard', 'job-number': 'AG-909', status: 'Complete', archived: true, archivedAt: '2026-11-01T00:00:00Z',
  bidItems: [{ id: 'a1', cost_code: '2100', sub_code: '05', quantity: '10', unit: 'SF', change_orders: [] }] });
async function seedAll() {
  for (const d of DIVS) {
    await seedKey(idxKey(d), { ids: ['g4j1', 'g4j2', 'g4j3'], archived: ['g4jA'], _ts: 1000 });
    await seedKey(jobKey(d, 'g4j1'), MAPLE());
    await seedKey(jobKey(d, 'g4j2'), CEDAR());
    await seedKey(jobKey(d, 'g4j3'), BIRCH());
    await seedKey(jobKey(d, 'g4jA'), ASPEN());
  }
}
const G4_KINDS = ['bid.line', 'bid.line.add', 'bid.line.remove', 'bid.co.add', 'bid.co.delete', 'bid.complete'];
const G4_TOOLS = { propose_bid_line_change: 'bid.line', propose_bid_line_add: 'bid.line.add', propose_bid_line_remove: 'bid.line.remove',
  propose_bid_change_order: 'bid.co.add', propose_bid_change_order_delete: 'bid.co.delete', propose_bid_line_complete: 'bid.complete' };
const LINE = 'propose_bid_line_change', ADD = 'propose_bid_line_add', REMOVE = 'propose_bid_line_remove';
const CO_ADD = 'propose_bid_change_order', CO_DEL = 'propose_bid_change_order_delete', COMPLETE = 'propose_bid_line_complete';
const QTY_ASK = ['change the quantity of sub code 05 on Maple Run Fields to 1200', { job: 'Maple Run Fields', sub_code: '05', quantity: 1200 }];
const MARK_ASK = ['mark sub code 05 complete on Maple Run Fields', { job: 'Maple Run Fields', sub_code: '05' }];

// ── Wiring ──────────────────────────────────────────────────────────────────

async function wiring() {
  section('Wiring: the G4 kinds and tools, the handler entry, the knobs, the refusal');
  ok('kinds/bid-lines.js is registered: six kinds, family bid-line, records job', Boolean(BL) && G4_KINDS.every(k => rowKinds.isRowKind(k)
    && rowKinds.spec(k).family === 'bid-line' && rowKinds.spec(k).records === 'job'), G4_KINDS.filter(k => !rowKinds.isRowKind(k)));
  ok('…red: the remove and the change order\'s delete only, never multi', G4_KINDS.every(k => rowKinds.isRowKind(k)
    && rowKinds.spec(k).danger === ['bid.line.remove', 'bid.co.delete'].includes(k) && (!rowKinds.spec(k).danger || !rowKinds.spec(k).multi)));
  ok('…a line\'s fields and Mark Complete up to 25 a card, as a list of lines', G4_KINDS.every(k => rowKinds.isRowKind(k))
    && rowKinds.spec('bid.line').multi.max === 25 && rowKinds.spec('bid.complete').multi.max === 25 && rowKinds.spec('bid.line').multi.list === 'lines'
    && !rowKinds.spec('bid.line.add').multi && !rowKinds.spec('bid.co.add').multi);
  ok('…the inverses: an edit its own, an add the remove, a change order\'s add its delete', G4_KINDS.every(k => rowKinds.isRowKind(k))
    && rowKinds.spec('bid.line').inverse({}) === 'bid.line' && rowKinds.spec('bid.line.add').inverse({}) === 'bid.line.remove'
    && rowKinds.spec('bid.line.remove').inverse({}) === 'bid.line.add' && rowKinds.spec('bid.co.add').inverse({}) === 'bid.co.delete'
    && rowKinds.spec('bid.co.delete').inverse({}) === 'bid.co.add' && rowKinds.spec('bid.complete').inverse({}) === 'bid.complete');
  const tools = registry.ROW_TOOLS.filter(t => G4_TOOLS[t.name]);
  ok('six tools, each for its kind, homed in all four divisions', tools.length === 6
    && tools.every(t => t.kind === G4_TOOLS[t.name] && same((t.homes || []).slice().sort(), DIVS.slice().sort())), tools.map(t => [t.name, t.kind]));
  ok('invoke.js runs the pages\' line save: HANDLERS has bid-items', typeof realBid === 'function' && realBid() === bidH);
  ok('the knobs bid-items reads are named: bidLine and markComplete', MK.KNOBS.includes('bidLine') && MK.KNOBS.includes('markComplete'), MK.KNOBS);
  ok('the refusal \'add-priced\': 403, in words', money.REFUSALS['add-priced'] && money.REFUSALS['add-priced'].status === 403
    && money.REFUSALS['add-priced'].detail === 'Only level 3 or admin can add a line with a price, so it was not added.');
  ok('a delete card asks for the line\'s sub code, else its cost code, else LINE <its place>; a change order\'s "<that> CO <n>"', Boolean(BL)
    && rowKinds.spec('bid.line.remove').confirmText({ line: { cost_code: '2100', sub_code: '05' }, pos: 0 }) === '05'
    && rowKinds.spec('bid.line.remove').confirmText({ line: { cost_code: '2100', sub_code: '' }, pos: 2 }) === '2100'
    && rowKinds.spec('bid.line.remove').confirmText({ line: {}, pos: 2 }) === 'LINE 3'
    && rowKinds.spec('bid.co.delete').confirmText({ line: { cost_code: '2100', sub_code: '05' }, pos: 0, coPos: 1 }) === '05 CO 2');
  ok('the delete kinds the gate knows: both red kinds', intent.DELETE_KINDS.includes('bid.line.remove') && intent.DELETE_KINDS.includes('bid.co.delete'));
}

// ── The handler: knobs, body fields, refusals ───────────────────────────────

async function handler() {
  section('api/bid-items.js: Mark Complete below the Bid Items view, only through Mathis, only is_complete different');
  await seedAll();
  const PK = jobKey('paving', 'g4j1');
  const b1 = await lineOf('paving', 'b1');
  const marked1 = Object.assign({}, b1, { is_complete: true });
  const vP = await versionOf(PK);
  const stays = async () => (await lineOf('paving', 'b1')).is_complete === false && num((await lineOf('paving', 'b1')).quantity) === 1000;
  const seen = [];
  let r = await quiet(() => call(bidH, 'PUT', `/api/bid-items?id=b1&projectId=g4j1&projectKey=${PK}&versions=1`,
    { bidItem: marked1, baseVersion: vP, ts: Date.now() }, 'paving.level2'));
  seen.push(['over plain HTTP', r.statusCode === 403 && await stays(), r.statusCode]);
  r = await markedPut('paving.level2', 'paving', marked1, null, undefined);
  seen.push(['the marker, no own mathis object', r.statusCode === 403 && await stays(), r.statusCode]);
  r = await quiet(() => call(bidH, 'PUT', `/api/bid-items?id=b1&projectId=g4j1&projectKey=${PK}&versions=1`,
    { bidItem: marked1, baseVersion: vP, ts: Date.now(), mathis: { markComplete: true } }, 'paving.level2'));
  seen.push(['a body mathis field over HTTP', r.statusCode === 403 && await stays(), r.statusCode]);
  r = await markedPut('paving.level2', 'paving', Object.assign({}, marked1, { quantity: '1100' }), null, { markComplete: true });
  seen.push(['through Mathis, the quantity different too', r.statusCode === 403 && await stays(), r.statusCode]);
  r = await markedPut('paving.level1', 'paving', marked1, null, { markComplete: true });
  seen.push(['Paving level 1 through Mathis', r.statusCode === 403 && await stays(), r.statusCode]);
  r = await markedPut('paving.level2', 'paving', marked1, null, { markComplete: true });
  const after1 = await lineOf('paving', 'b1');
  ok('Paving level 2 Mark Complete: through Mathis with its own markComplete knob, 200, the line complete, its price and basis as stored;'
    + ' over plain HTTP, with the marker but no own mathis object, with a body mathis field, with another field different, and at level 1: 403, nothing written',
  r.statusCode === 200 && after1.is_complete === true && money.priceOf(after1) === 3 && same(after1.pctBasis, b1.pctBasis) && seen.every(x => x[1]),
  [r.statusCode, r.body, seen.filter(x => !x[1])]);
  // Quantity '10' as the page stores it, 10 as Mathis reads it: the same line.
  const b4 = await lineOf('paving', 'b4');
  r = await markedPut('paving.level2', 'paving', Object.assign({}, b4, { quantity: 10, is_complete: true }), null, { markComplete: true });
  ok('…quantity \'10\' stored and 10 sent read as the same value (canonical): marked', r.statusCode === 200 && (await lineOf('paving', 'b4')).is_complete === true, [r.statusCode, r.body]);

  section('api/bid-items.js: add and after (body fields any caller may send: insert only, at a named place)');
  await seedAll();
  const TK = jobKey('turf', 'g4j1');
  r = await pagePut('turf.level3', 'turf', { id: 'b1', cost_code: '2100', sub_code: '05', quantity: 1, unit: 'SF' }, { add: true });
  ok('add on a held id over plain HTTP: 409 Exists, the line as it was', r.statusCode === 409 && r.body.error === 'Exists' && num((await lineOf('turf', 'b1')).quantity) === 1000, [r.statusCode, r.body]);
  r = await markedPut('turf.level3', 'turf', { id: 'b1', cost_code: '2100', sub_code: '05', quantity: 1, unit: 'SF' }, { add: true }, {});
  ok('…and through Mathis: 409 Exists', r.statusCode === 409 && r.body.error === 'Exists' && num((await lineOf('turf', 'b1')).quantity) === 1000, [r.statusCode, r.body]);
  r = await pagePut('turf.level3', 'turf', { id: 'n1', cost_code: '2100', sub_code: '09', quantity: 5, unit: 'EA', change_orders: [] }, { add: true });
  const r1 = r.statusCode === 200 && same(await idsOf('turf'), ['b1', 'b2', 'b3', 'n1', 'b4']);
  r = await pagePut('turf.level3', 'turf', { id: 'n5', cost_code: '2100', sub_code: '12', quantity: 5, unit: 'EA', change_orders: [] });
  ok('add with no after: after the last line of its cost code; a page\'s save of a new line (no add): at the end, as before', r1
    && r.statusCode === 200 && same(await idsOf('turf'), ['b1', 'b2', 'b3', 'n1', 'b4', 'n5']), [r.statusCode, r.body, await idsOf('turf')]);
  r = await pagePut('turf.level3', 'turf', { id: 'n2', cost_code: '3300', sub_code: '11', quantity: 5, unit: 'LF', change_orders: [] }, { add: true, after: 'b1' });
  ok('add after b1: right after it, the job index stamped (open pages read again)', r.statusCode === 200
    && same(await idsOf('turf'), ['b1', 'n2', 'b2', 'b3', 'n1', 'b4', 'n5']) && Number(await tsOf('turf')) > 1000, [r.statusCode, await idsOf('turf')]);
  r = await pagePut('turf.level3', 'turf', { id: 'n3', cost_code: '9900', sub_code: '', quantity: 5, unit: 'LS', change_orders: [] }, { add: true, after: null });
  const r3 = r.statusCode === 200 && (await idsOf('turf'))[0] === 'n3';
  r = await pagePut('turf.level3', 'turf', { id: 'n4', cost_code: '9800', sub_code: '', quantity: 5, unit: 'LS', change_orders: [] }, { add: true, after: 'gone' });
  ok('add after null: first; after a line no longer there, of a new cost code: at the end', r3 && r.statusCode === 200 && (await idsOf('turf')).slice(-1)[0] === 'n4', await idsOf('turf'));

  section('api/bid-items.js: \'add-priced\', and a line taken out (bidLine: \'remove\', a knob)');
  await seedAll();
  r = await pagePut('turf.level2', 'turf', { id: 'n6', cost_code: '2100', sub_code: '15', quantity: 5, unit: 'EA', unit_cost: '9', change_orders: [] }, { add: true });
  const priced = [r.statusCode, r.body];
  const pricedOk = r.statusCode === 403 && r.body.error === 'Refused'
    && r.body.detail === 'Only level 3 or admin can add a line with a price, so it was not added.' && !(await idsOf('turf')).includes('n6');
  r = await pagePut('turf.level2', 'turf', { id: 'n7', cost_code: '2100', sub_code: '16', quantity: 5, unit: 'EA', change_orders: [] }, { add: true });
  ok('Turf level 2 adds a line with a price: 403 \'add-priced\', not added; one with no price: added', pricedOk
    && r.statusCode === 200 && (await idsOf('turf')).includes('n7'), [priced, r.statusCode, r.body]);
  const b3 = await lineOf('turf', 'b3');
  r = await markedPut('turf.level2', 'turf', b3, null, undefined);
  const noOwn = r.statusCode === 200 && !r.body.removed && (await idsOf('turf')).includes('b3');
  r = await pagePut('turf.level2', 'turf', b3, { mathis: { bidLine: 'remove' } });
  const inBody = !(r.body && r.body.removed) && (await idsOf('turf')).includes('b3');
  r = await markedPut('turf.level2', 'turf', await lineOf('turf', 'b1'), null, { bidLine: 'remove' });
  ok('a priced line removed below level 3, through Mathis: refused in the page\'s words', r.statusCode === 403
    && r.body.detail === 'This line has a price, so only level 3 or admin can remove it.' && (await idsOf('turf')).includes('b1'), [r.statusCode, r.body]);
  const v0 = await versionOf(TK);
  r = await markedPut('turf.level2', 'turf', b3, null, { bidLine: 'remove' });
  ok('an unpriced line removed by Turf level 2 through Mathis (bidLine: \'remove\'): gone, the answer says so; with the marker but no own'
    + ' mathis object, or as a body field over HTTP, a plain save (the line stays)', noOwn && inBody && r.statusCode === 200 && r.body.removed === true
    && !(await idsOf('turf')).includes('b3'), [noOwn, inBody, r.statusCode, r.body]);
  r = await pagePut('turf.level2', 'turf', Object.assign({}, b3, { quantity: '60' }), null, v0);
  ok('deleted stays deleted: a tab that read the job before saves the line: 409 Conflict, the line still gone', r.statusCode === 409
    && r.body.error === 'Conflict' && !(await idsOf('turf')).includes('b3'), [r.statusCode, r.body]);
  r = await markedPut('turf.level3', 'turf', b3, null, { bidLine: 'remove' });
  ok('…removed again: refused, nothing to remove', r.statusCode === 409 && r.body.error === 'Refused', [r.statusCode, r.body]);
  r = await markedPut('turf.level3', 'turf', await lineOf('turf', 'b2'), { add: true }, { bidLine: 'remove' });
  ok('…an add and a remove at once: refused', r.statusCode === 400 && (await idsOf('turf')).includes('b2'), [r.statusCode, r.body]);
}

// ── Who may ─────────────────────────────────────────────────────────────────

async function whoMay() {
  section('Who may: a line\'s change at the Bid Items view\'s levels, Mark Complete at level 2 and up, everywhere');
  await seedAll();
  const LINE_OK = { turf: ['level2', 'level3', 'admin'], paving: ['level3', 'admin'], kiewit: ['level3', 'admin'], mansio: ['level3', 'admin'] };
  // One check a division: the tiers that get a card, and every other refused.
  for (const d of DIVS) {
    const wrong = [];
    for (const t of TIERS) {
      const user = `${d}.${t}`;
      let r = await propose(user, LINE, Object.assign({ division: DLABEL[d] }, QTY_ASK[1]), { message: `${QTY_ASK[0]} in ${DLABEL[d]}` });
      if (LINE_OK[d].includes(t) !== isCard(r)) wrong.push([`${t} quantity`, why(r)]);
      if (isCard(r)) await cancel(user, r.card);
      r = await propose(user, COMPLETE, Object.assign({ division: DLABEL[d] }, MARK_ASK[1]), { message: `${MARK_ASK[0]} in ${DLABEL[d]}` });
      if (['level2', 'level3', 'admin'].includes(t) !== isCard(r)) wrong.push([`${t} Mark Complete`, why(r)]);
      if (isCard(r)) await cancel(user, r.card);
    }
    ok(`${DLABEL[d]}: a line's change a card at ${LINE_OK[d].join(', ')}, Mark Complete at level 2 and up; sales, level 1 and no access refused`
      + (d === 'turf' ? '' : ', level 2\'s line change too'), !wrong.length, wrong);
  }
  const r = await propose('plat.a', LINE, Object.assign({ division: 'Kiewit Mansio' }, QTY_ASK[1]), { message: `${QTY_ASK[0]} in Kiewit Mansio` });
  ok('a platform admin: a card', isCard(r), why(r));
  if (isCard(r)) await cancel('plat.a', r.card);
  let s = await propose('turf.sales', LINE, QTY_ASK[1], { message: QTY_ASK[0] });
  ok('Turf sales: refused in words', !isCard(s) && /^A sales login does not change bid lines\./.test(s.error || ''), why(s));
  s = await propose('turf.level1', LINE, QTY_ASK[1], { message: QTY_ASK[0] });
  ok('Turf level 1: refused in words (view-only)', !isCard(s) && /^Bid lines are view-only at your level in Turf Management\./.test(s.error || ''), why(s));
  s = await propose('paving.level2', LINE, QTY_ASK[1], { message: QTY_ASK[0] });
  ok('Paving level 2: refused, told Mark Complete is theirs', !isCard(s) && /^In Paving, bid lines are changed by level 3 and admin/.test(s.error || '') && /Mark Complete/.test(s.error || ''), why(s));
  s = await propose('turf.level2', LINE, { job: 'Maple Run Fields', sub_code: '05', unit_cost: 4 }, { message: 'set the unit cost of sub code 05 on Maple Run Fields to 4' });
  ok('Turf level 2: a price refused', !isCard(s) && /Only level 3 or admin can set a bid line's price/.test(s.error || ''), why(s));
  s = await propose('turf.level2', LINE, { job: 'Maple Run Fields', sub_code: '05', unit: 'SY' }, { message: 'set the unit of sub code 05 on Maple Run Fields to SY' });
  const unitPriced = !isCard(s) && /priced line's codes or unit/.test(s.error || '');
  s = await propose('turf.level2', LINE, { job: 'Maple Run Fields', sub_code: '07', unit: 'LF' }, { message: 'set the unit of sub code 07 on Maple Run Fields to LF' });
  ok('Turf level 2: a priced line\'s unit refused, an unpriced line\'s a card', unitPriced && isCard(s), why(s));
  if (isCard(s)) await cancel('turf.level2', s.card);
  s = await propose('turf.admin', LINE, { job: 'Aspen Gate Yard', sub_code: '05', quantity: 20 }, { message: 'set the quantity of sub code 05 on Aspen Gate Yard to 20' });
  ok('an archived job: refused by name', !isCard(s) && /Aspen Gate Yard \(AG-909\) is archived/.test(s.error || ''), why(s));

  section('D14 and D10: what the Bid Items view keeps, refused in words');
  s = await propose('turf.admin', LINE, { job: 'Maple Run Fields', cost_code: '2100', sub_code: '05', new_cost_code: '2200' }, { message: 'rename cost code 2100 to 2200 on Maple Run Fields' });
  ok('a cost code rename: refused, said where it is done', !isCard(s) && /cost code is renamed on the Bid Items view/.test(s.error || ''), why(s));
  s = await propose('turf.admin', LINE, { job: 'Maple Run Fields', sub_code: '05', description: 'Sod and seed' }, { message: 'change the description of sub code 05 on Maple Run Fields to Sod and seed' });
  ok('a line\'s description: refused', !isCard(s) && /description is changed on the Bid Items view/.test(s.error || ''), why(s));
  s = await propose('turf.admin', LINE, { sub_code: '05', quantity: 900, lines: [{ job: 'Maple Run Fields' }, { job: 'Cedar Hollow Lot' }, { job: 'Birch Point Park' }] },
    { message: 'quick edit: set sub code 05 to 900 on Maple Run Fields, Cedar Hollow Lot and Birch Point Park' });
  ok('the quick edit: a job without the line is refused, never given one', !isCard(s) && /Birch Point Park \(BP-303\) has no 05 line: add it first\./.test(s.error || ''), why(s));
  s = await propose('turf.level2', LINE, { sub_code: '05', quantity: 900, lines: [{ job: 'Maple Run Fields' }, { job: 'Cedar Hollow Lot' }] },
    { message: 'quick edit: set sub code 05 to 900 on Maple Run Fields and Cedar Hollow Lot' });
  ok('…at level 2: refused (level 3 and admin)', !isCard(s) && /quick edit, level 3 and admin/.test(s.error || ''), why(s));
  s = await propose('turf.admin', LINE, { sub_code: '05', quantity: 900, lines: [{ job: 'Maple Run Fields' }, { job: 'Cedar Hollow Lot' }] },
    { message: 'quick edit: set sub code 05 to 900 on Maple Run Fields and Cedar Hollow Lot' });
  ok('…at admin on two jobs with the line: one card, two items', isCard(s) && s.card.items === undefined && rowsOf(s.card).filter(x => x.key === 'quantity').length === 2, why(s));
  const qc = isCard(s) ? await confirm('turf.admin', s.card) : null;
  ok('…confirmed: both lines 900, nothing added', done(qc) && num((await lineOf('turf', 'b1')).quantity) === 900 && num((await lineOf('turf', 'c1', 'g4j2')).quantity) === 900
    && (await idsOf('turf', 'g4j3')).length === 1, statusOfC(qc));
  s = await propose('turf.admin', ADD, { job: 'Maple Run Fields', cost_code: '2100', sub_code: '05', quantity: 5 }, { message: 'add a line for sub code 05 under 2100 on Maple Run Fields, 5' });
  ok('an add of a line the job has (same codes): refused', !isCard(s) && /already has a 2100 \/ 05 line/.test(s.error || ''), why(s));
}

// ── The kinds ───────────────────────────────────────────────────────────────

async function kinds() {
  section('bid.line: two lines of one job on one card, the chain, Undo');
  await seedAll();
  let p = await propose('turf.level3', LINE, { job: 'Maple Run Fields', lines: [{ sub_code: '05', quantity: 1200 }, { sub_code: '10', quantity: 450 }] },
    { message: 'on Maple Run Fields set sub code 05 to 1200 and sub code 10 to 450' });
  ok('one card, two lines of one job', isCard(p) && (await q('SELECT count(*)::int AS n FROM mathis_action_items WHERE action_id = $1', [p.card.id]))[0].n === 2, why(p));
  let c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  ok('…confirmed: both written, one after the other on the job\'s versions', done(c) && num((await lineOf('turf', 'b1')).quantity) === 1200
    && num((await lineOf('turf', 'b2')).quantity) === 450, statusOfC(c));
  const touched = cardOf(c).result && cardOf(c).result.touched;
  ok('…the job announced to open pages (fct-records job)', touched && touched.kind === 'job' && same(touched.ids, ['g4j1']) && !touched.also, touched);
  let u = isCard(p) ? await undoAll('turf.level3', p.card) : { offered: false };
  ok('…Undo: both put back', u.offered && done(u.c) && num((await lineOf('turf', 'b1')).quantity) === 1000 && num((await lineOf('turf', 'b2')).quantity) === 400, statusOfC(u.c || u.u));

  section('bid.line at level 3: the quantity edit takes pctBasis off (the weights follow), and its Undo puts it back');
  await seedAll();
  const before = await job('turf');
  p = await propose('turf.level3', LINE, QTY_ASK[1], { message: QTY_ASK[0] });
  c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  const afterJob = await job('turf');
  const b1a = afterJob.bidItems.find(l => l.id === 'b1');
  ok('the quantity written, the basis gone, the price kept under unit_cost', done(c) && num(b1a.quantity) === 1200 && b1a.pctBasis === undefined && money.priceOf(b1a) === 3, [statusOfC(c), b1a]);
  const wBefore = redact.bidWeightsById(before.bidItems).b1, wAfter = redact.bidWeightsById(afterJob.bidItems).b1;
  const wPlain = redact.bidWeightsById(afterJob.bidItems.map(l => Object.assign({}, l, { pctBasis: undefined }))).b1;
  ok('…bidWeightsById follows the new quantity', wAfter !== wBefore && wAfter === wPlain, [wBefore, wAfter, wPlain]);
  u = isCard(p) ? await undoAll('turf.level3', p.card) : { offered: false };
  const b1u = await lineOf('turf', 'b1');
  ok('…Undo: the quantity and the basis exactly as they were, the weights as before', u.offered && done(u.c) && num(b1u.quantity) === 1000
    && same(b1u.pctBasis, { quantity: '800', change_orders: [] }) && redact.bidWeightsById((await job('turf')).bidItems).b1 === wBefore, [statusOfC(u.c || u.u), b1u]);

  section('Quantity \'10\' canonical: the page\'s own re-apply reads Mathis\'s stored write as its own value');
  await seedAll();
  const base = await job('turf');
  p = await propose('turf.level3', LINE, { job: 'Maple Run Fields', sub_code: '07', quantity: 10 }, { message: 'change the quantity of sub code 07 on Maple Run Fields to 10' });
  c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  const freshJob = await job('turf');
  const pageJob = JSON.parse(JSON.stringify(base));
  pageJob.bidItems.find(l => l.id === 'b3').quantity = '10';
  const PG = pageBlock();
  const since = {};
  PG._jobDiff(PG._jobPrep(base), PG._jobPrep(pageJob), PG._JOB_SHAPE, [], []).forEach(op => { since[PG._jobOpKey(op)] = { wall: 0, mono: 0 }; });
  const rr = PG._jobReapplyCore(base, pageJob, freshJob, { since, at: { wall: 60000, mono: 60000 }, age: 30000 });
  ok('Mathis stored 10; a tab that typed \'10\' meanwhile: the same value, nothing listed as not kept', done(c)
    && (freshJob.bidItems.find(l => l.id === 'b3') || {}).quantity === 10 && rr.notKept.length === 0
    && PG._jobCanon(rr.res.bidItems.find(l => l.id === 'b3').quantity) === PG._jobCanon(10), [statusOfC(c), rr.notKept]);

  section('bid.complete: Paving level 2 through Mathis (the Schedule tab\'s allowance); a bid_item_cost-only price kept');
  await seedAll();
  p = await propose('paving.level2', COMPLETE, MARK_ASK[1], { message: MARK_ASK[0] });
  c = isCard(p) ? await confirm('paving.level2', p.card) : null;
  ok('Paving level 2: marked complete', done(c) && (await lineOf('paving', 'b1')).is_complete === true, statusOfC(c) || why(p));
  ok('…the card says what the Schedule tab shows, never a projected cost', isCard(p) && /Marked complete on the Schedule tab/.test(cardText(p.card))
    && !/projected cost/i.test(cardText(p.card)), p.card && p.card.sections);
  u = isCard(p) ? await undoAll('paving.level2', p.card) : { offered: false };
  ok('…Undo: not complete again', u.offered && done(u.c) && (await lineOf('paving', 'b1')).is_complete === false, statusOfC(u.c || u.u));
  for (const who of ['turf.level3', 'turf.level2']) {
    await seedAll();
    p = await propose(who, COMPLETE, { job: 'Maple Run Fields', sub_code: '01' }, { message: 'mark sub code 01 complete on Maple Run Fields' });
    c = isCard(p) ? await confirm(who, p.card) : null;
    const b4 = await lineOf('turf', 'b4');
    // Level 3 writes the price it keeps under unit_cost alone; level 2's is kept as stored.
    const where = who === 'turf.level3' ? num(b4.unit_cost) === 7 && !('bid_item_cost' in b4) : num(b4.bid_item_cost) === 7;
    ok(`${who}: a line priced as bid_item_cost only, marked complete, keeps its price${who === 'turf.level3' ? ' (under unit_cost)' : ' (as stored)'}`,
      done(c) && b4.is_complete === true && money.priceOf(b4) === 7 && where, [statusOfC(c) || why(p), b4]);
  }

  section('bid.co.add and bid.co.delete: a change order added at level 2, deleted typed, Undo');
  await seedAll();
  p = await propose('turf.level2', CO_ADD, { job: 'Maple Run Fields', sub_code: '05', date: '2026-06-01', qty_delta: 50, note: 'Extra sod' },
    { message: 'add a change order of 50 to sub code 05 on Maple Run Fields dated 2026-06-01, note Extra sod' });
  c = isCard(p) ? await confirm('turf.level2', p.card) : null;
  let b1 = await lineOf('turf', 'b1');
  ok('added after the one it had; the basis and price as stored (level 2 keeps them)', done(c) && b1.change_orders.length === 2 && b1.change_orders[1].qty_delta === 50
    && same(b1.pctBasis, { quantity: '800', change_orders: [] }) && money.priceOf(b1) === 3, [statusOfC(c) || why(p), b1.change_orders]);
  u = isCard(p) ? await undo('turf.level2', p.card) : null;
  ok('…its Undo is the red delete card, typed "05 CO 2"', isNewCard(u, p.card) && cardOf(u).danger === true && cardOf(u).confirm.typed === '05 CO 2', cardOf(u).confirm);
  if (isNewCard(u, p.card)) {
    const wrong = await confirm('turf.level2', Object.assign({}, u.body.card, { thread: p.thread, confirm: null }), { confirmText: '05 CO 1' });
    ok('…the wrong typed text: refused, nothing changed', !done(wrong) && (await lineOf('turf', 'b1')).change_orders.length === 2, statusOfC(wrong));
    const right = await confirm('turf.level2', Object.assign(u.body.card, { thread: p.thread }));
    ok('…typed: the change order off, the first one kept', done(right) && same((await lineOf('turf', 'b1')).change_orders.map(x => x.id), ['co1']), statusOfC(right));
  }
  await seedAll();
  p = await propose('turf.level3', CO_DEL, { job: 'Maple Run Fields', sub_code: '05', number: 1 }, { message: 'delete change order 1 on sub code 05 for Maple Run Fields' });
  ok('a change order\'s delete: red, typed "05 CO 1"; its date and Qty Δ rows, never its title', isCard(p) && p.card.danger === true && p.card.confirm.typed === '05 CO 1'
    && blockRow(p.card, 'co_date') && blockRow(p.card, 'co_qty') && !/05\/01\/2026|\+100/.test(p.card.title + p.card.record + p.card.summary), p.card && [p.card.title, p.card.confirm]);
  c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  b1 = await lineOf('turf', 'b1');
  ok('…confirmed: gone; at level 3 the basis taken off with it', done(c) && b1.change_orders.length === 0 && b1.pctBasis === undefined, [statusOfC(c), b1]);
  const row = isCard(p) ? (await q('SELECT before FROM mathis_action_items WHERE action_id = $1', [p.card.id]))[0] : null;
  ok('…the action row keeps the change order itself, with its place (deleted stays deleted)', row && row.before && row.before.co && row.before.co.id === 'co1' && row.before.pos === 0, row);
  u = isCard(p) ? await undoAll('turf.level3', p.card) : { offered: false };
  ok('…Undo: back in its place, as it was', u.offered && done(u.c) && same((await lineOf('turf', 'b1')).change_orders, MAPLE().bidItems[0].change_orders), statusOfC(u.c || u.u));

  section('bid.line.remove and bid.line.add: a priced line below level 3 refused; Undo puts a removed line back where it was');
  await seedAll();
  p = await propose('turf.level2', REMOVE, { job: 'Maple Run Fields', sub_code: '10' }, { message: 'remove sub code 10 from the bid on Maple Run Fields' });
  ok('Turf level 2, a priced line: refused in the page\'s words', !isCard(p) && /This line has a price, so only level 3 or admin can remove it/.test(p.error || ''), why(p));
  p = await propose('turf.level3', REMOVE, { job: 'Maple Run Fields', sub_code: '10' }, { message: 'remove sub code 10 from the bid on Maple Run Fields' });
  ok('Turf level 3: red, typed "10"; what stays said', isCard(p) && p.card.confirm.typed === '10' && /Its daily entries stay on the job, shown off-bid; its purchase orders keep their codes\./.test(cardText(p.card)), p.card && p.card.confirm);
  c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  ok('…confirmed: gone', done(c) && same(await idsOf('turf'), ['b1', 'b3', 'b4']), [statusOfC(c), await idsOf('turf')]);
  const rowR = isCard(p) ? (await q('SELECT before FROM mathis_action_items WHERE action_id = $1', [p.card.id]))[0] : null;
  ok('…the action row keeps the line itself and the line before it', rowR && rowR.before && rowR.before.line && rowR.before.line.id === 'b2' && rowR.before.prev === 'b1', rowR);
  u = isCard(p) ? await undoAll('turf.level3', p.card) : { offered: false };
  const b2 = await lineOf('turf', 'b2');
  ok('…Undo: back in its place (after b1), with its price', u.offered && done(u.c) && same(await idsOf('turf'), ['b1', 'b2', 'b3', 'b4']) && money.priceOf(b2) === 12, [statusOfC(u.c || u.u), await idsOf('turf')]);
  await seedAll();
  p = await propose('turf.level2', ADD, { job: 'Maple Run Fields', cost_code: '2100', sub_code: '09', unit: 'EA', quantity: 30 }, { message: 'add a line for sub code 09 under 2100 on Maple Run Fields, 30 EA' });
  c = isCard(p) ? await confirm('turf.level2', p.card) : null;
  const ids = await idsOf('turf');
  ok('bid.line.add at Turf level 2: after the last 2100 line, no price', done(c) && ids.length === 5 && ids[3] !== 'b4' && ids[2] === 'b3' && ids[4] === 'b4', [statusOfC(c) || why(p), ids]);
  u = isCard(p) ? await undo('turf.level2', p.card) : null;
  ok('…its Undo is the red remove card, typed "09"', isNewCard(u, p.card) && cardOf(u).confirm.typed === '09', cardOf(u).confirm);
  p = await propose('turf.level2', ADD, { job: 'Maple Run Fields', cost_code: '2100', sub_code: '19', quantity: 3, unit_cost: 5 }, { message: 'add a line for sub code 19 under 2100 on Maple Run Fields, 3 at 5' });
  ok('…with a price at level 2: refused', !isCard(p) && /Only level 3 or admin can add a line with a price/.test(p.error || ''), why(p));

  section('A sub code change: the job, Procurement and purchase orders told; Undo renames back');
  await seedAll();
  await q(`INSERT INTO procurement_items (id, company_code, division, project_id, source, bid_item_id, cost_code, sub_code, description)
           VALUES ($1, $2, 'turf', 'g4j1', 'manual', 'b3', '2100', '07', 'Edging') ON CONFLICT (id) DO NOTHING`, [CO + '-pr1', CO]);
  p = await propose('turf.level3', LINE, { job: 'Maple Run Fields', sub_code: '07', new_sub_code: '08' }, { message: 'rename sub code 07 to 08 on Maple Run Fields' });
  ok('the card says the rows and orders follow', isCard(p) && /Procurement rows and purchase orders on the old codes take the new ones/.test(cardText(p.card)), why(p));
  c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  const t2 = cardOf(c).result && cardOf(c).result.touched;
  const prow = async () => ((await q('SELECT sub_code FROM procurement_items WHERE id = $1', [CO + '-pr1']))[0] || {}).sub_code;
  ok('…renamed, the Procurement row with it', done(c) && (await lineOf('turf', 'b3')).sub_code === '08' && await prow() === '08', [statusOfC(c), await prow()]);
  ok('…announced: job, then procurement and po', t2 && t2.kind === 'job' && same((t2.also || []).map(x => x.kind), ['procurement', 'po']), t2);
  u = isCard(p) ? await undoAll('turf.level3', p.card) : { offered: false };
  ok('…Undo renames back, the Procurement row too', u.offered && done(u.c) && (await lineOf('turf', 'b3')).sub_code === '07' && await prow() === '07', [statusOfC(u.c || u.u), await prow()]);
  await seedAll();
  p = await propose('paving.admin', LINE, { job: 'Maple Run Fields', sub_code: '07', new_sub_code: '08' }, { message: 'rename sub code 07 to 08 on Maple Run Fields' });
  c = isCard(p) ? await confirm('paving.admin', p.card) : null;
  const t3 = cardOf(c).result && cardOf(c).result.touched;
  ok('on Paving: job and po only (Procurement is Turf\'s)', done(c) && t3 && same((t3.also || []).map(x => x.kind), ['po']), t3);

  section('The version check: a colleague\'s change makes the card stale; a card of several lines puts its first back');
  await seedAll();
  p = await propose('turf.level3', LINE, QTY_ASK[1], { message: QTY_ASK[0] });
  await pagePut('turf.level3', 'turf', Object.assign({}, await lineOf('turf', 'b1'), { quantity: 1100 }));
  c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  ok('the line changed on a page after the card: stale, the page\'s value stands', isCard(p) && !done(c) && num((await lineOf('turf', 'b1')).quantity) === 1100, statusOfC(c));
  await seedAll();
  p = await propose('turf.level3', LINE, { job: 'Maple Run Fields', lines: [{ sub_code: '05', quantity: 1200 }, { sub_code: '10', quantity: 450 }] },
    { message: 'on Maple Run Fields set sub code 05 to 1200 and sub code 10 to 450' });
  let hit = 0;
  beforeStatement = (text, values) => {
    if (!/UPDATE app_data/.test(text) || !values.some(v => typeof v === 'string' && v === S(jobKey('turf', 'g4j1')))) return false;
    if (++hit !== 2) return false;
    return q(`UPDATE app_data SET value = jsonb_set(value, '{status}', '"On Hold"'), updated_at = clock_timestamp() WHERE key = $1`, [S(jobKey('turf', 'g4j1'))]);
  };
  c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  beforeStatement = null;
  ok('a colleague between the first line\'s write and the second\'s: the first put back, the card says so', isCard(p) && !done(c)
    && num((await lineOf('turf', 'b1')).quantity) === 1000 && num((await lineOf('turf', 'b2')).quantity) === 400, [statusOfC(c), cardOf(c).result]);

  section('No net change-order entry is ever sent');
  ok(`every line Mathis sent (${SENT_BID.length}) carries change orders only as entries, none of them a net; each on the version read;`
    + ' its knobs, where any, bidLine or markComplete alone', SENT_BID.length > 10
    && SENT_BID.every(s => !money.hasNetChangeOrder(s.body.bidItem)) && SENT_BID.every(s => typeof s.body.baseVersion === 'string')
    && SENT_BID.every(s => s.mathis === undefined || same(Object.keys(s.mathis), ['bidLine']) || same(Object.keys(s.mathis), ['markComplete'])),
  SENT_BID.filter(s => money.hasNetChangeOrder(s.body.bidItem)).slice(0, 2));
}

// The page's re-apply, lifted from tracker.html (as scripts/test-job-sync-pure.js does).
let PAGE_BLOCK = null;
function pageBlock() {
  if (PAGE_BLOCK) return PAGE_BLOCK;
  const src = fs.readFileSync(path.join(ROOT, 'tracker.html'), 'utf8');
  const block = sliceSource(src, '/* \u2550\u2550 JOB SAVES: begin', '/* \u2550\u2550 JOB SAVES: end', 'the job saves block',
    ['function _jobReapplyCore', 'function _jobSettleLost', 'function _jobAdoptRead']);
  const helpers = ['_invAmount', '_invCents', '_invLines', '_invTotal', '_invSync', '_projBlob'].map(n => requireFn(src, n, 'tracker.html')).join('\n');
  const legacyId = /const INV_LEGACY_ID = '[^']+';/.exec(src);
  const noop = () => {};
  const ctx = vm.createContext({
    console, JSON, Math, Number, String, Object, Array, Set, Map, Promise, Date, Infinity, isFinite, parseFloat,
    setTimeout, clearTimeout, setInterval: noop, performance: { now: () => 0 }, window: { addEventListener: noop },
    document: { addEventListener: noop, getElementById: () => null, createElement: () => ({ style: {}, dataset: {} }) },
    localStorage: { setItem: noop, getItem: () => null }, perm: { canSeeJobCost: true },
    projectsList: [], archivedProjects: [], PROJECTS_KEY: 'k', API_BASE: '/api', fctToken: 't',
    _loggingOut: false, _saveProjTimers: {}, _biSavePending: {}, _biSaveTimers: {},
    getProj: () => null, getArchivedProj: () => null, _projCopy: x => x, _fctSessionOver: () => false, _JOB_KEY: 'fct_project_',
  });
  evalSlice(legacyId[0] + '\n' + helpers + '\n' + block + '\n;this.__ = { _jobCanon, _jobDiff, _jobReapplyCore, _jobPrep, _jobOpKey, _JOB_SHAPE };', ctx, 'the job saves block');
  PAGE_BLOCK = ctx.__;
  return PAGE_BLOCK;
}

// ── The cards by tier (R20) ─────────────────────────────────────────────────

const FIGURES = /\$|\b1,?000\b|\b1,?200\b|\b800\b|\b3\.00\b|\b12\.00\b|\b05\/01\/2026\b|\b03\/02\/2026\b|\b04\/01\/2026\b|\+100\b|\b200\b/;
async function tiers() {
  section('R20: what each tier reads of a card; the words outside the rows never a figure, a price or a date');
  await seedAll();
  const p = await propose('turf.admin', LINE, { job: 'Maple Run Fields', sub_code: '05', quantity: 1200, unit_cost: 3.5, planned_rate: 220, target_date: '2026-04-15' },
    { message: 'on Maple Run Fields set sub code 05 to 1200 at 3.5, Plan / Day 220, target 2026-04-15' });
  const card = isCard(p) ? await storedCard(p.card.id) : null;
  ok('(setup) a line card at Turf admin with every field', Boolean(card), why(p));
  if (!card) return;
  const asA = preview.filterCard(card, await authzOf('turf.admin'));
  ok('admin reads the unit cost and the line total', ['unit_cost', 'line_total', 'quantity', 'eff_qty', 'plan_day', 'target'].every(k => blockRow(asA, k)), rowKeys(asA));
  const asL2 = preview.filterCard(card, await authzOf('turf.level2'));
  ok('Turf level 2 (the cost-free Bid Items view): the quantity, Plan / Day and target, no unit cost, no total, no $', blockRow(asL2, 'quantity') && blockRow(asL2, 'plan_day')
    && !blockRow(asL2, 'unit_cost') && !blockRow(asL2, 'line_total') && !/\$/.test(cardText(asL2)), rowKeys(asL2));
  const asL1 = preview.filterCard(card, await authzOf('turf.level1'));
  ok('level 1 (the Schedule tab): the codes, Bid Qty with change orders and the target only', same(rowKeys(asL1), ['job', 'division', 'cost_code', 'sub_code', 'eff_qty', 'target'])
    && !/\$|Plan \/ Day|\b220\b/.test(cardText(asL1)), rowKeys(asL1));
  const asPL2 = preview.filterCard(Object.assign({}, card, { division: 'paving', divisionLabel: 'Paving' }), await authzOf('paving.level2'));
  ok('Paving level 2 (no Bid Items view): as level 1', same(rowKeys(asPL2), rowKeys(asL1)), rowKeys(asPL2));
  const asS = preview.filterCard(card, await authzOf('turf.sales'));
  ok('sales: Job and Division only, and no figure anywhere', same(rowKeys(asS), ['job', 'division']) && !FIGURES.test(cardText(asS)) && !/\b220\b|\b3\.5/.test(cardText(asS)), [rowKeys(asS), cardText(asS).slice(0, 300)]);
  for (const [who, c] of [['level 2', asL2], ['level 1', asL1], ['sales', asS]]) {
    const outside = Object.assign({}, c, { blocks: [] });
    ok(`${who}: the title, record, summary and sections name no figure, price, cost or date`, !FIGURES.test(cardText(outside)) && !/\b220\b|\b3\.5|unit cost|price/i.test(cardText(outside)),
      cardText(outside).slice(0, 400));
  }
  const kiewitSales = await authzOf('kiewit.sales');
  ok('a sales setting outside Turf and Paving reads nothing (the hidden card)', preview.filterCard(Object.assign({}, card, { division: 'kiewit', divisionLabel: 'Kiewit Pinetree' }), kiewitSales).title === 'A change card you made in Kiewit Pinetree');
  await cancel('turf.admin', p.card);

  // A change order card at sales: hidden (sales is not sent change orders).
  const co = await propose('turf.admin', CO_ADD, { job: 'Maple Run Fields', sub_code: '05', date: '2026-06-01', qty_delta: -20, note: 'Less sod' },
    { message: 'add a change order of -20 to sub code 05 on Maple Run Fields dated 2026-06-01, note Less sod' });
  const coCard = isCard(co) ? await storedCard(co.card.id) : null;
  const [aL2, aL1, aS] = [await authzOf('turf.level2'), await authzOf('turf.level1'), await authzOf('turf.sales')];
  ok('a change order card: level 2 reads its date, Qty Δ and note; level 1 the Bid Qty only', coCard && blockRow(preview.filterCard(coCard, aL2), 'co_qty')
    && same(rowKeys(preview.filterCard(coCard, aL1)), ['job', 'division', 'cost_code', 'sub_code', 'eff_qty']), coCard && rowKeys(coCard));
  ok('…sales: the hidden card', coCard && preview.filterCard(coCard, aS).title === 'A change card you made in Turf Management'
    && !rowsOf(preview.filterCard(coCard, aS)).length);
  if (isCard(co)) await cancel('turf.admin', co.card);

  section('A level moved to sales: a confirmed change order\'s delete, read again, is the hidden card with no typed text');
  await seedAll();
  const d = await propose('mover', CO_DEL, { job: 'Maple Run Fields', sub_code: '05', number: 1 }, { message: 'delete change order 1 on sub code 05 for Maple Run Fields' });
  const dc = isCard(d) ? await confirm('mover', d.card) : null;
  ok('(setup) made and confirmed at level 3', done(dc), statusOfC(dc) || why(d));
  if (isCard(d)) {
    await setRoles('mover', { turf: 'sales' });
    let g;
    try { g = await quiet(() => act('GET', `/api/ai/mathis-actions?id=${d.card.id}&thread=${d.thread}`, null, 'mover')); } finally { await setRoles('mover', PEOPLE.mover.roles); }
    const gc = (g && g.body && (g.body.card || (g.body.cards || [])[0])) || {};
    ok('…the hidden card: its division alone, no rows, no typed text, no figure', g && g.statusCode === 200 && gc.title === 'A change card you made in Turf Management'
      && !rowsOf(gc).length && (!gc.confirm || gc.confirm.typed == null) && !/05 CO 1|\b05\b|2100/.test(cardText(gc).replace(/"division":"turf"/, '')), [g && g.statusCode, gc.title, gc.confirm]);
  }
}

// ── The chat turn ───────────────────────────────────────────────────────────

const CONSOLE = ['query', 'library', 'open', 'action'];
const OLD = ['query', 'library', 'open'];
async function ask(user, body) {
  sent.length = 0; callIndex = 0;
  return quiet(() => call(askHandler, 'POST', '/api/ai/mathis', Object.assign({ division: 'all' }, body), user));
}
const offered = () => (sent[0] && sent[0].tools || []).map(t => t.name).filter(n => /^propose_/.test(n));
const G4_TOOL = /^propose_bid_/;
async function chat() {
  section('The chat turn offers these tools to their phrases, and stays shut on questions and the collisions');
  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  const cases = [
    ['add a change order of 50 to sub code 05 on job MR-101', 'turf.level2', CONSOLE, [CO_ADD], [CO_DEL, REMOVE]],
    ['change the quantity of sub code 05 on Maple Run Fields to 1200', 'turf.level3', CONSOLE, [LINE], [REMOVE]],
    ['mark sub code 05 complete on Maple Run Fields', 'paving.level2', CONSOLE, [COMPLETE], [LINE, CO_ADD]],
    ['remove the 07 line from job MR-101', 'turf.level3', CONSOLE, [REMOVE], []],
    ['delete change order 1 on sub code 05 for job MR-101', 'turf.admin', CONSOLE, [CO_DEL], []],
    ['set Plan / Day on sub code 05 to 220 for job MR-101', 'mansio.admin', CONSOLE, [LINE], []],
    // Below the tier: none of them.
    ['add a change order of 50 to sub code 05 on job MR-101', 'turf.level1', CONSOLE, [], null],
    ['add a change order of 50 to sub code 05 on job MR-101', 'turf.sales', CONSOLE, [], null],
    // Questions and collisions.
    ['what is the quantity of sub code 05 on job MR-101?', 'turf.admin', CONSOLE, [], null],
    ['change the cost code on PO 12', 'turf.admin', CONSOLE, [], null],
    ['add the change order for Field 2 to my report', 'turf.admin', CONSOLE, [], null],
    ['change the lead time on the rebar procurement row', 'turf.admin', CONSOLE, [], null],
    ['put a rain day on sub code 05 on the Maple Run Fields job', 'turf.admin', CONSOLE, [], null],
    ['set the Maple Run Fields job status to Complete', 'turf.admin', CONSOLE, [], null],
    // An older widget: none.
    ['add a change order of 50 to sub code 05 on job MR-101', 'turf.admin', OLD, [], null],
  ];
  // The requests each their own check; the phrases that must stay shut one
  // check beside them (it holds only where the requests open the tools).
  let opens = true;
  const shut = [];
  for (const [message, user, renders, want, unwanted] of cases) {
    await ask(user, { message, renders, turnId: turnId() });
    const got = offered();
    const mine = got.filter(n => G4_TOOL.test(n));
    const label = `${user} "${message}"${renders === OLD ? ' (an older widget)' : ''}`;
    if (unwanted === null) { if (mine.length) shut.push([label, mine]); continue; }
    const hit = want.every(n => got.includes(n)) && unwanted.every(n => !got.includes(n));
    opens = opens && hit;
    ok(`${label}: ${want.join(', ')}${unwanted.length ? `, not ${unwanted.join(', ')}` : ''}`, hit, got);
  }
  ok('…and none of these tools to a level below them, a question, a purchase order\'s code, a change order put in a report, a Procurement row,'
    + ' a planner day, a job\'s own status, or an older widget', opens && !shut.length, shut);
  await ask('turf.admin', { message: 'mark sub code 05 complete on Maple Run Fields', renders: CONSOLE.concat(['multi']), turnId: turnId() });
  const many = (sent[0] && sent[0].tools || []).find(t => t.name === COMPLETE);
  await ask('turf.admin', { message: 'mark sub code 05 complete on Maple Run Fields', renders: CONSOLE, turnId: turnId() });
  const one = (sent[0] && sent[0].tools || []).find(t => t.name === COMPLETE);
  ok('Mark Complete: offered with a list of lines to a console that draws a card of several records, one line at a time to an older one',
    Boolean(many && one) && Boolean((many.input_schema.properties || {}).lines) && !(one.input_schema.properties || {}).lines
    && (one.input_schema.required || []).includes('job') && /One line per card/.test(one.description), one && [Object.keys(one.input_schema.properties || {}), one.input_schema.required]);
}

// ── A change order's delete, asked for on its bid line or its line's cost code ──
async function coDeleteAsked() {
  section('The chat turn: a change order\'s delete asked for on the bid line, on the line by its codes, or on its cost code with the job named, offers its delete tool');
  await seedAll();
  const LD = 'propose_list_entry_delete';
  // Before: the first three opened bid-line with no delete (a change order
  // "on the bid line" read as a field of that line), the next two the Manage
  // Lists tools alone ("cost code" names that list too).
  const ASKED = [
    'Delete change order 1 on the bid line for cost code 2100 / 05 on the Maple Run Fields job',
    'Delete change order 1 from the 2100 / 05 bid line on the Maple Run Fields job',
    'Remove change order 1 from the 05 line on job MR-101',
    'Delete change order 1 on cost code 2100 / 05 of the Maple Run Fields job',
    'Remove change order 1 from cost code 2100 / 05 on job MR-101',
  ];
  for (const t of ASKED) {
    const r = intent.readIntent(t);
    ok(`"${t}": bid-line, its delete; never a list's delete`, r.families.includes('bid-line') && same(r.delFamilies, ['bid-line']), r);
  }
  // As before: the line's own field off a line is no delete; a cost code
  // taken off its list is the list's; a change order with no job named, or
  // on an order, names no bid line (Default (d): a bid line by its codes
  // with no "cost code" is asked which).
  for (const [t, f, d] of [
    ['Delete the quantity from the 2100 / 05 bid line on the Maple Run Fields job', ['bid-line'], []],
    ['Delete cost code 2100 from the cost codes list', ['pick-list'], ['pick-list']],
    ['Delete change order 1 on cost code 2100 / 05', ['pick-list'], []],
    ['Delete change order 1 on cost code 2100 of PO-0043', [], []],
  ]) ok(`(control) "${t}": ${f.join(', ') || 'nothing'}${d.length ? ', a delete of ' + d.join(', ') : ', no delete'}`, same(intent.readIntent(t).families, f)
    && same(intent.readIntent(t).delFamilies, d), intent.readIntent(t));

  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  for (const t of ASKED) {
    for (const user of ['turf.level3', 'turf.admin']) {
      await ask(user, { message: t, renders: CONSOLE, turnId: turnId() });
      const got = offered();
      ok(`${user} "${t}": ${CO_DEL}, never a list's delete`, got.includes(CO_DEL) && !got.includes(LD), got);
    }
  }

  // The card through the model, confirmed typed: the change order off its line.
  const msg = ASKED[0];
  script = (body, i) => (i === 0 && (body.tools || []).some(x => x.name === CO_DEL)
    ? { tools: [{ name: CO_DEL, input: { job: 'Maple Run Fields', cost_code: '2100', sub_code: '05', number: 1 } }], stop: 'tool_use' }
    : { text: 'The card is ready.', stop: 'end_turn' });
  await seedAll();
  const r = await ask('turf.level3', { message: msg, renders: CONSOLE, turnId: turnId(), today: TODAY });
  const p = r.body && r.body.proposals && r.body.proposals[0];
  ok(`turf.level3 "${msg}": the red change order delete card, typed "05 CO 1"; nothing written yet`, Boolean(p) && p.kind === 'bid.co.delete' && p.status === 'proposed'
    && p.danger === true && p.confirm && p.confirm.typed === '05 CO 1' && (await lineOf('turf', 'b1')).change_orders.length === 1,
  p ? { kind: p.kind, status: p.status, confirm: p.confirm } : r.body);
  const c = p ? await confirm('turf.level3', Object.assign({}, p, { thread: r.body.threadId })) : null;
  ok('  confirmed typed: the change order off the 2100 / 05 line, the other lines as they were', done(c) && (await lineOf('turf', 'b1')).change_orders.length === 0
    && same(((await job('turf')) || { bidItems: [] }).bidItems.slice(1), MAPLE().bidItems.slice(1)), [statusOfC(c), await lineOf('turf', 'b1')]);
  script = null;
}

// ── Found in review: a line's own field on its numbered cost code; a change order's column in a report ──

async function costCodeAsked() {
  section('A line\'s quantity, unit cost, dates or Complete asked on its numbered cost code, the job named: the line\'s tools beside the list\'s');
  // Before: the Manage Lists tools alone ("cost code" names that list), whose
  // entries have none of these fields.
  for (const t of [
    'change the unit cost of cost code 2100 to 45 on the Maple Run Fields job', 'change the quantity of cost code 2100 on job MR-101 to 1200',
    'set the qty for cost code 2100 / 05 on the Maple Run Fields job to 900', 'mark cost code 2100 complete on job MR-101',
    'set the start date of cost code 2100 on job MR-101 to 2026-03-02',
  ]) {
    const r = intent.readIntent(t);
    ok(`"${t}": bid-line, the pick list beside it, no delete`, same(r.families, ['pick-list', 'bid-line']) && same(r.delFamilies, []), r);
  }
  // As before: no job named, a list word, an order's code, the cost code itself changed or taken off.
  for (const [t, f, d] of [
    ['change the unit cost of cost code 2100 to 45', ['pick-list'], []], ['change the unit cost of cost code 2100 in the cost codes list to 45', ['pick-list'], []],
    ['change the quantity on cost code 2100 for job MR-101 in Manage Lists to 1200', ['pick-list'], []], ['change the quantity of cost code 2100 on PO-0043 to 10', [], []],
    ['change cost code 2100 on job MR-101 to 2200', ['pick-list'], []], ['remove cost code 2100 from job MR-101', ['pick-list'], ['pick-list']],
  ]) ok(`(control) "${t}": ${f.join(', ') || 'neither'}${d.length ? ', its delete' : ''}`, same(intent.readIntent(t).families, f) && same(intent.readIntent(t).delFamilies, d), intent.readIntent(t));

  section('A change order\'s column in a report, or a change order named beside another family, is never a bid line\'s delete (the families read as the gate reads them)');
  // Before: bid-line and its red delete beside the report's (or Fuel Admin's) tools.
  for (const [t, f] of [
    ['delete change order 1 on cost code 2100 / 05 of job MR-101 from the Job Cost report', ['report', 'pick-list']],
    ['remove the change order column for cost code 2100 on job MR-101 from the Job Cost report', ['report', 'pick-list']],
    ['delete change order 1 on cost code 2100 for truck TR-104 on the October statement', ['fuel-admin', 'pick-list']],
  ]) ok(`"${t}": ${f.join(', ')}; no bid line, no bid line delete`, same(intent.readIntent(t).families, f) && !intent.readIntent(t).delFamilies.includes('bid-line'), intent.readIntent(t));

  await seedAll();
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  for (const [message, user, want] of [
    ['change the quantity of cost code 2100 on job MR-101 to 1200', 'turf.level3', LINE], ['change the unit cost of cost code 2100 to 45 on the Maple Run Fields job', 'turf.admin', LINE],
    ['mark cost code 2100 complete on job MR-101', 'turf.level2', COMPLETE],
  ]) {
    await ask(user, { message, renders: CONSOLE, turnId: turnId() });
    ok(`${user} "${message}": ${want}`, offered().includes(want), offered());
  }
  await ask('turf.level3', { message: 'remove the change order column for cost code 2100 on job MR-101 from the Job Cost report', renders: CONSOLE, turnId: turnId() });
  ok('turf.level3 "remove the change order column … from the Job Cost report": no bid line tool', !offered().some(n => G4_TOOL.test(n)), offered());
  script = null;
}

// ── Found in review: the division asked at the asker's level; the families a bid line yields to ──

async function askedAndYields() {
  section('The division asked of a login that may make the change in more than one division: the question and its choices, never the hidden card');
  await seedAll();
  const FOUR = ['Turf Management', 'Paving', 'Kiewit Pinetree', 'Kiewit Mansio'];
  for (const [tool, input, message] of [
    [LINE, { job: 'Maple Run Fields', sub_code: '05', quantity: 1200 }, 'change the quantity of sub code 05 on the Maple Run Fields job to 1200'],
    [CO_ADD, { job: 'Maple Run Fields', sub_code: '05', qty_delta: 50, date: '2026-06-01' }, 'add a change order of 50 dated 2026-06-01 to sub code 05 on the Maple Run Fields job'],
    [COMPLETE, { job: 'Maple Run Fields', sub_code: '05' }, 'mark sub code 05 complete on Maple Run Fields'],
  ]) {
    const p = await propose('all.admin', tool, input, { message });
    const n = p.card && p.card.needs;
    ok(`${tool}, an admin of all four, no division named, the job in each: asked "Which division is the job in?", the four to pick from`,
      Boolean(p.card) && p.card.status === 'needs' && Boolean(n) && n.question === 'Which division is the job in?' && same((n.choices || []).map(c => c.label), FOUR),
      p.card ? { status: p.card.status, title: p.card.title, needs: n } : why(p));
    ok('…the model told to ask that question, not "not available at your level"', /Which division is the job in\?/.test(p.modelText || '') && !/not available at your level/.test(p.modelText || ''), p.modelText);
    const asL1 = p.card ? preview.filterCard(p.card, await authzOf('turf.level1')) : null;
    ok('…read by a login this kind lets nowhere (Turf level 1): the hidden card, no choices',
      Boolean(asL1) && /^A change card you made in/.test(asL1.title || '') && !((asL1.needs && asL1.needs.choices) || []).length, asL1 && { title: asL1.title, needs: asL1.needs });
    if (p.card && p.card.status === 'needs') await cancel('all.admin', p.card);
  }
  const K = rowKinds.spec('bid.line');
  ok('…a Turf level 2 reads such a question at its own level (the cost-free Bid Items view), a card with its division as before',
    K.cardTier(await authzOf('turf.level2'), '') === 'level2' && K.cardTier(await authzOf('turf.level2'), 'turf') === 'level2'
    && K.cardTier(await authzOf('paving.level2'), '') === 'none' && K.cardTier(await authzOf('turf.admin'), 'paving') === 'none');

  section('A Fuel Admin match or statement line, a report\'s column or section, the crew Scheduler\'s note line or board row: never a bid line');
  for (const [t, f, d] of [
    ['delete the match line for truck TR-104', ['fuel-admin'], ['fuel-admin']],
    ['delete the October statement line for TR-104', ['fuel-admin'], ['fuel-admin']],
    ['delete the match line for truck 12 on job MR-101', ['fuel-admin'], ['fuel-admin']],
    ['remove the sub code column from the Job Cost report', ['report'], []],
    ['delete the sub code filter on the Weekly Owner report', ['report'], []],
    ['remove the line items section from the Weekly Production report', ['report'], []],
    ['delete note line 2 on Test Job 100 tomorrow', ['scheduler-booking'], []],
    ['remove the note line on job MR-101 tomorrow', ['scheduler-booking'], []],
    ['add a note line on the Maple Run Fields job for Monday: bring cones', ['scheduler-booking'], []],
    ['delete the job MR-101 line on the board', ['scheduler-board'], []],
  ]) {
    const r = intent.readIntent(t);
    ok(`"${t}": ${f.join(', ')}${d.length ? ', its delete' : ''}; never a bid line`, same(r.families, f) && same(r.delFamilies, d), r);
  }
  ok('…the match line\'s delete is Fuel Admin\'s match delete', same((intent.readIntent('delete the match line for truck TR-104').delKinds || {})['fuel-admin'], ['fuel.match.delete']),
    intent.readIntent('delete the match line for truck TR-104').delKinds);
  for (const [t, d] of [['remove the 05 line from job MR-101', ['bid-line']], ['change the quantity of sub code 05 on job MR-101 to 1200', []],
    ['delete change order 1 on sub code 05 for job MR-101', ['bid-line']], ['remove the sub code column from the Job Cost custom report', null]]) {
    const r = intent.readIntent(t);
    ok(`(control) "${t}": ${d === null ? 'the report alone' : 'bid-line' + (d.length ? ', its delete' : '')}`, d === null ? same(r.families, ['report'])
      : r.families.includes('bid-line') && same(r.delFamilies, d), r);
  }
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  for (const [message, user] of [['remove the sub code column from the Job Cost report', 'turf.level2'], ['remove the sub code column from the Job Cost report', 'turf.level3'],
    ['delete note line 2 on Test Job 100 tomorrow', 'turf.level2'], ['delete the job MR-101 line on the board', 'turf.level3']]) {
    await ask(user, { message, renders: CONSOLE, turnId: turnId() });
    ok(`${user} "${message}": no bid line tool`, !offered().some(n => G4_TOOL.test(n)), offered());
  }
  script = null;
}

// ── Guard: what was there before G4 is as it was ────────────────────────────

function baseRev() {
  const git = args => execFileSync('git', ['-C', ROOT].concat(args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let rev;
  try {
    const added = git(['log', '--diff-filter=A', '--format=%H', '--', 'api/lib/mathis-actions/kinds/bid-lines.js']).split('\n').filter(Boolean).pop();
    rev = added ? `${added}^` : 'HEAD';
  } catch (err) { return { rev: null, why: 'git could not be run here' }; }
  try { git(['cat-file', '-e', `${rev}:api/lib/mathis-actions/registry.js`]); } catch (err) {
    return { rev: null, why: `the commit before G4 (${rev}) is not in this clone (a shallow clone?)` };
  }
  return { rev, why: '' };
}
function baseTree(rev) {
  const dir = fs.mkdtempSync(path.join(ROOT, '.g4-base-'));
  try {
    const tar = execFileSync('git', ['-C', ROOT, 'archive', rev, 'api'], { maxBuffer: 256 * 1024 * 1024 });
    execFileSync('tar', ['-x', '-C', dir], { input: tar });
    return dir;
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}
const summaryOf = (reg, kinds) => ({
  kinds: Object.fromEntries(Object.keys(kinds.KINDS).map(k => {
    const K = kinds.KINDS[k];
    return [k, flat({ family: K.family, records: K.records, verb: K.verb, danger: K.danger, tool: K.tool, multi: K.multi || null,
      cardFields: K.cardFields, confirm: typeof K.confirmText })];
  })),
  tools: Object.fromEntries(reg.ROW_TOOLS.map(t => [t.name, flat({ kind: t.kind, family: t.family, verb: t.verb, danger: t.danger, homes: t.homes || t.home,
    description: t.description, oneDescription: t.oneDescription || null, schema: t.schema(['turf', 'paving', 'kiewit', 'mansio']) })])),
  families: kinds.FAMILIES.slice(),
  poTools: reg.TOOLS ? reg.TOOLS.map(t => t.name) : null,
  records: reg.RECORDS_KINDS ? reg.RECORDS_KINDS.slice() : null,
});
// The lanes stacked after G4 (PR 4 G3, G6, G5) each add a module after
// ./bid-lines in kinds/index.js MODULES; what one adds is its own, checked by
// its own suite.
function laterModules() {
  const src = fs.readFileSync(path.join(ROOT, 'api/lib/mathis-actions/kinds/index.js'), 'utf8');
  const m = /const MODULES = \[([\s\S]*?)\];/.exec(src);
  // A module's own part counts as the lane it is (the documents' report
  // logo, require('./reports').LOGO, is that lane's, not all of reports.js).
  const names = m ? [...m[1].matchAll(/require\('\.\/([\w-]+)'\)(?:\.(\w+))?/g)].map(x => ({ file: x[1], part: x[2] || null })) : [];
  const at = names.findIndex(x => x.file === 'bid-lines' && !x.part);
  const mods = at < 0 ? [] : names.slice(at + 1).map(n => {
    const mod = require(path.join(ROOT, 'api/lib/mathis-actions/kinds', n.file));
    return n.part ? mod[n.part] : mod;
  });
  const kinds = mods.flatMap(x => Object.keys(x.KINDS || {}));
  const ks = mods.flatMap(x => Object.values(x.KINDS || {}));
  return { kinds, tools: mods.flatMap(x => (x.TOOLS || []).map(t => t.name)),
    families: [...new Set(ks.map(k => k.family))], records: [...new Set(ks.map(k => k.records).filter(Boolean))] };
}
async function guard() {
  const { rev, why: w } = baseRev();
  section(`Guard: every kind, tool, family and intent reading before G4 is as it was (${rev || 'not readable'})`);
  if (!rev) { console.log(`  - skipped: ${w}; nothing to compare`); return; }
  let dir = null;
  try {
    dir = baseTree(rev);
    const reqBase = p => require(path.join(dir, p));
    const base = summaryOf(reqBase('api/lib/mathis-actions/registry.js'), reqBase('api/lib/mathis-actions/kinds'));
    const now = summaryOf(registry, rowKinds);
    const later = laterModules();
    // PR 4 G5's kinds in the job family (a new job, an archive, a restore),
    // in kinds/jobs.js before ./bid-lines, are its suite's to hold too
    // (test-mathis-job-lifecycle-sql).
    const G5_JOB = ['job.create', 'job.archive', 'job.restore'];
    later.kinds.push(...G5_JOB);
    later.tools.push(...registry.ROW_TOOLS.filter(t => G5_JOB.includes(t.kind)).map(t => t.name));
    const changedK = Object.keys(base.kinds).filter(k => base.kinds[k] !== now.kinds[k]);
    const addedK = Object.keys(now.kinds).filter(k => !(k in base.kinds) && !later.kinds.includes(k));
    ok('every kind before G4 unchanged (family, records, verb, red, tool, multi, card fields), and G4\'s six kinds added, no other',
      !changedK.length && same(addedK.slice().sort(), G4_KINDS.slice().sort()), [changedK, addedK]);
    const changedT = Object.keys(base.tools).filter(t => base.tools[t] !== now.tools[t]);
    const addedT = Object.keys(now.tools).filter(t => !(t in base.tools) && !later.tools.includes(t));
    ok('every row tool before G4 unchanged (kind, family, homes, description, schema), and G4\'s six tools added',
      !changedT.length && same(addedT.slice().sort(), Object.keys(G4_TOOLS).sort()), [changedT, addedT]);
    ok('the families: those before, in their order, then bid-line (then the later lanes\'); the records kinds unchanged (bid lines are job records)',
      same(now.families.slice(0, base.families.length + 1), base.families.concat(['bid-line']))
      && now.families.slice(base.families.length + 1).every(f => later.families.includes(f))
      && same(now.records.slice(0, base.records.length), base.records)
      && now.records.slice(base.records.length).every(r => later.records.includes(r)), [now.families, now.records]);
    const baseIntent = reqBase('api/lib/mathis-actions/intent.js');
    ok('the delete kinds: those before, then G4\'s two; the purchase-order tools unchanged', same(intent.DELETE_KINDS.filter(k => !later.kinds.includes(k)), baseIntent.DELETE_KINDS.concat(['bid.line.remove', 'bid.co.delete']))
      && same(now.poTools, base.poTools), intent.DELETE_KINDS.slice(-4));
    const corpus = new Set();
    for (const f of fs.readdirSync(path.join(ROOT, 'scripts')).filter(f => /^test-mathis/.test(f) && f.endsWith('.js'))) {
      const t = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8');
      const re = /'((?:[^'\\\n]|\\.){6,200})'|"((?:[^"\\\n]|\\.){6,200})"|`((?:[^`\\$]|\\.){6,200})`/g;
      let x;
      while ((x = re.exec(t))) { const str = (x[1] || x[2] || x[3] || ''); if (/\s/.test(str) && /[a-z]/i.test(str)) corpus.add(str.replace(/\\'/g, '\'').replace(/\\"/g, '"')); }
    }
    const OLDF = new Set(base.families.concat(Object.keys(baseIntent.FAMILY_NOUNS || {})));
    const strip = r => Object.assign({}, r, { families: r.families.filter(f => OLDF.has(f)), delFamilies: r.delFamilies.filter(f => OLDF.has(f)),
      delKinds: Object.fromEntries(Object.entries(r.delKinds || {}).filter(([f]) => OLDF.has(f))),
      change: r.poChange || r.families.filter(f => OLDF.has(f)).length > 0 });
    const diff = [];
    // A phrase a later lane's family now reads (PR 4 G6's Construction
    // Schedule header, say, once read as G2's job) is that lane's suites' to hold.
    const laterReads = r => r.families.concat(r.delFamilies).some(f => later.families.includes(f));
    // So is one PR 4 G5's wider job family (a new job, an archive, a
    // restore) reads and nothing else changes.
    const onlyGainsJob = (a, r) => !a.families.includes('job') && r.families.includes('job')
      && flat(a) === flat(strip(Object.assign({}, r, { families: r.families.filter(f => f !== 'job') })));
    let setAside = 0;
    for (const str of corpus) {
      let a;
      try { a = baseIntent.readIntent(str); } catch (err) { continue; }
      const r = intent.readIntent(str);
      if (flat(a) !== flat(strip(r))) {
        if (laterReads(r) || onlyGainsJob(a, r) || yieldsToQuarryWords(str, a, strip(r))) setAside++;   // 7B-0's quarry words aside too
        else diff.push(str);
      }
    }
    // No phrase gains bid-line unless it names a bid line's own word, or a
    // line's field with its line or job named.
    const named = t => /\bbid\s+(?:lines?|items?|qty|quantit)|\bsub[\s-]*codes?\b|\bplan\s*\/\s*day\b|\bplann?ed\s+(?:rate|per\s+day)\b|\bquick[\s-]+edit\b|\bline\s+items?\b|\bchange[\s-]+orders?\b/i.test(t)
      || (/\blines?\b|\bunit\s+costs?\b|\bquantit(?:y|ies)\b|\bqty\b|\bcost[\s-]*codes?\b/i.test(t) && (/\b(?:jobs?|projects?)\b/i.test(t) || /\b(?:job|project)\s*#?\s*[A-Z0-9][\w-]*\d|\b(?!PO-)[A-Z]{1,5}-\d{2,}\b/.test(t)));
    const gained = [];
    let opened = 0;
    for (const str of corpus) {
      let r;
      try { r = intent.readIntent(str); } catch (err) { continue; }
      if (!r.families.includes('bid-line')) continue;
      opened++;
      if (!named(str)) gained.push(str);
    }
    ok(`the intent reader: ${corpus.size} phrases from the Mathis suites read as before, bid-line aside (and ${setAside} a later lane reads); none opens bid-line unless it names`
      + ` a bid line, a sub code, a change order, Plan / Day, or a line's field with its job (${opened} open it)`,
    corpus.size > 5000 && !diff.length && opened > 5 && !gained.length, [diff.slice(0, 5), gained.slice(0, 5)]);
  } catch (err) {
    ok('the code before G4 could be read for the guard', false, err.message);
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── What the review of G4 found the suite left open (B1) ───────────────────
async function reviewed() {
  section('B1: Mark Complete and a line\'s dates below level 3 put no weighing basis on a line whose quantity is kept as text');
  // b2 is priced, its quantity stored as the text '400', no basis: the page's
  // own Mark Complete leaves it so, and so must Mathis's (the line goes
  // through PUT /api/bid-items, which reads '400' as 400).
  for (const [who, d] of [['paving.level2', 'paving'], ['kiewit.level2', 'kiewit'], ['turf.level2', 'turf']]) {
    await seedAll();
    const p = await propose(who, COMPLETE, { division: DLABEL[d], job: 'Maple Run Fields', sub_code: '10' },
      { message: `mark sub code 10 complete on Maple Run Fields in ${DLABEL[d]}` });
    const c = isCard(p) ? await confirm(who, p.card) : null;
    const b2 = await lineOf(d, 'b2');
    ok(`${who}: marked complete through Mathis, no weighing basis put on the line, its quantity still 400`,
      done(c) && b2.is_complete === true && !('pctBasis' in b2) && num(b2.quantity) === 400 && money.priceOf(b2) === 12, [statusOfC(c) || why(p), b2]);
  }
  await seedAll();
  let r = await pagePut('turf.level2', 'turf', Object.assign({}, await lineOf('turf', 'b2'), { target_date: '2026-09-30' }));
  let b2 = await lineOf('turf', 'b2');
  ok('Turf level 2\'s own page saving a priced line\'s target date: no basis put on it', r.statusCode === 200 && b2.target_date === '2026-09-30' && !('pctBasis' in b2), [r.statusCode, r.body, b2]);
  {
    const j = MAPLE();
    delete j.bidItems.find(l => l.id === 'b2').change_orders;
    await seedKey(jobKey('turf', 'g4j1'), j);
    r = await pagePut('turf.level2', 'turf', Object.assign({}, await lineOf('turf', 'b2'), { start_date: '2026-06-01' }));
    b2 = await lineOf('turf', 'b2');
    ok('…a priced line kept with no change orders at all, its start date saved: no basis (none is no change orders)', r.statusCode === 200 && !('pctBasis' in b2), [r.statusCode, r.body, b2]);
  }
  await seedAll();
  r = await pagePut('turf.level2', 'turf', Object.assign({}, await lineOf('turf', 'b2'), { quantity: '450' }));
  b2 = await lineOf('turf', 'b2');
  ok('(control) Turf level 2 changing the quantity of a priced line: the basis keeps the quantity it had', r.statusCode === 200 && num(b2.quantity) === 450
    && same(b2.pctBasis, { quantity: '400', change_orders: [] }), [r.statusCode, r.body, b2]);
  await seedAll();
  r = await pagePut('turf.level2', 'turf', Object.assign({}, await lineOf('turf', 'b2'), {
    change_orders: [{ id: 'co9', date: '2026-07-01', qty_delta: 20, note: 'More tile' }] }));
  b2 = await lineOf('turf', 'b2');
  ok('(control) …and adding a change order to it: the basis keeps the change orders it had', r.statusCode === 200 && same(b2.pctBasis, { quantity: '400', change_orders: [] }), [r.statusCode, b2]);

  section('B1: a Paving level 2 login is offered Mark Complete only; one that is Turf level 2 too, the Turf tools as well');
  script = () => ({ text: 'Noted.', stop: 'end_turn' });
  await ask('paving.level2', { message: 'change the quantity of sub code 05 on Maple Run Fields to 1200', renders: CONSOLE, turnId: turnId() });
  const pavingOnly = offered().filter(n => G4_TOOL.test(n));
  ok('Paving level 2 alone asking for a quantity change: no change, add, remove or change-order tool offered', [LINE, ADD, REMOVE, CO_ADD, CO_DEL].every(n => !pavingOnly.includes(n)), pavingOnly);
  await setRoles('paving.level2', { paving: 'level2', turf: 'level2' });
  try {
    await ask('paving.level2', { message: 'change the quantity of sub code 05 on Maple Run Fields to 1200', renders: CONSOLE, turnId: turnId() });
  } finally { await setRoles('paving.level2', PEOPLE['paving.level2'].roles); }
  const both = offered().filter(n => G4_TOOL.test(n));
  ok('…the same login made Turf level 2 too: the change tool offered (Turf level 2 may change a line; a Paving line is still refused at the card)', both.includes(LINE), both);
  script = null;

  section('B1: Undo after the line was changed on a page since; the line add and remove backstops of PUT /api/bid-items');
  await seedAll();
  let p = await propose('turf.level3', LINE, QTY_ASK[1], { message: QTY_ASK[0] });
  let c = isCard(p) ? await confirm('turf.level3', p.card) : null;
  const pr = await pagePut('turf.level3', 'turf', Object.assign({}, await lineOf('turf', 'b1'), { quantity: '1300' }));
  const u = isCard(p) ? await undo('turf.level3', p.card) : null;
  const offeredU = isNewCard(u, p.card);
  if (offeredU) await cancel('turf.level3', Object.assign(u.body.card, { thread: p.card.thread }));
  ok('the line changed on a page after the done card: Undo not offered, the page\'s 1300 stands', done(c) && pr.statusCode === 200 && !offeredU
    && num((await lineOf('turf', 'b1')).quantity) === 1300, [statusOfC(c), pr.statusCode, u && u.statusCode, u && u.body && (u.body.error || (u.body.card && u.body.card.status))]);

  await seedAll();
  r = await markedPut('paving.level2', 'paving', await lineOf('paving', 'b3'), null, { markComplete: true, bidLine: 'remove' });
  ok('Paving level 2 sending the Mark Complete allowance and a remove at once: 403, the line stays', r.statusCode === 403 && (await idsOf('paving')).includes('b3'), [r.statusCode, r.body]);
  await seedAll();
  r = await markedPut('paving.level2', 'paving', { id: 'b9', cost_code: '2100', sub_code: '09', quantity: '5', unit: 'EA', change_orders: [] }, { add: true }, { markComplete: true });
  ok('…or an add with the allowance: 403, nothing added', r.statusCode === 403 && !(await idsOf('paving')).includes('b9'), [r.statusCode, r.body]);

  await seedAll();
  const TKEY = jobKey('turf', 'g4j1');
  const v0 = await versionOf(TKEY);
  const moved = await pagePut('turf.level3', 'turf', Object.assign({}, await lineOf('turf', 'b2'), { quantity: '410' }));
  r = await marked('turf.level3', { id: 'b3', projectId: 'g4j1', projectKey: TKEY, versions: '1' }, { bidItem: await lineOf('turf', 'b3'), baseVersion: v0, ts: Date.now() }, { bidLine: 'remove' });
  ok('a remove on the version before a colleague\'s save: 409 Conflict, the line stays', moved.statusCode === 200 && r.statusCode === 409 && (await idsOf('turf')).includes('b3'), [moved.statusCode, r.statusCode, r.body]);
  r = await marked('turf.level3', { id: 'b9', projectId: 'g4j1', projectKey: TKEY, versions: '1' },
    { bidItem: { id: 'b9', cost_code: '2100', sub_code: '09', quantity: '5', unit: 'EA', change_orders: [] }, baseVersion: v0, ts: Date.now(), add: true });
  ok('an add on an old version: 409 Conflict, nothing added', r.statusCode === 409 && !(await idsOf('turf')).includes('b9'), [r.statusCode, r.body]);

  await seedAll();
  beforeStatement = (text) => {
    if (!/jsonb_set\(value, ARRAY\['bidItems'\]/.test(text)) return false;
    return q(`UPDATE app_data SET value = jsonb_set(value, '{status}', '"On Hold"'), updated_at = clock_timestamp() WHERE key = $1`, [S(TKEY)]);
  };
  r = await markedPut('turf.level3', 'turf', await lineOf('turf', 'b3'), null, { bidLine: 'remove' });
  beforeStatement = null;
  ok('a colleague\'s save between the remove\'s read and its write: 409, the line stays, the colleague\'s status kept', r.statusCode === 409
    && (await idsOf('turf')).includes('b3') && (await job('turf')).status === 'On Hold', [r.statusCode, r.body]);

  await seedAll();
  const mirror = async () => (await q('SELECT count(*)::int AS n FROM bid_items WHERE id = $1 AND company_code = $2', ['b3', CO]))[0].n;
  await q("INSERT INTO projects (id, company_code, name) VALUES ('g4j1', $1, 'Maple Run Fields') ON CONFLICT (id) DO NOTHING", [CO]).catch(() => {});
  await q("INSERT INTO bid_items (id, project_id, company_code, cost_code) VALUES ('b3', 'g4j1', $1, '2100') ON CONFLICT (id) DO NOTHING", [CO]).catch(() => {});
  const m0 = await mirror();
  r = await markedPut('turf.level3', 'turf', await lineOf('turf', 'b3'), null, { bidLine: 'remove' });
  ok('a Turf remove takes its bid_items mirror row too', m0 === 1 && r.statusCode === 200 && (await mirror()) === 0, [m0, r.statusCode, await mirror()]);
  await q('DELETE FROM bid_items WHERE company_code = $1', [CO]).catch(() => {});
  await q('DELETE FROM projects WHERE company_code = $1', [CO]).catch(() => {});
}

const STEPS = [wiring, handler, whoMay, kinds, tiers, chat, coDeleteAsked, costCodeAsked, askedAndYields, guard, reviewed];
(async () => {
  try {
    await setUp();
    await seedAll();
    for (const f of (process.env.G4T_ONLY ? process.env.G4T_ONLY.split(',') : STEPS.map(s => s.name))) {
      try { await STEPS.find(s => s.name === f)(); }
      catch (err) { ok(`${f} ran to the end`, false, (err && err.stack || String(err)).split('\n').slice(0, 4).join(' | ')); }
      script = null; beforeStatement = null;
    }
  } catch (err) {
    failed++;
    console.log('  \u2717 threw: ' + (err && err.stack || err));
  } finally {
    await cleanUp().catch(() => {});
    await pool.end();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
